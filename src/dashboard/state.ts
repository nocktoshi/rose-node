/**
 * Live figures for the dashboard. Gossip counters are incremented by the
 * process that owns the swarm; history is read from the block store.
 */

import type {BlockStore} from '../storage/index.js';

export interface GossipCounts {
  blocks: number;
  txs: number;
  rejected: number;
  errors: number;
}

export interface DashboardEvent {
  readonly at: number;
  readonly text: string;
}

export class DashboardState {
  readonly gossip: GossipCounts = {blocks: 0, txs: 0, rejected: 0, errors: 0};
  readonly events: DashboardEvent[] = [];

  note(text: string): void {
    this.events.unshift({at: Date.now(), text});
    if (this.events.length > 24) this.events.pop();
  }

  block(height: bigint, id: string, tip: boolean): void {
    this.gossip.blocks += 1;
    this.note(`${tip ? 'tip' : 'block'} #${height} ${id.slice(-8)}`);
  }

  tx(isNew: boolean): void {
    if (!isNew) return;
    this.gossip.txs += 1;
  }

  rejected(height: bigint, reason: string | undefined): void {
    this.gossip.rejected += 1;
    this.note(`rejected #${height}: ${reason ?? 'invalid'}`);
  }

  error(): void {
    this.gossip.errors += 1;
  }
}

export interface HistorySpan {
  readonly tipHeight: bigint | null;
  readonly floorHeight: bigint | null;
  readonly indexed: number;
  /** Share of heights 0..tip present on the contiguous parent walk. */
  readonly ratio: number;
}

/** How much of the chain from genesis through the tip is stored without gaps. */
export const historySpan = (store: BlockStore): HistorySpan => {
  const tip = store.getTip();
  if (!tip) {
    return {tipHeight: null, floorHeight: null, indexed: 0, ratio: 0};
  }
  let cur = store.getHeader(tip.blockId);
  let indexed = 0;
  let floor = tip.height;
  while (cur) {
    indexed += 1;
    floor = cur.height;
    const parent = store.getHeader(cur.parent);
    if (!parent || parent.height + 1n !== cur.height) break;
    cur = parent;
  }
  const span = tip.height + 1n;
  const ratio =
    span > 0n ? Number((BigInt(indexed) * 10_000n) / span) / 100 : 0;
  return {tipHeight: tip.height, floorHeight: floor, indexed, ratio};
};
