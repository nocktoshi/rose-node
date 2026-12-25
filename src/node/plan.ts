/**
 * Inspect persisted canonical state from height 0 through the tip and
 * describe every missing block, missing transaction body, and unindexed note.
 */

import type {BlockStore} from '../storage/index.js';

export interface SyncRange {
  readonly start: bigint;
  readonly end: bigint;
}

export interface SyncPlan {
  readonly tipHeight: bigint | null;
  readonly complete: number;
  readonly missing: number;
  readonly gaps: number;
  readonly firstMissing: bigint | null;
  readonly ranges: readonly SyncRange[];
  readonly percent: number;
}

const emptyPlan = (): SyncPlan => ({
  tipHeight: null,
  complete: 0,
  missing: 0,
  gaps: 0,
  firstMissing: null,
  ranges: [],
  percent: 0,
});

const cached = new WeakMap<BlockStore, {revision: number; plan: SyncPlan}>();

const heightComplete = (store: BlockStore, height: bigint): boolean => {
  const blockId = store.getCanonicalId(height);
  if (!blockId) return false;
  const header = store.getHeader(blockId);
  if (!header || !store.hasBody(blockId)) return false;
  if (header.txIds.some(txId => !store.hasTx(txId))) return false;
  if (store.hasNoteDelta(blockId)) return true;
  // Empty pages write no delta. A block with neither txs nor coinbase is done.
  return header.txIds.length === 0 && header.coinbaseRecipients === 0;
};

const markMissing = (
  height: bigint,
  state: {
    firstMissing: bigint | null;
    gapStart: bigint | null;
  },
): void => {
  if (state.firstMissing === null) state.firstMissing = height;
  if (state.gapStart === null) state.gapStart = height;
};

const closeGap = (
  height: bigint,
  ranges: SyncRange[],
  gapStart: bigint | null,
): bigint | null => {
  if (gapStart === null) return null;
  ranges.push({start: gapStart, end: height - 1n});
  return null;
};

const computePlan = (store: BlockStore): SyncPlan => {
  const tip = store.getTip();
  if (!tip) return emptyPlan();

  const ranges: SyncRange[] = [];
  let complete = 0;
  const state = {
    firstMissing: null as bigint | null,
    gapStart: null as bigint | null,
  };
  let expected = 0n;

  for (const {height} of store.canonicalEntries()) {
    if (height > tip.height) break;
    while (expected < height) {
      markMissing(expected, state);
      expected += 1n;
    }
    if (height !== expected) continue;
    if (heightComplete(store, height)) {
      complete += 1;
      state.gapStart = closeGap(height, ranges, state.gapStart);
    } else {
      markMissing(height, state);
    }
    expected = height + 1n;
  }
  while (expected <= tip.height) {
    markMissing(expected, state);
    expected += 1n;
  }
  if (state.gapStart !== null) {
    ranges.push({start: state.gapStart, end: tip.height});
  }

  const span = Number(tip.height + 1n);
  const missing = span - complete;
  const percent = span > 0 ? Math.floor((complete * 100) / span) : 0;
  return {
    tipHeight: tip.height,
    complete,
    missing,
    gaps: ranges.length,
    firstMissing: state.firstMissing,
    ranges,
    percent,
  };
};

/** Walk `0 .. tip` and coalesce incomplete heights into fetch ranges. */
export const planSync = (store: BlockStore): SyncPlan => {
  const hit = cached.get(store);
  if (hit && hit.revision === store.revision) return hit.plan;
  const plan = computePlan(store);
  cached.set(store, {revision: store.revision, plan});
  return plan;
};
