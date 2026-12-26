/**
 * State-transition checks: spent notes exist, spends conserve value, fees
 * meet the minimum, and coinbase pays emission plus fees. Run with proof
 * verification after the block is stored.
 */

import {
  cueTree,
  digestFromBelts,
  digestToBase58,
  type NounTree,
} from '@nockchain/rose-ts/internal';
import type {Page} from '../../primitives/page.js';
import type {BlockStore, NoteRecord} from '../../storage/provider.js';
import {coinbaseConserves} from '../coinbase.js';
import {BYTHOS_HEIGHT, FUND_NOTE_FIRSTNAME} from '../constants.js';
import type {ValidationResult} from '../validator.js';
import {decodeHeardTx, hashNoteRecord} from './decode.js';
import {isV0RawTx, parseV0Spends} from './v0.js';
import {checkSpend} from './spend.js';

const fail = (reason: string): ValidationResult => ({ok: false, reason});

const asAtom = (n: NounTree): bigint => {
  if (n.tag !== 'atom') throw new TypeError('expected atom');
  return n.value.value;
};

const asCell = (n: NounTree): readonly [NounTree, NounTree] => {
  if (n.tag === 'atom') throw new TypeError('expected cell');
  return [n.head, n.tail];
};

const digestId = (n: NounTree): string => {
  const belts: bigint[] = [];
  let cur = n;
  for (let i = 0; i < 4; i++) {
    const [head, tail] = asCell(cur);
    belts.push(asAtom(head));
    cur = tail;
  }
  belts.push(asAtom(cur));
  return digestToBase58(digestFromBelts(belts));
};

const leaves = (n: NounTree): bigint =>
  n.tag === 'atom' ? 1n : leaves(n.head) + leaves(n.tail);

const walkMap = (
  n: NounTree,
  visit: (key: NounTree, value: NounTree) => void,
): void => {
  if (n.tag === 'atom') return;
  const [pair, rest] = asCell(n);
  const [key, value] = asCell(pair);
  const [left, right] = asCell(rest);
  walkMap(left, visit);
  visit(key, value);
  walkMap(right, visit);
};

/** `num-of-leaves` of the tree produced by `rep` over a note-data map. */
const noteDataLeaves = (
  entries: ReadonlyMap<string, {key: NounTree; value: NounTree}>,
): bigint => {
  let total = 1n;
  for (const entry of entries.values()) {
    total += leaves(entry.key) + leaves(entry.value);
  }
  return total;
};

const mapEntries = (
  n: NounTree,
): Map<string, {key: NounTree; value: NounTree}> => {
  const entries = new Map<string, {key: NounTree; value: NounTree}>();
  walkMap(n, (key, value) => {
    entries.set(key.tag === 'atom' ? key.value.value.toString() : 'cell', {
      key,
      value,
    });
  });
  return entries;
};

interface SpendCheck {
  readonly name: string;
  readonly fee: bigint;
  readonly gifts: bigint;
  readonly parents: readonly string[];
  readonly witnessLeaves: bigint;
  readonly seeds: readonly {lock: string; noteData: NounTree}[];
}

const parseSpends = (message: Uint8Array): SpendCheck[] | null => {
  try {
    const noun = cueTree(message);
    if (!noun || noun.tag === 'atom') return null;
    const raw =
      noun.head.tag === 'atom' && asAtom(noun.head) !== 1n ? noun.tail : noun;
    if (isV0RawTx(raw)) return parseV0Spends(raw);
    const [head, tail] = asCell(raw);
    if (head.tag !== 'atom' || asAtom(head) !== 1n) return null;
    const [, spendsNoun] = asCell(tail);
    const spends: SpendCheck[] = [];
    const visitSpend = (item: NounTree): void => {
      const [nameNoun, spend] = asCell(item);
      const [first, restName] = asCell(nameNoun);
      const [last] = asCell(restName);
      const [, rest] = asCell(spend);
      const [witness, tailSpend] = asCell(rest);
      const [seedsNoun, feeNoun] = asCell(tailSpend);
      const seeds: {lock: string; noteData: NounTree}[] = [];
      const parents: string[] = [];
      let gifts = 0n;
      const visitSeed = (seed: NounTree): void => {
        const fields: NounTree[] = [];
        let cur = seed;
        for (let i = 0; i < 4; i++) {
          const [h, t] = asCell(cur);
          fields.push(h);
          cur = t;
        }
        fields.push(cur);
        gifts += asAtom(fields[3]!);
        parents.push(digestId(fields[4]!));
        seeds.push({lock: digestId(fields[1]!), noteData: fields[2]!});
      };
      const walkSeeds = (node: NounTree): void => {
        if (node.tag === 'atom') return;
        const [seed, restSeeds] = asCell(node);
        const [left, right] = asCell(restSeeds);
        visitSeed(seed);
        walkSeeds(left);
        walkSeeds(right);
      };
      walkSeeds(seedsNoun);
      spends.push({
        name: `${digestId(first)}.${digestId(last)}`,
        fee: asAtom(feeNoun),
        gifts,
        parents,
        witnessLeaves: leaves(witness),
        seeds,
      });
    };
    const walkSpends = (node: NounTree): void => {
      if (node.tag === 'atom') return;
      const [item, rest] = asCell(node);
      const [left, right] = asCell(rest);
      visitSpend(item);
      walkSpends(left);
      walkSpends(right);
    };
    walkSpends(spendsNoun);
    return spends;
  } catch {
    return null;
  }
};

const seedWordCount = (
  spends: readonly SpendCheck[],
  height: bigint,
): bigint => {
  if (height >= BYTHOS_HEIGHT) {
    const byLock = new Map<
      string,
      Map<string, {key: NounTree; value: NounTree}>
    >();
    for (const spend of spends) {
      for (const seed of spend.seeds) {
        const merged = byLock.get(seed.lock) ?? new Map();
        for (const [key, entry] of mapEntries(seed.noteData)) {
          merged.set(key, entry);
        }
        byLock.set(seed.lock, merged);
      }
    }
    let total = 0n;
    for (const entries of byLock.values()) total += noteDataLeaves(entries);
    return total;
  }
  let total = 0n;
  for (const spend of spends) {
    for (const seed of spend.seeds) {
      total += noteDataLeaves(mapEntries(seed.noteData));
    }
  }
  return total;
};

/** Check spends and coinbase conservation for one block. */
export const verifyBlockTransition = (
  store: BlockStore,
  page: Page,
  txs: readonly {txId: string; body: Uint8Array}[],
  notes?: ReadonlyMap<string, NoteRecord>,
): ValidationResult => {
  if (page.txIds.some(txId => !txs.some(tx => tx.txId === txId))) {
    return fail('transaction bodies required for state transition');
  }
  let fees = 0n;
  const spent = new Set<string>();
  for (const txId of page.txIds) {
    const body = txs.find(tx => tx.txId === txId)?.body;
    if (!body) return fail(`missing tx body ${txId}`);
    const decoded = decodeHeardTx(body, page);
    if (!decoded || decoded.record.txId !== txId) {
      return fail(`tx ${txId} did not decode`);
    }
    const spends = parseSpends(body);
    if (!spends) return fail(`tx ${txId} spends did not decode`);
    const seedWords = seedWordCount(spends, page.height);
    for (const spend of spends) {
      if (spent.has(spend.name)) return fail(`double spend ${spend.name}`);
      spent.add(spend.name);
      const note = notes ? notes.get(spend.name) : store.getNote(spend.name);
      if (!note) return fail(`missing note ${spend.name}`);
      const result = checkSpend({
        height: page.height,
        origin: BigInt(note.origin),
        lockFirst: note.lockFirst,
        assets: BigInt(note.assets),
        parentHash: hashNoteRecord(note),
        seedParentHashes: spend.parents,
        seedWords,
        witnessWords: spend.witnessLeaves,
        fee: spend.fee,
        gifts: spend.gifts,
        fundNote: note.lockFirst === FUND_NOTE_FIRSTNAME,
        noteVersion: note.version === 0 ? 0 : 1,
      });
      if (!result.ok) return fail(result.reason ?? 'spend rejected');
      fees += spend.fee;
    }
  }
  if (!coinbaseConserves(page.height, page.coinbase ?? [], fees)) {
    return fail('coinbase does not conserve emission and fees');
  }
  return {ok: true};
};
