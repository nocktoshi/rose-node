/**
 * Proof-of-work verification (the cheap, non-STARK parts of `check-pow`,
 * `hoon/apps/dumbnet/inner.hoon`):
 *
 *  - **puzzle**: the proof's first object is a `%puzzle` whose `commitment`
 *    equals this block's `block-commitment` and whose `len` is `pow-len` (64).
 *    This binds the proof to *this exact block* (a stolen proof fails).
 *  - **target**: `proof-to-pow(proof) ≤ target`, i.e. the proof's PoW hash meets
 *    the block's difficulty (real work was expended).
 *
 * It does NOT run `verify:nv` (the STARK soundness check), which needs the
 * zkvm verifier — see {@link ./validator.ts}. Puzzle + target are the checks the
 * node does *before* the expensive STARK verify and catch malformed / stolen /
 * under-difficulty blocks.
 */

import {type NounTree} from '@nockchain/rose-ts/internal';
import {computeBlockCommitment} from './block-id.js';
import {proofToPow} from './hash-proof.js';

const POW_LEN = 64n;

const asAtom = (n: NounTree): bigint => {
  if (n.tag !== 'atom') throw new TypeError('expected atom, got cell');
  return n.value.value;
};
const asCell = (n: NounTree): readonly [NounTree, NounTree] => {
  if (n.tag === 'atom') throw new TypeError('expected cell, got atom');
  return [n.head, n.tail];
};

const cord = (s: string): bigint => {
  let v = 0n;
  for (let i = s.length - 1; i >= 0; i--)
    v = (v << 8n) | BigInt(s.charCodeAt(i));
  return v;
};
const PUZZLE = cord('puzzle');
const BN_CORD = 0x6e62n; // %bn

const readDigestBelts = (n: NounTree): bigint[] => {
  const belts: bigint[] = [];
  let cur = n;
  for (let i = 0; i < 4; i++) {
    const [head, tail] = asCell(cur);
    belts.push(asAtom(head));
    cur = tail;
  }
  belts.push(asAtom(cur));
  return belts;
};

/** Reassemble a `bignum` `[%bn (list u32)]` (LSB 32-bit chunks) into a bigint. */
const mergeBignum = (n: NounTree): bigint => {
  const [tag, list] = asCell(n);
  if (asAtom(tag) !== BN_CORD) throw new TypeError('expected %bn bignum');
  let result = 0n;
  let shift = 0n;
  let cur = list;
  while (cur.tag !== 'atom') {
    result |= asAtom(cur.head) << shift;
    shift += 32n;
    cur = cur.tail;
  }
  return result;
};

const pageFields = (page: NounTree): NounTree[] => {
  const v1 =
    page.tag !== 'atom' &&
    page.head.tag === 'atom' &&
    page.head.value.value === 1n;
  const count = v1 ? 12 : 11;
  const fields: NounTree[] = [];
  let cur = page;
  for (let i = 0; i < count - 1; i++) {
    const [head, tail] = asCell(cur);
    fields.push(head);
    cur = tail;
  }
  fields.push(cur);
  return fields;
};

export interface PowCheckResult {
  /**
   * ok = ZK puzzle + target valid.
   * ai-unverified = an `%ai-pow` artifact; the block id is checked elsewhere
   * and the jackpot needs the Rust verifier.
   * no-proof = stripped/absent.
   */
  readonly status:
    | 'ok'
    | 'no-proof'
    | 'bad-puzzle'
    | 'bad-target'
    | 'ai-unverified';
  readonly proofHash?: bigint;
  readonly target?: bigint;
}

const AI_POW = cord('ai-pow');

/** Verify the puzzle-commitment + difficulty-target of a page's proof. */
export const verifyPow = (page: NounTree): PowCheckResult => {
  const f = pageFields(page);
  const o =
    page.tag !== 'atom' &&
    page.head.tag === 'atom' &&
    page.head.value.value === 1n
      ? 1
      : 0;
  const pow = f[o + 1]!;
  if (pow.tag === 'atom') return {status: 'no-proof'};

  const proof = pow.tail; // [~ artifact] → artifact
  if (proof.tag !== 'atom' && asAtom(asCell(proof)[0]) === AI_POW) {
    return {status: 'ai-unverified', target: mergeBignum(f[o + 7]!)};
  }
  const objects = asCell(asCell(proof)[1])[0]; // proof.objects
  if (objects.tag === 'atom') return {status: 'bad-puzzle'};

  // objects[0] must be [%puzzle commitment nonce len p].
  const puzzle = objects.head;
  const [tag, a1] = asCell(puzzle);
  if (asAtom(tag) !== PUZZLE) return {status: 'bad-puzzle'};
  const [commitment, a2] = asCell(a1);
  const [, a3] = asCell(a2); // skip nonce
  const len = asAtom(asCell(a3)[0]);

  const want = computeBlockCommitment(page);
  const got = readDigestBelts(commitment);
  const puzzleOk = len === POW_LEN && got.every((b, i) => b === want[i]);
  if (!puzzleOk) return {status: 'bad-puzzle'};

  const proofHash = proofToPow(proof);
  const target = mergeBignum(f[o + 7]!);
  return proofHash <= target
    ? {status: 'ok', proofHash, target}
    : {status: 'bad-target', proofHash, target};
};
