/**
 * aserti3-2d, transcribed from `hoon/apps/dumbnet/lib/asert.hoon`.
 * `rbits` is fixed at 16. Anchor rows come from `consensus.hoon`.
 */

import {HALF_LIFE, MAX_AI_TARGET, MAX_TIP5_ATOM} from './constants.js';

const RBITS = 16n;
const RADIX = 1n << RBITS;

export interface AsertAnchor {
  readonly activation: bigint;
  readonly target: bigint;
  readonly ideal: bigint;
  readonly halfLife: bigint;
  readonly maxTarget: bigint;
}

const div = (a: bigint, b: bigint): bigint => a / b;

const rateTarget = (perSecond: bigint, ideal: bigint, space: bigint): bigint =>
  div(space, perSecond * ideal);

const zkAnchors = (): AsertAnchor[] => {
  const max = MAX_TIP5_ATOM;
  const threeMillion = rateTarget(3_000_000n, 150n, max);
  const postAi = div(375n * (1n << 291n), 214n);
  return [
    {
      activation: 170_000n,
      target: rateTarget(100_000_000_000n, 500n, max),
      ideal: 500n,
      halfLife: HALF_LIFE,
      maxTarget: max,
    },
    {
      activation: 154_500n,
      target: rateTarget(56_000_000_000n, 500n, max),
      ideal: 500n,
      halfLife: HALF_LIFE,
      maxTarget: max,
    },
    {
      activation: 147_500n,
      target: rateTarget(777_600_000_000n, 500n, max),
      ideal: 500n,
      halfLife: HALF_LIFE,
      maxTarget: max,
    },
    {
      activation: 126_000n,
      target: postAi,
      ideal: 214n,
      halfLife: HALF_LIFE,
      maxTarget: max,
    },
    {
      activation: 119_400n,
      target: threeMillion,
      ideal: 150n,
      halfLife: HALF_LIFE,
      maxTarget: max,
    },
    {
      activation: 112_500n,
      target: threeMillion,
      ideal: 150n,
      halfLife: HALF_LIFE,
      maxTarget: max,
    },
    {
      activation: 65_500n,
      target: 1n << 291n,
      ideal: 150n,
      halfLife: HALF_LIFE,
      maxTarget: max,
    },
  ];
};

const aiAnchors = (): AsertAnchor[] => {
  const v5 = rateTarget(10_000_000_000_000_000_000n, 214n, 1n << 256n);
  const batch = rateTarget(20_000_000_000_000_000_000n, 214n, 1n << 256n);
  return [
    {
      activation: 170_000n,
      target: batch,
      ideal: 214n,
      halfLife: HALF_LIFE,
      maxTarget: MAX_AI_TARGET,
    },
    {
      activation: 154_500n,
      target: v5,
      ideal: 214n,
      halfLife: HALF_LIFE,
      maxTarget: MAX_AI_TARGET,
    },
    {
      activation: 147_500n,
      target: v5,
      ideal: 214n,
      halfLife: HALF_LIFE,
      maxTarget: MAX_AI_TARGET,
    },
    {
      activation: 126_000n,
      target: 1n << 192n,
      ideal: 500n,
      halfLife: HALF_LIFE,
      maxTarget: MAX_AI_TARGET,
    },
  ];
};

export const ZK_ANCHORS: readonly AsertAnchor[] = zkAnchors();
export const AI_ANCHORS: readonly AsertAnchor[] = aiAnchors();

/** Highest schedule row whose activation is at or below `height`. */
export const activeAnchor = (
  puzzle: 'zk' | 'ai',
  height: bigint,
): AsertAnchor | undefined => {
  const rows = puzzle === 'zk' ? ZK_ANCHORS : AI_ANCHORS;
  let best: AsertAnchor | undefined;
  for (const row of rows) {
    if (height < row.activation) continue;
    if (!best || row.activation > best.activation) best = row;
  }
  return best;
};

const polyFactor = (frac: bigint): bigint => {
  const f2 = frac * frac;
  const f3 = f2 * frac;
  const num = 195_766_423_245_049n * frac + 971_821_376n * f2 + 5_127n * f3;
  return RADIX + ((num + (1n << 47n)) >> 48n);
};

const exponent = (
  timeSign: boolean,
  timeMag: bigint,
  blocksSince: bigint,
  ideal: bigint,
  halfLife: bigint,
): {sign: boolean; mag: bigint} => {
  const idealTotal = ideal * (blocksSince - 1n);
  if (timeSign) {
    if (timeMag >= idealTotal) {
      return {sign: true, mag: div((timeMag - idealTotal) * RADIX, halfLife)};
    }
    return {sign: false, mag: div((idealTotal - timeMag) * RADIX, halfLife)};
  }
  return {sign: false, mag: div((timeMag + idealTotal) * RADIX, halfLife)};
};

const decompose = (
  sign: boolean,
  mag: bigint,
): {shiftSign: boolean; shiftMag: bigint; frac: bigint} => {
  const rem = mag % RADIX;
  const quo = mag >> RBITS;
  if (sign) return {shiftSign: true, shiftMag: quo, frac: rem};
  if (rem === 0n) return {shiftSign: false, shiftMag: quo, frac: 0n};
  return {shiftSign: false, shiftMag: quo + 1n, frac: RADIX - rem};
};

/**
 * Next target. `blocksSince` is `currentHeight - anchorHeight` in the
 * caller's height space (chain height, or per-puzzle virtual height).
 */
export const asertTarget = (input: {
  anchorTarget: bigint;
  anchorMedian: bigint;
  anchorHeight: bigint;
  currentMedian: bigint;
  currentHeight: bigint;
  ideal: bigint;
  halfLife: bigint;
  maxTarget: bigint;
}): bigint => {
  if (input.currentHeight <= input.anchorHeight) {
    throw new Error('ASERT current height is not past the anchor');
  }
  if (input.anchorTarget === 0n) throw new Error('ASERT anchor target is 0');
  const sign = input.currentMedian >= input.anchorMedian;
  const mag = sign
    ? input.currentMedian - input.anchorMedian
    : input.anchorMedian - input.currentMedian;
  const exp = exponent(
    sign,
    mag,
    input.currentHeight - input.anchorHeight,
    input.ideal,
    input.halfLife,
  );
  const dec = decompose(exp.sign, exp.mag);
  const unshifted = input.anchorTarget * polyFactor(dec.frac);
  const maxBits = bitLength(input.maxTarget);
  let result: bigint;
  if (dec.shiftSign) {
    const cap = maxBits + RBITS + 2n;
    const eff = dec.shiftMag > cap ? cap : dec.shiftMag;
    result = (unshifted << eff) >> RBITS;
  } else if (dec.shiftMag >= bitLength(unshifted)) {
    result = 0n;
  } else {
    result = (unshifted >> dec.shiftMag) >> RBITS;
  }
  if (result === 0n) return 1n;
  if (result > input.maxTarget) return input.maxTarget;
  return result;
};

const bitLength = (n: bigint): bigint => {
  let bits = 0n;
  let x = n;
  while (x > 0n) {
    x >>= 1n;
    bits += 1n;
  }
  return bits;
};

/** Median of a non-empty list. Odd counts take the middle; even counts take the lower middle. */
export const medianOf = (values: readonly bigint[]): bigint => {
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sorted[(sorted.length - 1) >> 1]!;
};
