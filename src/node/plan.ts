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

/** Walk `0 .. tip` and coalesce incomplete heights into fetch ranges. */
export const planSync = (store: BlockStore): SyncPlan => {
  const tip = store.getTip();
  if (!tip) return emptyPlan();

  const ranges: SyncRange[] = [];
  let complete = 0;
  let firstMissing: bigint | null = null;
  let gapStart: bigint | null = null;

  for (let height = 0n; height <= tip.height; height++) {
    if (heightComplete(store, height)) {
      complete += 1;
      if (gapStart !== null) {
        ranges.push({start: gapStart, end: height - 1n});
        gapStart = null;
      }
      continue;
    }
    if (firstMissing === null) firstMissing = height;
    if (gapStart === null) gapStart = height;
  }
  if (gapStart !== null) ranges.push({start: gapStart, end: tip.height});

  const span = Number(tip.height + 1n);
  const missing = span - complete;
  const percent = span > 0 ? Math.floor((complete * 100) / span) : 0;
  return {
    tipHeight: tip.height,
    complete,
    missing,
    gaps: ranges.length,
    firstMissing,
    ranges,
    percent,
  };
};
