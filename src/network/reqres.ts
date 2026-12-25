/**
 * Nockchain request-response protocol over libp2p streams.
 *
 * Framing matches rust-libp2p's `request_response::cbor::Behaviour`: exactly one
 * CBOR-encoded message per stream, delimited by the writer half-closing the
 * stream (EOF) — there is no length prefix. As responder we read the inbound
 * request to EOF, decode it, then write a single response and close. As
 * requester (Phase 2) we write the request, half-close, then read the response
 * to EOF.
 *
 * libp2p v3 streams are `MessageStream`s: the stream is itself an async iterable
 * of inbound bytes (iteration ends when the remote half-closes its write side),
 * and outbound bytes are written with `send()` then flushed/half-closed with
 * `close()`.
 */

import type {Connection, PeerId, Stream} from '@libp2p/interface';
import type {Multiaddr} from '@multiformats/multiaddr';
import type {Uint8ArrayList} from 'uint8arraylist';
import {verifyEquix} from '../pow/equix.js';
import {
  decodeRequest,
  decodeResponse,
  encodeRequest,
  encodeResponse,
} from './codec.js';
import type {NockchainRequest, NockchainResponse} from './messages.js';
import {
  buildBatchChallenge,
  buildGossipChallenge,
  buildRequestChallenge,
} from './pow.js';
import {
  isTimeoutError,
  notePeerBytes,
  notePeerFailure,
  notePeerProtocol,
  notePeerRequest,
  notePeerResponse,
} from './peer-stats.js';
import {FRAME_MAX_BYTES, REQ_RES_PROTOCOLS} from './protocol.js';
import {reqResStats} from './stats.js';
import type {Swarm} from './swarm.js';
import {log, shortId} from '../log.js';

export interface PeerContext {
  readonly peerId: PeerId;
  readonly protocol: string;
}

export interface ReqResHandlers {
  /** Called with the jammed-noun payload of an inbound Gossip. */
  onGossip?: (message: Uint8Array, ctx: PeerContext) => void | Promise<void>;
  /**
   * Serve inbound Request/BatchRequest. Gen2 peers require a `BatchResult`;
   * an `Ack` is treated as a protocol fault and the connection is cooled down.
   */
  onRequest?: (
    req: NockchainRequest,
    ctx: PeerContext,
  ) => NockchainResponse | Promise<NockchainResponse>;
}

const concat = (chunks: Uint8Array[], total: number): Uint8Array => {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

/** Drain a stream to EOF (remote half-close), enforcing a byte cap. */
const readToEnd = async (
  stream: AsyncIterable<Uint8Array | Uint8ArrayList>,
  max: number,
): Promise<Uint8Array> => {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const bytes = chunk instanceof Uint8Array ? chunk : chunk.subarray();
    total += bytes.byteLength;
    if (total > max) throw new Error(`req-res frame exceeds ${max} bytes`);
    chunks.push(bytes);
  }
  return concat(chunks, total);
};

/** Write one frame and half-close the writable end. */
const writeFrame = async (stream: Stream, bytes: Uint8Array): Promise<void> => {
  if (!stream.send(bytes)) await stream.onDrain();
  await stream.close();
};

const inboundPowOk = (
  req: NockchainRequest,
  local: PeerId,
  remote: PeerId,
): boolean => {
  switch (req.kind) {
    case 'Gossip':
      return true;
    case 'Request':
      return verifyEquix(
        buildRequestChallenge(req.nonce, remote, local, req.message),
        req.pow,
      );
    case 'BatchRequest':
      return verifyEquix(
        buildBatchChallenge(req.nonce, remote, local, req.items),
        req.pow,
      );
    case 'AuthenticatedGossip':
      return verifyEquix(
        buildGossipChallenge(req.nonce, remote, local, req.message),
        req.pow,
      );
  }
};

const unanswered = (req: NockchainRequest): NockchainResponse => {
  if (req.kind === 'BatchRequest') {
    return {
      kind: 'BatchResult',
      results: req.items.map(item => ({
        itemId: item.itemId,
        status: 'NotFound' as const,
      })),
    };
  }
  return {kind: 'Ack', acked: true};
};

const badPow = (req: NockchainRequest): NockchainResponse => {
  if (req.kind === 'BatchRequest') {
    return {
      kind: 'BatchResult',
      results: req.items.map(item => ({
        itemId: item.itemId,
        status: 'Error' as const,
        error: 'InvalidPow' as const,
      })),
    };
  }
  return {kind: 'Ack', acked: false};
};

const routeRequest = async (
  req: NockchainRequest,
  ctx: PeerContext,
  handlers: ReqResHandlers,
  local: PeerId,
): Promise<NockchainResponse> => {
  if (!inboundPowOk(req, local, ctx.peerId)) {
    log.debug(
      `inbound ${req.kind} from ${shortId(ctx.peerId.toString())} rejected: bad pow`,
    );
    return badPow(req);
  }
  switch (req.kind) {
    case 'Gossip':
    case 'AuthenticatedGossip':
      await handlers.onGossip?.(req.message, ctx);
      return {kind: 'Ack', acked: true};
    case 'Request':
    case 'BatchRequest':
      reqResStats.received += 1;
      log.debug(`inbound ${req.kind} from ${shortId(ctx.peerId.toString())}`);
      if (handlers.onRequest) return handlers.onRequest(req, ctx);
      return unanswered(req);
  }
};

const MAX_INBOUND_SERVE = 2;
let activeServes = 0;
const serveWaiters: (() => void)[] = [];

const acquireServe = async (): Promise<void> => {
  if (activeServes < MAX_INBOUND_SERVE) {
    activeServes += 1;
    return;
  }
  await new Promise<void>(resolve => {
    serveWaiters.push(resolve);
  });
  activeServes += 1;
};

const releaseServe = (): void => {
  activeServes -= 1;
  serveWaiters.shift()?.();
};

const handleInbound = async (
  stream: Stream,
  connection: Connection,
  handlers: ReqResHandlers,
  local: PeerId,
): Promise<void> => {
  const ctx: PeerContext = {
    peerId: connection.remotePeer,
    protocol: stream.protocol,
  };
  let serving = false;
  try {
    const reqBytes = await readToEnd(stream, FRAME_MAX_BYTES);
    notePeerProtocol(ctx.peerId.toString(), ctx.protocol);
    const req = decodeRequest(reqBytes);
    if (req.kind === 'Request' || req.kind === 'BatchRequest') {
      await acquireServe();
      serving = true;
    }
    const response = await routeRequest(req, ctx, handlers, local);
    const responseBytes = encodeResponse(response);
    await writeFrame(stream, responseBytes);
    notePeerBytes(
      ctx.peerId.toString(),
      responseBytes.byteLength,
      reqBytes.byteLength,
    );
  } catch (err) {
    log.debug(
      `inbound req-res failed from ${shortId(connection.remotePeer.toString())}: ${String(err)}`,
    );
    stream.abort(err instanceof Error ? err : new Error(String(err)));
  } finally {
    if (serving) releaseServe();
  }
};

/** Register the inbound req-res handler for both protocol generations. */
export const registerReqRes = async (
  node: Swarm,
  handlers: ReqResHandlers = {},
): Promise<void> => {
  await node.handle([...REQ_RES_PROTOCOLS], (stream, connection) => {
    void handleInbound(stream, connection, handlers, node.peerId);
  });
};

/**
 * Open a stream, send one request, and read the single response (Phase 2 active
 * path; gossip reception needs only {@link registerReqRes}).
 */
const abortError = (signal?: AbortSignal): Error => {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new DOMException('This operation was aborted', 'AbortError');
};

export const sendRequest = async (
  node: Swarm,
  peer: PeerId | Multiaddr | Multiaddr[],
  request: NockchainRequest,
  protocols: readonly string[] = REQ_RES_PROTOCOLS,
  timeoutMs = 12_000,
  signal?: AbortSignal,
): Promise<NockchainResponse> => {
  if (signal?.aborted) throw abortError(signal);
  let stream: Stream | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const started = Date.now();
  const abort = (err: Error): void => {
    if (stream && stream.status === 'open') stream.abort(err);
  };
  const peerKey = (): string | undefined => {
    if (!Array.isArray(peer) && 'toMultihash' in peer) return peer.toString();
    if (!stream) return undefined;
    return node
      .getConnections()
      .find(connection => connection.streams.includes(stream!))
      ?.remotePeer.toString();
  };
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<NockchainResponse>((resolve, reject) => {
      const finish = (settle: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (onAbort) signal?.removeEventListener('abort', onAbort);
        settle();
      };
      timer = setTimeout(() => {
        const err = new Error(`request timed out after ${timeoutMs}ms`);
        abort(err);
        finish(() => reject(err));
      }, timeoutMs);
      onAbort = () => {
        const err = abortError(signal);
        abort(err);
        finish(() => reject(err));
      };
      signal?.addEventListener('abort', onAbort, {once: true});
      void (async () => {
        try {
          stream = await node.dialProtocol(peer, [...protocols]);
          if (signal?.aborted) throw abortError(signal);
          const id = peerKey();
          if (!id) throw new Error('missing peer id for request');
          notePeerProtocol(id, stream.protocol);
          const payload = encodeRequest(request);
          notePeerRequest(
            id,
            payload.byteLength,
            request.kind === 'BatchRequest' ? request.items.length : undefined,
          );
          await writeFrame(stream, payload);
          const bytes = await readToEnd(stream, FRAME_MAX_BYTES);
          if (bytes.byteLength === 0) throw new Error('empty response');
          const decoded = decodeResponse(bytes);
          if (bytes.byteLength > 1_000_000) {
            await new Promise<void>(resolve => {
              setImmediate(resolve);
            });
          }
          notePeerResponse(id, bytes.byteLength, Date.now() - started);
          log.debug(
            `req-res ${request.kind} ${decoded.kind} (${bytes.byteLength}B)`,
          );
          finish(() => resolve(decoded));
        } catch (err) {
          const id = peerKey();
          if (id) notePeerFailure(id, isTimeoutError(err));
          finish(() =>
            reject(err instanceof Error ? err : new Error(String(err))),
          );
        }
      })();
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    if (stream && stream.status === 'open') {
      stream.abort(new Error('request complete'));
    }
  }
};
