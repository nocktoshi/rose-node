/**
 * `hash-proof` — the tip5 hash of a STARK proof (`hoon/common/ztd/four.hoon`),
 * i.e. the Fiat-Shamir transcript hash folded into the block-id.
 *
 *   hash-proof(proof) = squeeze5( sponge( hash-hashable(proof-data) for each
 *                                          object in proof.objects ) )
 *
 * Each `proof-data` object becomes a `hashable` (`hashable-proof-data`),
 * `hash-hashable`s to a 5-belt digest, and that digest is absorbed into a tip5
 * sponge (16-element state, rate 10, Montgomery space). After all objects the
 * sponge is squeezed for 5 belts (`tog` rng). `proof.hashes` is not used.
 *
 * The sponge reuses rose-ts's `permute` / `montify` / `montReduction` (the same
 * permutation that backs `hash-varlen`/`hash-fixed`, validated against the wasm
 * oracle); only the absorb/squeeze loop and the proof-object encodings are new.
 *
 * proof-data variants (`four.hoon`):
 *   %m-root   [hash+p]                     %comp-m  [hash+p leaf+num]
 *   %heights  [leaf+p]                     %puzzle  [hash+comm hash+nonce leaf+len leaf+p]
 *   %codeword/%evals  [fpoly]              %terms/%poly  [bpoly]
 *   %m-pathbf [bpoly path]                 %m-path  [fpoly path]   (leaf tag %m-mpath)
 * each prefixed with `leaf+%tag`. A `bpoly`/`fpoly` `[len dat]` hashes as a mary
 * `[leaf+step leaf+len hash+(hash-belts-list (snip (rip 6 dat)))]` (step 1 for
 * bpoly, 3 for fpoly); a digest `path` hashes as `hash-noun-varlen` of the list.
 */

import {
  digestFromBelts,
  hashNounWholeBelts,
  hashVarlen,
  montify,
  montReduction,
  permute,
  PRIME,
  type DigestBelts,
  type NounTree,
} from '@nockchain/rose-ts/internal';
import {hashPair, leafHash} from './block-id.js';

const STATE_SIZE = 16;
const RATE = 10;
const U64 = (1n << 64n) - 1n;
/** Number of leading proof objects hashed for proof-of-work (`pow-items`). */
const POW_ITEMS = 7;

const asAtom = (n: NounTree): bigint => {
  if (n.tag !== 'atom') throw new TypeError('expected atom, got cell');
  return n.value.value;
};
const asCell = (n: NounTree): readonly [NounTree, NounTree] => {
  if (n.tag === 'atom') throw new TypeError('expected cell, got atom');
  return [n.head, n.tail];
};

/** `@tas` cord → atom value (LSB-first bytes). */
const cord = (s: string): bigint => {
  let v = 0n;
  for (let i = s.length - 1; i >= 0; i--)
    v = (v << 8n) | BigInt(s.charCodeAt(i));
  return v;
};
const TAG = {
  mRoot: cord('m-root'),
  puzzle: cord('puzzle'),
  codeword: cord('codeword'),
  terms: cord('terms'),
  mPath: cord('m-path'),
  mPathbf: cord('m-pathbf'),
  compM: cord('comp-m'),
  evals: cord('evals'),
  heights: cord('heights'),
  poly: cord('poly'),
  mMpath: cord('m-mpath'), // hashable leaf tag used for %m-path
} as const;

const foldTuple = (parts: DigestBelts[]): DigestBelts =>
  parts.reduceRight((acc, part) => hashPair(part, acc));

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

const leafOfAtom = (v: bigint): DigestBelts =>
  digestFromBelts(hashVarlen([1n, v]));

/** `hash-belts-list`: hash a flat belt list (tip5 varlen). */
export const hashBeltsList = (belts: bigint[]): DigestBelts =>
  digestFromBelts(hashVarlen(belts));

/** `bpoly-to-list`: rip 64-bit belts from `dat`, dropping the sentinel chunk. */
const ripBelts = (dat: bigint): bigint[] => {
  const out: bigint[] = [];
  let x = dat;
  while (x > 0n) {
    out.push(x & U64);
    x >>= 64n;
  }
  out.pop(); // snip the high allocation-sentinel chunk
  return out;
};

/** mary hash for a `bpoly`/`fpoly` `[len dat]`: [leaf+step leaf+len hash+belts]. */
export const maryHash = (poly: NounTree, step: bigint): DigestBelts => {
  const [lenNode, datNode] = asCell(poly);
  return foldTuple([
    leafOfAtom(step),
    leafHash(lenNode),
    hashBeltsList(ripBelts(asAtom(datNode))),
  ]);
};

/** `hash-hashable (hashable-noun-digests path)` = `hash-noun-varlen` of the list. */
const nounDigestsHash = (path: NounTree): DigestBelts =>
  digestFromBelts(hashNounWholeBelts(path));

/** `hash-hashable (hashable-proof-data pd)` for one proof object. */
export const proofDataDigest = (pd: NounTree): DigestBelts => {
  const [tag, tail] = asCell(pd);
  const leafTag = leafHash(tag); // leaf+%tag (tag bytes verbatim)
  switch (asAtom(tag)) {
    case TAG.mRoot:
      return hashPair(leafTag, readDigest(tail));
    case TAG.compM: {
      const [p, num] = asCell(tail);
      return foldTuple([leafTag, readDigest(p), leafHash(num)]);
    }
    case TAG.heights:
      return hashPair(leafTag, leafHash(tail));
    case TAG.puzzle: {
      const [comm, r1] = asCell(tail);
      const [nonce, r2] = asCell(r1);
      const [len, p] = asCell(r2);
      return foldTuple([
        leafTag,
        readDigest(comm),
        readDigest(nonce),
        leafHash(len),
        leafHash(p),
      ]);
    }
    case TAG.codeword:
    case TAG.evals:
      return hashPair(leafTag, maryHash(tail, 3n)); // fpoly
    case TAG.terms:
    case TAG.poly:
      return hashPair(leafTag, maryHash(tail, 1n)); // bpoly
    case TAG.mPathbf: {
      const [leaf, path] = asCell(tail);
      return foldTuple([leafTag, maryHash(leaf, 1n), nounDigestsHash(path)]);
    }
    case TAG.mPath: {
      const [leaf, path] = asCell(tail);
      // NB: the hashable leaf tag is %m-mpath, not the object tag %m-path.
      return foldTuple([
        leafOfAtom(TAG.mMpath),
        maryHash(leaf, 3n),
        nounDigestsHash(path),
      ]);
    }
    default:
      throw new Error(`unknown proof-data tag ${asAtom(tag)}`);
  }
};

/** Absorb one 5-belt digest: pad to rate with [1,0…], montify, replace, permute. */
const absorb = (sponge: bigint[], digest: DigestBelts): void => {
  const padded = [
    digest[0],
    digest[1],
    digest[2],
    digest[3],
    digest[4],
    1n,
    0n,
    0n,
    0n,
    0n,
  ];
  for (let i = 0; i < RATE; i++) sponge[i] = montify(padded[i]!);
  permute(sponge);
};

/** proof.objects (`proof = [version objects hashes read-index]`). */
const proofObjects = (proof: NounTree): NounTree => asCell(asCell(proof)[1])[0];

/** Absorb up to `limit` proof objects and squeeze the 5-belt digest. */
const squeezeObjects = (objects: NounTree, limit: number): DigestBelts => {
  const sponge = new Array<bigint>(STATE_SIZE).fill(0n);
  let cur = objects;
  let i = 0;
  while (cur.tag !== 'atom' && i < limit) {
    absorb(sponge, proofDataDigest(cur.head));
    cur = cur.tail;
    i += 1;
  }
  return digestFromBelts(sponge.slice(0, 5).map(montReduction));
};

/** Compute `hash-proof` over a proof noun (`[version objects hashes read-index]`). */
export const hashProof = (proof: NounTree): DigestBelts =>
  squeezeObjects(proofObjects(proof), Number.POSITIVE_INFINITY);

/** `digest-to-atom`: pack a 5-belt digest as a base-PRIME atom. */
export const digestToAtom = (digest: DigestBelts): bigint => {
  let acc = 0n;
  let scale = 1n;
  for (const belt of digest) {
    acc += belt * scale;
    scale *= PRIME;
  }
  return acc;
};

const ZKPOW_V3 = cord('zkpow-v3');
const ZKPOW_V5 = cord('zkpow-v5');
const ZKBLK_V3 = cord('zkblk-v3');
const ZKBLK_V5 = cord('zkblk-v5');

/** Version atom at the head of a ZK proof noun. */
export const proofVersionOf = (proof: NounTree): number =>
  Number(asAtom(asCell(proof)[0]));

const proofTail = (
  proof: NounTree,
): {objects: NounTree; hashes: NounTree; readIndex: NounTree} => {
  const [, afterVersion] = asCell(proof);
  const [objects, afterObjects] = asCell(afterVersion);
  const [hashes, readIndex] = asCell(afterObjects);
  return {objects, hashes, readIndex};
};

/**
 * Digest committed by the block id (`hash-proof-for-block`).
 * `%0`–`%2` are the historical full-proof digest. `%3` domain-separates the
 * version, hashes, and read index. `%5` hashes only object 0.
 */
export const hashProofForBlock = (proof: NounTree): DigestBelts => {
  const version = proofVersionOf(proof);
  if (version === 0 || version === 1 || version === 2) return hashProof(proof);
  const {objects, hashes, readIndex} = proofTail(proof);
  if (version === 5) {
    return foldTuple([
      leafOfAtom(ZKBLK_V5),
      leafOfAtom(BigInt(version)),
      squeezeObjects(objects, 1),
    ]);
  }
  if (version === 3) {
    return foldTuple([
      leafOfAtom(ZKBLK_V3),
      leafOfAtom(BigInt(version)),
      hashProof(proof),
      nounDigestsHash(hashes),
      leafHash(readIndex),
    ]);
  }
  throw new Error(`unsupported proof version %${version}`);
};

/**
 * `proof-to-pow`. `%0`–`%2` hash the first 7 objects. `%3` wraps that digest
 * as `%zkpow-v3`. `%5` hashes object 0 and wraps it as `%zkpow-v5`.
 */
export const proofToPow = (proof: NounTree): bigint => {
  const version = proofVersionOf(proof);
  const limit = version === 5 ? 1 : POW_ITEMS;
  let digest = squeezeObjects(proofObjects(proof), limit);
  if (version === 3) digest = hashPair(leafOfAtom(ZKPOW_V3), digest);
  if (version === 5) digest = hashPair(leafOfAtom(ZKPOW_V5), digest);
  return digestToAtom(digest);
};

/** `rip 5` of a jam: little-endian 32-bit limbs, including a short tail. */
export const rip32 = (bytes: Uint8Array): bigint[] => {
  const out: bigint[] = [];
  for (let i = 0; i < bytes.length; i += 4) {
    let value = 0n;
    const n = Math.min(4, bytes.length - i);
    for (let j = 0; j < n; j++)
      value |= BigInt(bytes[i + j]!) << (8n * BigInt(j));
    out.push(value);
  }
  return out;
};
