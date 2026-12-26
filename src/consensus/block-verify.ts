/**
 * Block-id verification: recompute `compute-digest` over a stored block body and
 * compare it to the block's own `digest`. This is the integrity check the full
 * node performs (`check-digest`) — it requires the STARK proof, so proof-stripped
 * bodies (the storage default) report `stripped` rather than a false mismatch.
 */

import {cueTree, type NounTree} from '@nockchain/rose-ts/internal';
import {computeBlockId, storedBlockId} from './block-id.js';
import {hashProof} from './hash-proof.js';
import {verifyPow, type PowCheckResult} from './pow.js';

export type BlockIdResult =
  | {readonly status: 'ok'; readonly blockId: string}
  | {
      readonly status: 'mismatch';
      readonly stored: string;
      readonly computed: string;
    }
  | {readonly status: 'stripped'};

/** `pow` of a page noun: v1 `[version digest pow …]`, v0 `[digest pow …]`. */
const powField = (page: NounTree): NounTree | undefined => {
  const v1 =
    page.tag !== 'atom' &&
    page.head.tag === 'atom' &&
    page.head.value.value === 1n;
  let cur = page;
  const skip = v1 ? 2 : 1;
  for (let i = 0; i < skip; i++) {
    if (cur.tag === 'atom') return undefined;
    cur = cur.tail;
  }
  return cur.tag === 'atom' ? undefined : cur.head;
};

/** Recompute and check the block-id of a page noun. */
export const verifyBlockId = (page: NounTree): BlockIdResult => {
  const pow = powField(page);
  // pow=~ (atom) means the proof was stripped — can't recompute the with-proof id.
  if (!pow || pow.tag === 'atom') return {status: 'stripped'};
  const stored = storedBlockId(page);
  const computed = computeBlockId(page, hashProof);
  return stored === computed
    ? {status: 'ok', blockId: stored}
    : {status: 'mismatch', stored, computed};
};

export interface BlockCheck {
  readonly id: BlockIdResult;
  readonly pow: PowCheckResult;
}

/**
 * Verify a stored block body (`jam([%heard-block page])`): recompute its
 * block-id (`check-digest`) and check the proof's puzzle + difficulty
 * (`check-pow`, minus the STARK soundness proof).
 */
export const verifyBlockBody = (body: Uint8Array): BlockCheck => {
  const noun = cueTree(body);
  if (!noun || noun.tag === 'atom') {
    return {
      id: {status: 'mismatch', stored: '(unparseable)', computed: ''},
      pow: {status: 'no-proof'},
    };
  }
  return verifyCuedBlock(noun.tail);
};

/** Same checks as {@link verifyBlockBody}, on a page noun that is already cued. */
export const verifyCuedBlock = (page: NounTree): BlockCheck => ({
  id: verifyBlockId(page),
  pow: verifyPow(page),
});
