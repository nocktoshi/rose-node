import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {indexPageTransactions} from '../src/consensus/tx/decode.js';
import {peerTraffic, resetPeerStats} from '../src/network/peer-stats.js';
import {ensurePrefix, planSync} from '../src/node/plan.js';
import {
  sync,
  syncOnce,
  type FetchedBlock,
  type SyncFetcher,
} from '../src/node/sync.js';
import type {Page} from '../src/primitives/index.js';
import {emissionAt} from '../src/consensus/constants.js';
import {BlockStore} from '../src/storage/index.js';
import {digestId, heardV1} from './helpers/page.js';

const mkPage = (over: Partial<Page>): Page => ({
  version: 1,
  blockId: 'b0',
  hasPow: true,
  parent: 'genesis',
  txIds: [],
  coinbaseRecipients: 0,
  timestamp: 1000n,
  epochCounter: 0n,
  target: 100n,
  accumulatedWork: 0n,
  height: 0n,
  ...over,
});
const body = (s: string): Uint8Array => new TextEncoder().encode(s);
const id = (h: bigint): string => digestId(h + 1n, 1n, 1n, 1n, 1n);
const parentOf = (h: bigint): string =>
  h === 0n ? digestId(9n, 9n, 9n, 9n, 9n) : id(h - 1n);

const pageAt = (height: bigint, txIds: readonly string[] = []): Page =>
  mkPage({
    blockId: id(height),
    parent: parentOf(height),
    height,
    accumulatedWork: (height + 1n) * 10n,
    txIds: [...txIds],
    coinbase: height === 0n ? [] : [{id: 'miner', coins: emissionAt(height)}],
  });

const proofBody = (height: bigint): Uint8Array =>
  heardV1(
    [height + 1n, 1n, 1n, 1n, 1n],
    height === 0n ? [9n, 9n, 9n, 9n, 9n] : [height, 1n, 1n, 1n, 1n],
    height,
    height * 10n,
  );

const storeComplete = (
  store: BlockStore,
  height: bigint,
  tip = false,
  txIds: readonly string[] = [],
): void => {
  const page = pageAt(height, txIds);
  store.putBlock(page, proofBody(height));
  store.setCanonical(height, page.blockId);
  if (tip) {
    store.setTip({
      blockId: page.blockId,
      height: page.height,
      accumulatedWork: page.accumulatedWork,
    });
  }
  for (const txId of txIds) store.putTxs([{txId, body: body(txId)}]);
  indexPageTransactions(store, page);
};

const chainFetcher =
  (delayMs = 0, inflight?: {n: number; max: number}): SyncFetcher =>
  async (start, len) => {
    if (inflight) {
      inflight.n += 1;
      inflight.max = Math.max(inflight.max, inflight.n);
    }
    if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
    const blocks: FetchedBlock[] = [];
    for (let i = 0; i < len; i++) {
      const height = start + BigInt(i);
      blocks.push({
        page: pageAt(height),
        body: proofBody(height),
        txs: [],
      });
    }
    if (inflight) inflight.n -= 1;
    return blocks;
  };

const target5 = {targetHeight: () => 5n};

describe('planSync', () => {
  let dir: string;
  let store: BlockStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rose-node-plan-'));
    store = BlockStore.open(dir);
  });
  afterEach(async () => {
    await store.close();
    rmSync(dir, {recursive: true, force: true});
  });

  it('returns an empty plan when there is no tip', () => {
    expect(planSync(store)).toMatchObject({
      tipHeight: null,
      complete: 0,
      range: null,
    });
  });

  it('plans a forward fetch from 0 when only a high tip is stored', () => {
    store.acceptBlock(pageAt(5n), proofBody(5n));
    const plan = planSync(store);
    expect(plan.tipHeight).toBe(5n);
    expect(plan.nextHeight).toBe(0n);
    expect(plan.range).toEqual({start: 0n, end: 5n});
  });

  it('reports a complete chain through genesis', () => {
    for (let h = 0n; h < 3n; h++) storeComplete(store, h);
    storeComplete(store, 3n, true);
    const plan = planSync(store);
    expect(plan.missing).toBe(0);
    expect(plan.percent).toBe(100);
    expect(plan.range).toBeNull();
  });

  it('stops the prefix at the first hole', () => {
    storeComplete(store, 0n);
    storeComplete(store, 1n);
    storeComplete(store, 4n, true);
    const plan = planSync(store);
    expect(plan.prefixHeight).toBe(1n);
    expect(plan.nextHeight).toBe(2n);
    expect(plan.range).toEqual({start: 2n, end: 4n});
  });

  it('marks stored blocks without transactions or notes as incomplete', () => {
    storeComplete(store, 0n, true);
    const page = pageAt(1n, ['tx-a']);
    store.acceptBlock(page, proofBody(1n));
    const plan = planSync(store);
    expect(plan.nextHeight).toBe(1n);
    expect(plan.range).toEqual({start: 1n, end: 1n});
  });

  it('keeps a stored prefix even when a body has no proof', () => {
    storeComplete(store, 0n);
    const page = pageAt(1n);
    store.putBlock(page, body('no-proof'));
    store.setCanonical(1n, page.blockId);
    store.setTip({
      blockId: page.blockId,
      height: page.height,
      accumulatedWork: page.accumulatedWork,
    });
    indexPageTransactions(store, page);
    const plan = planSync(store);
    expect(plan.prefixHeight).toBe(1n);
    expect(plan.range).toBeNull();
    expect(ensurePrefix(store)).toBe(false);
    expect(store.getTip()?.height).toBe(1n);
  });

  it('drops a suffix above the complete prefix', () => {
    storeComplete(store, 0n);
    storeComplete(store, 1n, true);
    storeComplete(store, 4n, true);
    expect(ensurePrefix(store)).toBe(true);
    expect(store.getCanonicalId(4n)).toBeUndefined();
    expect(store.getTip()?.height).toBe(1n);
    expect(planSync(store).range).toBeNull();
  });
});

describe('syncOnce', () => {
  let dir: string;
  let store: BlockStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rose-node-sync-'));
    store = BlockStore.open(dir);
  });
  afterEach(async () => {
    resetPeerStats();
    await store.close();
    rmSync(dir, {recursive: true, force: true});
  });

  it('fetches from height 0 through the target and sets the tip', async () => {
    const res = await syncOnce(store, chainFetcher(), {
      concurrency: 2,
      ...target5,
    });
    expect(res.stopped).toBe('caught up');
    for (let h = 0n; h <= 5n; h++) {
      expect(store.getCanonicalId(h)).toBe(id(h));
      expect(store.getHeader(id(h))?.height).toBe(h);
    }
    expect(store.getTip()?.height).toBe(5n);
    expect(planSync(store, 5n).missing).toBe(0);
  });

  it('counts synced blocks against the peer that sent them', async () => {
    const fetch: SyncFetcher = async (start, len) => {
      const blocks = await chainFetcher()(start, len);
      return blocks.map(block => ({...block, peerId: 'peer-sync'}));
    };
    const res = await syncOnce(store, fetch, {
      concurrency: 2,
      ...target5,
    });
    expect(res.stopped).toBe('caught up');
    expect(peerTraffic('peer-sync').blocks).toBe(6);
  });

  it('resumes after a partial run and skips complete heights', async () => {
    const first = await syncOnce(store, chainFetcher(), {
      maxBlocks: 2,
      rangeLen: 2,
      concurrency: 1,
      ...target5,
    });
    expect(first.stored).toBe(2);
    expect(store.getCanonicalId(0n)).toBe(id(0n));
    expect(store.getCanonicalId(1n)).toBe(id(1n));

    const second = await syncOnce(store, chainFetcher(), {
      concurrency: 2,
      ...target5,
    });
    expect(second.stopped).toBe('caught up');
    expect(planSync(store, 5n).missing).toBe(0);
  });

  it('truncates a suffix above a hole and continues from the prefix', async () => {
    storeComplete(store, 0n);
    storeComplete(store, 1n, true);
    store.acceptBlock(pageAt(5n), proofBody(5n));
    const res = await syncOnce(store, chainFetcher(), {
      concurrency: 2,
      ...target5,
    });
    expect(res.stopped).toBe('caught up');
    expect(store.getTip()?.height).toBe(5n);
    expect(store.getCanonicalId(2n)).toBe(id(2n));
    expect(planSync(store, 5n).missing).toBe(0);
  });

  it('reorgs onto a heavier branch when the next block has a new parent', async () => {
    for (let h = 0n; h <= 2n; h++) storeComplete(store, h, h === 2n);
    const forkId = (h: bigint): string => digestId(h + 40n, 2n, 2n, 2n, 2n);
    const forkParent = (h: bigint): string =>
      h === 2n ? id(1n) : forkId(h - 1n);
    const forkPage = (height: bigint): Page =>
      mkPage({
        blockId: forkId(height),
        parent: forkParent(height),
        height,
        accumulatedWork: 100n + height,
        coinbase: [{id: 'miner', coins: emissionAt(height)}],
      });
    const forkBody = (height: bigint): Uint8Array =>
      heardV1(
        [height + 40n, 2n, 2n, 2n, 2n],
        height === 2n ? [2n, 1n, 1n, 1n, 1n] : [height + 39n, 2n, 2n, 2n, 2n],
        height,
        100n + height,
      );
    const fetch: SyncFetcher = async (start, len) => {
      const blocks: FetchedBlock[] = [];
      for (let i = 0; i < len; i++) {
        const height = start + BigInt(i);
        if (height <= 1n) {
          blocks.push({
            page: pageAt(height),
            body: proofBody(height),
            txs: [],
          });
        } else {
          blocks.push({
            page: forkPage(height),
            body: forkBody(height),
            txs: [],
          });
        }
      }
      return blocks;
    };
    const res = await syncOnce(store, fetch, {
      concurrency: 1,
      rangeLen: 2,
      targetHeight: () => 3n,
    });
    expect(res.stopped).toBe('caught up');
    expect(store.getCanonicalId(2n)).toBe(forkId(2n));
    expect(store.getCanonicalId(3n)).toBe(forkId(3n));
    expect(store.getTip()?.blockId).toBe(forkId(3n));
  });

  it('stops on a parent-id mismatch', async () => {
    const liar: SyncFetcher = async (start, len) => {
      const blocks: FetchedBlock[] = [];
      for (let i = 0; i < len; i++) {
        const height = start + BigInt(i);
        blocks.push({
          page: mkPage({
            blockId: 'WRONG',
            parent: height === 0n ? 'genesis' : id(height - 1n),
            height,
          }),
          body: proofBody(height),
          txs: [],
        });
      }
      return blocks;
    };
    const res = await syncOnce(store, liar, {
      concurrency: 1,
      rangeLen: 8,
      ...target5,
    });
    expect(res.stored).toBe(0);
    expect(res.stopped).toContain('fork');
  });

  it('indexes notes from bundled transactions in the same commit', async () => {
    const txBody = body('raw-tx');
    const fetch: SyncFetcher = async (start, len) => {
      const blocks: FetchedBlock[] = [];
      for (let i = 0; i < len; i++) {
        const height = start + BigInt(i);
        blocks.push({
          page: pageAt(height, height === 1n ? ['tx-a'] : []),
          body: proofBody(height),
          txs: height === 1n ? [{txId: 'tx-a', body: txBody}] : [],
        });
      }
      return blocks;
    };
    const res = await syncOnce(store, fetch, {
      concurrency: 1,
      targetHeight: () => 1n,
    });
    expect(res.stored).toBe(0);
    expect(res.stopped).toMatch(/tx-a did not decode|verify failed/);
    expect(store.hasTx('tx-a')).toBe(false);
  });

  it('keeps more than one range in flight and starts the next as one finishes', async () => {
    const inflight = {n: 0, max: 0};
    await syncOnce(store, chainFetcher(40, inflight), {
      concurrency: 3,
      rangeLen: 1,
      ...target5,
    });
    expect(inflight.max).toBeGreaterThan(1);
    expect(planSync(store, 5n).missing).toBe(0);
  });

  it('splits chunks when the fetcher prefers single blocks', async () => {
    const seen: number[] = [];
    const fetch: SyncFetcher = async (start, len) => {
      seen.push(len);
      return chainFetcher()(start, len);
    };
    fetch.preferredLen = () => 1;
    const res = await syncOnce(store, fetch, {
      concurrency: 2,
      rangeLen: 4,
      ...target5,
    });
    expect(res.stopped).toBe('caught up');
    expect(seen.every(len => len === 1)).toBe(true);
    expect(planSync(store, 5n).missing).toBe(0);
  });

  it('stops cleanly when aborted', async () => {
    const abort = new AbortController();
    const fetch: SyncFetcher = async (start, len) => {
      abort.abort();
      return chainFetcher()(start, len);
    };
    const res = await syncOnce(store, fetch, {
      concurrency: 1,
      signal: abort.signal,
      ...target5,
    });
    expect(res.stopped).toBe('aborted');
  });

  it('commits height 0 as soon as it arrives, before the rest of the range', async () => {
    let releaseRest: (() => void) | undefined;
    const rest = new Promise<void>(resolve => {
      releaseRest = resolve;
    });
    const fetch: SyncFetcher = async (start, len, onBlock) => {
      const blocks = await chainFetcher()(start, len);
      if (start === 0n && blocks[0]) {
        onBlock?.(blocks[0]);
        await rest;
      }
      return blocks;
    };
    const running = syncOnce(store, fetch, {
      concurrency: 1,
      rangeLen: 4,
      ...target5,
    });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(store.getCanonicalId(0n)).toBe(id(0n));
    expect(store.getTip()?.height).toBe(0n);
    releaseRest?.();
    const res = await running;
    expect(res.stopped).toBe('caught up');
    expect(planSync(store, 5n).missing).toBe(0);
  });

  it('keeps a short range prefix and fetches the missing suffix', async () => {
    const fetch: SyncFetcher = async (start, len) => {
      const blocks = await chainFetcher()(start, len);
      return start === 0n && len > 2 ? blocks.slice(0, 2) : blocks;
    };
    const res = await syncOnce(store, fetch, {
      concurrency: 1,
      rangeLen: 4,
      ...target5,
    });
    expect(res.stopped).toBe('caught up');
    expect(planSync(store, 5n).missing).toBe(0);
  });

  it('retries the frontier after an aborted fetch', async () => {
    let frontierAttempts = 0;
    const fetch: SyncFetcher = async (start, len) => {
      if (start === 0n) {
        frontierAttempts += 1;
        if (frontierAttempts === 1) {
          throw new DOMException('This operation was aborted', 'AbortError');
        }
      }
      return chainFetcher()(start, len);
    };
    const res = await syncOnce(store, fetch, {
      concurrency: 2,
      rangeLen: 2,
      ...target5,
    });
    expect(res.stopped).toBe('caught up');
    expect(frontierAttempts).toBeGreaterThan(1);
    expect(planSync(store, 5n).missing).toBe(0);
  });

  it('does not let a failed peer block the others', async () => {
    let calls = 0;
    const fetch: SyncFetcher = async (start, len) => {
      calls += 1;
      if (start === 0n && calls === 1) throw new Error('peer down');
      return chainFetcher()(start, len);
    };
    const first = await syncOnce(store, fetch, {
      concurrency: 2,
      rangeLen: 2,
      ...target5,
    });
    expect(first.stopped).toBe('caught up');
    expect(planSync(store, 5n).missing).toBe(0);
  });

  it('fetches the next block when gossip has not raised the tip', async () => {
    for (let h = 0n; h <= 5n; h++) storeComplete(store, h, h === 5n);
    store.noteHeardTip(5n);
    const abort = new AbortController();
    const running = sync(store, chainFetcher(), {
      signal: abort.signal,
      targetHeight: () => 5n,
      tipProbeMs: 20,
    });
    const deadline = Date.now() + 2_000;
    while ((store.getTip()?.height ?? 0n) < 6n && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    abort.abort();
    await running;
    expect(store.getHeardTip()).toBeGreaterThanOrEqual(6n);
    expect(store.getTip()?.height).toBe(6n);
  });
});
