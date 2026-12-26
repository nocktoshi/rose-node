/**
 * Block ("page") primitives.
 *
 * A v1 page (`hoon/common/tx-engine-1.hoon`, `++page`) is the noun:
 *
 *   [version digest pow parent tx-ids coinbase
 *    timestamp epoch-counter target accumulated-work height msg]
 *
 * A v0 page (`tx-engine-0.hoon`) is the same tuple without the leading
 * `version=%1`. Mainnet used v0 pages through height 38,999.
 *
 * where `digest` is the tip5 block-id (computed by the miner as
 * `compute-digest`), `pow` is `(unit proof)`, `tx-ids` is a `(z-set tx-id)`
 * treap, `coinbase` is a z-map of recipients to coins, and `target` /
 * `accumulated-work` are `bignum`s (`[%bn (list u32)]`, LSB 32-bit chunks).
 *
 * Gossip wraps a page as `[%heard-block page]` (see the req-res codec).
 *
 * We index by reading these fields directly — in particular `digest` (the
 * trusted, network-validated block-id) and `accumulated-work` (the fork-choice
 * key). We do **not** recompute the block-id here: `compute-digest` folds in the
 * full STARK `proof` via `hash-proof` (a sponge over polynomial/Merkle proof
 * objects), which is verifier-grade work that belongs with the Hoon-kernel
 * validator. See {@link ../consensus/validator.ts}.
 */

import {
  atom,
  cons,
  cueTree,
  digestFromBelts,
  digestToBase58,
  jamTree,
  UBig,
  type DigestBelts,
  type NounTree,
} from '@nockchain/rose-ts/internal';

/** Which puzzle produced a block, when the pow artifact was present to read. */
export type PuzzleKind = 'zk' | 'ai' | 'none';

export interface CoinbaseEntry {
  /** Base58 lock hash (v1) or hash of the v0 lock. */
  readonly id: string;
  readonly coins: bigint;
  /** v0 coinbase lock noun (`sig`). Absent on v1 pages. */
  readonly lockNoun?: NounTree;
}

/** Gossip announcement head tags (`[%heard-block page]`, etc.). */
export type GossipKind = 'heard-block' | 'heard-tx' | 'heard-elders';

/** A heard transaction announcement (`[%heard-tx raw-tx]`). */
export interface HeardTx {
  /** Transaction id (base58), read from the raw-tx noun. */
  readonly txId: string;
  /** raw-tx format version (1 for v1). */
  readonly version: number;
}

/** A parsed v1 page, with the fields a node needs to index the chain. */
export interface Page {
  /** Page format version (1 for v1). */
  readonly version: number;
  /** tip5 block-id (base58) — the trusted, network-validated identifier. */
  readonly blockId: string;
  /** Whether a proof-of-work artifact is attached (`pow` is `[~ artifact]`). */
  readonly hasPow: boolean;
  /**
   * Puzzle named by the pow artifact. Omitted on synthetic pages that never
   * passed through {@link parsePage}; those skip the exact work and version gates.
   */
  readonly puzzle?: PuzzleKind;
  /** `%4` for AI-PoW, otherwise the ZK proof version. Null when `pow` is `~`. */
  readonly proofVersion?: number | null;
  /** Decoded coinbase outputs. Empty when the map is empty. */
  readonly coinbase?: readonly CoinbaseEntry[];
  /** Jammed page message (field 11). */
  readonly msg?: Uint8Array;
  /** Parent block-id (base58). */
  readonly parent: string;
  /** Included transaction ids (base58), in treap traversal order. */
  readonly txIds: readonly string[];
  /** Number of coinbase recipients (entries in the coinbase z-map). */
  readonly coinbaseRecipients: number;
  /**
   * Block timestamp as stored by the protocol: seconds since the Urbit `@da`
   * calendar epoch (`time-in-secs`, ≈9.2e18 — NOT the Unix epoch). Monotonic,
   * so suitable for ordering; convert to Unix by subtracting the @da-epoch
   * offset if a wall-clock value is needed.
   */
  readonly timestamp: bigint;
  /** Epoch counter. */
  readonly epochCounter: bigint;
  /** Difficulty target (decoded from its bignum). */
  readonly target: bigint;
  /** Cumulative chain work (decoded from its bignum) — the fork-choice key. */
  readonly accumulatedWork: bigint;
  /** Block height. */
  readonly height: bigint;
}

const BN_CORD = 0x6e62n; // %bn — head tag of a bignum noun.

const cord = (s: string): bigint => {
  let packed = 0n;
  for (let i = s.length - 1; i >= 0; i--)
    packed = (packed << 8n) | BigInt(s.charCodeAt(i));
  return packed;
};
const AI_POW = cord('ai-pow');

const asAtom = (n: NounTree): bigint => {
  if (n.tag !== 'atom') throw new TypeError('expected atom, got cell');
  return n.value.value;
};

const asCell = (n: NounTree): readonly [NounTree, NounTree] => {
  if (n.tag === 'atom') throw new TypeError('expected cell, got atom');
  return [n.head, n.tail];
};

/** Decode a cord atom (LSB-first packed bytes) to a string. */
const cordToString = (v: bigint): string => {
  const bytes: number[] = [];
  for (let x = v; x > 0n; x >>= 8n) bytes.push(Number(x & 0xffn));
  return String.fromCharCode(...bytes);
};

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

const digestToId = (n: NounTree): string => digestToBase58(readDigest(n));

/** Reassemble a `bignum` (`[%bn (list u32)]`, LSB chunks) into a bigint. */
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

/** Walk a `ztree` (z-set/z-map) treap, invoking `visit` on each node's `n`. */
const walkZtree = (n: NounTree, visit: (item: NounTree) => void): void => {
  if (n.tag === 'atom') return; // ~ (empty) or %ztree
  const [item, l] = asCell(n);
  const [left, right] = asCell(l);
  visit(item);
  walkZtree(left, visit);
  walkZtree(right, visit);
};

/** Iterate the right-nested tuple fields of a page noun. */
const tupleFields = (n: NounTree, count: number): NounTree[] => {
  const fields: NounTree[] = [];
  let cur = n;
  for (let i = 0; i < count - 1; i++) {
    const [head, tail] = asCell(cur);
    fields.push(head);
    cur = tail;
  }
  fields.push(cur); // final field is the tail itself
  return fields;
};

/** v1 pages start with the atom `version=%1`; v0 pages start with the digest cell. */
const isV1Page = (page: NounTree): boolean =>
  page.tag !== 'atom' &&
  page.head.tag === 'atom' &&
  page.head.value.value === 1n;

/** Parse a page noun (the tail of a `[%heard-block page]` gossip). */
export const parsePage = (page: NounTree): Page => {
  const v1 = isV1Page(page);
  const fields = tupleFields(page, v1 ? 12 : 11);
  const offset = v1 ? 1 : 0;
  const digest = fields[offset]!;
  const pow = fields[offset + 1]!;
  const parent = fields[offset + 2]!;
  const txIds = fields[offset + 3]!;
  const coinbase = fields[offset + 4]!;
  const timestamp = fields[offset + 5]!;
  const epochCounter = fields[offset + 6]!;
  const target = fields[offset + 7]!;
  const accumulatedWork = fields[offset + 8]!;
  const height = fields[offset + 9]!;
  const msg = fields[offset + 10]!;

  const ids: string[] = [];
  walkZtree(txIds, item => ids.push(digestToId(item)));

  const coinbaseEntries: CoinbaseEntry[] = [];
  walkZtree(coinbase, item => {
    if (item.tag === 'atom') return;
    const [key, val] = asCell(item);
    coinbaseEntries.push({
      id: entryId(key),
      coins: asAtom(val),
      ...(v1 ? {} : {lockNoun: key}),
    });
  });
  const classified = classifyPow(pow);

  return {
    version: v1 ? 1 : 0,
    blockId: digestToId(digest),
    hasPow: pow.tag !== 'atom',
    puzzle: classified.puzzle,
    proofVersion: classified.proofVersion,
    parent: digestToId(parent),
    txIds: ids,
    coinbaseRecipients: coinbaseEntries.length,
    coinbase: coinbaseEntries,
    timestamp: asAtom(timestamp),
    epochCounter: asAtom(epochCounter),
    target: mergeBignum(target),
    accumulatedWork: mergeBignum(accumulatedWork),
    height: asAtom(height),
    msg: jamTree(msg),
  };
};

const entryId = (key: NounTree): string => {
  try {
    return digestToId(key);
  } catch {
    return key.tag === 'atom' ? asAtom(key).toString(16) : 'unknown';
  }
};

/** `(unit pow-artifact)` → puzzle kind and proof version. */
export const classifyPow = (
  pow: NounTree,
): {puzzle: PuzzleKind; proofVersion: number | null} => {
  if (pow.tag === 'atom') return {puzzle: 'none', proofVersion: null};
  const artifact = pow.tail;
  if (artifact.tag === 'atom') return {puzzle: 'zk', proofVersion: null};
  const head = asAtom(artifact.head);
  if (head === AI_POW) return {puzzle: 'ai', proofVersion: 4};
  return {puzzle: 'zk', proofVersion: Number(head)};
};

/** Read the head tag of a gossip message (`%heard-block`, etc.). */
export const gossipKind = (message: Uint8Array): GossipKind | null => {
  const noun = cueTree(message);
  if (!noun || noun.tag === 'atom') return null;
  const tag = cordToString(asAtom(noun.head));
  return tag === 'heard-block' || tag === 'heard-tx' || tag === 'heard-elders'
    ? tag
    : null;
};

/**
 * Parse a `[%heard-block page]` gossip message into a {@link Page}. Throws if
 * the message is not a heard-block announcement.
 */
export const parseHeardBlock = (message: Uint8Array): Page => {
  const noun = cueTree(message);
  if (!noun || noun.tag === 'atom') throw new Error('gossip is not a cell');
  const tag = cordToString(asAtom(noun.head));
  if (tag !== 'heard-block') {
    throw new Error(`expected %heard-block, got %${tag}`);
  }
  return parsePage(noun.tail);
};

/**
 * Parse a `[%heard-tx raw-tx]` gossip message. The tx-id is read directly from
 * the raw-tx noun — v1 is `[%1 tx-id ...]` (tx-id at index 1), v0 is
 * `[tx-id ...]` (tx-id is the head). Throws if not a heard-tx announcement.
 */
export const parseHeardTx = (message: Uint8Array): HeardTx => {
  const noun = cueTree(message);
  if (!noun || noun.tag === 'atom') throw new Error('gossip is not a cell');
  const tag = cordToString(asAtom(noun.head));
  if (tag !== 'heard-tx') throw new Error(`expected %heard-tx, got %${tag}`);

  const [head, tail] = asCell(noun.tail);
  if (head.tag === 'atom') {
    const version = Number(asAtom(head)); // v1: [%1 tx-id ...]
    if (version !== 1) throw new Error(`unsupported raw-tx version ${version}`);
    return {txId: digestToId(asCell(tail)[0]), version};
  }
  return {txId: digestToId(head), version: 0}; // v0: [tx-id ...]
};

/**
 * Return a `[%heard-block page]` body with the proof-of-work proof removed:
 * `pow` (field 2 of the page, a `(unit proof)`) is set to `~`. The block-id
 * (the `digest` field) is untouched, so the result still parses to the same
 * block — only the bulky STARK proof is dropped. Used to prune block bodies for
 * index-only storage. Non-block / non-cell inputs are returned unchanged.
 */
export const stripPageProof = (message: Uint8Array): Uint8Array => {
  try {
    const noun = cueTree(message);
    if (!noun || noun.tag === 'atom') return message;
    if (cordToString(asAtom(noun.head)) !== 'heard-block') return message;

    const page = noun.tail;
    const strippedPage = isV1Page(page)
      ? (() => {
          const [version, afterVersion] = asCell(page);
          const [digest, afterDigest] = asCell(afterVersion);
          const [, afterPow] = asCell(afterDigest); // drop the pow field
          return cons(version, cons(digest, cons(atom(UBig.zero()), afterPow)));
        })()
      : (() => {
          const [digest, afterDigest] = asCell(page);
          const [, afterPow] = asCell(afterDigest);
          return cons(digest, cons(atom(UBig.zero()), afterPow));
        })();
    return jamTree(cons(noun.head, strippedPage));
  } catch {
    return message; // not a cueable heard-block — leave untouched
  }
};
