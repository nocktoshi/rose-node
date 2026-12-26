/**
 * AI-PoW artifact checks. Confirms the `%ai-pow` tag, nonce, and certificate
 * size. Recursive certificate verification is a separate consensus step.
 */

import {cueTree, jamTree, type NounTree} from '@nockchain/rose-ts/internal';
import type {ValidationResult} from './validator.js';

const MAX_ATOM_BYTES = 1_048_576;
const MAX_CERT_BYTES = 150_000;
const AI_POW = (() => {
  let c = 0n;
  const s = 'ai-pow';
  for (let i = s.length - 1; i >= 0; i--)
    c = (c << 8n) | BigInt(s.charCodeAt(i));
  return c;
})();

const fail = (reason: string): ValidationResult => ({ok: false, reason});

const asAtom = (n: NounTree): bigint => {
  if (n.tag !== 'atom') throw new TypeError('expected atom');
  return n.value.value;
};

const asCell = (n: NounTree): readonly [NounTree, NounTree] => {
  if (n.tag === 'atom') throw new TypeError('expected cell');
  return [n.head, n.tail];
};

const atomBytes = (n: NounTree): number => {
  if (n.tag !== 'atom') return Number.POSITIVE_INFINITY;
  const v = n.value.value;
  if (v === 0n) return 0;
  return Math.ceil(v.toString(2).length / 8);
};

const proofFromBody = (body: Uint8Array): NounTree | undefined => {
  const noun = cueTree(body);
  if (!noun || noun.tag === 'atom') return undefined;
  const page = noun.tail;
  const v1 =
    page.tag !== 'atom' &&
    page.head.tag === 'atom' &&
    page.head.value.value === 1n;
  let cur = page;
  for (let i = 0; i < (v1 ? 2 : 1); i++) {
    if (cur.tag === 'atom') return undefined;
    cur = cur.tail;
  }
  if (cur.tag === 'atom') return undefined;
  const pow = cur.head;
  if (pow.tag === 'atom') return undefined;
  return pow.tail;
};

/** Check that an AI block carries a well-formed `%ai-pow` artifact. */
export const verifyAiPow = (body: Uint8Array): ValidationResult => {
  let artifact: NounTree | undefined;
  try {
    artifact = proofFromBody(body);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
  if (!artifact || artifact.tag === 'atom') return fail('ai artifact missing');
  const [tag, rest] = asCell(artifact);
  if (asAtom(tag) !== AI_POW) return fail('ai artifact tag');
  const [nonce, certificate] = asCell(rest);
  if (nonce.tag !== 'atom' || asAtom(nonce) === 0n) {
    return fail('ai nonce missing');
  }
  if (atomBytes(nonce) > MAX_ATOM_BYTES) return fail('ai nonce too large');
  const certBytes = jamTree(certificate).byteLength;
  if (certBytes === 0 || certBytes >= MAX_CERT_BYTES) {
    return fail('ai certificate size');
  }
  return {ok: true};
};
