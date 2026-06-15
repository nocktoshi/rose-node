import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {
  crossCheckGrpc,
  verifyChain,
  type BlockOracle,
} from '../src/node/index.js';
import {BlockStore} from '../src/storage/index.js';
import type {Page} from '../src/primitives/index.js';

const mkPage = (over: Partial<Page>): Page => ({
  version: 1,
  blockId: 'b0',
  hasPow: true,
  parent: 'genesis',
  txIds: [],
  coinbaseRecipients: 1,
  timestamp: 1000n,
  epochCounter: 0n,
  target: 100n,
  accumulatedWork: 0n,
  height: 0n,
  ...over,
});
const body = (s: string): Uint8Array => new TextEncoder().encode(s);

describe('verify + cross-check', () => {
  let dir: string;
  let store: BlockStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rose-node-verify-'));
    store = BlockStore.open(dir);
  });
  afterEach(async () => {
    await store.close();
    rmSync(dir, {recursive: true, force: true});
  });

  const seedChain = (): void => {
    store.acceptBlock(
      mkPage({blockId: 'id0', height: 0n, accumulatedWork: 10n}),
      body('0'),
    );
    store.acceptBlock(
      mkPage({blockId: 'id1', parent: 'id0', height: 1n, accumulatedWork: 20n}),
      body('1'),
    );
    store.acceptBlock(
      mkPage({blockId: 'id2', parent: 'id1', height: 2n, accumulatedWork: 30n}),
      body('2'),
    );
  };

  it('verifyChain passes on an empty store', () => {
    expect(verifyChain(store)).toMatchObject({ok: true, checked: 0});
  });

  it('verifyChain passes on a consistent chain', () => {
    seedChain();
    const res = verifyChain(store, {checkBodies: false});
    expect(res.ok).toBe(true);
    expect(res.checked).toBe(3);
    expect(res.fromHeight).toBe(0n);
    expect(res.toHeight).toBe(2n);
  });

  it('verifyChain flags a broken parent linkage', () => {
    store.acceptBlock(
      mkPage({blockId: 'id0', height: 0n, accumulatedWork: 10n}),
      body('0'),
    );
    // Heavier block whose height does not follow its parent.
    store.acceptBlock(
      mkPage({blockId: 'bad', parent: 'id0', height: 9n, accumulatedWork: 20n}),
      body('x'),
    );
    const res = verifyChain(store, {checkBodies: false});
    expect(res.ok).toBe(false);
    expect(res.issues.some(i => i.includes('does not follow parent'))).toBe(
      true,
    );
  });

  const oracle = (
    blocks: {height: bigint; blockId: string}[],
    tip: bigint,
  ): BlockOracle => ({
    getBlocks: async () => ({
      currentHeight: tip,
      blocks: blocks.map(b => ({
        height: b.height,
        blockId: b.blockId,
        parent: null,
        timestamp: 0n,
        txIds: [],
      })),
    }),
  });

  it('crossCheckGrpc matches when local agrees with the oracle', async () => {
    seedChain();
    const res = await crossCheckGrpc(
      store,
      oracle(
        [
          {height: 2n, blockId: 'id2'},
          {height: 1n, blockId: 'id1'},
          {height: 0n, blockId: 'id0'},
        ],
        2n,
      ),
    );
    expect(res).toMatchObject({ok: true, compared: 3, matches: 3});
    expect(res.mismatches).toEqual([]);
    expect(res.missingLocally).toEqual([]);
  });

  it('crossCheckGrpc reports mismatches and not-yet-local heights', async () => {
    seedChain();
    const res = await crossCheckGrpc(
      store,
      oracle(
        [
          {height: 3n, blockId: 'id3'}, // we don't have height 3 yet
          {height: 2n, blockId: 'WRONG'}, // disagreement
          {height: 1n, blockId: 'id1'},
        ],
        3n,
      ),
    );
    expect(res.ok).toBe(false);
    expect(res.compared).toBe(2);
    expect(res.matches).toBe(1);
    expect(res.mismatches).toEqual([
      {height: 2n, local: 'id2', oracle: 'WRONG'},
    ]);
    expect(res.missingLocally).toEqual([3n]);
  });
});
