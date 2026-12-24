import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {
  blockPropagationMs,
  notePeerBlock,
  notePeerFailure,
  notePeerProtocol,
  notePeerRequest,
  notePeerResponse,
  peerTraffic,
  resetPeerStats,
  startPeerStatsPersist,
} from '../src/network/peer-stats.js';
import {GrpcRuntime} from '../src/grpc-server/runtime.js';
import {BlockStore} from '../src/storage/index.js';

afterEach(() => {
  resetPeerStats();
});

describe('peer traffic stats', () => {
  it('averages request round-trips, bytes, and batch size', () => {
    notePeerProtocol('peer-a', '/nockchain-2-req-res');
    notePeerRequest('peer-a', 120, 1);
    notePeerResponse('peer-a', 4000, 80);
    notePeerRequest('peer-a', 140, 1);
    notePeerResponse('peer-a', 4200, 120);
    notePeerFailure('peer-a', true);
    notePeerBlock('peer-a', 1500);

    expect(peerTraffic('peer-a')).toEqual({
      generation: 2,
      requests: 2,
      bytesSent: 260,
      bytesReceived: 8200,
      averageRoundTripMs: 100,
      averageBatchSize: 1,
      failures: 1,
      timeouts: 1,
      blocks: 1,
      averageBlockPropagationMs: 1500,
    });
  });

  it('exposes recorded traffic through GetPeerStats runtime view', () => {
    notePeerProtocol('peer-b', '/nockchain-2-req-res');
    notePeerRequest('peer-b', 50, 1);
    notePeerResponse('peer-b', 900, 40);

    const runtime = new GrpcRuntime();
    runtime.listPeers = () => [{id: 'peer-b', since: Date.now() - 5_000}];
    const [peer] = runtime.peers();
    expect(peer?.requests).toBe(1);
    expect(peer?.bytesSent).toBe(50);
    expect(peer?.bytesReceived).toBe(900);
    expect(peer?.averageRoundTripMs).toBe(40);
    expect(peer?.generation).toBe(2);
  });

  it('converts Urbit page timestamps to propagation delay', () => {
    const timestamp = 0x8000_000c_ce9e_0d80n + 1_700_000_000n;
    expect(blockPropagationMs(timestamp, 1_700_000_002_000)).toBe(2000);
  });

  it('restores counters from LMDB after a coalesced flush', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rose-node-peer-stats-'));
    let store = BlockStore.open(dir);
    const persist = startPeerStatsPersist(store, 60_000);
    try {
      notePeerProtocol('peer-a', '/nockchain-2-req-res');
      notePeerRequest('peer-a', 120, 1);
      notePeerResponse('peer-a', 4000, 80);
      notePeerFailure('peer-a', true);
      notePeerBlock('peer-a', 1500);
      await persist.stop();
      await store.close();

      resetPeerStats();
      expect(peerTraffic('peer-a').requests).toBe(0);

      store = BlockStore.open(dir);
      const restored = startPeerStatsPersist(store, 60_000);
      expect(peerTraffic('peer-a')).toEqual({
        generation: 2,
        requests: 1,
        bytesSent: 120,
        bytesReceived: 4000,
        averageRoundTripMs: 80,
        averageBatchSize: 1,
        failures: 1,
        timeouts: 1,
        blocks: 1,
        averageBlockPropagationMs: 1500,
      });
      await restored.stop();
    } finally {
      await store.close();
      rmSync(dir, {recursive: true, force: true});
    }
  });
});
