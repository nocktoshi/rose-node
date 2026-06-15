import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {backfill, type BlockFetcher} from '../src/node/index.js';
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
const id = (h: bigint): string => `id${h}`;

/** A synthetic ancestor chain: block at height h has id `id{h}`, parent `id{h-1}`. */
const chainFetcher = (): BlockFetcher => async (height: bigint) => ({
  page: mkPage({
    blockId: id(height),
    parent: height === 0n ? 'genesis' : id(height - 1n),
    height,
    accumulatedWork: height * 10n,
  }),
  body: body(`block-${height}`),
});

describe('backfill', () => {
  let dir: string;
  let store: BlockStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rose-node-backfill-'));
    store = BlockStore.open(dir);
    // Establish a tip at height 5 (its parent id4 is not yet stored).
    store.acceptBlock(
      mkPage({
        blockId: id(5n),
        parent: id(4n),
        height: 5n,
        accumulatedWork: 50n,
      }),
      body('tip'),
    );
  });
  afterEach(async () => {
    await store.close();
    rmSync(dir, {recursive: true, force: true});
  });

  it('fills ancestors down to genesis and makes them canonical', async () => {
    const res = await backfill(store, chainFetcher(), {toHeight: 0n});
    expect(res.stored).toBe(5); // heights 4,3,2,1,0
    expect(res.fromHeight).toBe(4n);
    expect(res.toHeight).toBe(0n);

    for (let h = 0n; h <= 4n; h++) {
      expect(store.getCanonicalId(h)).toBe(id(h));
      expect(store.getHeader(id(h))?.height).toBe(h);
      expect(store.getBody(id(h))).toEqual(body(`block-${h}`));
    }
    // The tip is unchanged by backfill.
    expect(store.getTip()?.height).toBe(5n);
  });

  it('respects maxBlocks and is resumable', async () => {
    const first = await backfill(store, chainFetcher(), {maxBlocks: 2});
    expect(first.stored).toBe(2); // heights 4, 3
    expect([first.fromHeight, first.toHeight]).toEqual([4n, 3n]);

    // Resume: continues below the already-filled ancestors.
    const second = await backfill(store, chainFetcher(), {toHeight: 0n});
    expect(second.fromHeight).toBe(2n);
    expect(second.toHeight).toBe(0n);
    expect(store.getCanonicalId(0n)).toBe(id(0n));
  });

  it('stops on a fork (unexpected block-id)', async () => {
    const liar: BlockFetcher = async height => ({
      page: mkPage({blockId: 'WRONG', parent: id(height - 1n), height}),
      body: body('x'),
    });
    const res = await backfill(store, liar, {toHeight: 0n});
    expect(res.stored).toBe(0);
    expect(res.stopped).toContain('fork at #4');
  });
});
