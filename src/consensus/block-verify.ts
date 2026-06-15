/**
 * Block-id verification: recompute `compute-digest` over a stored block body and
 * compare it to the block's own `digest`. This is the integrity check the full
 * node performs (`check-digest`) — it requires the STARK proof, so proof-stripped
 * bodies (the storage default) report `stripped` rather than a false mismatch.
 */

import {cueTree, type NounTree} from '@nockchain/rose-ts/internal';
import {computeBlockId, storedBlockId} from './block-id.js';
import {hashProof} from './hash-proof.js';

export type BlockIdResult =
  | {readonly status: 'ok'; readonly blockId: string}
  | {
      readonly status: 'mismatch';
      readonly stored: string;
      readonly computed: string;
    }
  | {readonly status: 'stripped'};

/** Field 2 (`pow`) of a page noun `[version digest pow parent …]`. */
const powField = (page: NounTree): NounTree | undefined => {
  let cur = page;
  for (let i = 0; i < 2; i++) {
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

/** Verify a stored block body (`jam([%heard-block page])`). */
export const verifyBlockBody = (body: Uint8Array): BlockIdResult => {
  const noun = cueTree(body);
  if (!noun || noun.tag === 'atom') {
    return {status: 'mismatch', stored: '(unparseable)', computed: ''};
  }
  return verifyBlockId(noun.tail);
};
