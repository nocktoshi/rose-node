/**
 * Sync — inspect persisted state, fetch missing ranges with their
 * transactions, and commit blocks, txs, and notes together.
 *
 * Requests use gen2 `block-with-txs` so each height is fetched once. The
 * worker keeps several peers busy and starts the next range as soon as one
 * returns.
 */

import type {PeerId} from '@libp2p/interface';
import {indexChainState} from '../consensus/chain-state.js';
import {indexPageTransactions} from '../consensus/tx/decode.js';
import {
  blockRangeWithTxsMessage,
  blockWithTxsByHeightMessage,
  sendBatchItems,
  type Swarm,
} from '../network/index.js';
import {blockPropagationMs, notePeerBlock} from '../network/peer-stats.js';
import type {ResponseEnvelope} from '../network/messages.js';
import {parseHeardBlock, type Page} from '../primitives/index.js';
import type {BlockStore} from '../storage/index.js';
import {log, shortId} from '../log.js';
import {planSync, type SyncPlan} from './plan.js';

export {planSync} from './plan.js';
export type {SyncPlan, SyncRange} from './plan.js';

const MAX_RANGE = 32;
const MIN_RANGE = 1;
const RANGE_TIMEOUT_MS = 30_000;
const SINGLE_TIMEOUT_MS = 12_000;
const RANGE_HEDGE_MS = 8_000;
const UNPROVEN_RANGE_TIMEOUT_MS = 10_000;
const UNPROVEN_SINGLE_TIMEOUT_MS = 5_000;
const SINGLE_CONCURRENCY = 2;
const IDLE_WAIT_MS = 250;
const PEER_INFLIGHT_CAP = 2;
const MAX_PEER_ATTEMPTS = 3;
const MAX_OUTBOUND_FETCHES = 2;
const PEER_TIMEOUT_COOLDOWN_MS = 60_000;
const PEER_BUSY_COOLDOWN_MS = 15_000;
const HEDGE_ABORT = new Error('hedged');

export interface FetchedTx {
  readonly txId: string;
  readonly body: Uint8Array;
}

export interface FetchedBlock {
  readonly page: Page;
  readonly body: Uint8Array;
  readonly txs: readonly FetchedTx[];
}

export interface SyncChunk {
  readonly start: bigint;
  readonly len: number;
}

export type SyncFetcher = ((
  start: bigint,
  len: number,
) => Promise<readonly FetchedBlock[]>) & {
  preferredLen?: () => number;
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
}

export interface SyncResult {
  readonly stored: number;
  readonly stopped: string;
}

interface ChunkResult {
  readonly chunk: SyncChunk;
  readonly blocks: readonly FetchedBlock[];
}

const aborted = (signal?: AbortSignal): boolean => signal?.aborted === true;

const connectedPeers = (node: Swarm): PeerId[] => [
  ...new Map(
    node.getConnections().map(c => [c.remotePeer.toString(), c.remotePeer]),
  ).values(),
];

const chunksOf = (plan: SyncPlan, rangeLen: number): SyncChunk[] => {
  const chunks: SyncChunk[] = [];
  for (const range of plan.ranges) {
    let start = range.start;
    while (start <= range.end) {
      const remain = Number(range.end - start + 1n);
      const len = Math.min(rangeLen, remain);
      chunks.push({start, len});
      start += BigInt(len);
    }
  }
  return chunks;
};

const yieldLoop = (): Promise<void> =>
  new Promise(resolve => {
    setImmediate(resolve);
  });

const heardBlock = (
  message: Uint8Array,
  txs: readonly FetchedTx[],
): FetchedBlock => ({
  page: parseHeardBlock(message),
  body: message,
  txs,
});

const blocksFromEnvelope = async (
  envelope: ResponseEnvelope | undefined,
): Promise<FetchedBlock[]> => {
  if (!envelope) return [];
  if (envelope.kind === 'HeardBlockRangeWithTxs' && envelope.rangeBlocks) {
    const blocks: FetchedBlock[] = [];
    for (const block of envelope.rangeBlocks) {
      blocks.push(
        heardBlock(
          block.blockMessage,
          block.txEnvelopes.map(tx => ({txId: tx.txId, body: tx.message})),
        ),
      );
      await yieldLoop();
    }
    return blocks;
  }
  if (envelope.kind === 'HeardBlockWithTxs' || envelope.kind === 'HeardBlock') {
    return [
      heardBlock(
        envelope.message,
        (envelope.txEnvelopes ?? []).map(tx => ({
          txId: tx.txId,
          body: tx.message,
        })),
      ),
    ];
  }
  return [];
};

const fetchFromPeer = async (
  node: Swarm,
  peer: PeerId,
  start: bigint,
  len: number,
  signal?: AbortSignal,
  timeoutMs = len === 1 ? SINGLE_TIMEOUT_MS : RANGE_TIMEOUT_MS,
  onSent?: () => void,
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
  const blocks = await blocksFromEnvelope(item.envelope);
  if (blocks.length === 0) {
    throw new Error(`range #${start}+${len} empty`);
  }
  if (blocks.length !== len) {
    throw new Error(`range #${start}+${len} short ${blocks.length}`);
  }
  for (const block of blocks) {
    notePeerBlock(peer.toString(), blockPropagationMs(block.page.timestamp));
  }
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
  if (err instanceof Error && err.name === 'AbortError') return true;
  return errorText(err).includes('operation was aborted');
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
    message.includes('stream closed')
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
  let rangeFails = 0;
  let rangeOks = 0;
  const inflight = new Map<string, number>();
  const coolUntil = new Map<string, number>();
  const successes = new Map<string, number>();
  let outbound = 0;
  const outboundWaiters: (() => void)[] = [];

  const acquireOutbound = async (reqSignal?: AbortSignal): Promise<void> => {
    throwIfAborted(reqSignal);
    if (outbound < MAX_OUTBOUND_FETCHES) {
      outbound += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const wake = (): void => {
        reqSignal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = (): void => {
        const index = outboundWaiters.indexOf(wake);
        if (index >= 0) outboundWaiters.splice(index, 1);
        reject(
          reqSignal?.reason instanceof Error
            ? reqSignal.reason
            : new DOMException('This operation was aborted', 'AbortError'),
        );
      };
      outboundWaiters.push(wake);
      reqSignal?.addEventListener('abort', onAbort, {once: true});
    });
  };

  const releaseOutbound = (): void => {
    const next = outboundWaiters.shift();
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

  const preferSingles = (): boolean => rangeFails >= 4 && rangeFails > rangeOks;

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

  const fetchAcrossPeers = async (
    start: bigint,
    len: number,
    reqSignal?: AbortSignal,
    onSent?: () => void,
  ): Promise<FetchedBlock[]> => {
    const peers = peersFor();
    if (peers.length === 0) throw new Error('no connected peers');
    await acquireOutbound(reqSignal);
    try {
      let lastError: unknown;
      for (const peer of orderedPeers(peers).slice(0, MAX_PEER_ATTEMPTS)) {
        throwIfAborted(reqSignal);
        const key = peerKey(peer);
        const peerTag = shortId(key);
        const t0 = Date.now();
        bump(inflight, key, 1);
        try {
          const proven = (successes.get(key) ?? 0) > 0;
          const timeoutMs =
            len === 1
              ? proven
                ? SINGLE_TIMEOUT_MS
                : UNPROVEN_SINGLE_TIMEOUT_MS
              : proven
                ? RANGE_TIMEOUT_MS
                : UNPROVEN_RANGE_TIMEOUT_MS;
          const blocks = await fetchFromPeer(
            node,
            peer,
            start,
            len,
            reqSignal,
            timeoutMs,
            onSent,
          );
          successes.set(key, (successes.get(key) ?? 0) + 1);
          coolUntil.delete(key);
          log.debug(
            `fetched #${start}+${len} from ${peerTag} ` +
              `(${blocks.length} block(s), ${Date.now() - t0}ms)`,
          );
          return blocks;
        } catch (err) {
          lastError = err;
          log.debug(
            `${len === 1 ? 'single' : 'range'} #${start}+${len} from ${peerTag} failed: ${String(err)}`,
          );
          if (hedgedAway(err)) {
            if ((successes.get(key) ?? 0) === 0) {
              coolPeer(key, peerTag, 'slow first response');
            }
            throw err;
          }
          if (reqSignal?.aborted || abortedError(err)) {
            throw err;
          }
          if (transportFailed(err) || peerRefused(err)) {
            coolPeer(
              key,
              peerTag,
              transportFailed(err) ? 'transport failure' : 'refusal',
            );
          }
        } finally {
          bump(inflight, key, -1);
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
  ): Promise<FetchedBlock[]> => {
    const out: FetchedBlock[] = new Array(len);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < len) {
        throwIfAborted(reqSignal);
        const i = next;
        next += 1;
        const blocks = await fetchAcrossPeers(start + BigInt(i), 1, reqSignal);
        const block = blocks[0];
        if (!block) throw new Error(`missing #${start + BigInt(i)}`);
        out[i] = block;
      }
    };
    const n = Math.min(SINGLE_CONCURRENCY, len);
    await Promise.all(Array.from({length: n}, () => worker()));
    return out;
  };

  const fetch: SyncFetcher = async (start, len) => {
    throwIfAborted(signal);
    if (len === 1 || preferSingles()) {
      if (preferSingles() && len > 1) {
        log.debug(`using singles for #${start}+${len}`);
      }
      return fetchSingles(start, len, signal);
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
    const armHedge = (): void => {
      if (hedgeTimer !== undefined) return;
      hedgeTimer = setTimeout(() => resolveHedge?.('hedge'), RANGE_HEDGE_MS);
    };

    const rangeP = fetchAcrossPeers(start, len, rangeSignal, armHedge).then(
      blocks => {
        rangeOks += 1;
        rangeFails = Math.max(0, rangeFails - 1);
        return blocks;
      },
      err => {
        if (
          !hedgedAway(err) &&
          !signal?.aborted &&
          !errorText(err).includes('NotFound')
        ) {
          rangeFails += 1;
        }
        throw err;
      },
    );
    void rangeP.catch(() => undefined);

    try {
      const first = await Promise.race([
        rangeP.then(blocks => ({kind: 'range' as const, blocks})),
        hedgeWait.then(() => ({kind: 'hedge' as const})),
      ]);
      if (hedgeTimer) clearTimeout(hedgeTimer);
      if (first.kind === 'range') return first.blocks;

      log.debug(`range #${start}+${len} slow; hedging with singles`);
      const singlesP = fetchSingles(start, len, singleSignal);
      void singlesP.catch(() => undefined);
      const blocks = await Promise.any([rangeP, singlesP]);
      rangeAc.abort(HEDGE_ABORT);
      singleAc.abort(HEDGE_ABORT);
      return blocks;
    } catch (err) {
      if (hedgeTimer) clearTimeout(hedgeTimer);
      rangeAc.abort(HEDGE_ABORT);
      singleAc.abort(HEDGE_ABORT);
      if (signal?.aborted || abortedError(err)) throw err;
      log.debug(`range #${start}+${len} failed; falling back to singles`);
      return fetchSingles(start, len, signal);
    }
  };

  fetch.preferredLen = () => (preferSingles() ? 1 : MAX_RANGE);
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
    a.page.height < b.page.height ? -1 : 1,
  );
  for (let i = 0; i < ordered.length; i++) {
    const block = ordered[i]!;
    const height = chunk.start + BigInt(i);
    if (block.page.height !== height) {
      return `height mismatch at #${height}`;
    }
    const prev = i === 0 ? undefined : ordered[i - 1];
    if (prev && block.page.parent !== prev.page.blockId) {
      return `fork at #${height}: parent ${block.page.parent}`;
    }
  }
  const first = ordered[0]!;
  const last = ordered[ordered.length - 1]!;
  if (chunk.start > 0n) {
    const below = store.getBlockByHeight(chunk.start - 1n);
    if (below && first.page.parent !== below.blockId) {
      return `fork at #${chunk.start}: got ${first.page.blockId}, expected parent ${below.blockId}`;
    }
  }
  const above = store.getBlockByHeight(chunk.start + BigInt(chunk.len));
  if (above && above.parent !== last.page.blockId) {
    return `fork at #${last.page.height}: got ${last.page.blockId}, expected ${above.parent}`;
  }
  return null;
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
    a.page.height < b.page.height ? -1 : 1,
  );
  const stored = store.putBlockRange(
    ordered.map(block => ({page: block.page, body: block.body})),
  );
  for (const block of ordered) {
    if (!store.getCanonicalId(block.page.height)) {
      store.setCanonical(block.page.height, block.page.blockId);
    }
    if (block.txs.length > 0) store.putTxs(block.txs);
    indexPageTransactions(store, block.page);
    onBlock?.(block.page);
    await new Promise<void>(resolve => {
      setImmediate(resolve);
    });
  }
  return {stored, error: null};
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
  const concurrency = Math.max(1, options.concurrency ?? 4);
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

  const ready = new Map<string, ChunkResult>();
  const inflight = new Map<string, Promise<void>>();
  const flying = new Set<string>();
  let stored = 0;
  let stopped = 'caught up';

  const keyOf = (chunk: SyncChunk): string => `${chunk.start}:${chunk.len}`;

  const lowestOutstanding = (): bigint | null => {
    let lowest: bigint | null = pending[0]?.start ?? null;
    for (const key of flying) {
      const start = BigInt(key.split(':')[0] ?? '0');
      if (lowest === null || start < lowest) lowest = start;
    }
    for (const item of ready.values()) {
      if (lowest === null || item.chunk.start < lowest)
        lowest = item.chunk.start;
    }
    return lowest;
  };

  const launch = (chunk: SyncChunk): void => {
    const key = keyOf(chunk);
    flying.add(key);
    const task = fetchRange(chunk.start, chunk.len)
      .then(blocks => {
        ready.set(key, {chunk, blocks});
      })
      .catch((err: unknown) => {
        if (aborted(options.signal) || abortedError(err)) return;
        const message = err instanceof Error ? err.message : String(err);
        stopped = `fetch failed at #${chunk.start}: ${message}`;
        options.onError?.();
      })
      .finally(() => {
        flying.delete(key);
        inflight.delete(key);
      });
    inflight.set(key, task);
  };

  while (
    (pending.length > 0 || inflight.size > 0 || ready.size > 0) &&
    !aborted(options.signal)
  ) {
    while (pending.length > 0 && inflight.size < concurrency) {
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

    const lowestReady = [...ready.values()].sort((a, b) =>
      a.chunk.start < b.chunk.start ? -1 : 1,
    )[0];
    const outstanding = lowestOutstanding();
    if (
      lowestReady &&
      outstanding !== null &&
      lowestReady.chunk.start === outstanding
    ) {
      ready.delete(keyOf(lowestReady.chunk));
      const result = await commitChunk(
        store,
        lowestReady.chunk,
        lowestReady.blocks,
        options.onBlock,
      );
      if (result.error) {
        log.debug(
          `sync commit #${lowestReady.chunk.start} failed: ${result.error}`,
        );
        options.onError?.();
        return {stored, stopped: result.error};
      }
      stored += result.stored;
      log.debug(
        `sync committed #${lowestReady.chunk.start}+${lowestReady.chunk.len} ` +
          `(${result.stored} new, ${stored} this pass)`,
      );
      continue;
    }

    if (stopped.startsWith('fetch failed') && inflight.size === 0) {
      return {stored, stopped};
    }
    if (inflight.size === 0 && ready.size === 0) break;
    await Promise.race([
      ...inflight.values(),
      wait(IDLE_WAIT_MS, options.signal),
    ]);
  }

  if (aborted(options.signal)) {
    await Promise.allSettled([...inflight.values()]);
    return {stored, stopped: 'aborted'};
  }
  return {stored, stopped};
};

/**
 * Fill every planned gap once. Tests inject `fetchRange`. Production uses
 * {@link peerRangeFetcher}.
 */
export const syncOnce = async (
  store: BlockStore,
  fetchRange: SyncFetcher,
  options: SyncOptions = {},
): Promise<SyncResult> => {
  const plan = planSync(store);
  options.onPlan?.(plan);
  log.debug(
    `sync plan tip=${plan.tipHeight ?? 'none'} missing=${plan.missing} ` +
      `gaps=${plan.gaps} first=${plan.firstMissing ?? 'none'}`,
  );
  if (plan.tipHeight === null) return {stored: 0, stopped: 'no tip'};
  if (plan.ranges.length === 0) return {stored: 0, stopped: 'caught up'};
  const result = await runPipeline(store, fetchRange, options, plan);
  log.debug(`sync pass stored=${result.stored} stopped=${result.stopped}`);
  const tip = store.getTip();
  if (tip && planSync(store).firstMissing === null) {
    indexChainState(store, tip.height);
  }
  options.onPlan?.(planSync(store));
  return result;
};

/** Keep filling gaps until aborted. Replans after each pass and when idle. */
export const sync = async (
  store: BlockStore,
  fetchRange: SyncFetcher,
  options: SyncOptions = {},
): Promise<void> => {
  while (!aborted(options.signal)) {
    const plan = planSync(store);
    options.onPlan?.(plan);
    if (plan.tipHeight !== null && plan.ranges.length > 0) {
      const result = await syncOnce(store, fetchRange, {
        ...options,
        idle: false,
      });
      if (result.stopped.startsWith('fetch failed')) {
        await wait(1000, options.signal);
      }
      continue;
    }
    if (options.idle === false) return;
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
  await sync(
    store,
    async (start, len) => {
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
      return fetchRange(start, len);
    },
    options,
  );
};
