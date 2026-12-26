import {digestFromBelts, digestToBase58} from '@nockchain/rose-ts/internal';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {startDashboard} from '../src/dashboard/server.js';
import {indexPageTransactions} from '../src/consensus/tx/decode.js';
import {DashboardState, historySpan} from '../src/dashboard/state.js';
import type {Page} from '../src/primitives/index.js';
import {BlockStore} from '../src/storage/index.js';
import {heardV1} from './helpers/page.js';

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
  accumulatedWork: 10n,
  height: 0n,
  ...over,
});

describe('dashboard', () => {
  let dir: string;
  let store: BlockStore;

  afterEach(async () => {
    await store?.close();
    if (dir) rmSync(dir, {recursive: true, force: true});
  });

  it('reports tip height, backfill span, gossip, memory, and cpu', async () => {
    dir = mkdtempSync(join(tmpdir(), 'rose-node-dash-'));
    store = BlockStore.open(dir);
    const id0 = digestToBase58(digestFromBelts([0n, 1n, 2n, 3n, 4n]));
    const id1 = digestToBase58(digestFromBelts([1n, 1n, 2n, 3n, 4n]));
    const page0 = mkPage({blockId: id0, height: 0n, accumulatedWork: 10n});
    const page1 = mkPage({
      blockId: id1,
      parent: id0,
      height: 1n,
      accumulatedWork: 20n,
    });
    store.acceptBlock(
      page0,
      heardV1([0n, 1n, 2n, 3n, 4n], [9n, 9n, 9n, 9n, 9n], 0n, 10n),
    );
    store.acceptBlock(
      page1,
      heardV1([1n, 1n, 2n, 3n, 4n], [0n, 1n, 2n, 3n, 4n], 1n, 20n),
    );
    indexPageTransactions(store, page0);
    indexPageTransactions(store, page1);
    store.setVerified({blockId: id1, height: 1n});
    const span = historySpan(store);
    expect(span.tipHeight).toBe(1n);
    expect(span.floorHeight).toBe(0n);
    expect(span.indexed).toBe(2);
    expect(span.ratio).toBe(100);

    const state = new DashboardState();
    state.block(1n, 'h1', true);
    state.tx(true);
    const handle = await startDashboard(store, state, {port: 0});
    try {
      const home = await fetch(`http://127.0.0.1:${handle.port}/`);
      expect(home.status).toBe(200);
      const html = await home.text();
      expect(html).toContain('ROSE NODE');
      expect(html).toContain('gRPC playground');
      expect(html).toContain(
        'nockchain.public.v2.NockchainService/WalletGetBalance',
      );
      const metrics = await fetch(
        `http://127.0.0.1:${handle.port}/api/metrics`,
      );
      const body = (await metrics.json()) as {
        tipHeight: string;
        verifiedHeight: string | null;
        backfillRatio: number;
        gossip: {blocks: number; txs: number};
        memory: {rss: number};
        cpuPercent: number;
      };
      expect(body.tipHeight).toBe('1');
      expect(body.verifiedHeight).toBe('1');
      expect(html).toContain('Verified');
      expect(body.backfillRatio).toBe(100);
      expect(body.gossip.blocks).toBe(1);
      expect(body.gossip.txs).toBe(1);
      expect(body.memory.rss).toBeGreaterThan(0);
      expect(body.cpuPercent).toBeGreaterThanOrEqual(0);

      const call = async (method: string, request: unknown) => {
        const res = await fetch(`http://127.0.0.1:${handle.port}/api/rpc`, {
          method: 'POST',
          headers: {'content-type': 'application/json'},
          body: JSON.stringify({method, request}),
        });
        return {status: res.status, body: (await res.json()) as unknown};
      };
      const listed = await call('GetBlocks', {
        page: {client_page_items_limit: 1},
      });
      expect(listed.status).toBe(200);
      const listedBody = listed.body as {
        blocks: {blocks: {height: string}[]; current_height: string};
      };
      expect(listedBody.blocks.current_height).toBe('1');
      expect(listedBody.blocks.blocks).toHaveLength(1);
      expect(listedBody.blocks.blocks[0]?.height).toBe('1');

      const details = await call('GetBlockDetails', {height: '1'});
      expect(details.status).toBe(200);
      const detailBody = details.body as {
        details: {height: string; target: {raw_bytes: string}};
      };
      expect(detailBody.details.height).toBe('1');
      expect(detailBody.details.target.raw_bytes).toBe('64');

      const balance = await call('WalletGetBalance', {});
      expect(balance.status).toBe(200);
      expect(
        (balance.body as {error: {message: string}}).error.message,
      ).toContain('required');
      const unknown = await call('Nope', {});
      expect(unknown.status).toBe(400);
    } finally {
      await handle.stop();
    }
  });
});
