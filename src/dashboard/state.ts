/**
 * Live figures for the dashboard. Gossip counters are incremented by the
 * process that owns the swarm; history is read from the block store.
 */

import {planSync, type SyncPlan} from '../node/plan.js';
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
  throughput = 0;
  etaSeconds: number | null = null;
  synced = false;
  plan: SyncPlan | null = null;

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
  /** Share of heights 0..tip that are fully synced. */
  readonly ratio: number;
  readonly missing: number;
  readonly gaps: number;
}

export interface SyncLive {
  throughput: number;
  etaSeconds: number | null;
  synced: boolean;
}

/** How much of the chain from genesis through the tip is fully synced. */
export const historySpan = (store: BlockStore): HistorySpan => {
  const plan = planSync(store);
  return {
    tipHeight: plan.tipHeight,
    floorHeight: plan.firstMissing ?? (plan.tipHeight === null ? null : 0n),
    indexed: plan.complete,
    ratio: plan.percent,
    missing: plan.missing,
    gaps: plan.gaps,
  };
};
