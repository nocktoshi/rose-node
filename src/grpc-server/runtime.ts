/**
 * Process-local figures the gRPC services read. Nothing here is the Hoon kernel:
 * peer lists, RPC timings, and a fan-out of effects this process already stored.
 */

export interface ListedPeer {
  readonly id: string;
}

export type EffectListener = (effect: Uint8Array) => void;

const MAX_SAMPLES = 200;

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
  private readonly blocks = new Map<string, number>();
  private readonly failures = new Map<string, number>();
  private readonly listeners = new Set<EffectListener>();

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

  noteBlock(peerId: string): void {
    this.blocks.set(peerId, (this.blocks.get(peerId) ?? 0) + 1);
    if (!this.seen.has(peerId)) this.seen.set(peerId, Date.now());
  }

  noteFailure(peerId: string): void {
    this.failures.set(peerId, (this.failures.get(peerId) ?? 0) + 1);
  }

  peers(): {
    id: string;
    since: number;
    blocks: number;
    failures: number;
  }[] {
    const now = Date.now();
    return this.listPeers().map(peer => {
      if (!this.seen.has(peer.id)) this.seen.set(peer.id, now);
      return {
        id: peer.id,
        since: this.seen.get(peer.id) ?? now,
        blocks: this.blocks.get(peer.id) ?? 0,
        failures: this.failures.get(peer.id) ?? 0,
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
