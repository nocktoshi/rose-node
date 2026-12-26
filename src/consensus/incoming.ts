/**
 * Ingest checks that stay off the expensive proof path.
 *
 * Sync stores a block after cheap structural checks. Block-id recompute,
 * puzzle/target, STARK verification, and state-transition checks run
 * afterward as warnings so download is not gated on proof CPU.
 */

import {verifyStarkProof} from '@nockchain/rose-ts';
import {cueTree, type NounTree} from '@nockchain/rose-ts/internal';
import type {Page} from '../primitives/page.js';
import type {BlockStore} from '../storage/provider.js';
import {verifyBlockBody, verifyCuedBlock} from './block-verify.js';
import {verifyAiPow} from './ai-pow.js';
import {jamBodyHasProof} from './jam-proof.js';
import {decodeHeardTx, type DecodedTx} from './tx/decode.js';
import {
  IndexValidator,
  type ParentRef,
  type ValidationResult,
  type Validator,
} from './validator.js';

export interface IncomingTx {
  readonly txId: string;
  readonly body: Uint8Array;
}

const ok: ValidationResult = {ok: true};
const fail = (reason: string): ValidationResult => ({ok: false, reason});

const defaultValidator = new IndexValidator();

const pageNoun = (body: Uint8Array) => {
  const noun = cueTree(body);
  if (!noun || noun.tag === 'atom') return undefined;
  return noun.tail;
};

const proofFromPage = (page: NounTree): NounTree | undefined => {
  if (!page || page.tag === 'atom') return undefined;
  const v1 = page.head.tag === 'atom' && page.head.value.value === 1n;
  let cur: NounTree = page;
  const skip = v1 ? 2 : 1;
  for (let i = 0; i < skip; i++) {
    if (cur.tag === 'atom') return undefined;
    cur = cur.tail;
  }
  if (cur.tag === 'atom') return undefined;
  const pow = cur.head;
  if (pow.tag === 'atom') return undefined;
  return pow.tail;
};

const cueBodyHasProof = (body: Uint8Array): boolean => {
  const page = pageNoun(body);
  if (!page || page.tag === 'atom') return false;
  const v1 = page.head.tag === 'atom' && page.head.value.value === 1n;
  let cur: NounTree = page;
  const skip = v1 ? 2 : 1;
  for (let i = 0; i < skip; i++) {
    if (cur.tag === 'atom') return false;
    cur = cur.tail;
  }
  return cur.tag !== 'atom' && cur.head.tag !== 'atom';
};

/** True when a stored body still carries the proof needed to recompute its id. */
export const bodyHasProof = (body: Uint8Array): boolean => {
  try {
    return jamBodyHasProof(body);
  } catch {
    try {
      return cueBodyHasProof(body);
    } catch {
      return false;
    }
  }
};

const checkTxs = (
  page: Page,
  txs: readonly IncomingTx[],
  decoded?: readonly (DecodedTx | null)[],
): ValidationResult => {
  if (txs.length === 0) return ok;
  if (txs.length !== page.txIds.length) {
    return fail(
      `tx count ${txs.length} does not match page ${page.txIds.length}`,
    );
  }
  const byId = new Map(txs.map(tx => [tx.txId, tx]));
  for (const [i, txId] of page.txIds.entries()) {
    const bundled = byId.get(txId);
    if (!bundled) return fail(`missing bundled tx ${txId}`);
    const decodedTx = decoded?.[i] ?? decodeHeardTx(bundled.body, page);
    if (!decodedTx) return fail(`tx ${txId} did not decode`);
    if (decodedTx.record.txId !== txId) {
      return fail(
        `tx id mismatch: envelope ${txId} decoded ${decodedTx.record.txId}`,
      );
    }
  }
  return ok;
};

/**
 * Cheap ingest gate. Proof soundness and state transitions are checked later
 * by {@link verifyBlockProof} and the background verifier.
 */
export const verifyIncomingBlock = (
  body: Uint8Array,
  page: Page,
  parent: ParentRef | undefined,
  store: BlockStore,
  txs: readonly IncomingTx[] = [],
  decoded?: readonly (DecodedTx | null)[],
  validator: Validator = defaultValidator,
): ValidationResult => {
  if (!bodyHasProof(body)) return fail('proof missing');

  const structural = validator.validate(page, parent, store);
  if (!structural.ok) return structural;

  return checkTxs(page, txs, decoded);
};

export interface ProofCheck {
  readonly ok: boolean;
  readonly pending?: boolean;
  readonly reason?: string;
}

/**
 * Expensive proof checks, run after the block is stored. State transitions
 * run in the same background pass.
 */
export const verifyBlockProof = (body: Uint8Array, page: Page): ProofCheck => {
  let checked;
  let pageNounTree: NounTree | undefined;
  try {
    const noun = cueTree(body);
    if (!noun || noun.tag === 'atom') {
      checked = verifyBlockBody(body);
    } else {
      pageNounTree = noun.tail;
      checked = verifyCuedBlock(pageNounTree);
    }
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  if (checked.id.status === 'stripped' || checked.pow.status === 'no-proof') {
    return {ok: false, reason: 'proof missing'};
  }
  if (checked.id.status !== 'ok') {
    return {
      ok: false,
      reason: `block-id mismatch: stored ${checked.id.stored} != computed ${checked.id.computed}`,
    };
  }
  if (checked.id.blockId !== page.blockId) {
    return {ok: false, reason: 'parsed block-id does not match verified body'};
  }
  if (page.puzzle === 'zk') {
    if (checked.pow.status !== 'ok') {
      return {ok: false, reason: `pow ${checked.pow.status}`};
    }
    const proof = pageNounTree ? proofFromPage(pageNounTree) : undefined;
    if (!proof || !verifyStarkProof(proof)) {
      return {ok: false, reason: 'stark proof rejected'};
    }
    return {ok: true};
  }
  if (page.puzzle === 'ai') {
    const ai = verifyAiPow(body);
    if (!ai.ok) return {ok: false, reason: ai.reason};
    return {ok: true};
  }
  return {ok: false, reason: 'block has no puzzle'};
};
