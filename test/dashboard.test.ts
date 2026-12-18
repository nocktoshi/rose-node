import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {startDashboard} from '../src/dashboard/server.js';
import {DashboardState, historySpan} from '../src/dashboard/state.js';
import type {Page} from '../src/primitives/index.js';
import {BlockStore} from '../src/storage/index.js';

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
    store.acceptBlock(
      mkPage({blockId: 'h0', height: 0n, accumulatedWork: 10n}),
      new Uint8Array([1]),
    );
    store.acceptBlock(
      mkPage({
        blockId: 'h1',
        parent: 'h0',
        height: 1n,
        accumulatedWork: 20n,
      }),
      new Uint8Array([2]),
    );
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
      expect(await home.text()).toContain('ROSE NODE');
      const metrics = await fetch(
        `http://127.0.0.1:${handle.port}/api/metrics`,
      );
      const body = (await metrics.json()) as {
        tipHeight: string;
        backfillRatio: number;
        gossip: {blocks: number; txs: number};
        memory: {rss: number};
        cpuPercent: number;
      };
      expect(body.tipHeight).toBe('1');
      expect(body.backfillRatio).toBe(100);
      expect(body.gossip.blocks).toBe(1);
      expect(body.gossip.txs).toBe(1);
      expect(body.memory.rss).toBeGreaterThan(0);
      expect(body.cpuPercent).toBeGreaterThanOrEqual(0);
    } finally {
      await handle.stop();
    }
  });
});
