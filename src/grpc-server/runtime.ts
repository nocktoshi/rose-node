/**
 * Process-local figures the gRPC services read. Nothing here is the Hoon kernel:
 * peer lists, RPC timings, and a fan-out of effects this process already stored.
 */

import {
  blockPropagationMs,
  notePeerBlock,
  notePeerFailure,
  peerTraffic,
  type PeerGeneration,
} from '../network/peer-stats.js';

export interface ListedPeer {
  readonly id: string;
  readonly since?: number;
}

export interface PeerView {
  readonly id: string;
  readonly since: number;
  readonly generation: PeerGeneration;
  readonly requests: number;
  readonly bytesSent: number;
  readonly bytesReceived: number;
  readonly averageRoundTripMs: number;
  readonly averageBatchSize: number;
  readonly failures: number;
  readonly timeouts: number;
  readonly blocks: number;
  readonly averageBlockPropagationMs: number;
}

export type EffectListener = (effect: Uint8Array) => void;

export interface ExplorerActivity {
  readonly seedReady: boolean;
  readonly seedTimeSeconds: number;
  readonly refreshAgeSeconds: number | null;
  readonly backfillAgeSeconds: number | null;
  readonly refreshSuccessCount: number;
  readonly refreshErrorCount: number;
  readonly backfillErrorCount: number;
}

const MAX_SAMPLES = 200;

const ageSeconds = (at: number | undefined, now: number): number | null =>
  at === undefined ? null : Math.max(0, (now - at) / 1000);

const percentile = (samples: readonly number[], p: number): number => {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[index] ?? 0;
};

export class GrpcRuntime {
  listPeers: () => readonly ListedPeer[] = () => [];
  /** Gossip a jammed heard-tx. Returns how many peers were offered it. */
  broadcast: (message: Uint8Array) => Promise<number> = () =>
    Promise.resolve(0);

  private readonly samples = new Map<string, number[]>();
  private readonly seen = new Map<string, number>();
  private readonly listeners = new Set<EffectListener>();
  private readonly startedAt = Date.now();
  private seedReadyAt: number | undefined;
  private lastRefreshAt: number | undefined;
  private lastBackfillAt: number | undefined;
  private refreshSuccess = 0;
  private refreshError = 0;
  private backfillError = 0;

  recordRpc(method: string, ms: number): void {
    const list = this.samples.get(method) ?? [];
    list.push(ms);
    if (list.length > MAX_SAMPLES) list.shift();
    this.samples.set(method, list);
  }

  latency(method: string): {p50: number; p90: number; p99: number} {
    const list = this.samples.get(method) ?? [];
    return {
      p50: percentile(list, 50),
      p90: percentile(list, 90),
      p99: percentile(list, 99),
    };
  }

  noteBlock(peerId: string, timestamp?: bigint): void {
    notePeerBlock(
      peerId,
      timestamp === undefined ? undefined : blockPropagationMs(timestamp),
    );
    if (!this.seen.has(peerId)) this.seen.set(peerId, Date.now());
  }

  noteFailure(peerId: string, timeout = false): void {
    notePeerFailure(peerId, timeout);
  }

  /** Tip or gossip block stored into the explorer index. */
  noteRefresh(ok: boolean): void {
    if (ok) {
      this.refreshSuccess += 1;
      this.lastRefreshAt = Date.now();
      return;
    }
    this.refreshError += 1;
  }

  /** Historical range stored by backfill. */
  noteBackfill(ok: boolean): void {
    if (ok) {
      this.lastBackfillAt = Date.now();
      return;
    }
    this.backfillError += 1;
  }

  markSeedReady(now = Date.now()): void {
    if (this.seedReadyAt === undefined) this.seedReadyAt = now;
  }

  explorerActivity(now = Date.now()): ExplorerActivity {
    const readyAt = this.seedReadyAt;
    return {
      seedReady: readyAt !== undefined,
      seedTimeSeconds:
        readyAt === undefined
          ? (ageSeconds(this.startedAt, now) ?? 0)
          : Math.max(0, (readyAt - this.startedAt) / 1000),
      refreshAgeSeconds: ageSeconds(this.lastRefreshAt, now),
      backfillAgeSeconds: ageSeconds(this.lastBackfillAt, now),
      refreshSuccessCount: this.refreshSuccess,
      refreshErrorCount: this.refreshError,
      backfillErrorCount: this.backfillError,
    };
  }

  peers(): PeerView[] {
    const now = Date.now();
    return this.listPeers().map(peer => {
      if (!this.seen.has(peer.id)) {
        this.seen.set(peer.id, peer.since ?? now);
      }
      const traffic = peerTraffic(peer.id);
      return {
        id: peer.id,
        since: peer.since ?? this.seen.get(peer.id) ?? now,
        generation: traffic.generation,
        requests: traffic.requests,
        bytesSent: traffic.bytesSent,
        bytesReceived: traffic.bytesReceived,
        averageRoundTripMs: traffic.averageRoundTripMs,
        averageBatchSize: traffic.averageBatchSize,
        failures: traffic.failures,
        timeouts: traffic.timeouts,
        blocks: traffic.blocks,
        averageBlockPropagationMs: traffic.averageBlockPropagationMs,
      };
    });
  }

  emit(effect: Uint8Array): void {
    for (const listener of this.listeners) listener(effect);
  }

  subscribe(listener: EffectListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
