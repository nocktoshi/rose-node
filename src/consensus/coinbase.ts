/**
 * Aletheia coinbase fund split (`check-fund-split`).
 */

import {
  ASERT_HEIGHT,
  emissionAt,
  MAX_COINBASE_SPLIT,
  PROTOCOL_FUND_ADDRESS,
} from './constants.js';
import type {CoinbaseEntry} from '../primitives/page.js';

export const fundShare = (height: bigint): bigint => emissionAt(height) / 5n;

export interface FundCheck {
  readonly ok: boolean;
  readonly reason?: string;
}

/** Page-local fund rule. Fees are checked later, once transactions are applied. */
export const checkFundSplit = (
  height: bigint,
  entries: readonly CoinbaseEntry[],
): FundCheck => {
  if (height < ASERT_HEIGHT) {
    if (entries.length > MAX_COINBASE_SPLIT) {
      return {ok: false, reason: 'coinbase-split-pre-activation-too-many'};
    }
    return {ok: true};
  }
  const expected = fundShare(height);
  const fund = entries.find(entry => entry.id === PROTOCOL_FUND_ADDRESS);
  if (expected === 0n) {
    return fund
      ? {ok: false, reason: 'fund-slot-present-after-tail'}
      : {ok: true};
  }
  if (!fund) return {ok: false, reason: 'missing-protocol-fund'};
  if (fund.coins !== expected) {
    return {ok: false, reason: 'improper-fund-split'};
  }
  return {ok: true};
};

/** Emission plus fees must equal the sum of coinbase outputs. */
export const coinbaseConserves = (
  height: bigint,
  entries: readonly CoinbaseEntry[],
  fees: bigint,
): boolean => {
  const total = entries.reduce((sum, entry) => sum + entry.coins, 0n);
  return total === emissionAt(height) + fees;
};
