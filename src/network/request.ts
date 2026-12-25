/**
 * Active (PoW'd) block requests — the backfill request path.
 *
 * Unlike passive gossip, requesting data from a peer requires a gen1 `Request`
 * carrying an EquiX proof-of-work solution over {@link ./pow.ts}'s challenge.
 * The request `message` is a jammed request noun; the peer replies with
 * `Result{message}` (also a jammed noun — parse with the primitives).
 *
 * Request nouns (`crates/nockchain-libp2p-io/src/messages.rs`):
 *  - `[%request [%block [%by-height h]]]`
 *  - `[%request [%block-with-txs [%by-height h]]]`
 *  - `[%request [%block-with-txs [%by-range start len]]]`
 *  - `[%request [%raw-tx [%by-id tx-id]]]`
 */

import {
  atom,
  cons,
  digestFromBase58,
  jamTree,
  UBig,
  type NounTree,
} from '@nockchain/rose-ts/internal';
import type {PeerId} from '@libp2p/interface';
import {solvePow} from '../pow/equix.js';
import type {NockchainResponse} from './messages.js';
import {
  buildBatchChallenge,
  buildGossipChallenge,
  buildRequestChallenge,
} from './pow.js';
import {PROTOCOL} from './protocol.js';
import {sendRequest} from './reqres.js';
import {reqResStats} from './stats.js';
import type {Swarm} from './swarm.js';
import {log, shortId} from '../log.js';

export interface BatchItem {
  readonly itemId: number;
  readonly message: Uint8Array;
}

/** A `@tas` cord atom (LSB-first packed bytes). */
const cord = (s: string): NounTree => {
  let value = 0n;
  for (let i = s.length - 1; i >= 0; i--) {
    value = (value << 8n) | BigInt(s.charCodeAt(i));
  }
  return atom(UBig.from(value));
};

const num = (n: bigint): NounTree => atom(UBig.from(n));

/** `jam([%request [%raw-tx [%by-id tx-id]]])`. */
export const rawTxByIdMessage = (txId: string): Uint8Array => {
  const belts = digestFromBase58(txId);
  let id: NounTree = atom(UBig.from(belts[4]));
  for (let i = 3; i >= 0; i--) id = cons(atom(UBig.from(belts[i]!)), id);
  return jamTree(
    cons(cord('request'), cons(cord('raw-tx'), cons(cord('by-id'), id))),
  );
};

/** `jam([%request [%block [%by-height h]]])`. */
export const blockByHeightMessage = (height: bigint): Uint8Array =>
  jamTree(
    cons(
      cord('request'),
      cons(cord('block'), cons(cord('by-height'), num(height))),
    ),
  );

/** `jam([%request [%block-with-txs [%by-height h]]])`. */
export const blockWithTxsByHeightMessage = (height: bigint): Uint8Array =>
  jamTree(
    cons(
      cord('request'),
      cons(cord('block-with-txs'), cons(cord('by-height'), num(height))),
    ),
  );

/** `jam([%request [%block-with-txs [%by-range start len]]])`, `len` in 1..=255. */
export const blockRangeWithTxsMessage = (
  start: bigint,
  len: number,
): Uint8Array => {
  if (len < 1 || len > 255)
    throw new RangeError(`range len ${len} out of 1..=255`);
  return jamTree(
    cons(
      cord('request'),
      cons(
        cord('block-with-txs'),
        cons(cord('by-range'), cons(num(start), num(BigInt(len)))),
      ),
    ),
  );
};

/**
 * Send a PoW'd `Request` to `peerId` and return the raw `Result` message bytes
 * (a jammed response noun). Throws if the peer replies with an Ack instead.
 */
export const sendBlockRequest = async (
  node: Swarm,
  peerId: PeerId,
  message: Uint8Array,
): Promise<Uint8Array> => {
  const {pow, nonce} = await solvePow(n =>
    buildRequestChallenge(n, node.peerId, peerId, message),
  );
  const response: NockchainResponse = await sendRequest(node, peerId, {
    kind: 'Request',
    pow,
    nonce,
    message,
  });
  if (response.kind !== 'Result') {
    throw new Error(
      `expected Result, got ${response.kind}` +
        (response.kind === 'Ack' ? ` (acked=${response.acked})` : ''),
    );
  }
  return response.message;
};

/**
 * Send a gen2 `BatchRequest`. One EquiX proof covers every item. Current peers
 * answer `BlockByHeight` this way; a gen1 `Request` is no longer on the wire.
 */
export const sendBatchItems = async (
  node: Swarm,
  peerId: PeerId,
  items: readonly BatchItem[],
  timeoutMs = 12_000,
  signal?: AbortSignal,
  onSent?: () => void,
): Promise<NockchainResponse> => {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException('This operation was aborted', 'AbortError');
  }
  const {pow, nonce} = await solvePow(
    n => buildBatchChallenge(n, node.peerId, peerId, items),
    1024,
    signal,
  );
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException('This operation was aborted', 'AbortError');
  }
  onSent?.();
  reqResStats.gen2Sent += 1;
  const peer = shortId(peerId.toString());
  log.debug(
    `batch request → ${peer} items=${items.length} nonce=${nonce} timeout=${timeoutMs}ms`,
  );
  try {
    const response = await sendRequest(
      node,
      peerId,
      {kind: 'BatchRequest', pow, nonce, items},
      [PROTOCOL.reqResGen2],
      timeoutMs,
      signal,
    );
    reqResStats.gen2Ok += 1;
    log.debug(`batch result ← ${peer} ${response.kind}`);
    return response;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('timed out')) reqResStats.gen2Timeouts += 1;
    else reqResStats.gen2Errors += 1;
    log.debug(`batch failed ← ${peer}: ${message}`);
    throw err;
  }
};

/** Offer an authenticated heard-tx to one peer. */
export const sendAuthenticatedGossip = async (
  node: Swarm,
  peerId: PeerId,
  message: Uint8Array,
): Promise<void> => {
  const {pow, nonce} = await solvePow(n =>
    buildGossipChallenge(n, node.peerId, peerId, message),
  );
  await sendRequest(
    node,
    peerId,
    {kind: 'AuthenticatedGossip', pow, nonce, message},
    [PROTOCOL.reqResGen2],
    8_000,
  );
};

/** One-item gen2 batch. */
export const sendBatchRequest = async (
  node: Swarm,
  peerId: PeerId,
  message: Uint8Array,
): Promise<NockchainResponse> =>
  sendBatchItems(node, peerId, [{itemId: 0, message}]);
