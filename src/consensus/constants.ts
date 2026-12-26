/**
 * Mainnet consensus constants transcribed from nockchain
 * `tx-engine.hoon`, `tx-engine-0.hoon`, `schedule.hoon`, and `consensus.hoon`.
 */

import {PRIME} from '@nockchain/rose-ts/internal';

export const FIRST_MONTH_COINBASE_MIN = 4_383n;
export const PROOF_V1_HEIGHT = 6_750n;
export const PROOF_V2_HEIGHT = 12_000n;
export const BYTHOS_HEIGHT = 54_000n;
export const ASERT_HEIGHT = 65_500n;
export const AI_POW_HEIGHT = 126_000n;
export const PROOF_V3_HEIGHT = 119_400n;
export const PROOF_V5_HEIGHT = 147_500n;
export const HARDEN_HEIGHT = 154_500n;
export const CONSENSUS_BATCH_HEIGHT = 170_000n;

export const BLOCKS_PER_EPOCH = 2_016n;
export const TARGET_EPOCH_DURATION = 14n * 24n * 60n * 60n;
export const QUARTER_EPOCH = TARGET_EPOCH_DURATION / 4n;
export const QUADRUPLE_EPOCH = TARGET_EPOCH_DURATION * 4n;

export const HALF_LIFE = 12n * 60n * 60n;
export const MIN_PAST_BLOCKS = 11;
export const COINBASE_TIMELOCK = 100n;
export const MAX_COINBASE_SPLIT = 2;
export const BASE_FEE = 1n << 14n;
export const INPUT_FEE_DIVISOR = 4n;
export const MIN_FEE = 256n;
export const MAX_NOTE_DATA_LEAVES = 2_048n;

/** `p^5 - 1`, the largest tip5 digest atom (`max-target-atom`). */
export const MAX_TIP5_ATOM = PRIME ** 5n - 1n;
/** AI targets above this cannot be mined (`2^232 - 1`). */
export const MAX_AI_TARGET = (1n << 232n) - 1n;

export const PROTOCOL_FUND_ADDRESS =
  '9EhcJiGhAPcWLYrR9DL4ZPjU2Z9XT6FT2ZFkEEwmSQv7ES2TMC7p6Up';
export const FUND_NOTE_FIRSTNAME =
  '8TvVfU7sbFoY8qV53ffUdBag7Kcqw8LXjsnYgY71nQ1biWE6giRYzkn';

export const ATOMS_PER_NOCK = 1n << 16n;

const nock = (whole: bigint): bigint => whole * ATOMS_PER_NOCK;

/** Per-block emission in nicks (`schedule:emission`). Block 0 emits nothing. */
export const emissionAt = (height: bigint): bigint => {
  if (height <= 0n) return 0n;
  if (height > 16_144_876n) return 0n;
  if (height <= 13_150n) return nock(1n << 16n);
  if (height <= 39_448n) return nock(1n << 15n);
  if (height <= 65_500n) return nock(1n << 14n);
  if (height <= 170_500n) return nock(2_048n);
  if (height <= 2_060_500n) {
    const rewards = [1536n, 1024n, 768n, 512n, 384n, 256n, 192n, 128n, 96n];
    const era = Number((height - 170_501n) / 210_000n);
    return nock(rewards[era] ?? 96n);
  }
  return nock(64n);
};

/** Cross-puzzle MAC-equivalents per ZK work unit. */
export const macsPerZkWorkUnit = (height: bigint): bigint => {
  if (height < PROOF_V5_HEIGHT) return 25_750_000_000n;
  if (height < HARDEN_HEIGHT) return 1_028_807n;
  return 14_285_714n;
};

/** Expected work a block contributes, in ZK-attempt equivalents. */
export const blockWork = (
  height: bigint,
  puzzle: 'zk' | 'ai',
  target: bigint,
): bigint => {
  if (height < AI_POW_HEIGHT || puzzle === 'zk') {
    const raw = MAX_TIP5_ATOM / (target + 1n);
    return raw === 0n ? 1n : raw;
  }
  const raw = (1n << 256n) / (macsPerZkWorkUnit(height) * (target + 1n));
  return raw === 0n ? 1n : raw;
};

/** Height-selected ZK proof version. `%4` is AI, not a ZK version. */
export const zkProofVersion = (height: bigint): 0 | 1 | 2 | 3 | 5 => {
  if (height >= PROOF_V5_HEIGHT) return 5;
  if (height >= PROOF_V3_HEIGHT) return 3;
  if (height >= PROOF_V2_HEIGHT) return 2;
  if (height >= PROOF_V1_HEIGHT) return 1;
  return 0;
};

export const proofVersionValid = (
  puzzle: 'zk' | 'ai',
  version: number,
  height: bigint,
): boolean => {
  if (puzzle === 'ai') return height >= AI_POW_HEIGHT && version === 4;
  return version === zkProofVersion(height);
};

export const asertReset = (height: bigint): boolean =>
  height === PROOF_V5_HEIGHT ||
  height === HARDEN_HEIGHT ||
  height === CONSENSUS_BATCH_HEIGHT;
