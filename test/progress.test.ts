import {describe, expect, it} from 'vitest';
import {formatEta, formatProgress} from '../src/dashboard/progress.js';
import {displayWidth, renderTui} from '../src/dashboard/tui.js';
import {runStatus} from '../src/dashboard/status.js';
import {startDashboard} from '../src/dashboard/server.js';
import {DashboardState} from '../src/dashboard/state.js';
import {BlockStore} from '../src/storage/index.js';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

describe('progress', () => {
  it('formats tip, percent, throughput, and eta on one line', () => {
    expect(
      formatProgress({
        tipHeight: 209476n,
        percent: 30,
        throughput: 5,
        etaSeconds: 7800,
        synced: false,
      }),
    ).toBe('syncing  30%  tip 209,476  5 blk/min  eta 2h 10m');
    expect(
      formatProgress({
        tipHeight: 209476n,
        percent: 100,
        throughput: 0,
        etaSeconds: null,
        synced: true,
      }),
    ).toBe('synced  tip 209,476');
    expect(formatEta(null)).toBe('calculating');
    expect(formatEta(0)).toBe('0s');
  });
});

describe('tui', () => {
  it('renders tip, percent, progress bar, throughput, eta, peers, and quit', () => {
    const frame = renderTui(
      {
        tipHeight: '209476',
        verifiedHeight: '120000',
        backfillRatio: 30,
        indexed: 10,
        missing: 20,
        peers: 4,
        mempool: 2,
        gossip: {blocks: 1, txs: 2, rejected: 0, errors: 0},
        events: [],
        memory: {rss: 10_000_000, heapUsed: 5_000_000},
        cpuPercent: 1.5,
        throughput: 5,
        etaSeconds: 7800,
        synced: false,
      },
      {columns: 80, rows: 24},
    );
    expect(frame).toContain('209,476');
    expect(frame).toContain('120,000');
    expect(frame).toContain('30%');
    expect(frame).toContain('[');
    expect(frame).toContain('5 blk/min');
    expect(frame).toContain('2h 10m');
    expect(frame).toContain('peers 4');
    expect(frame).toContain('q quit');
  });

  it('pads every line to the terminal width even with emoji', () => {
    const metrics = {
      tipHeight: '209476',
      verifiedHeight: '120000',
      backfillRatio: 30,
      indexed: 10,
      missing: 20,
      peers: 4,
      mempool: 2,
      gossip: {blocks: 1, txs: 2, rejected: 0, errors: 0},
      events: [],
      memory: {rss: 10_000_000, heapUsed: 5_000_000},
      cpuPercent: 1.5,
      throughput: 5,
      etaSeconds: 7800,
      synced: false,
    };
    const now = new Date('2026-12-24T00:32:00');
    for (const synced of [false, true]) {
      const frame = renderTui(
        {...metrics, synced, backfillRatio: synced ? 100 : 30},
        {columns: 80, rows: 24},
        now,
      );
      const lines = frame.split('\n');
      expect(lines[0]).toContain('🌹');
      expect(lines[0]).toContain('rose-node');
      expect(lines[1]).toContain(synced ? '🟢 synced' : '⏳ syncing');
      for (const line of lines) {
        expect(displayWidth(line)).toBe(80);
      }
    }
  });
});

describe('status', () => {
  it('prints the one-line view from dashboard metrics', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rose-node-status-'));
    const store = BlockStore.open(dir);
    const handle = await startDashboard(store, new DashboardState(), {port: 0});
    const lines: string[] = [];
    const log = console.log;
    console.log = (msg?: unknown) => {
      lines.push(String(msg));
    };
    try {
      const code = await runStatus({port: handle.port});
      expect(code).toBe(0);
      expect(lines[0]).toContain('waiting');
    } finally {
      console.log = log;
      await handle.stop();
      await store.close();
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('fails clearly when nothing is listening', async () => {
    const errors: string[] = [];
    const error = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg));
    };
    try {
      const code = await runStatus({port: 1});
      expect(code).toBe(1);
      expect(errors[0]).toBe('error fetching metrics');
    } finally {
      console.error = error;
    }
  });
});

describe('host wrapper', () => {
  it('dispatches start, stop, and status without docker arguments', () => {
    const script = readFileSync(
      join(process.cwd(), 'scripts/rose-node'),
      'utf8',
    );
    expect(script).toContain('start)');
    expect(script).toContain('stop)');
    expect(script).toContain('status)');
    expect(script).toContain('docker exec');
    expect(script).not.toContain('docker exec rose-node');
  });
});
