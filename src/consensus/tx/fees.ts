/**
 * Bythos minimum fee. Witness words are discounted by `input-fee-divisor`
 * only at and after height 54,000; before that the base fee is doubled.
 */

import {
  BASE_FEE,
  BYTHOS_HEIGHT,
  INPUT_FEE_DIVISOR,
  MIN_FEE,
} from '../constants.js';

export const minimumFee = (
  height: bigint,
  seedWords: bigint,
  witnessWords: bigint,
): bigint => {
  const bythos = height >= BYTHOS_HEIGHT;
  const base = bythos ? BASE_FEE : BASE_FEE * 2n;
  const divisor = bythos ? INPUT_FEE_DIVISOR : 1n;
  const wordFee = seedWords * base + (witnessWords * base) / divisor;
  return wordFee > MIN_FEE ? wordFee : MIN_FEE;
};
