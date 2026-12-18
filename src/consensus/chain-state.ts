/**
 * Per-block median time and per-puzzle ASERT counters.
 *
 * Counters are meaningful only once ancestors down to the active anchor are
 * stored, so {@link indexChainState} walks the canonical chain upward.
 */

import type {Header} from '../storage/provider.js';
import {activeAnchor, asertTarget, medianOf} from './asert.js';
import {
  AI_POW_HEIGHT,
  ASERT_HEIGHT,
  asertReset,
  BLOCKS_PER_EPOCH,
  MAX_TIP5_ATOM,
  MIN_PAST_BLOCKS,
  QUADRUPLE_EPOCH,
  QUARTER_EPOCH,
  TARGET_EPOCH_DURATION,
} from './constants.js';

export interface ChainLookup {
  getHeader(id: string): Header | undefined;
  getCanonicalId(height: bigint): string | undefined;
  /** Rewrite one header in place. */
  putHeader(header: Header): void;
}

const timestampsUp = (lookup: ChainLookup, header: Header): bigint[] => {
  const out: bigint[] = [header.timestamp];
  let cur: Header | undefined = lookup.getHeader(header.parent);
  while (cur && out.length < MIN_PAST_BLOCKS) {
    out.push(cur.timestamp);
    if (cur.height === 0n) break;
    cur = lookup.getHeader(cur.parent);
  }
  return out;
};

/**
 * Fill median, puzzle counters, and anchor medians from the lowest contiguous
 * canonical height through the tip. Headers without a puzzle stay untouched
 * aside from the median, which epoch and ASERT both need.
 */
export const indexChainState = (
  lookup: ChainLookup,
  tipHeight: bigint,
): void => {
  let height = 0n;
  const genesisId = lookup.getCanonicalId(0n);
  if (!genesisId) return;
  let prev: Header | undefined;
  while (height <= tipHeight) {
    const id = lookup.getCanonicalId(height);
    if (!id) break;
    const header = lookup.getHeader(id);
    if (!header) break;
    const median = medianOf(timestampsUp(lookup, header)).toString();
    let zkCount = 0;
    let aiCount = 0;
    let zkHead: string | null = null;
    let aiHead: string | null = null;
    let zkAnchorMedian = prev?.zkAnchorMedian ?? null;
    let aiAnchorMedian = prev?.aiAnchorMedian ?? null;
    if (prev && header.height >= AI_POW_HEIGHT && !asertReset(header.height)) {
      zkCount = prev.zkCount ?? 0;
      aiCount = prev.aiCount ?? 0;
      zkHead = prev.zkHead ?? null;
      aiHead = prev.aiHead ?? null;
    }
    if (header.puzzle === 'zk') {
      zkCount += 1;
      zkHead = header.blockId;
    } else if (header.puzzle === 'ai') {
      aiCount += 1;
      aiHead = header.blockId;
    }
    const zkAnchor = activeAnchor('zk', header.height + 1n);
    if (zkAnchor && header.height === zkAnchor.activation - 1n) {
      zkAnchorMedian = median;
    }
    const aiAnchor = activeAnchor('ai', header.height + 1n);
    if (aiAnchor && header.height === aiAnchor.activation - 1n) {
      aiAnchorMedian = median;
    }
    const next: Header = {
      ...header,
      median,
      zkCount,
      aiCount,
      zkHead,
      aiHead,
      zkAnchorMedian,
      aiAnchorMedian,
    };
    lookup.putHeader(next);
    prev = next;
    height += 1n;
  }
};

export type TargetCheck =
  | {readonly status: 'ok'}
  | {readonly status: 'unchecked'}
  | {
      readonly status: 'mismatch';
      readonly expected: bigint;
      readonly got: bigint;
    }
  | {readonly status: 'missing-anchor'};

const headerAt = (lookup: ChainLookup, height: bigint): Header | undefined => {
  const id = lookup.getCanonicalId(height);
  return id ? lookup.getHeader(id) : undefined;
};

/** Expected proof-of-work target for `child`, given indexed ancestors. */
export const checkTarget = (
  lookup: ChainLookup,
  child: Header,
): TargetCheck => {
  const parent = lookup.getHeader(child.parent);
  if (!parent || parent.median === undefined || child.median === undefined) {
    return {status: 'unchecked'};
  }
  if (child.height < ASERT_HEIGHT)
    return checkEpochTarget(lookup, child, parent);
  const puzzle = child.puzzle === 'ai' ? 'ai' : 'zk';
  const anchor = activeAnchor(puzzle, child.height);
  if (!anchor) return {status: 'unchecked'};
  const anchorHeight = anchor.activation - 1n;
  const anchorHeader = headerAt(lookup, anchorHeight);
  if (!anchorHeader?.median) {
    return anchorHeader ? {status: 'missing-anchor'} : {status: 'unchecked'};
  }
  let currentMedian = BigInt(parent.median);
  let currentVirtual = child.height;
  let anchorVirtual = anchorHeight;
  if (child.height >= AI_POW_HEIGHT) {
    const count =
      puzzle === 'ai' ? (parent.aiCount ?? 0) : (parent.zkCount ?? 0);
    const head = puzzle === 'ai' ? parent.aiHead : parent.zkHead;
    currentVirtual = BigInt(count) + 1n;
    anchorVirtual = 0n;
    if (head) {
      const headHeader = lookup.getHeader(head);
      if (!headHeader?.median) return {status: 'missing-anchor'};
      currentMedian = BigInt(headHeader.median);
    } else {
      currentMedian = BigInt(anchorHeader.median);
    }
  }
  let expected: bigint;
  try {
    expected = asertTarget({
      anchorTarget: anchor.target,
      anchorMedian: BigInt(anchorHeader.median),
      anchorHeight: anchorVirtual,
      currentMedian,
      currentHeight: currentVirtual,
      ideal: anchor.ideal,
      halfLife: anchor.halfLife,
      maxTarget: anchor.maxTarget,
    });
  } catch {
    return {status: 'missing-anchor'};
  }
  return expected === child.target
    ? {status: 'ok'}
    : {status: 'mismatch', expected, got: child.target};
};

const checkEpochTarget = (
  lookup: ChainLookup,
  child: Header,
  parent: Header,
): TargetCheck => {
  if (child.epochCounter !== 0n) {
    return parent.target === child.target
      ? {status: 'ok'}
      : {status: 'mismatch', expected: parent.target, got: child.target};
  }
  if (parent.epochCounter !== BLOCKS_PER_EPOCH - 1n)
    return {status: 'unchecked'};
  const startHeight = parent.height - BLOCKS_PER_EPOCH;
  if (startHeight < 0n) return {status: 'unchecked'};
  const start = headerAt(lookup, startHeight);
  if (!start?.median || !parent.median) return {status: 'unchecked'};
  let duration = BigInt(parent.median) - BigInt(start.median);
  if (duration < 0n)
    return {status: 'mismatch', expected: parent.target, got: child.target};
  if (duration < QUARTER_EPOCH) duration = QUARTER_EPOCH;
  if (duration > QUADRUPLE_EPOCH) duration = QUADRUPLE_EPOCH;
  let next = (parent.target * duration) / TARGET_EPOCH_DURATION;
  if (next > MAX_TIP5_ATOM) next = MAX_TIP5_ATOM;
  if (next === 0n) next = 1n;
  return next === child.target
    ? {status: 'ok'}
    : {status: 'mismatch', expected: next, got: child.target};
};
