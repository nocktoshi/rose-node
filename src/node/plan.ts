/**
 * Inspect the complete canonical prefix from height 0 and describe how far
 * sync still has to fetch toward the local or heard tip.
 */

import {bodyHasProof} from '../consensus/incoming.js';
import type {BlockStore} from '../storage/index.js';
import {log} from '../log.js';

export interface SyncRange {
  readonly start: bigint;
  readonly end: bigint;
}

export interface SyncPlan {
  readonly tipHeight: bigint | null;
  readonly complete: number;
  readonly missing: number;
  readonly nextHeight: bigint | null;
  readonly prefixHeight: bigint | null;
  readonly range: SyncRange | null;
  readonly percent: number;
}

const emptyPlan = (): SyncPlan => ({
  tipHeight: null,
  complete: 0,
  missing: 0,
  nextHeight: 0n,
  prefixHeight: null,
  range: null,
  percent: 0,
});

const cached = new WeakMap<
  BlockStore,
  {revision: number; target: string; plan: SyncPlan}
>();

const prefixCached = new WeakMap<BlockStore, bigint | null>();

export const heightComplete = (store: BlockStore, height: bigint): boolean => {
  const blockId = store.getCanonicalId(height);
  if (!blockId) return false;
  const header = store.getHeader(blockId);
  if (!header) return false;
  const body = store.getBody(blockId);
  if (!body || !bodyHasProof(body)) return false;
  if (header.txIds.some(txId => !store.hasTx(txId))) return false;
  if (store.hasNoteDelta(blockId)) return true;
  // Empty pages write no delta. A block with neither txs nor coinbase is done.
  return header.txIds.length === 0 && header.coinbaseRecipients === 0;
};

/** Last complete height in the prefix from 0, or null when height 0 is missing. */
export const completePrefixHeight = (store: BlockStore): bigint | null => {
  const cachedHeight = prefixCached.get(store);
  let height = 0n;
  if (
    cachedHeight !== undefined &&
    cachedHeight !== null &&
    heightComplete(store, 0n) &&
    heightComplete(store, cachedHeight)
  ) {
    height = cachedHeight + 1n;
  }
  while (heightComplete(store, height)) height += 1n;
  const prefix = height === 0n ? null : height - 1n;
  prefixCached.set(store, prefix);
  return prefix;
};

const heavier = (
  a: bigint | null | undefined,
  b: bigint | null | undefined,
): bigint | null => {
  if (a === null || a === undefined) return b ?? null;
  if (b === null || b === undefined) return a;
  return a > b ? a : b;
};

const computePlan = (
  store: BlockStore,
  networkTip: bigint | null,
): SyncPlan => {
  const prefixHeight = completePrefixHeight(store);
  const complete = prefixHeight === null ? 0 : Number(prefixHeight + 1n);
  const nextHeight = prefixHeight === null ? 0n : prefixHeight + 1n;
  const target = heavier(store.getTip()?.height, networkTip);
  if (target === null) {
    return {
      ...emptyPlan(),
      complete,
      nextHeight: complete === 0 ? 0n : nextHeight,
    };
  }

  const caughtUp = prefixHeight !== null && prefixHeight >= target;
  const missing = caughtUp ? 0 : Number(target + 1n) - complete;
  const span = Number(target + 1n);
  const percent = span > 0 ? Math.floor((complete * 100) / span) : 0;
  return {
    tipHeight: target,
    complete,
    missing,
    nextHeight: caughtUp ? null : nextHeight,
    prefixHeight,
    range: caughtUp ? null : {start: nextHeight, end: target},
    percent: caughtUp ? 100 : percent,
  };
};

/**
 * Drop any canonical suffix above the complete prefix from height 0.
 * Returns true when a suffix was removed.
 */
export const ensurePrefix = (store: BlockStore): boolean => {
  const prefixHeight = completePrefixHeight(store);
  const highest = store.getHighestCanonicalHeight();
  if (highest === undefined) {
    if (store.getTip()) {
      store.truncateAfter(null);
      return true;
    }
    return false;
  }
  if (prefixHeight !== null && highest <= prefixHeight) return false;
  log.debug(
    `truncating chain after #${prefixHeight ?? 'none'} ` +
      `(highest canonical #${highest})`,
  );
  store.truncateAfter(prefixHeight);
  return true;
};

/** Walk the complete prefix from 0 and plan the forward fetch window. */
export const planSync = (
  store: BlockStore,
  networkTip: bigint | null = store.getHeardTip(),
): SyncPlan => {
  const target = heavier(store.getTip()?.height, networkTip);
  const key = target === null ? 'none' : target.toString();
  const hit = cached.get(store);
  if (hit && hit.revision === store.revision && hit.target === key) {
    return hit.plan;
  }
  const plan = computePlan(store, networkTip);
  cached.set(store, {revision: store.revision, target: key, plan});
  return plan;
};
