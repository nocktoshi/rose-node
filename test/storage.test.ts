import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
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

describe('BlockStore', () => {
  let dir: string;
  let store: BlockStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rose-node-store-'));
    store = BlockStore.open(dir);
  });
  afterEach(async () => {
    await store.close();
    rmSync(dir, {recursive: true, force: true});
  });

  it('stores and reads back a block body + header', () => {
    const p = mkPage({blockId: 'b0', height: 0n, accumulatedWork: 10n});
    const res = store.acceptBlock(p, body('body-b0'));
    expect(res).toEqual({stored: true, newTip: true, reorg: false});

    expect(store.has('b0')).toBe(true);
    expect(store.getHeader('b0')?.accumulatedWork).toBe(10n);
    expect(store.getBody('b0')).toEqual(body('body-b0'));
    expect(store.getTip()).toEqual({
      blockId: 'b0',
      height: 0n,
      accumulatedWork: 10n,
    });
  });

  it('advances the canonical chain and is idempotent', () => {
    store.acceptBlock(
      mkPage({blockId: 'b0', height: 0n, accumulatedWork: 10n}),
      body('b0'),
    );
    store.acceptBlock(
      mkPage({blockId: 'b1', parent: 'b0', height: 1n, accumulatedWork: 20n}),
      body('b1'),
    );
    expect(store.getCanonicalId(1n)).toBe('b1');
    expect(store.getBlockByHeight(0n)?.blockId).toBe('b0');

    // Re-accepting an existing, non-heavier block is a no-op.
    const again = store.acceptBlock(
      mkPage({blockId: 'b1', parent: 'b0', height: 1n, accumulatedWork: 20n}),
      body('b1'),
    );
    expect(again).toEqual({stored: false, newTip: false, reorg: false});
  });

  it('reorgs to a heavier competing chain', () => {
    store.acceptBlock(
      mkPage({blockId: 'b0', height: 0n, accumulatedWork: 10n}),
      body('b0'),
    );
    store.acceptBlock(
      mkPage({blockId: 'b1', parent: 'b0', height: 1n, accumulatedWork: 20n}),
      body('b1'),
    );
    store.acceptBlock(
      mkPage({blockId: 'b2', parent: 'b1', height: 2n, accumulatedWork: 30n}),
      body('b2'),
    );
    expect(store.getTip()?.blockId).toBe('b2');

    // Heavier fork off b0 at height 1.
    const res = store.acceptBlock(
      mkPage({blockId: 'a1', parent: 'b0', height: 1n, accumulatedWork: 100n}),
      body('a1'),
    );
    expect(res.newTip).toBe(true);
    expect(res.reorg).toBe(true);
    expect(store.getTip()?.blockId).toBe('a1');
    expect(store.getCanonicalId(1n)).toBe('a1');
  });

  it('indexes transactions (mempool) idempotently and persists them', async () => {
    expect(store.putTx('tx-a', body('raw-a'))).toBe(true);
    expect(store.putTx('tx-a', body('raw-a'))).toBe(false); // idempotent
    expect(store.putTx('tx-b', body('raw-b'))).toBe(true);

    expect(store.hasTx('tx-a')).toBe(true);
    expect(store.getTx('tx-b')).toEqual(body('raw-b'));
    expect(store.txCount()).toBe(2);

    await store.close();
    store = BlockStore.open(dir);
    expect(store.txCount()).toBe(2);
    expect(store.getTx('tx-a')).toEqual(body('raw-a'));
  });

  it('bounds the mempool with FIFO eviction', () => {
    const bounded = BlockStore.open(
      mkdtempSync(join(tmpdir(), 'rose-node-mp-')),
      {
        maxMempoolTxs: 3,
      },
    );
    for (let i = 0; i < 5; i++) bounded.putTx(`tx-${i}`, body(`raw-${i}`));

    expect(bounded.txCount()).toBe(3);
    // Oldest two evicted; newest three retained.
    expect(bounded.hasTx('tx-0')).toBe(false);
    expect(bounded.hasTx('tx-1')).toBe(false);
    expect(bounded.hasTx('tx-2')).toBe(true);
    expect(bounded.hasTx('tx-4')).toBe(true);
    return bounded.close();
  });

  it('does not evict transactions already included in a stored block', async () => {
    const bounded = BlockStore.open(
      mkdtempSync(join(tmpdir(), 'rose-node-confirmed-')),
      {maxMempoolTxs: 2},
    );
    bounded.putTxs([{txId: 'confirmed', body: body('raw-confirmed')}]);
    bounded.putTx('mem-0', body('raw-0'));
    bounded.putTx('mem-1', body('raw-1'));
    bounded.putTx('mem-2', body('raw-2'));
    expect(bounded.hasTx('confirmed')).toBe(true);
    expect(bounded.hasTx('mem-2')).toBe(true);
    await bounded.close();
  });

  it('persists the tip across reopen', async () => {
    store.acceptBlock(
      mkPage({blockId: 'b0', height: 0n, accumulatedWork: 10n}),
      body('b0'),
    );
    store.acceptBlock(
      mkPage({blockId: 'b1', parent: 'b0', height: 1n, accumulatedWork: 20n}),
      body('b1'),
    );
    await store.close();

    store = BlockStore.open(dir);
    expect(store.getTip()).toEqual({
      blockId: 'b1',
      height: 1n,
      accumulatedWork: 20n,
    });
    expect(store.getBody('b1')).toEqual(body('b1'));
    expect(store.getCanonicalId(1n)).toBe('b1');
  });

  it('finds notes by lock after LMDB stores the index key', () => {
    store.applyNoteDelta(
      'b0',
      {
        spent: [],
        created: [
          {
            name: 'lock-a.note-1',
            assets: '10',
            origin: '1',
            lockFirst: 'lock-a',
            parentHash: '',
            coinbase: false,
            sourceTx: 'tx',
          },
        ],
      },
      [],
    );
    expect(store.notesForLock('lock-a').map(note => note.name)).toEqual([
      'lock-a.note-1',
    ]);
    expect(store.notesForLock('lock-b')).toEqual([]);
    expect(store.getNoteDelta('b0')?.created[0]?.name).toBe('lock-a.note-1');
  });

  it('persists peer stats across reopen', async () => {
    await store.savePeerStats([
      {
        id: 'peer-a',
        stats: {
          generation: 2,
          requests: 3,
          bytesSent: 90,
          bytesReceived: 400,
          rttSumMs: 120,
          rttCount: 3,
          batchSum: 3,
          batchCount: 3,
          failures: 1,
          timeouts: 1,
          blocks: 2,
          propagationSumMs: 800,
          propagationCount: 2,
        },
      },
    ]);
    await store.close();

    store = BlockStore.open(dir);
    expect(store.loadPeerStats()).toEqual([
      {
        id: 'peer-a',
        stats: {
          generation: 2,
          requests: 3,
          bytesSent: 90,
          bytesReceived: 400,
          rttSumMs: 120,
          rttCount: 3,
          batchSum: 3,
          batchCount: 3,
          failures: 1,
          timeouts: 1,
          blocks: 2,
          propagationSumMs: 800,
          propagationCount: 2,
        },
      },
    ]);
  });

  it('writes confirmed transactions while peer stats are flushing', async () => {
    const flushing = store.savePeerStats([
      {
        id: 'peer-a',
        stats: {
          generation: 2,
          requests: 1,
          bytesSent: 10,
          bytesReceived: 20,
          rttSumMs: 5,
          rttCount: 1,
          batchSum: 1,
          batchCount: 1,
          failures: 0,
          timeouts: 0,
          blocks: 0,
          propagationSumMs: 0,
          propagationCount: 0,
        },
      },
    ]);
    expect(store.putTxs([{txId: 'tx-a', body: body('raw-a')}])).toBe(1);
    await flushing;
    expect(store.getTx('tx-a')).toEqual(body('raw-a'));
  });

  it('truncates canonical heights above a prefix and restores the tip', () => {
    store.acceptBlock(
      mkPage({blockId: 'b0', height: 0n, accumulatedWork: 10n}),
      body('b0'),
    );
    store.acceptBlock(
      mkPage({blockId: 'b1', parent: 'b0', height: 1n, accumulatedWork: 20n}),
      body('b1'),
    );
    store.acceptBlock(
      mkPage({blockId: 'b2', parent: 'b1', height: 2n, accumulatedWork: 30n}),
      body('b2'),
    );
    store.truncateAfter(0n);
    expect(store.getCanonicalId(0n)).toBe('b0');
    expect(store.getCanonicalId(1n)).toBeUndefined();
    expect(store.getCanonicalId(2n)).toBeUndefined();
    expect(store.getTip()?.blockId).toBe('b0');
    expect(store.getHighestCanonicalHeight()).toBe(0n);
  });

  it('persists the deep-verification watermark across reopen', async () => {
    store.acceptBlock(
      mkPage({blockId: 'b0', height: 0n, accumulatedWork: 10n}),
      body('b0'),
    );
    store.acceptBlock(
      mkPage({blockId: 'b1', parent: 'b0', height: 1n, accumulatedWork: 20n}),
      body('b1'),
    );
    store.setVerified({blockId: 'b1', height: 1n});
    await store.close();

    store = BlockStore.open(dir);
    expect(store.getVerified()).toEqual({blockId: 'b1', height: 1n});
  });

  it('rewinds the verification watermark when the marked block leaves the chain', () => {
    store.acceptBlock(
      mkPage({blockId: 'b0', height: 0n, accumulatedWork: 10n}),
      body('b0'),
    );
    store.acceptBlock(
      mkPage({blockId: 'b1', parent: 'b0', height: 1n, accumulatedWork: 20n}),
      body('b1'),
    );
    store.acceptBlock(
      mkPage({blockId: 'b2', parent: 'b1', height: 2n, accumulatedWork: 30n}),
      body('b2'),
    );
    store.setVerified({blockId: 'b2', height: 2n});
    store.truncateAfter(0n);
    expect(store.getVerified()).toEqual({blockId: 'b0', height: 0n});
  });
});
