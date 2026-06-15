import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {IndexValidator} from '../src/consensus/index.js';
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

  it('parses, indexes, and sets the tip from a gossip frame', () => {
    const message = readFileSync(fixture);
    const expected: Page = parseHeardBlock(message);

    let ingested: Page | undefined;
    const follower = new TipFollower(store, new IndexValidator(), {
      onBlock: page => {
        ingested = page;
      },
    });

    follower.handleGossip(message, ctx);

    expect(ingested?.blockId).toBe(expected.blockId);
    expect(store.has(expected.blockId)).toBe(true);
    expect(store.getTip()?.blockId).toBe(expected.blockId);
    expect(store.getTip()?.height).toBe(expected.height);
    // The stored body (proof-stripped by default) re-parses to the same block.
    expect(parseHeardBlock(store.getBody(expected.blockId)!).blockId).toBe(
      expected.blockId,
    );
    // It is canonical at its height.
    expect(store.getCanonicalId(expected.height)).toBe(expected.blockId);
  });
});

describe.skipIf(!hasFixture)(
  'BlockStore proof-stripping — real mainnet block',
  () => {
    const message = hasFixture ? readFileSync(fixture) : new Uint8Array();

    it('strips proofs by default but keeps a valid, smaller body', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'rose-node-strip-'));
      const store = BlockStore.open(dir); // storeProofs defaults to false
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
