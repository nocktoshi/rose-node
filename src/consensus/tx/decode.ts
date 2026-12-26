/**
 * Turn a heard-tx noun into the records LMDB already knows how to store.
 * The walk follows the v1 raw-tx shape `[ %1 id spends ]`. A spend is
 * `[%0 signature seeds fee]` or `[%1 witness seeds fee]`, and each seed is
 * `[output-source lock-root note-data gift parent-hash]`.
 */

import {
  atom,
  cons,
  cueTree,
  digestFromBase58,
  digestFromBelts,
  digestToBase58,
  jamTree,
  toWire,
  UBig,
  type DigestBelts,
  type NounTree,
} from '@nockchain/rose-ts/internal';
import {
  hashSeedsV1Digest,
  lockFromList,
  lockHash,
  nameV1,
  noteHash,
  pkhSingle,
  rawTxTotalFees,
  rawTxV1Outputs,
  spendConditionNewPkh,
  txEngineSettingsV1BythosDefault,
  type Digest,
  type NoteData,
  type NoteV1,
  type RawTxV1,
} from '@nockchain/rose-ts';
import {COINBASE_TIMELOCK} from '../constants.js';
import type {Page} from '../../primitives/page.js';
import type {BlockStore, NoteRecord} from '../../storage/provider.js';
import type {TxRecord} from './record.js';
import {coinbaseNoteV0, decodeRawTxV0, isV0RawTx} from './v0.js';

export interface DecodedTx {
  readonly record: TxRecord;
  readonly spent: readonly string[];
  readonly created: readonly NoteRecord[];
}

const asAtom = (n: NounTree): bigint => {
  if (n.tag !== 'atom') throw new TypeError('expected atom');
  return n.value.value;
};

const asCell = (n: NounTree): readonly [NounTree, NounTree] => {
  if (n.tag === 'atom') throw new TypeError('expected cell');
  return [n.head, n.tail];
};

const cord = (s: string): NounTree => {
  let value = 0n;
  for (let i = s.length - 1; i >= 0; i--) {
    value = (value << 8n) | BigInt(s.charCodeAt(i));
  }
  return atom(UBig.from(value));
};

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

const digestId = (n: NounTree): string => digestToBase58(readDigest(n));

const walkZtree = (n: NounTree, visit: (item: NounTree) => void): void => {
  if (n.tag === 'atom') return;
  const [item, rest] = asCell(n);
  const [left, right] = asCell(rest);
  visit(item);
  walkZtree(left, visit);
  walkZtree(right, visit);
};

const tuple = (n: NounTree, count: number): NounTree[] => {
  const fields: NounTree[] = [];
  let cur = n;
  for (let i = 0; i < count - 1; i++) {
    const [head, tail] = asCell(cur);
    fields.push(head);
    cur = tail;
  }
  fields.push(cur);
  return fields;
};

export const noteKey = (first: string, last: string): string =>
  `${first}.${last}`;

/** Note first-name: `hash(true, lock-root)`. The source only affects the last name. */
export const noteFirstName = (lockRoot: string): string =>
  nameV1(lockRoot, {hash: lockRoot, is_coinbase: false}).first;

const isDigest = (value: string): boolean => {
  try {
    digestFromBase58(value);
    return true;
  } catch {
    return false;
  }
};

/**
 * Locks to scan for a balance query. Nockscan "addresses" are single-sig
 * pubkey hashes; notes are stored under the first-name of that lock. A query
 * that is already a first-name or a coinbase lock id is kept as-is.
 */
export const balanceLocks = (query: string): readonly string[] => {
  const keys = new Set<string>([query]);
  if (!isDigest(query)) return [...keys];
  keys.add(noteFirstName(query));
  try {
    keys.add(noteFirstName(lockHash(spendConditionNewPkh(pkhSingle(query)))));
  } catch {
    // Not a pubkey hash the standard lock constructor accepts.
  }
  return [...keys];
};

const cordOf = (n: NounTree): string => {
  const bytes: number[] = [];
  for (let x = asAtom(n); x > 0n; x >>= 8n) bytes.push(Number(x & 0xffn));
  return String.fromCharCode(...bytes);
};

/** Note-data is a z-map of cord to noun. An atom is the empty map. */
const parseNoteData = (n: NounTree): NoteData => {
  const entries: NoteData = [];
  const walk = (node: NounTree): void => {
    if (node.tag === 'atom') return;
    const [item, rest] = asCell(node);
    const [key, value] = asCell(item);
    const [left, right] = asCell(rest);
    entries.push([cordOf(key), toWire(value)]);
    walk(left);
    walk(right);
  };
  walk(n);
  return entries;
};

const parseSeed = (
  n: NounTree,
): {gift: bigint; lock: string; parent: string; noteData: NoteData} | null => {
  try {
    const fields = tuple(n, 5);
    return {
      lock: digestId(fields[1]!),
      gift: asAtom(fields[3]!),
      parent: digestId(fields[4]!),
      noteData: parseNoteData(fields[2]!),
    };
  } catch {
    return null;
  }
};

const parseName = (n: NounTree): {first: string; last: string} | null => {
  try {
    const [first, rest] = asCell(n);
    const [last] = asCell(rest);
    return {first: digestId(first), last: digestId(last)};
  } catch {
    return null;
  }
};

interface SpendBits {
  readonly name: string;
  readonly fee: bigint;
  readonly gifts: bigint;
  readonly seeds: {
    gift: bigint;
    lock: string;
    parent: string;
    noteData: NoteData;
  }[];
}

const parseSpend = (item: NounTree): SpendBits | null => {
  try {
    const [nameNoun, spend] = asCell(item);
    const name = parseName(nameNoun);
    if (!name) return null;
    const [tag, rest] = asCell(spend);
    const kind = asAtom(tag);
    if (kind !== 0n && kind !== 1n) return null;
    const [, tail] = asCell(rest);
    const [seedsNoun, feeNoun] = asCell(tail);
    const seeds: SpendBits['seeds'] = [];
    walkZtree(seedsNoun, seed => {
      const parsed = parseSeed(seed);
      if (parsed) seeds.push(parsed);
    });
    const gifts = seeds.reduce((sum, seed) => sum + seed.gift, 0n);
    return {
      name: noteKey(name.first, name.last),
      fee: asAtom(feeNoun),
      gifts,
      seeds,
    };
  } catch {
    return null;
  }
};

const recordsFromSpends = (
  txId: string,
  version: number,
  sizeBytes: number,
  spends: readonly SpendBits[],
  page: Pick<Page, 'blockId' | 'height' | 'timestamp'> | null,
  coinbaseNotes: readonly NoteRecord[] = [],
): DecodedTx => {
  let fee = 0n;
  let gifts = 0n;
  const spent: string[] = [];
  const created: NoteRecord[] = [...coinbaseNotes];
  const inputs = spends.map(spend => {
    fee += spend.fee;
    gifts += spend.gifts;
    spent.push(spend.name);
    return {
      noteName: spend.name,
      amount: spend.gifts.toString(),
      sourceTx: '',
      coinbase: false,
      signers: [] as string[],
    };
  });
  const byLock = new Map<string, SpendBits['seeds']>();
  for (const spend of spends) {
    for (const seed of spend.seeds) {
      const list = byLock.get(seed.lock) ?? [];
      list.push(seed);
      byLock.set(seed.lock, list);
    }
  }
  let outputTotal = 0n;
  const outputs: TxRecord['outputs'][number][] = [];
  for (const [lock, seeds] of byLock) {
    const source = hashSeedsV1Digest(
      seeds.map(seed => ({
        output_source: null,
        lock_root: lock,
        note_data: seed.noteData,
        gift: seed.gift.toString(),
        parent_hash: seed.parent,
      })),
    );
    const named = nameV1(lock, {hash: source, is_coinbase: false});
    const assets = seeds.reduce((sum, seed) => sum + seed.gift, 0n);
    outputTotal += assets;
    const name = noteKey(named.first, named.last);
    const noteData = mergeNoteData(seeds.map(seed => seed.noteData));
    const note: NoteV1 = {
      version: 1,
      origin_page: page ? Number(page.height) : 0,
      name: named,
      note_data: noteData,
      assets: assets.toString() as NoteV1['assets'],
    };
    created.push(recordFromNote(note, txId, false));
    outputs.push({
      noteName: name,
      amount: assets.toString(),
      lockSummary: named.first,
    });
  }
  return {
    spent,
    created,
    record: {
      txId,
      blockId: page?.blockId ?? null,
      height: page?.height.toString() ?? null,
      timestamp: page?.timestamp.toString() ?? null,
      version,
      sizeBytes,
      totalInput: gifts.toString(),
      totalOutput: outputTotal.toString(),
      fee: fee.toString(),
      inputs,
      outputs,
    },
  };
};

/** Decode a jammed `[%heard-tx raw-tx]`, or null when the noun is not a tx. */
export const decodeHeardTx = (
  message: Uint8Array,
  page: Pick<Page, 'blockId' | 'height' | 'timestamp'> | null = null,
): DecodedTx | null => {
  try {
    const noun = cueTree(message);
    if (!noun || noun.tag === 'atom') return null;
    const raw =
      noun.head.tag === 'atom' && asAtom(noun.head) !== 1n ? noun.tail : noun;
    if (isV0RawTx(raw)) {
      return decodeRawTxV0(raw, jamTree(raw).byteLength * 8, page);
    }
    const [head, tail] = asCell(raw);
    if (head.tag !== 'atom' || asAtom(head) !== 1n) return null;
    const [idNoun, spendsNoun] = asCell(tail);
    const txId = digestId(idNoun);
    const spends: SpendBits[] = [];
    walkZtree(spendsNoun, item => {
      const spend = parseSpend(item);
      if (spend) spends.push(spend);
    });
    return recordsFromSpends(
      txId,
      1,
      jamTree(raw).byteLength * 8,
      spends,
      page,
    );
  } catch {
    return null;
  }
};

/** Build index records from a protobuf-decoded v1 raw transaction. */
export const decodeRawTxV1 = (
  raw: RawTxV1,
  sizeBytes: number,
  page: Pick<Page, 'blockId' | 'height' | 'timestamp'> | null = null,
): DecodedTx => {
  const origin = page ? Number(page.height) : 0;
  const notes = rawTxV1Outputs(
    raw,
    origin,
    txEngineSettingsV1BythosDefault(),
  ).filter((note): note is NoteV1 => 'name' in note && 'note_data' in note);
  const fee = BigInt(rawTxTotalFees(raw));
  let gifts = 0n;
  const spent: string[] = [];
  const inputs = raw.spends.map(([name, spend]) => {
    const key = noteKey(name.first, name.last);
    spent.push(key);
    const spendGifts = spend.seeds.reduce(
      (sum, seed) => sum + BigInt(seed.gift),
      0n,
    );
    gifts += spendGifts;
    return {
      noteName: key,
      amount: spendGifts.toString(),
      sourceTx: '',
      coinbase: false,
      signers: [] as string[],
    };
  });
  const created: NoteRecord[] = notes.map(note =>
    recordFromNote(
      {
        ...note,
        origin_page: page ? Number(page.height) : note.origin_page,
      },
      raw.id,
      false,
    ),
  );
  const outputTotal = created.reduce(
    (sum, note) => sum + BigInt(note.assets),
    0n,
  );
  return {
    spent,
    created,
    record: {
      txId: raw.id,
      blockId: page?.blockId ?? null,
      height: page?.height.toString() ?? null,
      timestamp: page?.timestamp.toString() ?? null,
      version: 1,
      sizeBytes,
      totalInput: gifts.toString(),
      totalOutput: outputTotal.toString(),
      fee: fee.toString(),
      inputs,
      outputs: created.map(note => ({
        noteName: note.name,
        amount: note.assets,
        lockSummary: note.lockFirst,
      })),
    },
  };
};

const mergeNoteData = (entries: NoteData[]): NoteData => {
  const map = new Map<string, NoteData[number][1]>();
  for (const data of entries) {
    for (const [key, value] of data) map.set(key, value);
  }
  return [...map.entries()];
};

const recordFromNote = (
  note: NoteV1,
  sourceTx: string,
  coinbase: boolean,
): NoteRecord => ({
  name: noteKey(note.name.first, note.name.last),
  assets: String(note.assets),
  origin: String(note.origin_page),
  lockFirst: note.name.first,
  parentHash: noteHash(note),
  noteData: note.note_data,
  coinbase,
  sourceTx,
});

/** Hash a stored note the same way a seed's parent-hash is checked. */
export const hashNoteRecord = (note: NoteRecord): string => {
  if (note.version === 0) return note.parentHash;
  const [first, last] = note.name.split('.');
  if (!first || !last) return note.parentHash;
  try {
    return noteHash({
      version: 1,
      origin_page: Number(note.origin || '0'),
      name: {first, last, _sig: 0},
      note_data: note.noteData ?? [],
      assets: note.assets as NoteV1['assets'],
    });
  } catch {
    return note.parentHash;
  }
};

const coinbaseNote = (
  page: Page,
  lockId: string,
  coins: bigint,
): NoteRecord => {
  const lock = lockFromList([
    spendConditionNewPkh(pkhSingle(lockId as Digest)),
    [
      {
        tag: 'tim',
        rel: {min: Number(COINBASE_TIMELOCK), max: null},
        abs: {min: null, max: null},
      },
    ],
  ]);
  const name = nameV1(lockHash(lock), {
    hash: page.parent,
    is_coinbase: true,
  });
  return recordFromNote(
    {
      version: 1,
      origin_page: Number(page.height),
      name,
      note_data: [],
      assets: coins.toString() as NoteV1['assets'],
    },
    '',
    true,
  );
};

export const coinbaseNotes = (page: Page): NoteRecord[] =>
  (page.coinbase ?? []).map(entry => {
    if (page.version === 1) {
      try {
        return coinbaseNote(page, entry.id, entry.coins);
      } catch {
        // Fall through to the stub record when the lock id is not a digest.
      }
    }
    if (page.version === 0 && entry.lockNoun) {
      try {
        return coinbaseNoteV0(page, entry.lockNoun, entry.coins);
      } catch {
        // Fall through when the v0 lock noun is not a spendable sig.
      }
    }
    return {
      name: `${page.blockId}:${entry.id}`,
      assets: entry.coins.toString(),
      origin: page.height.toString(),
      lockFirst: entry.id,
      parentHash: '',
      coinbase: true,
      sourceTx: '',
    };
  });

const stubRecord = (txId: string, page: Page): TxRecord => ({
  txId,
  blockId: page.blockId,
  height: page.height.toString(),
  timestamp: page.timestamp.toString(),
  version: 1,
  sizeBytes: 0,
  totalInput: '0',
  totalOutput: '0',
  fee: '0',
  inputs: [],
  outputs: [],
});

/**
 * Fill the note set and transaction index for one stored page.
 * Writes once. A page that still has missing transaction bodies is left
 * alone so the first write includes those outputs.
 */
export const decodePageTxs = (
  page: Page,
  txs: readonly {txId: string; body: Uint8Array}[],
): (DecodedTx | null)[] =>
  page.txIds.map(txId => {
    const body = txs.find(tx => tx.txId === txId)?.body;
    return body ? decodeHeardTx(body, page) : null;
  });

export const indexPageTransactions = (
  store: BlockStore,
  page: Page,
  decodedTxs?: readonly (DecodedTx | null)[],
): void => {
  if (page.txIds.some(txId => store.getTx(txId) === undefined)) return;
  const created = coinbaseNotes(page);
  const spent: string[] = [];
  const records: TxRecord[] = [];
  for (const [i, txId] of page.txIds.entries()) {
    const body = store.getTx(txId);
    const decoded = decodedTxs
      ? (decodedTxs[i] ?? null)
      : body
        ? decodeHeardTx(body, page)
        : null;
    const existing = store.getTxRecord(txId);
    if (
      decoded &&
      decoded.record.inputs.length === 0 &&
      existing &&
      existing.inputs.length > 0
    ) {
      records.push({...existing, blockId: page.blockId});
    } else if (decoded) {
      records.push({...decoded.record, blockId: page.blockId});
      spent.push(...decoded.spent);
      created.push(...decoded.created);
    } else {
      records.push(existing ?? stubRecord(txId, page));
    }
  }
  if (created.length === 0 && records.length === 0) return;
  store.applyNoteDelta(page.blockId, {spent, created}, records);
  for (const txId of page.txIds) store.protectTx(txId);
};

/** Jam a heard-tx announcement around a raw-tx noun. */
export const heardTxMessage = (raw: NounTree): Uint8Array =>
  jamTree(cons(cord('heard-tx'), raw));
