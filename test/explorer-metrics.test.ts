import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {dispatchMetrics} from '../src/grpc-server/services.js';
import {GrpcRuntime} from '../src/grpc-server/runtime.js';
import type {Page} from '../src/primitives/index.js';
import {BlockStore} from '../src/storage/index.js';
import {heardV1} from './helpers/page.js';

const URBIT_UNIX_EPOCH_SECS = 0x8000_000c_ce9e_0d80n;

const mkPage = (over: Partial<Page>): Page => ({
  version: 1,
  blockId: 'b0',
  hasPow: true,
  parent: 'genesis',
  txIds: [],
  coinbaseRecipients: 0,
  timestamp: URBIT_UNIX_EPOCH_SECS + 1_700_000_000n,
  epochCounter: 0n,
  target: 100n,
  accumulatedWork: 10n,
  height: 0n,
  ...over,
});

const body = (s: string): Uint8Array => new TextEncoder().encode(s);

describe('GetExplorerMetrics', () => {
  let dir: string;
  let store: BlockStore;
  let runtime: GrpcRuntime;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rose-node-metrics-'));
    store = BlockStore.open(dir);
    runtime = new GrpcRuntime();
  });
  afterEach(async () => {
    await store.close();
    rmSync(dir, {recursive: true, force: true});
  });

  it('reports cache age, lowest height, and live refresh/backfill activity', () => {
    const nowSecs = BigInt(Math.floor(Date.now() / 1000));
    store.acceptBlock(
      mkPage({
        blockId: 'b0',
        height: 0n,
        timestamp: URBIT_UNIX_EPOCH_SECS + nowSecs - 12n,
      }),
      heardV1([1n, 1n, 1n, 1n, 1n], [9n, 9n, 9n, 9n, 9n], 0n, 10n),
    );
    store.acceptBlock(
      mkPage({
        blockId: 'b1',
        parent: 'b0',
        height: 1n,
        accumulatedWork: 20n,
        timestamp: URBIT_UNIX_EPOCH_SECS + nowSecs - 8n,
      }),
      heardV1([2n, 2n, 2n, 2n, 2n], [1n, 1n, 1n, 1n, 1n], 1n, 20n),
    );

    runtime.markSeedReady();
    runtime.noteRefresh(true);
    runtime.noteRefresh(false);
    runtime.noteBackfill(true);
    runtime.noteBackfill(false);
    runtime.recordRpc('GetBlocks', 4);
    runtime.recordRpc('GetBlockDetails', 9);
    store.setVerified({blockId: 'b1', height: 1n});

    const result = dispatchMetrics(store, runtime, 'GetExplorerMetrics');
    expect('response' in result).toBe(true);
    if (!('response' in result)) return;
    const metrics = (
      result.response as {
        metrics: {
          cache_height: string;
          verified_height: string;
          cache_lowest_height: string;
          cache_age_seconds: number;
          refresh_age_seconds: number;
          backfill_age_seconds: number;
          seed_ready: boolean;
          refresh_success_count: string;
          refresh_error_count: string;
          backfill_error_count: string;
          get_blocks_p50_ms: number;
          get_block_details_p50_ms: number;
        };
      }
    ).metrics;

    expect(metrics.cache_height).toBe('1');
    expect(metrics.verified_height).toBe('1');
    expect(metrics.cache_lowest_height).toBe('0');
    expect(metrics.cache_age_seconds).toBeGreaterThanOrEqual(7);
    expect(metrics.cache_age_seconds).toBeLessThan(20);
    expect(metrics.refresh_age_seconds).toBeLessThan(2);
    expect(metrics.backfill_age_seconds).toBeLessThan(2);
    expect(metrics.seed_ready).toBe(true);
    expect(metrics.refresh_success_count).toBe('1');
    expect(metrics.refresh_error_count).toBe('1');
    expect(metrics.backfill_error_count).toBe('1');
    expect(metrics.get_blocks_p50_ms).toBe(4);
    expect(metrics.get_block_details_p50_ms).toBe(9);
  });
});
