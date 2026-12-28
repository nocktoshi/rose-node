/**
 * Sync — fetch the chain forward from the complete prefix at height 0,
 * commit blocks, txs, and notes together, and advance the local tip.
 *
 * Requests use gen2 `block-with-txs` so each height is fetched once. The
 * worker keeps several peers busy and starts the next range as soon as one
 * returns.
 */

import type {PeerId} from '@libp2p/interface';
import {indexChainState} from '../consensus/chain-state.js';
import {verifyIncomingBlock} from '../consensus/incoming.js';
import {indexPageTransactions, type DecodedTx} from '../consensus/tx/decode.js';
import {
  blockRangeWithTxsMessage,
  blockWithTxsByHeightMessage,
  sendBatchItems,
  type Swarm,
} from '../network/index.js';
import type {ResponseEnvelope} from '../network/messages.js';
import {blockPropagationMs, notePeerBlock} from '../network/peer-stats.js';
import type {Page} from '../primitives/index.js';
import type {BlockStore} from '../storage/index.js';
import {log, shortId} from '../log.js';
import {processFetchedBlocks} from './parse.js';
import {ensurePrefix, planSync, type SyncPlan} from './plan.js';

export {ensurePrefix, planSync} from './plan.js';
export type {SyncPlan, SyncRange} from './plan.js';

const MAX_RANGE = 64;
const MIN_RANGE = 1;
const RANGE_TIMEOUT_MS = 45_000;
const SINGLE_TIMEOUT_MS = 12_000;
const RANGE_HEDGE_MS = 40_000;
const FRONTIER_HEDGE_MS = 10_000;
const UNPROVEN_RANGE_TIMEOUT_MS = 30_000;
const FRONTIER_UNPROVEN_TIMEOUT_MS = 12_000;
const UNPROVEN_SINGLE_TIMEOUT_MS = 8_000;
const SINGLE_CONCURRENCY = 4;
const IDLE_WAIT_MS = 250;
/** How often a caught-up node asks peers for the block after its tip. */
const TIP_PROBE_MS = 5_000;
const PEER_INFLIGHT_CAP = 4;
const LOOKAHEAD_PEER_CAP = 3;
const MAX_PEER_ATTEMPTS = 8;
const FRONTIER_PEER_RACE = 3;
const MAX_OUTBOUND_FETCHES = 8;
const FRONTIER_RESERVED_FETCHES = 2;
const BUFFER_BLOCKS = 1024;
const DECODE_BATCH = 8;
const MAX_FETCH_RETRIES = 4;
const PEER_TIMEOUT_COOLDOWN_MS = 60_000;
const PEER_BUSY_COOLDOWN_MS = 15_000;
const HEDGE_ABORT = new Error('hedged');

export interface FetchedTx {
  readonly txId: string;
  readonly body: Uint8Array;
}

export interface FetchedBlock {
  readonly height?: bigint;
  readonly page: Page | null;
  readonly body: Uint8Array;
  readonly txs: readonly FetchedTx[];
  readonly decoded?: readonly (DecodedTx | null)[];
  readonly peerId?: string;
}

const blockHeight = (block: FetchedBlock): bigint => {
  if (block.page) return block.page.height;
  if (block.height !== undefined) return block.height;
  throw new Error('fetched block is missing height');
};

export interface SyncChunk {
  readonly start: bigint;
  readonly len: number;
}

export type SyncFetcher = ((
  start: bigint,
  len: number,
  onBlock?: (block: FetchedBlock) => void,
) => Promise<readonly FetchedBlock[]>) & {
  preferredLen?: () => number;
  noteCommitAt?: (height: bigint) => void;
};

export interface SyncOptions {
  readonly signal?: AbortSignal;
  readonly onBlock?: (page: Page) => void;
  readonly onError?: () => void;
  readonly onPlan?: (plan: SyncPlan) => void;
  readonly rangeLen?: number;
  readonly concurrency?: number;
  readonly maxBlocks?: number;
  readonly idle?: boolean;
  /** Latest heard network tip; defaults to the store's heard tip. */
  readonly targetHeight?: () => bigint | null;
  /** Override the caught-up tip probe interval. */
  readonly tipProbeMs?: number;
}

export interface SyncResult {
  readonly stored: number;
  readonly stopped: string;
}

const aborted = (signal?: AbortSignal): boolean => signal?.aborted === true;

const connectedPeers = (node: Swarm): PeerId[] => [
  ...new Map(
    node.getConnections().map(c => [c.remotePeer.toString(), c.remotePeer]),
  ).values(),
];

const chunksOf = (plan: SyncPlan, rangeLen: number): SyncChunk[] => {
  const chunks: SyncChunk[] = [];
  const range = plan.range;
  if (!range) return chunks;
  let start = range.start;
  while (start <= range.end) {
    const remain = Number(range.end - start + 1n);
    const len = Math.min(rangeLen, remain);
    chunks.push({start, len});
    start += BigInt(len);
  }
  return chunks;
};

const targetOf = (store: BlockStore, options: SyncOptions): bigint | null => {
  const heard = options.targetHeight?.() ?? null;
  const stored = store.getHeardTip();
  if (heard === null) return stored;
  if (stored === null) return heard;
  return heard > stored ? heard : stored;
};

const fetchedHeight = (block: FetchedBlock): bigint | null => {
  if (block.page) return block.page.height;
  return block.height ?? null;
};

/**
 * Gossip can go quiet while a peer still has a newer block. Ask for the
 * height after the local tip and raise the sync target when it exists.
 */
const probeNextTip = async (
  store: BlockStore,
  fetchRange: SyncFetcher,
  options: SyncOptions,
): Promise<boolean> => {
  const tip = store.getTip();
  if (!tip) return false;
  const start = tip.height + 1n;
  try {
    const blocks = await fetchRange(start, 1);
    let highest = tip.height;
    for (const block of blocks) {
      const height = fetchedHeight(block);
      if (height !== null && height > highest) highest = height;
    }
    if (highest <= tip.height) return false;
    store.noteHeardTip(highest);
    log.debug(`tip probe found #${highest}; local tip #${tip.height}`);
    options.onPlan?.(planSync(store, targetOf(store, options)));
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.debug(`tip probe #${start} missed: ${message}`);
    return false;
  }
};

const yieldLoop = (): Promise<void> =>
  new Promise(resolve => {
    setImmediate(resolve);
  });

const blocksFromEnvelope = (
  envelope: ResponseEnvelope | undefined,
  start: bigint,
  peerId: string,
): FetchedBlock[] => {
  if (!envelope) return [];
  if (envelope.kind === 'HeardBlockRangeWithTxs' && envelope.rangeBlocks) {
    return envelope.rangeBlocks.map((block, i) => ({
      height: start + BigInt(i),
      page: null,
      body: block.blockMessage,
      txs: block.txEnvelopes.map(tx => ({txId: tx.txId, body: tx.message})),
      peerId,
    }));
  }
  if (envelope.kind === 'HeardBlockWithTxs' || envelope.kind === 'HeardBlock') {
    return [
      {
        height: start,
        page: null,
        body: envelope.message,
        txs: (envelope.txEnvelopes ?? []).map(tx => ({
          txId: tx.txId,
          body: tx.message,
        })),
        peerId,
      },
    ];
  }
  return [];
};

const noteFetchedPeerBlock = (block: FetchedBlock, page: Page): void => {
  if (!block.peerId) return;
  notePeerBlock(block.peerId, blockPropagationMs(page.timestamp));
};

const fetchFromPeer = async (
  node: Swarm,
  peer: PeerId,
  start: bigint,
  len: number,
  signal?: AbortSignal,
  timeoutMs = len === 1 ? SINGLE_TIMEOUT_MS : RANGE_TIMEOUT_MS,
  onSent?: () => void,
  onBlock?: (block: FetchedBlock) => void,
): Promise<FetchedBlock[]> => {
  const message =
    len === 1
      ? blockWithTxsByHeightMessage(start)
      : blockRangeWithTxsMessage(start, len);
  const response = await sendBatchItems(
    node,
    peer,
    [{itemId: 0, message}],
    timeoutMs,
    signal,
    onSent,
  );
  if (response.kind !== 'BatchResult') {
    throw new Error(`expected BatchResult, got ${response.kind}`);
  }
  const item = response.results.find(result => result.itemId === 0);
  if (!item || item.status !== 'Result') {
    const reason = item?.error ?? item?.status ?? 'missing';
    throw new Error(`range #${start}+${len} ${reason}`);
  }
  await yieldLoop();
  const blocks = blocksFromEnvelope(item.envelope, start, peer.toString());
  if (blocks.length === 0) {
    throw new Error(`range #${start}+${len} empty`);
  }
  if (blocks.length > len) {
    throw new Error(`range #${start}+${len} long ${blocks.length}`);
  }
  if (blocks.length !== len) {
    log.debug(
      `range #${start}+${len} short ${blocks.length}; keeping the prefix`,
    );
  }
  for (const block of blocks) onBlock?.(block);
  return blocks;
};

const errorText = (err: unknown): string => {
  if (err instanceof Error) {
    return err.name === 'Error' ? err.message : `${err.name}: ${err.message}`;
  }
  return String(err);
};

const timedOut = (err: unknown): boolean => {
  const message = errorText(err);
  return (
    message.includes('timed out') ||
    message.includes('TimeoutError') ||
    message.includes('aborted due to timeout')
  );
};

const abortedError = (err: unknown): boolean => {
  if (timedOut(err)) return false;
  if (err instanceof Error && err.name === 'AbortError') return true;
  const message = errorText(err);
  return (
    message.includes('operation was aborted') &&
    !message.includes('aborted due to timeout')
  );
};

/** Disconnects and truncated CBOR frames: retry another peer, skip by-height. */
const transportFailed = (err: unknown): boolean => {
  if (timedOut(err) || abortedError(err)) return true;
  const message = errorText(err);
  return (
    message.includes('CBOR decode') ||
    message.includes('not enough data') ||
    message.includes('empty response') ||
    message.includes('connection closed') ||
    message.includes('stream closed') ||
    message.includes('TooManyOutboundProtocolStreams') ||
    message.includes('stream reset') ||
    message.includes('disconnected')
  );
};

/** Peer answered, but this request path will not recover on the same peer. */
const peerRefused = (err: unknown): boolean => {
  const message = errorText(err);
  return (
    message.includes(' Internal') ||
    message.includes(' Backpressure') ||
    message.includes(' NotFound') ||
    message.includes('InvalidPow')
  );
};

const mergeSignals = (
  a?: AbortSignal,
  b?: AbortSignal,
): AbortSignal | undefined => {
  if (!a) return b;
  if (!b) return a;
  return AbortSignal.any([a, b]);
};

const hedgedAway = (err: unknown): boolean =>
  errorText(err).includes('hedged') || err === HEDGE_ABORT;

const throwIfAborted = (signal?: AbortSignal): void => {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error
    ? signal.reason
    : new DOMException('This operation was aborted', 'AbortError');
};

const peerKey = (peer: PeerId): string => peer.toString();

/** Fetch one range from connected peers, trying the next peer on failure. */
export const peerRangeFetcher = (
  node: Swarm,
  peersFor: () => PeerId[] = () => connectedPeers(node),
  signal?: AbortSignal,
): SyncFetcher => {
  let cursor = 0;
  const inflight = new Map<string, number>();
  const coolUntil = new Map<string, number>();
  const successes = new Map<string, number>();
  let outbound = 0;
  let commitAt = 0n;
  const frontierWaiters: (() => void)[] = [];
  const outboundWaiters: (() => void)[] = [];

  const isFrontier = (start?: bigint): boolean =>
    start !== undefined && start < commitAt + BigInt(MAX_RANGE);

  const acquireOutbound = async (
    reqSignal?: AbortSignal,
    start?: bigint,
  ): Promise<void> => {
    throwIfAborted(reqSignal);
    const frontier = isFrontier(start);
    const cap = frontier
      ? MAX_OUTBOUND_FETCHES
      : MAX_OUTBOUND_FETCHES - FRONTIER_RESERVED_FETCHES;
    if (outbound < cap) {
      outbound += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const wake = (): void => {
        reqSignal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = (): void => {
        const queue = frontier ? frontierWaiters : outboundWaiters;
        const index = queue.indexOf(wake);
        if (index >= 0) queue.splice(index, 1);
        reject(
          reqSignal?.reason instanceof Error
            ? reqSignal.reason
            : new DOMException('This operation was aborted', 'AbortError'),
        );
      };
      (frontier ? frontierWaiters : outboundWaiters).push(wake);
      reqSignal?.addEventListener('abort', onAbort, {once: true});
    });
  };

  const releaseOutbound = (): void => {
    const next = frontierWaiters.shift() ?? outboundWaiters.shift();
    if (next) {
      next();
      return;
    }
    outbound = Math.max(0, outbound - 1);
  };

  const bump = (map: Map<string, number>, key: string, delta: number): void => {
    map.set(key, Math.max(0, (map.get(key) ?? 0) + delta));
  };

  const cooling = (key: string, now: number): boolean =>
    (coolUntil.get(key) ?? 0) > now;

  const coolPeer = (key: string, peerTag: string, reason: string): void => {
    const hadSuccess = (successes.get(key) ?? 0) > 0;
    const ms = hadSuccess ? PEER_BUSY_COOLDOWN_MS : PEER_TIMEOUT_COOLDOWN_MS;
    coolUntil.set(key, Date.now() + ms);
    log.debug(`peer ${peerTag} cooling down after ${reason}`);
  };

  const orderedPeers = (peers: readonly PeerId[]): PeerId[] => {
    const now = Date.now();
    const start = peers.length === 0 ? 0 : cursor % peers.length;
    cursor = peers.length === 0 ? 0 : (cursor + 1) % peers.length;
    const rotated = peers.map((_, i) => peers[(start + i) % peers.length]!);
    const live = rotated.filter(peer => !cooling(peerKey(peer), now));
    const pool = live.length > 0 ? live : rotated;
    return pool.sort((a, b) => {
      const rank = (peer: PeerId): number => {
        const key = peerKey(peer);
        const load = inflight.get(key) ?? 0;
        const ok = successes.get(key) ?? 0;
        const overCap = load >= PEER_INFLIGHT_CAP ? 1 : 0;
        return overCap * 10_000 + load * 100 - ok;
      };
      return rank(a) - rank(b);
    });
  };

  const peersForFetch = (start: bigint, peers: readonly PeerId[]): PeerId[] => {
    const ordered = orderedPeers(peers);
    if (!isFrontier(start)) {
      const open = ordered.filter(
        peer => (inflight.get(peerKey(peer)) ?? 0) < LOOKAHEAD_PEER_CAP,
      );
      return (open.length > 0 ? open : ordered).slice(0, MAX_PEER_ATTEMPTS);
    }
    const proven = ordered.filter(
      peer => (successes.get(peerKey(peer)) ?? 0) > 0,
    );
    return (proven.length > 0 ? proven : ordered).slice(0, MAX_PEER_ATTEMPTS);
  };

  const fetchAcrossPeers = async (
    start: bigint,
    len: number,
    reqSignal?: AbortSignal,
    onSent?: () => void,
    onBlock?: (block: FetchedBlock) => void,
  ): Promise<FetchedBlock[]> => {
    const peers = peersFor();
    if (peers.length === 0) throw new Error('no connected peers');
    await acquireOutbound(reqSignal, start);
    try {
      const candidates = peersForFetch(start, peers);
      const timeoutFor = (key: string): number => {
        const proven = (successes.get(key) ?? 0) > 0;
        if (len === 1) {
          return proven ? SINGLE_TIMEOUT_MS : UNPROVEN_SINGLE_TIMEOUT_MS;
        }
        if (proven) return RANGE_TIMEOUT_MS;
        return isFrontier(start)
          ? FRONTIER_UNPROVEN_TIMEOUT_MS
          : UNPROVEN_RANGE_TIMEOUT_MS;
      };

      const tryPeer = async (
        peer: PeerId,
        peerSignal?: AbortSignal,
      ): Promise<FetchedBlock[]> => {
        const key = peerKey(peer);
        const peerTag = shortId(key);
        const t0 = Date.now();
        bump(inflight, key, 1);
        try {
          const blocks = await fetchFromPeer(
            node,
            peer,
            start,
            len,
            peerSignal,
            timeoutFor(key),
            onSent,
            onBlock,
          );
          successes.set(key, (successes.get(key) ?? 0) + 1);
          coolUntil.delete(key);
          log.debug(
            `fetched #${start}+${len} from ${peerTag} ` +
              `(${blocks.length} block(s), ${Date.now() - t0}ms)`,
          );
          return blocks;
        } catch (err) {
          log.debug(
            `${len === 1 ? 'single' : 'range'} #${start}+${len} from ${peerTag} failed: ${String(err)}`,
          );
          if (hedgedAway(err)) {
            if ((successes.get(key) ?? 0) === 0) {
              coolPeer(key, peerTag, 'slow first response');
            }
            throw err;
          }
          if (reqSignal?.aborted) {
            throw err;
          }
          if (peerSignal?.aborted || abortedError(err)) {
            coolPeer(key, peerTag, 'transport failure');
            throw err;
          }
          if (transportFailed(err) || peerRefused(err)) {
            coolPeer(
              key,
              peerTag,
              transportFailed(err) ? 'transport failure' : 'refusal',
            );
          }
          throw err;
        } finally {
          bump(inflight, key, -1);
        }
      };

      let lastError: unknown;
      let remaining = candidates;
      if (isFrontier(start) && len > 1 && candidates.length > 1) {
        const racers = candidates.slice(0, FRONTIER_PEER_RACE);
        remaining = candidates.slice(FRONTIER_PEER_RACE);
        const raceAc = new AbortController();
        const raceSignal = mergeSignals(reqSignal, raceAc.signal);
        try {
          const blocks = await Promise.any(
            racers.map(peer => tryPeer(peer, raceSignal)),
          );
          raceAc.abort(HEDGE_ABORT);
          return blocks;
        } catch (err) {
          lastError =
            err instanceof AggregateError ? (err.errors[0] ?? err) : err;
          if (reqSignal?.aborted) throw lastError;
        }
      }

      for (const peer of remaining) {
        throwIfAborted(reqSignal);
        try {
          return await tryPeer(peer, reqSignal);
        } catch (err) {
          lastError = err;
          if (hedgedAway(err) || reqSignal?.aborted) {
            throw err;
          }
        }
      }
      throw lastError instanceof Error
        ? lastError
        : new Error('all peers failed');
    } finally {
      releaseOutbound();
    }
  };

  const fetchSingles = async (
    start: bigint,
    len: number,
    reqSignal?: AbortSignal,
    onBlock?: (block: FetchedBlock) => void,
  ): Promise<FetchedBlock[]> => {
    const out: FetchedBlock[] = new Array(len);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < len) {
        throwIfAborted(reqSignal);
        const i = next;
        next += 1;
        const blocks = await fetchAcrossPeers(
          start + BigInt(i),
          1,
          reqSignal,
          undefined,
          onBlock,
        );
        const block = blocks[0];
        if (!block) throw new Error(`missing #${start + BigInt(i)}`);
        out[i] = block;
      }
    };
    const n = Math.min(SINGLE_CONCURRENCY, len);
    await Promise.all(Array.from({length: n}, () => worker()));
    return out;
  };

  const fetch: SyncFetcher = async (start, len, onBlock) => {
    throwIfAborted(signal);
    if (len === 1) {
      return fetchSingles(start, len, signal, onBlock);
    }

    const rangeAc = new AbortController();
    const singleAc = new AbortController();
    const rangeSignal = mergeSignals(signal, rangeAc.signal);
    const singleSignal = mergeSignals(signal, singleAc.signal);

    let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
    let resolveHedge: ((value: 'hedge') => void) | undefined;
    const hedgeWait = new Promise<'hedge'>(resolve => {
      resolveHedge = resolve;
    });
    const coversFrontier = (): boolean =>
      start <= commitAt && commitAt < start + BigInt(len);
    let sentAt = 0;
    const armHedge = (): void => {
      if (sentAt === 0) sentAt = Date.now();
      if (hedgeTimer !== undefined) return;
      const check = (): void => {
        hedgeTimer = undefined;
        const elapsed = Date.now() - sentAt;
        if (coversFrontier() && elapsed >= FRONTIER_HEDGE_MS) {
          resolveHedge?.('hedge');
          return;
        }
        if (!coversFrontier() && elapsed >= RANGE_HEDGE_MS) {
          resolveHedge?.('hedge');
          return;
        }
        const wait = coversFrontier()
          ? Math.max(50, FRONTIER_HEDGE_MS - elapsed)
          : 1_000;
        hedgeTimer = setTimeout(check, wait);
      };
      check();
    };

    const rangeP = fetchAcrossPeers(start, len, rangeSignal, armHedge, onBlock);
    void rangeP.catch(() => undefined);

    try {
      const first = await Promise.race([
        rangeP.then(blocks => ({kind: 'range' as const, blocks})),
        hedgeWait.then(() => ({kind: 'hedge' as const})),
      ]);
      if (hedgeTimer) clearTimeout(hedgeTimer);
      if (first.kind === 'range') return first.blocks;

      // Hedge only the chunk that contains the commit frontier. Later ranges
      // can finish on their own timeout.
      if (!coversFrontier()) {
        const blocks = await rangeP;
        return blocks;
      }

      log.debug(`range #${start}+${len} slow; hedging with singles`);
      rangeAc.abort(HEDGE_ABORT);
      const singlesP = fetchSingles(start, len, singleSignal, onBlock);
      void singlesP.catch(() => undefined);
      const blocks = await Promise.any([rangeP, singlesP]);
      rangeAc.abort(HEDGE_ABORT);
      singleAc.abort(HEDGE_ABORT);
      return blocks;
    } catch (err) {
      if (hedgeTimer) clearTimeout(hedgeTimer);
      rangeAc.abort(HEDGE_ABORT);
      singleAc.abort(HEDGE_ABORT);
      if (signal?.aborted) throw err;
      log.debug(`range #${start}+${len} failed; falling back to singles`);
      return fetchSingles(start, len, signal, onBlock);
    }
  };

  fetch.preferredLen = () => MAX_RANGE;
  fetch.noteCommitAt = height => {
    commitAt = height;
  };
  return fetch;
};

const checkLinks = (
  store: BlockStore,
  chunk: SyncChunk,
  blocks: readonly FetchedBlock[],
): string | null => {
  if (blocks.length !== chunk.len) {
    return `height mismatch at #${chunk.start} (got ${blocks.length})`;
  }
  const ordered = [...blocks].sort((a, b) =>
    blockHeight(a) < blockHeight(b) ? -1 : 1,
  );
  for (let i = 0; i < ordered.length; i++) {
    const block = ordered[i]!;
    const page = block.page;
    const height = chunk.start + BigInt(i);
    if (!page || page.height !== height) {
      return `height mismatch at #${height}`;
    }
    const prev = i === 0 ? undefined : ordered[i - 1]?.page;
    if (prev && page.parent !== prev.blockId) {
      return `fork at #${height}: parent ${page.parent}`;
    }
  }
  const first = ordered[0]?.page;
  if (!first) return `height mismatch at #${chunk.start}`;
  if (chunk.start > 0n) {
    const below = store.getBlockByHeight(chunk.start - 1n);
    if (!below) {
      return `missing parent height #${chunk.start - 1n}`;
    }
    if (first.parent !== below.blockId) {
      return (
        `fork at #${chunk.start}: parent ${first.parent} != local ` +
        `#${chunk.start - 1n} ${below.blockId}`
      );
    }
  }
  return null;
};

const withPage = async (block: FetchedBlock): Promise<FetchedBlock> => {
  if (block.page) return block;
  const [processed] = await processFetchedBlocks([
    {height: blockHeight(block), body: block.body, txs: block.txs},
  ]);
  if (!processed) return block;
  return {...block, page: processed.page, decoded: processed.decoded};
};

/**
 * The next fetched block does not extend the local tip. Walk the competing
 * branch back to a common ancestor and, if that branch is heavier, replace
 * the local suffix.
 */
const adoptHeavierFork = async (
  store: BlockStore,
  fetchRange: SyncFetcher,
  first: FetchedBlock,
): Promise<boolean> => {
  const head = await withPage(first);
  const page = head.page;
  const tip = store.getTip();
  if (!page || !tip || page.height === 0n) return false;
  if (page.accumulatedWork <= tip.accumulatedWork) return false;

  let want = page.parent;
  let height = page.height - 1n;
  const branch: FetchedBlock[] = [];
  while (height >= 0n) {
    const local = store.getBlockByHeight(height);
    if (local?.blockId === want) {
      store.truncateAfter(height);
      if (branch.length > 0) {
        const committed = await commitChunk(
          store,
          {start: height + 1n, len: branch.length},
          branch,
        );
        if (committed.error) return false;
      }
      log.debug(
        `reorg onto #${page.height} ${shortId(page.blockId)} ` +
          `after #${height}`,
      );
      return true;
    }
    const fetched = await fetchRange(height, 1);
    const block = fetched[0] ? await withPage(fetched[0]) : undefined;
    if (
      !block?.page ||
      block.page.height !== height ||
      block.page.blockId !== want
    ) {
      return false;
    }
    branch.unshift(block);
    want = block.page.parent;
    height -= 1n;
  }
  return false;
};

const commitChunk = async (
  store: BlockStore,
  chunk: SyncChunk,
  blocks: readonly FetchedBlock[],
  onBlock?: (page: Page) => void,
): Promise<{stored: number; error: string | null}> => {
  const reason = checkLinks(store, chunk, blocks);
  if (reason) return {stored: 0, error: reason};
  const ordered = [...blocks].sort((a, b) =>
    blockHeight(a) < blockHeight(b) ? -1 : 1,
  );
  if (ordered.some(block => !block.page)) {
    return {stored: 0, error: `unparsed block at #${chunk.start}`};
  }
  for (const block of ordered) {
    const page = block.page!;
    const parentHeader =
      page.height === 0n ? undefined : store.getBlockByHeight(page.height - 1n);
    const verified = verifyIncomingBlock(
      block.body,
      page,
      parentHeader,
      store,
      block.txs,
      block.decoded,
    );
    if (!verified.ok) {
      return {
        stored: 0,
        error: `verify failed at #${page.height}: ${verified.reason ?? 'rejected'}`,
      };
    }
  }
  try {
    const stored = store.putBlockRange(
      ordered.map(block => ({page: block.page!, body: block.body})),
    );
    for (const block of ordered) {
      const page = block.page!;
      if (!store.getCanonicalId(page.height)) {
        store.setCanonical(page.height, page.blockId);
      }
      if (block.txs.length > 0) store.putTxs(block.txs);
      indexPageTransactions(store, page, block.decoded);
      onBlock?.(page);
      await yieldLoop();
    }
    const last = ordered[ordered.length - 1]!.page!;
    store.setTip({
      blockId: last.blockId,
      height: last.height,
      accumulatedWork: last.accumulatedWork,
    });
    return {stored, error: null};
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {stored: 0, error: `commit failed: ${message}`};
  }
};

const wait = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise(resolve => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      {once: true},
    );
  });

const runPipeline = async (
  store: BlockStore,
  fetchRange: SyncFetcher,
  options: SyncOptions,
  plan: SyncPlan,
): Promise<SyncResult> => {
  const rangeLen = Math.min(
    MAX_RANGE,
    Math.max(MIN_RANGE, options.rangeLen ?? MAX_RANGE),
  );
  const concurrency = Math.max(1, options.concurrency ?? 8);
  let pending = chunksOf(plan, rangeLen);
  if (options.maxBlocks !== undefined) {
    let budget = options.maxBlocks;
    const limited: SyncChunk[] = [];
    for (const chunk of pending) {
      if (budget <= 0) break;
      const len = Math.min(chunk.len, budget);
      limited.push({start: chunk.start, len});
      budget -= len;
    }
    pending = limited;
  }

  const have = new Map<string, FetchedBlock>();
  const raw = new Map<string, FetchedBlock>();
  const decoding = new Set<string>();
  const inflight = new Map<string, Promise<void>>();
  const flying = new Set<string>();
  const retries = new Map<string, number>();
  let processing = 0;
  let stored = 0;
  let stopped = 'caught up';
  let commitAt = pending[0]?.start ?? 0n;
  let commitError: string | null = null;
  let lastWaitLog = 0;
  let draining: Promise<void> = Promise.resolve();
  let wake: (() => void) | undefined;
  let pulsed = Promise.resolve();

  const armPulse = (): void => {
    pulsed = new Promise(resolve => {
      wake = resolve;
    });
  };
  armPulse();

  const noteBlock = (block: FetchedBlock): void => {
    const key = blockHeight(block).toString();
    if (block.page) {
      have.set(key, block);
      noteFetchedPeerBlock(block, block.page);
    } else {
      raw.set(key, block);
    }
    wake?.();
  };

  const buffered = (): number => have.size + raw.size + decoding.size;

  const coversCommit = (chunk: SyncChunk): boolean =>
    chunk.start <= commitAt && commitAt < chunk.start + BigInt(chunk.len);

  const frontierKnown = (): boolean => {
    const key = commitAt.toString();
    if (have.has(key) || raw.has(key) || decoding.has(key)) return true;
    for (const chunkKey of flying) {
      const [startText, lenText] = chunkKey.split(':');
      const start = BigInt(startText ?? '0');
      const len = Number(lenText ?? '0');
      if (start <= commitAt && commitAt < start + BigInt(len)) return true;
    }
    return pending.some(coversCommit);
  };

  const lowestKey = (map: Map<string, FetchedBlock> | Set<string>): string => {
    let lowest: string | undefined;
    const keys = map instanceof Map ? map.keys() : map.values();
    for (const key of keys) {
      if (lowest === undefined || BigInt(key) < BigInt(lowest)) lowest = key;
    }
    return lowest ?? '-';
  };

  const pumpProcess = (): void => {
    while (processing < 4 && raw.size > 0) {
      const batch = [...raw.values()]
        .sort((a, b) => (blockHeight(a) < blockHeight(b) ? -1 : 1))
        .slice(0, DECODE_BATCH);
      for (const block of batch) {
        const key = blockHeight(block).toString();
        raw.delete(key);
        decoding.add(key);
      }
      processing += 1;
      const started = Date.now();
      void processFetchedBlocks(
        batch.map(block => ({
          height: blockHeight(block),
          body: block.body,
          txs: block.txs,
        })),
      )
        .then(processed => {
          const elapsed = Date.now() - started;
          if (elapsed >= 1_000) {
            log.debug(
              `decoded #${blockHeight(batch[0]!)}+${batch.length} in ${elapsed}ms`,
            );
          }
          for (const [i, block] of batch.entries()) {
            const ready = processed[i]!;
            noteFetchedPeerBlock(block, ready.page);
            have.set(blockHeight(block).toString(), {
              height: blockHeight(block),
              page: ready.page,
              body: block.body,
              txs: block.txs,
              decoded: ready.decoded,
              peerId: block.peerId,
            });
          }
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          commitError = `process failed: ${message}`;
          stopped = commitError;
        })
        .finally(() => {
          for (const block of batch)
            decoding.delete(blockHeight(block).toString());
          processing -= 1;
          wake?.();
        });
    }
  };

  const drainCommits = (): Promise<void> => {
    draining = draining.then(async () => {
      while (have.has(commitAt.toString()) && !commitError) {
        const blocks: FetchedBlock[] = [];
        let height = commitAt;
        while (blocks.length < MAX_RANGE && have.has(height.toString())) {
          blocks.push(have.get(height.toString())!);
          height += 1n;
        }
        const chunk = {start: commitAt, len: blocks.length};
        let result = await commitChunk(store, chunk, blocks, options.onBlock);
        if (result.error?.includes('!= local') && blocks[0]) {
          const adopted = await adoptHeavierFork(store, fetchRange, blocks[0]);
          if (adopted) {
            result = await commitChunk(store, chunk, blocks, options.onBlock);
          }
        }
        if (result.error) {
          log.debug(`sync commit #${commitAt} failed: ${result.error}`);
          options.onError?.();
          commitError = result.error;
          stopped = result.error;
          return;
        }
        for (const block of blocks) {
          have.delete(
            (block.height ?? block.page?.height ?? commitAt).toString(),
          );
        }
        for (const key of [...have.keys()]) {
          if (BigInt(key) < height) have.delete(key);
        }
        stored += result.stored;
        commitAt = height;
        fetchRange.noteCommitAt?.(commitAt);
        log.debug(
          `sync committed #${chunk.start}+${chunk.len} ` +
            `(${result.stored} new, ${stored} this pass)`,
        );
      }
    });
    return draining;
  };

  const keyOf = (chunk: SyncChunk): string => `${chunk.start}:${chunk.len}`;

  const launch = (chunk: SyncChunk): void => {
    const key = keyOf(chunk);
    flying.add(key);
    fetchRange.noteCommitAt?.(commitAt);
    const task = fetchRange(chunk.start, chunk.len, noteBlock)
      .then(blocks => {
        for (const block of blocks) noteBlock(block);
        if (blocks.length > 0 && blocks.length < chunk.len) {
          pending.unshift({
            start: chunk.start + BigInt(blocks.length),
            len: chunk.len - blocks.length,
          });
        }
        pumpProcess();
      })
      .catch((err: unknown) => {
        if (aborted(options.signal)) return;
        const tries = (retries.get(key) ?? 0) + 1;
        retries.set(key, tries);
        const message = err instanceof Error ? err.message : String(err);
        if (tries < MAX_FETCH_RETRIES && !aborted(options.signal)) {
          log.debug(
            `retrying #${chunk.start}+${chunk.len} after ${message} (${tries})`,
          );
          pending.unshift(chunk);
          return;
        }
        stopped = `fetch failed at #${chunk.start}: ${message}`;
        options.onError?.();
      })
      .finally(() => {
        flying.delete(key);
        inflight.delete(key);
        wake?.();
      });
    inflight.set(key, task);
  };

  fetchRange.noteCommitAt?.(commitAt);

  while (
    (pending.length > 0 ||
      inflight.size > 0 ||
      have.size > 0 ||
      raw.size > 0 ||
      processing > 0) &&
    !aborted(options.signal) &&
    !commitError
  ) {
    if (!frontierKnown() && plan.range && commitAt <= plan.range.end) {
      pending.unshift({
        start: commitAt,
        len: Math.min(rangeLen, Number(plan.range.end - commitAt + 1n)),
      });
    }
    const horizon = commitAt + BigInt(BUFFER_BLOCKS);
    while (pending.length > 0 && inflight.size < concurrency) {
      const upcoming = pending[0];
      if (!upcoming || upcoming.start >= horizon) break;
      if (!coversCommit(upcoming) && buffered() >= BUFFER_BLOCKS) break;
      const next = pending.shift();
      if (!next) break;
      const want = Math.min(
        next.len,
        Math.max(MIN_RANGE, fetchRange.preferredLen?.() ?? next.len),
      );
      if (want < next.len) {
        pending.unshift({
          start: next.start + BigInt(want),
          len: next.len - want,
        });
      }
      launch({start: next.start, len: want});
    }

    pumpProcess();
    await drainCommits();
    if (commitError) return {stored, stopped: commitError};
    if (!have.has(commitAt.toString()) && Date.now() - lastWaitLog >= 10_000) {
      lastWaitLog = Date.now();
      log.debug(
        `sync waiting #${commitAt} raw=${raw.size}/${lowestKey(raw)} ` +
          `decoding=${decoding.size}/${lowestKey(decoding)} ` +
          `ready=${have.size}/${lowestKey(have)} inflight=${inflight.size}`,
      );
    }

    if (plan.range && commitAt > plan.range.end) break;
    if (
      inflight.size === 0 &&
      processing === 0 &&
      raw.size === 0 &&
      !have.has(commitAt.toString())
    ) {
      const nextStart = pending[0]?.start;
      if (nextStart === undefined || nextStart > commitAt) {
        if (stopped.startsWith('fetch failed')) return {stored, stopped};
        return {
          stored,
          stopped: `missing #${commitAt} after fetch`,
        };
      }
    }
    if (
      inflight.size === 0 &&
      pending.length === 0 &&
      have.size === 0 &&
      raw.size === 0 &&
      processing === 0
    ) {
      break;
    }
    await Promise.race([
      ...inflight.values(),
      pulsed,
      wait(IDLE_WAIT_MS, options.signal),
    ]);
    armPulse();
  }

  if (aborted(options.signal)) {
    await Promise.allSettled([...inflight.values()]);
    return {stored, stopped: 'aborted'};
  }
  if (commitError) return {stored, stopped: commitError};
  return {stored, stopped};
};

/**
 * Fetch the next forward window once. Tests inject `fetchRange`. Production
 * uses {@link peerRangeFetcher}.
 */
export const syncOnce = async (
  store: BlockStore,
  fetchRange: SyncFetcher,
  options: SyncOptions = {},
): Promise<SyncResult> => {
  ensurePrefix(store);
  const plan = planSync(store, targetOf(store, options));
  options.onPlan?.(plan);
  log.debug(
    `sync plan tip=${plan.tipHeight ?? 'none'} missing=${plan.missing} ` +
      `next=${plan.nextHeight ?? 'none'}`,
  );
  if (plan.tipHeight === null) return {stored: 0, stopped: 'no tip'};
  if (plan.range === null) return {stored: 0, stopped: 'caught up'};
  const result = await runPipeline(store, fetchRange, options, plan);
  log.debug(`sync pass stored=${result.stored} stopped=${result.stopped}`);
  const tip = store.getTip();
  if (tip && planSync(store, targetOf(store, options)).nextHeight === null) {
    indexChainState(store, tip.height);
  }
  options.onPlan?.(planSync(store, targetOf(store, options)));
  return result;
};

/** Keep fetching forward until aborted. Replans after each pass and when idle. */
export const sync = async (
  store: BlockStore,
  fetchRange: SyncFetcher,
  options: SyncOptions = {},
): Promise<void> => {
  let lastProbe = 0;
  const probeEvery = options.tipProbeMs ?? TIP_PROBE_MS;
  while (!aborted(options.signal)) {
    ensurePrefix(store);
    const plan = planSync(store, targetOf(store, options));
    options.onPlan?.(plan);
    if (plan.tipHeight !== null && plan.range !== null) {
      try {
        const result = await syncOnce(store, fetchRange, {
          ...options,
          idle: false,
        });
        if (
          result.stopped.startsWith('fetch failed') ||
          result.stopped.startsWith('commit failed') ||
          result.stopped.startsWith('fork at')
        ) {
          await wait(1000, options.signal);
        }
      } catch (err) {
        if (aborted(options.signal)) return;
        const message = err instanceof Error ? err.message : String(err);
        log.debug(`sync pass failed: ${message}`);
        options.onError?.();
        await wait(1000, options.signal);
      }
      continue;
    }
    if (options.idle === false) return;
    if (Date.now() - lastProbe >= probeEvery) {
      lastProbe = Date.now();
      if (await probeNextTip(store, fetchRange, options)) continue;
    }
    await wait(IDLE_WAIT_MS, options.signal);
  }
};

export const syncFromPeers = async (
  node: Swarm,
  store: BlockStore,
  options: SyncOptions = {},
): Promise<void> => {
  const fetchRange = peerRangeFetcher(
    node,
    () => connectedPeers(node),
    options.signal,
  );
  const fetching: SyncFetcher = async (start, len, onBlock) => {
    let waited = false;
    while (!aborted(options.signal) && connectedPeers(node).length === 0) {
      if (!waited) {
        log.debug('sync waiting for a connected peer');
        waited = true;
      }
      await wait(500, options.signal);
    }
    if (aborted(options.signal)) {
      throw options.signal?.reason instanceof Error
        ? options.signal.reason
        : new DOMException('This operation was aborted', 'AbortError');
    }
    return fetchRange(start, len, onBlock);
  };
  fetching.preferredLen = fetchRange.preferredLen;
  fetching.noteCommitAt = fetchRange.noteCommitAt;
  await sync(store, fetching, options);
};
