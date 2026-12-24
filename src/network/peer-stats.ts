/**
 * Per-peer request-response counters for GetPeerStats. Recorded on the live
 * req-res path; the metrics RPC only reads the snapshot.
 */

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

const peers = new Map<string, PeerTraffic>();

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

const entry = (peerId: string): PeerTraffic => {
  const current = peers.get(peerId);
  if (current) return current;
  const created = empty();
  peers.set(peerId, created);
  return created;
};

export const generationFromProtocol = (protocol: string): PeerGeneration => {
  if (protocol === PROTOCOL.reqResGen2) return 2;
  if (protocol === PROTOCOL.reqResGen1) return 1;
  return 0;
};

export const notePeerProtocol = (peerId: string, protocol: string): void => {
  const generation = generationFromProtocol(protocol);
  if (generation === 0) return;
  entry(peerId).generation = generation;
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
};

export const notePeerBytes = (
  peerId: string,
  bytesSent: number,
  bytesReceived: number,
): void => {
  const stats = entry(peerId);
  stats.bytesSent += bytesSent;
  stats.bytesReceived += bytesReceived;
};

export const notePeerFailure = (peerId: string, timeout = false): void => {
  const stats = entry(peerId);
  stats.failures += 1;
  if (timeout) stats.timeouts += 1;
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

export const blockPropagationMs = (
  timestamp: bigint,
  now = Date.now(),
): number | undefined => {
  if (timestamp < URBIT_UNIX_EPOCH_SECS) return undefined;
  const unixMs = Number(timestamp - URBIT_UNIX_EPOCH_SECS) * 1000;
  if (!Number.isFinite(unixMs) || unixMs <= 0) return undefined;
  return Math.max(0, now - unixMs);
};
