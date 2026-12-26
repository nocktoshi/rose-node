/**
 * v0 raw transactions and notes.
 *
 * A v0 raw-tx is `[id inputs timelock-range total-fees]`. Each input is
 * `[note spend]`, and a spend is `[signature seeds fee]`. Outputs are not on
 * the wire: they are born from the seeds, grouped by recipient lock.
 */

import {
  atom,
  cons,
  digestFromBase58,
  digestFromBelts,
  digestToBase58,
  hashFixed,
  hashNounWholeBelts,
  PRIME,
  UBig,
  type DigestBelts,
  type NounTree,
} from '@nockchain/rose-ts/internal';
import {COINBASE_TIMELOCK, FIRST_MONTH_COINBASE_MIN} from '../constants.js';
import type {Page} from '../../primitives/page.js';
import type {NoteRecord} from '../../storage/provider.js';
import type {TxRecord} from './record.js';

export interface DecodedV0Tx {
  readonly record: TxRecord;
  readonly spent: readonly string[];
  readonly created: readonly NoteRecord[];
}

export interface V0SpendCheck {
  readonly name: string;
  readonly fee: bigint;
  readonly gifts: bigint;
  readonly parents: readonly string[];
  readonly witnessLeaves: bigint;
  readonly seeds: readonly {lock: string; noteData: NounTree}[];
}

interface V0Seed {
  readonly noun: NounTree;
  readonly recipient: NounTree;
  readonly timelockIntent: NounTree;
  readonly gift: bigint;
  readonly parent: string;
}

interface V0Input {
  readonly name: string;
  readonly note: NounTree;
  readonly fee: bigint;
  readonly seeds: readonly V0Seed[];
}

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

const digestNoun = (digest: string): NounTree => {
  const belts = digestFromBase58(digest);
  return cons(
    atom(UBig.from(belts[0])),
    cons(
      atom(UBig.from(belts[1])),
      cons(
        atom(UBig.from(belts[2])),
        cons(atom(UBig.from(belts[3])), atom(UBig.from(belts[4]))),
      ),
    ),
  );
};

const hashPair = (a: DigestBelts, b: DigestBelts): DigestBelts =>
  digestFromBelts(hashFixed([...a, ...b]));

const hashLeaf = (noun: NounTree): DigestBelts =>
  digestFromBelts(hashNounWholeBelts(noun));

const hashLeafAtom = (value: bigint): DigestBelts =>
  hashLeaf(atom(UBig.from(value)));

const hashId = (digest: string): DigestBelts => digestFromBase58(digest);

const b58 = (belts: DigestBelts): string => digestToBase58(belts);

const walkZtree = (n: NounTree, visit: (item: NounTree) => void): void => {
  if (n.tag === 'atom') return;
  const [item, rest] = asCell(n);
  const [left, right] = asCell(rest);
  visit(item);
  walkZtree(left, visit);
  walkZtree(right, visit);
};

const hashZSet = (
  n: NounTree,
  entryHash: (entry: NounTree) => DigestBelts,
): DigestBelts => {
  if (n.tag === 'atom') return hashLeafAtom(asAtom(n));
  const [entry, rest] = asCell(n);
  const [left, right] = asCell(rest);
  return hashPair(
    entryHash(entry),
    hashPair(hashZSet(left, entryHash), hashZSet(right, entryHash)),
  );
};

const hashLock = (lock: NounTree): DigestBelts => {
  const [m, pubkeys] = asCell(lock);
  return hashPair(
    hashLeafAtom(asAtom(m)),
    hashZSet(pubkeys, pubkey => hashLeaf(pubkey)),
  );
};

const hashSource = (source: NounTree): DigestBelts => {
  const [hash, coinbase] = asCell(source);
  return hashPair(hashId(digestId(hash)), hashLeafAtom(asAtom(coinbase)));
};

const hashTimelockRange = (range: NounTree): DigestBelts => {
  const [min, max] = asCell(range);
  const hashUnit = (value: NounTree): DigestBelts =>
    value.tag === 'atom'
      ? hashLeafAtom(asAtom(value))
      : hashPair(hashLeafAtom(0n), hashLeafAtom(asAtom(asCell(value)[1])));
  return hashPair(hashUnit(min), hashUnit(max));
};

const hashTimelock = (timelock: NounTree): DigestBelts => {
  if (timelock.tag === 'atom') return hashLeafAtom(asAtom(timelock));
  const [, intent] = asCell(timelock);
  const [absolute, relative] = asCell(intent);
  return hashPair(
    hashLeafAtom(0n),
    hashPair(hashTimelockRange(absolute), hashTimelockRange(relative)),
  );
};

const hashName = (name: NounTree): DigestBelts => {
  const [first, rest] = asCell(name);
  const [last] = asCell(rest);
  return hashPair(
    hashId(digestId(first)),
    hashPair(hashId(digestId(last)), hashLeafAtom(0n)),
  );
};

const nameV0 = (
  lock: NounTree,
  source: NounTree,
  timelock: NounTree,
): {first: string; last: string} => {
  const hasTimelock = timelock.tag !== 'atom' || asAtom(timelock) !== 0n;
  const first = hashPair(
    hashLeafAtom(0n),
    hashPair(
      hashLeafAtom(hasTimelock ? 0n : 1n),
      hashPair(hashLock(lock), hashLeafAtom(0n)),
    ),
  );
  const last = hashPair(
    hashLeafAtom(0n),
    hashPair(
      hashSource(source),
      hashPair(hashTimelock(timelock), hashLeafAtom(0n)),
    ),
  );
  return {first: b58(first), last: b58(last)};
};

export const hashNoteV0 = (note: NounTree): string => {
  const [head, tail] = asCell(note);
  const [version, headRest] = asCell(head);
  const [origin, timelock] = asCell(headRest);
  const [name, tailRest] = asCell(tail);
  const [lock, tailRest2] = asCell(tailRest);
  const [source, assets] = asCell(tailRest2);
  const headHash = hashPair(
    hashLeafAtom(asAtom(version)),
    hashPair(hashLeafAtom(asAtom(origin)), hashTimelock(timelock)),
  );
  const tailHash = hashPair(
    hashName(name),
    hashPair(
      hashLock(lock),
      hashPair(hashSource(source), hashLeafAtom(asAtom(assets))),
    ),
  );
  return b58(hashPair(headHash, tailHash));
};

const hashSeed = (seed: NounTree): DigestBelts => {
  const [, rest] = asCell(seed);
  const [recipient, rest2] = asCell(rest);
  const [intent, rest3] = asCell(rest2);
  const [gift, parent] = asCell(rest3);
  return hashPair(
    hashLock(recipient),
    hashPair(
      hashTimelock(intent),
      hashPair(hashLeafAtom(asAtom(gift)), hashId(digestId(parent))),
    ),
  );
};

const parseSeed = (noun: NounTree): V0Seed => {
  const [, rest] = asCell(noun);
  const [recipient, rest2] = asCell(rest);
  const [timelockIntent, rest3] = asCell(rest2);
  const [gift, parent] = asCell(rest3);
  return {
    noun,
    recipient,
    timelockIntent,
    gift: asAtom(gift),
    parent: digestId(parent),
  };
};

const parseNote = (
  note: NounTree,
): {name: string; assets: bigint; origin: bigint; lock: NounTree} => {
  const [head, tail] = asCell(note);
  const [, headRest] = asCell(head);
  const [origin] = asCell(headRest);
  const [name, rest] = asCell(tail);
  const [lock, rest2] = asCell(rest);
  const [, assets] = asCell(rest2);
  const [first, nameRest] = asCell(name);
  const [last] = asCell(nameRest);
  return {
    name: `${digestId(first)}.${digestId(last)}`,
    assets: asAtom(assets),
    origin: asAtom(origin),
    lock,
  };
};

const parseInput = (item: NounTree): V0Input => {
  const [, input] = asCell(item);
  const [note, spend] = asCell(input);
  const [, spendTail] = asCell(spend);
  const [seedsNoun, feeNoun] = asCell(spendTail);
  const seeds: V0Seed[] = [];
  walkZtree(seedsNoun, seed => seeds.push(parseSeed(seed)));
  return {
    name: parseNote(note).name,
    note,
    fee: asAtom(feeNoun),
    seeds,
  };
};

const recordFromV0Note = (
  note: NounTree,
  sourceTx: string,
  coinbase: boolean,
): NoteRecord => {
  const parsed = parseNote(note);
  const [head, tail] = asCell(note);
  const [, headRest] = asCell(head);
  const [, timelock] = asCell(headRest);
  const [, rest] = asCell(tail);
  const [, rest2] = asCell(rest);
  const [source] = asCell(rest2);
  const [sourceHash] = asCell(source);
  return {
    name: parsed.name,
    assets: parsed.assets.toString(),
    origin: parsed.origin.toString(),
    lockFirst: parsed.name.split('.')[0] ?? '',
    parentHash: hashNoteV0(note),
    coinbase,
    sourceTx,
    version: 0,
    v0: {
      lockNoun: parsed.lock,
      sourceHash: digestId(sourceHash),
      timelockNoun: timelock,
    },
  };
};

const sameNoun = (a: NounTree, b: NounTree): boolean => {
  if (a.tag === 'atom' || b.tag === 'atom') {
    return (
      a.tag === 'atom' && b.tag === 'atom' && a.value.value === b.value.value
    );
  }
  return sameNoun(a.head, b.head) && sameNoun(a.tail, b.tail);
};

const reconcileTimelock = (current: NounTree, intent: NounTree): NounTree => {
  if (intent.tag === 'atom' && asAtom(intent) === 0n) return current;
  const normalized =
    intent.tag !== 'atom' &&
    intent.tail.tag !== 'atom' &&
    intent.tail.head.tag === 'atom' &&
    asAtom(intent.tail.head) === 0n &&
    intent.tail.tail.tag === 'atom' &&
    asAtom(intent.tail.tail) === 0n
      ? atom(UBig.from(0n))
      : intent;
  if (normalized.tag === 'atom' && asAtom(normalized) === 0n) return current;
  if (current.tag === 'atom' && asAtom(current) === 0n) return normalized;
  if (!sameNoun(current, normalized)) {
    throw new Error('conflicting v0 timelock intents');
  }
  return current;
};

const birthOutputs = (
  seeds: readonly V0Seed[],
  origin: bigint,
  sourceTx: string,
): NoteRecord[] => {
  const groups: {recipient: NounTree; seeds: V0Seed[]}[] = [];
  for (const seed of seeds) {
    const group = groups.find(item => sameNoun(item.recipient, seed.recipient));
    if (group) group.seeds.push(seed);
    else groups.push({recipient: seed.recipient, seeds: [seed]});
  }
  return groups.map(group => {
    const groupNoun = seedSetNoun(group.seeds.map(seed => seed.noun));
    const source = cons(
      digestNoun(b58(hashZSet(groupNoun, hashSeed))),
      atom(UBig.from(1n)),
    );
    let timelock: NounTree = atom(UBig.from(0n));
    let assets = 0n;
    for (const seed of group.seeds) {
      timelock = reconcileTimelock(timelock, seed.timelockIntent);
      assets += seed.gift;
    }
    const named = nameV0(group.recipient, source, timelock);
    const note = cons(
      cons(atom(UBig.from(0n)), cons(atom(UBig.from(origin)), timelock)),
      cons(
        cons(
          digestNoun(named.first),
          cons(digestNoun(named.last), atom(UBig.from(0n))),
        ),
        cons(group.recipient, cons(source, atom(UBig.from(assets)))),
      ),
    );
    return recordFromV0Note(note, sourceTx, false);
  });
};

const digestAtom = (belts: readonly bigint[]): bigint => {
  let result = 0n;
  let power = 1n;
  for (const belt of belts) {
    result += belt * power;
    power *= PRIME;
  }
  return result;
};

const tip = (noun: NounTree): readonly bigint[] => hashNounWholeBelts(noun);

const lthTip = (a: readonly bigint[], b: readonly bigint[]): boolean =>
  digestAtom(a) < digestAtom(b);

const dorTip = (a: NounTree, b: NounTree): boolean => {
  if (sameNoun(a, b)) return true;
  if (a.tag !== 'atom') {
    if (b.tag === 'atom') return false;
    if (sameNoun(a.head, b.head)) return dorTip(a.tail, b.tail);
    return dorTip(a.head, b.head);
  }
  if (b.tag !== 'atom') return true;
  return asAtom(a) < asAtom(b);
};

const gorTip = (a: NounTree, b: NounTree): boolean => {
  const left = tip(a);
  const right = tip(b);
  if (digestAtom(left) === digestAtom(right)) return dorTip(a, b);
  return lthTip(left, right);
};

const morTip = (a: NounTree, b: NounTree): boolean => {
  const left = tip(a);
  const right = tip(b);
  const leftMor = hashFixed([...left, ...left]);
  const rightMor = hashFixed([...right, ...right]);
  if (digestAtom(leftMor) === digestAtom(rightMor)) return dorTip(a, b);
  return lthTip(leftMor, rightMor);
};

const zSetPut = (tree: NounTree, item: NounTree): NounTree => {
  if (tree.tag === 'atom') {
    return cons(item, cons(atom(UBig.from(0n)), atom(UBig.from(0n))));
  }
  const [node, rest] = asCell(tree);
  const [left, right] = asCell(rest);
  if (sameNoun(item, node)) return tree;
  if (gorTip(item, node)) {
    const next = zSetPut(left, item);
    const [nextNode, nextRest] = asCell(next);
    const [, nextRight] = asCell(nextRest);
    if (morTip(node, nextNode)) return cons(node, cons(next, right));
    return cons(
      nextNode,
      cons(asCell(nextRest)[0], cons(node, cons(nextRight, right))),
    );
  }
  const next = zSetPut(right, item);
  const [nextNode, nextRest] = asCell(next);
  const [nextLeft] = asCell(nextRest);
  if (morTip(node, nextNode)) return cons(node, cons(left, next));
  return cons(
    nextNode,
    cons(cons(node, cons(left, nextLeft)), asCell(nextRest)[1]),
  );
};

const seedSetNoun = (seeds: readonly NounTree[]): NounTree => {
  let tree: NounTree = atom(UBig.from(0n));
  for (const seed of seeds) tree = zSetPut(tree, seed);
  return tree;
};

const coinbaseTimelock = (height: bigint): NounTree => {
  const min =
    height < FIRST_MONTH_COINBASE_MIN
      ? FIRST_MONTH_COINBASE_MIN
      : COINBASE_TIMELOCK;
  const emptyRange = cons(atom(UBig.from(0n)), atom(UBig.from(0n)));
  const relative = cons(
    cons(atom(UBig.from(0n)), atom(UBig.from(min))),
    atom(UBig.from(0n)),
  );
  return cons(atom(UBig.from(0n)), cons(emptyRange, relative));
};

export const coinbaseNoteV0 = (
  page: Page,
  lock: NounTree,
  coins: bigint,
): NoteRecord => {
  const timelock = coinbaseTimelock(page.height);
  const source = cons(digestNoun(page.parent), atom(UBig.from(0n)));
  const named = nameV0(lock, source, timelock);
  const note = cons(
    cons(atom(UBig.from(0n)), cons(atom(UBig.from(page.height)), timelock)),
    cons(
      cons(
        digestNoun(named.first),
        cons(digestNoun(named.last), atom(UBig.from(0n))),
      ),
      cons(lock, cons(source, atom(UBig.from(coins)))),
    ),
  );
  return recordFromV0Note(note, '', true);
};

const parseInputs = (inputsNoun: NounTree): V0Input[] => {
  const inputs: V0Input[] = [];
  walkZtree(inputsNoun, item => inputs.push(parseInput(item)));
  return inputs;
};

export const decodeRawTxV0 = (
  raw: NounTree,
  sizeBytes: number,
  page: Pick<Page, 'blockId' | 'height' | 'timestamp'> | null = null,
): DecodedV0Tx => {
  const [idNoun, rest] = asCell(raw);
  const [inputsNoun, rest2] = asCell(rest);
  const [, feesNoun] = asCell(rest2);
  const txId = digestId(idNoun);
  const inputs = parseInputs(inputsNoun);
  const seeds = inputs.flatMap(input => input.seeds);
  const created = birthOutputs(seeds, page?.height ?? 0n, txId);
  const gifts = seeds.reduce((sum, seed) => sum + seed.gift, 0n);
  return {
    spent: inputs.map(input => input.name),
    created,
    record: {
      txId,
      blockId: page?.blockId ?? null,
      height: page?.height.toString() ?? null,
      timestamp: page?.timestamp.toString() ?? null,
      version: 0,
      sizeBytes,
      totalInput: gifts.toString(),
      totalOutput: created
        .reduce((sum, note) => sum + BigInt(note.assets), 0n)
        .toString(),
      fee: asAtom(feesNoun).toString(),
      inputs: inputs.map(input => ({
        noteName: input.name,
        amount: parseNote(input.note).assets.toString(),
        sourceTx: '',
        coinbase: false,
        signers: [],
      })),
      outputs: created.map(note => ({
        noteName: note.name,
        amount: note.assets,
        lockSummary: note.lockFirst,
      })),
    },
  };
};

export const parseV0Spends = (raw: NounTree): V0SpendCheck[] => {
  const [, rest] = asCell(raw);
  const [inputsNoun] = asCell(rest);
  return parseInputs(inputsNoun).map(input => ({
    name: input.name,
    fee: input.fee,
    gifts: input.seeds.reduce((sum, seed) => sum + seed.gift, 0n),
    parents: input.seeds.map(seed => seed.parent),
    witnessLeaves: 1n,
    seeds: input.seeds.map(seed => ({
      lock: hashLockKey(seed.recipient),
      noteData: atom(UBig.from(0n)),
    })),
  }));
};

const hashLockKey = (lock: NounTree): string => b58(hashLock(lock));

export const isV0RawTx = (raw: NounTree): boolean =>
  raw.tag !== 'atom' && raw.head.tag !== 'atom';
