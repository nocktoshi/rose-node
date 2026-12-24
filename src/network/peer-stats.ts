/**
 * Per-peer request-response counters for GetPeerStats. Recorded on the live
 * req-res path; the metrics RPC only reads the in-memory snapshot. Dirty
 * rows flush to LMDB on a timer so the node’s block writes keep priority.
 */

import {log} from '../log.js';
import type {StoredPeerStat, StoredPeerTraffic} from '../storage/index.js';
import {PROTOCOL} from './protocol.js';

export type PeerGeneration = 0 | 1 | 2;

export interface PeerTraffic {
  generation: PeerGeneration;
  requests: number;
  bytesSent: number;
  bytesReceived: number;
  rttSumMs: number;
  rttCount: number;
  batchSum: number;
  batchCount: number;
  failures: number;
  timeouts: number;
  blocks: number;
  propagationSumMs: number;
  propagationCount: number;
}

export interface PeerTrafficSnapshot {
  generation: PeerGeneration;
  requests: number;
  bytesSent: number;
  bytesReceived: number;
  averageRoundTripMs: number;
  averageBatchSize: number;
  failures: number;
  timeouts: number;
  blocks: number;
  averageBlockPropagationMs: number;
}

export interface PeerStatsStore {
  loadPeerStats(): readonly StoredPeerStat[];
  savePeerStats(entries: readonly StoredPeerStat[]): Promise<void>;
}

export interface PeerStatsPersistHandle {
  stop(): Promise<void>;
}

/** Coalesced LMDB flush; long enough that sync/index writes stay first. */
export const PEER_STATS_FLUSH_MS = 30_000;

const peers = new Map<string, PeerTraffic>();
const dirty = new Set<string>();

let persistStore: PeerStatsStore | undefined;
let flushTimer: ReturnType<typeof setInterval> | undefined;
let flushing: Promise<void> | undefined;

const empty = (): PeerTraffic => ({
  generation: 0,
  requests: 0,
  bytesSent: 0,
  bytesReceived: 0,
  rttSumMs: 0,
  rttCount: 0,
  batchSum: 0,
  batchCount: 0,
  failures: 0,
  timeouts: 0,
  blocks: 0,
  propagationSumMs: 0,
  propagationCount: 0,
});

const clone = (stats: PeerTraffic): PeerTraffic => ({...stats});

const markDirty = (peerId: string): void => {
  if (persistStore) dirty.add(peerId);
};

const entry = (peerId: string): PeerTraffic => {
  const current = peers.get(peerId);
  if (current) return current;
  const created = empty();
  peers.set(peerId, created);
  return created;
};

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const decode = (stored: StoredPeerTraffic): PeerTraffic | undefined => {
  const generation = stored.generation;
  if (generation !== 0 && generation !== 1 && generation !== 2) {
    return undefined;
  }
  if (
    !finite(stored.requests) ||
    !finite(stored.bytesSent) ||
    !finite(stored.bytesReceived) ||
    !finite(stored.rttSumMs) ||
    !finite(stored.rttCount) ||
    !finite(stored.batchSum) ||
    !finite(stored.batchCount) ||
    !finite(stored.failures) ||
    !finite(stored.timeouts) ||
    !finite(stored.blocks) ||
    !finite(stored.propagationSumMs) ||
    !finite(stored.propagationCount)
  ) {
    return undefined;
  }
  return {
    generation,
    requests: stored.requests,
    bytesSent: stored.bytesSent,
    bytesReceived: stored.bytesReceived,
    rttSumMs: stored.rttSumMs,
    rttCount: stored.rttCount,
    batchSum: stored.batchSum,
    batchCount: stored.batchCount,
    failures: stored.failures,
    timeouts: stored.timeouts,
    blocks: stored.blocks,
    propagationSumMs: stored.propagationSumMs,
    propagationCount: stored.propagationCount,
  };
};

export const hydratePeerStats = (store: PeerStatsStore): number => {
  let loaded = 0;
  for (const {id, stats} of store.loadPeerStats()) {
    const decoded = decode(stats);
    if (!decoded) continue;
    peers.set(id, decoded);
    loaded += 1;
  }
  return loaded;
};

const writeDirtyPeerStats = async (): Promise<void> => {
  if (!persistStore) return;
  const ids = [...dirty];
  if (ids.length === 0) return;
  dirty.clear();
  const entries = ids.map(id => ({
    id,
    stats: clone(peers.get(id) ?? empty()),
  }));
  const store = persistStore;
  try {
    await store.savePeerStats(entries);
  } catch (err) {
    for (const id of ids) dirty.add(id);
    log.debug(`peer stats persist failed: ${String(err)}`);
  }
};

const flushPeerStats = async (): Promise<void> => {
  const run = (flushing ?? Promise.resolve()).then(
    writeDirtyPeerStats,
    writeDirtyPeerStats,
  );
  flushing = run;
  try {
    await run;
  } finally {
    if (flushing === run) flushing = undefined;
  }
};

export const startPeerStatsPersist = (
  store: PeerStatsStore,
  intervalMs = PEER_STATS_FLUSH_MS,
): PeerStatsPersistHandle => {
  persistStore = store;
  const loaded = hydratePeerStats(store);
  if (loaded > 0) log.debug(`restored peer stats for ${loaded} peer(s)`);
  if (flushTimer) clearInterval(flushTimer);
  flushTimer = setInterval(() => {
    void flushPeerStats();
  }, intervalMs);
  flushTimer.unref();
  return {
    stop: async () => {
      if (flushTimer) {
        clearInterval(flushTimer);
        flushTimer = undefined;
      }
      await flushPeerStats();
      persistStore = undefined;
    },
  };
};

export const generationFromProtocol = (protocol: string): PeerGeneration => {
  if (protocol === PROTOCOL.reqResGen2) return 2;
  if (protocol === PROTOCOL.reqResGen1) return 1;
  return 0;
};

export const notePeerProtocol = (peerId: string, protocol: string): void => {
  const generation = generationFromProtocol(protocol);
  if (generation === 0) return;
  const stats = entry(peerId);
  if (stats.generation === generation) return;
  stats.generation = generation;
  markDirty(peerId);
};

export const notePeerRequest = (
  peerId: string,
  bytesSent: number,
  batchSize?: number,
): void => {
  const stats = entry(peerId);
  stats.requests += 1;
  stats.bytesSent += bytesSent;
  if (batchSize !== undefined && batchSize > 0) {
    stats.batchSum += batchSize;
    stats.batchCount += 1;
  }
  markDirty(peerId);
};

export const notePeerResponse = (
  peerId: string,
  bytesReceived: number,
  rttMs: number,
): void => {
  const stats = entry(peerId);
  stats.bytesReceived += bytesReceived;
  if (Number.isFinite(rttMs) && rttMs >= 0) {
    stats.rttSumMs += rttMs;
    stats.rttCount += 1;
  }
  markDirty(peerId);
};

export const notePeerBytes = (
  peerId: string,
  bytesSent: number,
  bytesReceived: number,
): void => {
  const stats = entry(peerId);
  stats.bytesSent += bytesSent;
  stats.bytesReceived += bytesReceived;
  markDirty(peerId);
};

export const notePeerFailure = (peerId: string, timeout = false): void => {
  const stats = entry(peerId);
  stats.failures += 1;
  if (timeout) stats.timeouts += 1;
  markDirty(peerId);
};

export const notePeerBlock = (peerId: string, propagationMs?: number): void => {
  const stats = entry(peerId);
  stats.blocks += 1;
  if (
    propagationMs !== undefined &&
    Number.isFinite(propagationMs) &&
    propagationMs >= 0
  ) {
    stats.propagationSumMs += propagationMs;
    stats.propagationCount += 1;
  }
  markDirty(peerId);
};

const average = (sum: number, count: number): number =>
  count === 0 ? 0 : sum / count;

export const peerTraffic = (peerId: string): PeerTrafficSnapshot => {
  const stats = peers.get(peerId) ?? empty();
  return {
    generation: stats.generation,
    requests: stats.requests,
    bytesSent: stats.bytesSent,
    bytesReceived: stats.bytesReceived,
    averageRoundTripMs: average(stats.rttSumMs, stats.rttCount),
    averageBatchSize: average(stats.batchSum, stats.batchCount),
    failures: stats.failures,
    timeouts: stats.timeouts,
    blocks: stats.blocks,
    averageBlockPropagationMs: average(
      stats.propagationSumMs,
      stats.propagationCount,
    ),
  };
};

export const resetPeerStats = (): void => {
  peers.clear();
  dirty.clear();
};

export const isTimeoutError = (err: unknown): boolean => {
  const message =
    err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return (
    message.includes('timed out') ||
    message.includes('TimeoutError') ||
    message.includes('aborted due to timeout')
  );
};

/** Urbit `@da` seconds at the Unix epoch (`0x8000000cce9e0d80`). */
const URBIT_UNIX_EPOCH_SECS = 0x8000_000c_ce9e_0d80n;

export const urbitTimestampUnixMs = (timestamp: bigint): number | undefined => {
  if (timestamp < URBIT_UNIX_EPOCH_SECS) return undefined;
  const unixMs = Number(timestamp - URBIT_UNIX_EPOCH_SECS) * 1000;
  if (!Number.isFinite(unixMs) || unixMs <= 0) return undefined;
  return unixMs;
};

export const blockPropagationMs = (
  timestamp: bigint,
  now = Date.now(),
): number | undefined => {
  const unixMs = urbitTimestampUnixMs(timestamp);
  if (unixMs === undefined) return undefined;
  return Math.max(0, now - unixMs);
};
