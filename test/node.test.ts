import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  atom,
  cons,
  digestFromBelts,
  digestToBase58,
  jamTree,
  UBig,
  type NounTree,
} from '@nockchain/rose-ts/internal';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {IndexValidator} from '../src/consensus/index.js';
import {indexPageTransactions} from '../src/consensus/tx/decode.js';
import {
  parseHeardBlock,
  parseHeardTx,
  type Page,
} from '../src/primitives/index.js';
import {BlockStore} from '../src/storage/index.js';
import {TipFollower} from '../src/node/index.js';
import type {PeerContext} from '../src/network/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixtures', 'heard-block.jam');
const txFixture = join(here, 'fixtures', 'heard-tx.jam');
const hasFixture = existsSync(fixture);
const hasTxFixture = existsSync(txFixture);

// A minimal fake peer context for the ingest path.
const ctx = {protocol: '/nockchain-2-req-res'} as unknown as PeerContext;

describe.skipIf(!hasFixture)('TipFollower ingest — real mainnet block', () => {
  let dir: string;
  let store: BlockStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rose-node-ingest-'));
    store = BlockStore.open(dir);
  });
  afterEach(async () => {
    await store.close();
    rmSync(dir, {recursive: true, force: true});
  });

  it('notes a gossip tip without storing it before the prefix is synced', () => {
    const message = readFileSync(fixture);
    const expected: Page = parseHeardBlock(message);

    let ingested: Page | undefined;
    const follower = new TipFollower(store, new IndexValidator(), {
      onBlock: page => {
        ingested = page;
      },
    });

    follower.handleGossip(message, ctx);

    expect(ingested).toBeUndefined();
    expect(follower.networkTipHeight).toBe(expected.height);
    expect(store.getHeardTip()).toBe(expected.height);
    expect(store.has(expected.blockId)).toBe(false);
    expect(store.getTip()).toBeUndefined();
  });
});

describe.skipIf(!hasFixture)(
  'BlockStore proof-stripping — real mainnet block',
  () => {
    const message = hasFixture ? readFileSync(fixture) : new Uint8Array();

    it('strips proofs by default but keeps a valid, smaller body', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'rose-node-strip-'));
      const store = BlockStore.open(dir, {storeProofs: false});
      const page = parseHeardBlock(message);
      store.acceptBlock(page, message);

      const stored = store.getBody(page.blockId)!;
      expect(stored.length).toBeLessThan(message.length / 10);
      // Still a valid block body resolving to the same id.
      expect(parseHeardBlock(stored).blockId).toBe(page.blockId);

      await store.close();
      rmSync(dir, {recursive: true, force: true});
    });

    it('keeps the full body when storeProofs is true', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'rose-node-keep-'));
      const store = BlockStore.open(dir, {storeProofs: true});
      const page = parseHeardBlock(message);
      store.acceptBlock(page, message);

      expect(store.getBody(page.blockId)).toEqual(new Uint8Array(message));

      await store.close();
      rmSync(dir, {recursive: true, force: true});
    });
  },
);

describe.skipIf(!hasTxFixture)('TipFollower ingest — real mainnet tx', () => {
  let dir: string;
  let store: BlockStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rose-node-tx-'));
    store = BlockStore.open(dir);
  });
  afterEach(async () => {
    await store.close();
    rmSync(dir, {recursive: true, force: true});
  });

  it('indexes a heard-tx into the mempool', () => {
    const message = readFileSync(txFixture);
    const expected = parseHeardTx(message);

    let seen: {txId: string; isNew: boolean} | undefined;
    const follower = new TipFollower(store, new IndexValidator(), {
      onTx: (tx, isNew) => {
        seen = {txId: tx.txId, isNew};
      },
    });

    follower.handleGossip(message, ctx);

    expect(seen).toEqual({txId: expected.txId, isNew: true});
    expect(store.hasTx(expected.txId)).toBe(true);
    expect(store.getTx(expected.txId)).toEqual(new Uint8Array(message));
    expect(store.txCount()).toBe(1);
  });
});

const belt = (n: bigint): NounTree => atom(UBig.from(n));
const digestNoun = (
  a: bigint,
  b: bigint,
  c: bigint,
  d: bigint,
  e: bigint,
): NounTree =>
  cons(belt(a), cons(belt(b), cons(belt(c), cons(belt(d), belt(e)))));
const digestId = (
  a: bigint,
  b: bigint,
  c: bigint,
  d: bigint,
  e: bigint,
): string => digestToBase58(digestFromBelts([a, b, c, d, e]));
const cord = (text: string): NounTree => {
  let value = 0n;
  for (let i = text.length - 1; i >= 0; i--) {
    value = (value << 8n) | BigInt(text.charCodeAt(i));
  }
  return atom(UBig.from(value));
};
const bignum = (n: bigint): NounTree =>
  cons(cord('bn'), cons(belt(n), belt(0n)));
const tuple = (fields: readonly NounTree[]): NounTree => {
  let node = fields[fields.length - 1]!;
  for (let i = fields.length - 2; i >= 0; i--) node = cons(fields[i]!, node);
  return node;
};

const heardV0 = (
  id: readonly [bigint, bigint, bigint, bigint, bigint],
  parent: readonly [bigint, bigint, bigint, bigint, bigint],
  height: bigint,
  work: bigint,
): Uint8Array =>
  jamTree(
    cons(
      cord('heard-block'),
      tuple([
        digestNoun(...id),
        belt(0n),
        digestNoun(...parent),
        belt(0n),
        belt(0n),
        belt(1000n),
        belt(0n),
        bignum(100n),
        bignum(work),
        belt(height),
        belt(0n),
      ]),
    ),
  );

describe('TipFollower follow gate', () => {
  let dir: string;
  let store: BlockStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rose-node-follow-'));
    store = BlockStore.open(dir);
  });
  afterEach(async () => {
    await store.close();
    rmSync(dir, {recursive: true, force: true});
  });

  it('stores the next parent-linked block once the prefix is complete', () => {
    const genesis = heardV0(
      [1n, 1n, 1n, 1n, 1n],
      [9n, 9n, 9n, 9n, 9n],
      0n,
      10n,
    );
    const next = heardV0([2n, 2n, 2n, 2n, 2n], [1n, 1n, 1n, 1n, 1n], 1n, 20n);
    const follower = new TipFollower(store, new IndexValidator());

    follower.handleGossip(genesis, ctx);
    expect(store.getTip()?.height).toBe(0n);
    expect(store.getCanonicalId(0n)).toBe(digestId(1n, 1n, 1n, 1n, 1n));

    const page0 = parseHeardBlock(genesis);
    indexPageTransactions(store, page0);

    follower.handleGossip(next, ctx);
    expect(store.getTip()?.height).toBe(1n);
    expect(store.getCanonicalId(1n)).toBe(digestId(2n, 2n, 2n, 2n, 2n));
    expect(follower.networkTipHeight).toBe(1n);
  });
});
