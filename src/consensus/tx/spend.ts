/**
 * Spend checks that do not need the STARK verifier: parent-hash binding,
 * value conservation, the Bythos fee, and protocol-fund maturity.
 */

import {
  AI_POW_HEIGHT,
  COINBASE_TIMELOCK,
  CONSENSUS_BATCH_HEIGHT,
  FUND_NOTE_FIRSTNAME,
} from '../constants.js';
import {minimumFee} from './fees.js';

export interface SpendView {
  readonly height: bigint;
  /** Note origin height, from the balance set. */
  readonly origin: bigint;
  readonly lockFirst: string;
  readonly assets: bigint;
  /** `hash(note)`, the value every seed must echo after Logos. */
  readonly parentHash: string;
  readonly seedParentHashes: readonly string[];
  readonly seedWords: bigint;
  readonly witnessWords: bigint;
  readonly fee: bigint;
  readonly gifts: bigint;
  /** True when the note is a protocol-fund recovery note. */
  readonly fundNote: boolean;
  /** 0 for a v0 note. v0 spends always bind seeds to `hash(note)`. */
  readonly noteVersion?: 0 | 1;
}

export interface SpendResult {
  readonly ok: boolean;
  readonly reason?: string;
}

export const checkSpend = (spend: SpendView): SpendResult => {
  const parentMismatch = spend.seedParentHashes.some(
    hash => hash !== spend.parentHash,
  );
  if (spend.noteVersion === 0 && parentMismatch) {
    return {ok: false, reason: 'v1-spend-0-verify-failed'};
  }
  if (
    spend.noteVersion !== 0 &&
    spend.height >= AI_POW_HEIGHT &&
    parentMismatch
  ) {
    return {ok: false, reason: 'v1-spend-1-parent-hash-failed'};
  }
  if (spend.gifts + spend.fee !== spend.assets) {
    return {ok: false, reason: 'gifts-and-fee'};
  }
  const required = minimumFee(
    spend.height,
    spend.seedWords,
    spend.witnessWords,
  );
  if (spend.fee < required) return {ok: false, reason: 'below-min-fee'};
  if (
    spend.fundNote &&
    spend.lockFirst === FUND_NOTE_FIRSTNAME &&
    spend.height >= CONSENSUS_BATCH_HEIGHT &&
    spend.height < spend.origin + COINBASE_TIMELOCK
  ) {
    return {ok: false, reason: 'fund-maturity'};
  }
  return {ok: true};
};
