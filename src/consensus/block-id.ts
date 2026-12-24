/**
 * Block-id recomputation — the node's `compute-digest` (tx-engine-1.hoon).
 *
 *   compute-digest(page) = hash-hashable(hashable-digest(page))
 *   hashable-digest      = [pow-part, hashable-block-commitment]
 *   pow-part             = pow=~  ? leaf+~
 *                                 : [leaf+~  hash+(hash-proof proof)]
 *   block-commitment     = :*  hash+parent
 *                              hash+(hash-hashable (hashable-tx-ids tx-ids))
 *                              hash+(hash:coinbase-split coinbase)
 *                              leaf+timestamp  leaf+epoch-counter
 *                              leaf+target     leaf+accumulated-work
 *                              leaf+height     leaf+msg
 *                          ==
 *
 * `hash-hashable` over this tree reduces to two tip5 primitives:
 *  - a pair `[a b]` → `hash-ten-cell` = {@link hashPair} (tip5 `hash-fixed`),
 *  - a `leaf+noun` → `hash-noun-varlen` = {@link leafHash} (tip5 `hash-varlen`),
 *  - a `hash+digest` → the digest itself (pass-through).
 *
 * Both primitives are reused from rose-ts (validated against the wasm oracle),
 * so only the *tree shape* is implemented here. The one heavy dependency is
 * `hash-proof` over the STARK proof (see {@link ./hash-proof.ts}); the entire
 * commitment is computable without it.
 */

import {
  atom,
  digestFromBelts,
  digestToBase58,
  hashFixed,
  hashNounWholeBelts,
  hashVarlen,
  jamTree,
  UBig,
  type DigestBelts,
  type NounTree,
} from '@nockchain/rose-ts/internal';
import {hashBeltsList, hashProofForBlock, rip32} from './hash-proof.js';

const asAtom = (n: NounTree): bigint => {
  if (n.tag !== 'atom') throw new TypeError('expected atom, got cell');
  return n.value.value;
};
const asCell = (n: NounTree): readonly [NounTree, NounTree] => {
  if (n.tag === 'atom') throw new TypeError('expected cell, got atom');
  return [n.head, n.tail];
};

/** `hash-ten-cell`: hash two child digests together (tip5 fixed hash). */
export const hashPair = (a: DigestBelts, b: DigestBelts): DigestBelts =>
  digestFromBelts(hashFixed([...a, ...b]));

/** `hash-noun-varlen` of an arbitrary noun (`leaf+noun`). */
export const leafHash = (noun: NounTree): DigestBelts =>
  digestFromBelts(hashNounWholeBelts(noun));

/** `leaf+~` — hash of the atom 0. */
const LEAF_NIL: DigestBelts = digestFromBelts(hashVarlen([1n, 0n]));

/** Read a tip5 noun-digest (`[b0 b1 b2 b3 b4]`) into 5 belts. */
const readDigest = (n: NounTree): DigestBelts => {
  const belts: bigint[] = [];
  let cur = n;
  for (let i = 0; i < 4; i++) {
    const [head, tail] = asCell(cur);
    belts.push(asAtom(head));
    cur = tail;
  }
  belts.push(asAtom(cur));
  return digestFromBelts(belts);
};

/** Right-fold a tuple's element digests: `:* a b … z ==` → pair(a, pair(b, …z)). */
const foldTuple = (parts: DigestBelts[]): DigestBelts =>
  parts.reduceRight((acc, part) => hashPair(part, acc));

/**
 * `hash-hashable (hashable-tx-ids tx-ids)` — the tx-id `z-set` treap. A node is
 * `[n=tx-id l=ztree r=ztree]`; an empty set is the atom `~`.
 */
const hashTxIds = (n: NounTree): DigestBelts => {
  if (n.tag === 'atom') return leafHash(n);
  const [item, rest] = asCell(n);
  const [left, right] = asCell(rest);
  return hashPair(
    readDigest(item),
    hashPair(hashTxIds(left), hashTxIds(right)),
  );
};

/**
 * `hash:sig` (`tx-engine-0`) — `[leaf+m hashable-pubkeys]`. Each pubkey hashes
 * as `hash+(hash:schnorr-pubkey pk)` = `leaf+pk`.
 */
const hashPubkeys = (n: NounTree): DigestBelts => {
  if (n.tag === 'atom') return leafHash(n);
  const [item, rest] = asCell(n);
  const [left, right] = asCell(rest);
  return hashPair(
    leafHash(item),
    hashPair(hashPubkeys(left), hashPubkeys(right)),
  );
};

const hashSig = (sig: NounTree): DigestBelts => {
  const [m, pubkeys] = asCell(sig);
  return hashPair(leafHash(m), hashPubkeys(pubkeys));
};

/**
 * `hash:coinbase-split`. A z-map node is
 * `[[key val] l=ztree r=ztree]`. v1 keys are lock-hash digests
 * (`[hash+key leaf+val]`); v0 keys are `$sig` locks (`[hashable:sig leaf+val]`).
 */
const hashCoinbase = (n: NounTree, v1: boolean): DigestBelts => {
  if (n.tag === 'atom') return leafHash(n);
  const [entry, rest] = asCell(n);
  const [key, val] = asCell(entry);
  const [left, right] = asCell(rest);
  const keyHash = v1 ? readDigest(key) : hashSig(key);
  return hashPair(
    hashPair(keyHash, leafHash(val)),
    hashPair(hashCoinbase(left, v1), hashCoinbase(right, v1)),
  );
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

/** Computes `hash-proof` over a v0 proof noun (the STARK Fiat-Shamir transcript). */
export type HashProofFn = (proof: NounTree) => DigestBelts;

/** The block commitment digest (`hashable-block-commitment`) — needs no proof. */
export const computeBlockCommitment = (page: NounTree): DigestBelts => {
  const f = pageFields(page);
  const o =
    page.tag !== 'atom' &&
    page.head.tag === 'atom' &&
    page.head.value.value === 1n
      ? 1
      : 0;
  // v1: [version, digest, pow, parent, tx-ids, coinbase, timestamp, epoch,
  //      target, accumulated-work, height, msg]
  // v0: the same tuple without the leading version.
  return foldTuple([
    readDigest(f[o + 2]!), // hash+parent
    hashTxIds(f[o + 3]!), // hash+(hash-hashable tx-ids)
    hashCoinbase(f[o + 4]!, o === 1), // hash+(hash coinbase)
    leafHash(f[o + 5]!), // leaf+timestamp
    leafHash(f[o + 6]!), // leaf+epoch-counter
    leafHash(f[o + 7]!), // leaf+target
    leafHash(f[o + 8]!), // leaf+accumulated-work
    leafHash(f[o + 9]!), // leaf+height
    leafHash(f[o + 10]!), // leaf+msg
  ]);
};

const cordAtom = (s: string): bigint => {
  let v = 0n;
  for (let i = s.length - 1; i >= 0; i--)
    v = (v << 8n) | BigInt(s.charCodeAt(i));
  return v;
};
const AI_POW = cordAtom('ai-pow');
const BYTES = cordAtom('bytes');
const AI_POW_MAX_NONCE = 1_048_576n;
const AI_POW_MAX_CERT = 150_000n;
const AI_POW_MAX_JAM = 4_194_304;

const atomBytes = (value: bigint): number => {
  let n = 0;
  let x = value;
  while (x > 0n) {
    n += 1;
    x >>= 8n;
  }
  return n;
};

/** Cheap shape check from `ai-pow-artifact-resource-ok`. */
const aiResourceOk = (artifact: NounTree): boolean => {
  if (artifact.tag === 'atom') return false;
  const [tag, tail] = asCell(artifact);
  if (asAtom(tag) !== AI_POW || tail.tag === 'atom') return false;
  const [nonce, cert] = asCell(tail);
  if (nonce.tag === 'atom') return false;
  const [lenNode, dataNode] = asCell(nonce);
  const len = asAtom(lenNode);
  if (len === 0n || len > AI_POW_MAX_NONCE) return false;
  if (dataNode.tag !== 'atom') return false;
  if (BigInt(atomBytes(asAtom(dataNode))) > len) return false;
  return certHasCompact(cert);
};

const certHasCompact = (cert: NounTree): boolean => {
  let cur = cert;
  for (let i = 0; i < 6; i++) {
    if (cur.tag === 'atom') return false;
    cur = asCell(cur)[1];
  }
  if (cur.tag === 'atom') return false;
  const [btag, rest] = asCell(cur);
  if (asAtom(btag) !== BYTES || rest.tag === 'atom') return false;
  const [clen, cdata] = asCell(rest);
  const len = asAtom(clen);
  if (cdata.tag !== 'atom') return false;
  return len < AI_POW_MAX_CERT && BigInt(atomBytes(asAtom(cdata))) <= len;
};

/** Pow half of the block id. Historical `%0`–`%2` proofs match `hash-proof`. */
const powDigest = (pow: NounTree): DigestBelts => {
  if (pow.tag === 'atom') return leafHash(pow);
  const artifact = asCell(pow)[1];
  if (artifact.tag !== 'atom' && asAtom(asCell(artifact)[0]) === AI_POW) {
    const tag = leafHash(atom(UBig.from(AI_POW)));
    if (!aiResourceOk(artifact)) return hashPair(tag, LEAF_NIL);
    const jammed = jamTree(artifact);
    if (jammed.byteLength > AI_POW_MAX_JAM) return hashPair(tag, LEAF_NIL);
    return hashPair(tag, hashBeltsList(rip32(jammed)));
  }
  return hashPair(LEAF_NIL, hashProofForBlock(artifact));
};

/**
 * Recompute the block-id of a page noun. `hashProof` is accepted so existing
 * callers keep compiling; the versioned digest is {@link hashProofForBlock}.
 */
export const computeBlockIdBelts = (
  page: NounTree,
  hashProof: HashProofFn,
): DigestBelts => {
  void hashProof;
  const fields = pageFields(page);
  const o =
    page.tag !== 'atom' &&
    page.head.tag === 'atom' &&
    page.head.value.value === 1n
      ? 1
      : 0;
  return hashPair(powDigest(fields[o + 1]!), computeBlockCommitment(page));
};

export const computeBlockId = (
  page: NounTree,
  hashProof: HashProofFn,
): string => digestToBase58(computeBlockIdBelts(page, hashProof));

/** The block-id stored in the page (`digest`), as base58. */
export const storedBlockId = (page: NounTree): string => {
  const fields = pageFields(page);
  const o =
    page.tag !== 'atom' &&
    page.head.tag === 'atom' &&
    page.head.value.value === 1n
      ? 1
      : 0;
  return digestToBase58(readDigest(fields[o]!));
};
