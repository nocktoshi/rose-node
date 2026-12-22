#!/usr/bin/env node
/**
 * rose-node — connect to the Nockchain P2P network and index the tip.
 *
 * Default: bring up the QUIC swarm, dial the mainnet backbone, and index inbound
 * `%heard-block` gossip into the Reth-style store (static files + LMDB),
 * following the heaviest chain by accumulated work. Restarting resumes from the
 * persisted tip.
 *
 * `rose-node verify [--grpc <endpoint>]`: offline chain-consistency check over
 * the local index, plus an optional cross-check of recent block-ids against the
 * official node's public v2 gRPC `GetBlocks`.
 */

import {RpcClient} from '@nockchain/rose-ts';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {log} from '../log.js';
import {verifyBlockBody} from '../consensus/index.js';
import {
  backfill,
  createRoseNode,
  crossCheckGrpc,
  peerRangeFetcher,
  syncTransactionNotes,
  verifyChain,
} from '../node/index.js';
import {historySpan} from '../dashboard/state.js';
import {
  GrpcRuntime,
  startGrpcServer,
  startGrpcWebServer,
  type GrpcServerHandle,
  type GrpcWebServerHandle,
} from '../grpc-server/index.js';
import {sendAuthenticatedGossip} from '../network/index.js';
import {BlockStore} from '../storage/index.js';
import {startDashboard} from '../dashboard/server.js';
import {DashboardState} from '../dashboard/state.js';

const DATA_DIR = process.env.ROSE_NODE_DATA ?? join(process.cwd(), 'data');
const STATUS_INTERVAL_MS = 15_000;
const short = (id: string): string => `…${id.slice(-8)}`;
const delay = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms));

// Optional explicit bootstrap multiaddrs (comma-separated), bypassing dnsaddr
// resolution — handy when DNS is flaky or for private networks.
const bootstrapOverride = process.env.ROSE_NODE_BOOTSTRAP?.split(',')
  .map(s => s.trim())
  .filter(Boolean);
const maxMempoolEnv = Number(process.env.ROSE_NODE_MAX_MEMPOOL ?? '');
const nodeConfig = {
  dataDir: DATA_DIR,
  ...(bootstrapOverride?.length ? {bootstrap: bootstrapOverride} : {}),
  // Keep proofs so block-detail RPCs match the public node. ROSE_NODE_STORE_PROOFS=0 strips them.
  storeProofs: process.env.ROSE_NODE_STORE_PROOFS !== '0',
  ...(Number.isFinite(maxMempoolEnv) && maxMempoolEnv >= 0
    ? {maxMempoolTxs: maxMempoolEnv}
    : {}),
};

const argValue = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

const peerCount = (node: {
  swarm: {getConnections(): {remotePeer: {toString(): string}}[]};
}): number =>
  new Set(node.swarm.getConnections().map(c => c.remotePeer.toString())).size;

const runBackfill = async (): Promise<void> => {
  const toHeight = BigInt(argValue('--to') ?? '0');
  const maxArg = Number(argValue('--max') ?? '0');
  const maxBlocks = maxArg > 0 ? maxArg : undefined;

  const node = await createRoseNode(nodeConfig);
  const tip = node.store.getTip();
  if (!tip) {
    log.error(
      'No tip in store — run `rose-node` first to follow the tip, then backfill.',
    );
    await node.stop();
    return;
  }
  log.info(
    `Backfilling from tip #${tip.height} down to #${toHeight}` +
      (maxBlocks ? ` (max ${maxBlocks} blocks)` : ''),
  );
  const dash = new DashboardState();
  const dashboardPort = Number(
    argValue('--dashboard-port') ??
      process.env.ROSE_NODE_DASHBOARD_PORT ??
      '8787',
  );
  let dashboard: Awaited<ReturnType<typeof startDashboard>> | undefined;
  if (Number.isFinite(dashboardPort) && dashboardPort > 0) {
    dashboard = await startDashboard(node.store, dash, {
      port: dashboardPort,
      peers: () => peerCount(node),
    });
    log.info(`dashboard http://127.0.0.1:${dashboard.port}`);
  }

  const dialed = await node.start();
  log.info(`Dialed ${dialed.length} backbone addr(s); waiting for peers…`);
  for (let i = 0; i < 20 && peerCount(node) < 3; i++) await delay(1000);
  log.info(`${peerCount(node)} peer(s) connected; starting backfill…`);

  let syncingNotes = false;
  const syncNotes = async (): Promise<void> => {
    if (syncingNotes) return;
    syncingNotes = true;
    try {
      const synced = await syncTransactionNotes(node.swarm, node.store);
      if (synced.fetched > 0 || synced.indexed > 0) {
        log.info(
          `notes: fetched ${synced.fetched} tx(s), indexed ${synced.indexed} block(s)`,
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`note sync failed: ${message}`);
    } finally {
      syncingNotes = false;
    }
  };
  void syncNotes();
  const noteSync = setInterval(() => void syncNotes(), 15_000);

  let n = 0;
  const result = await backfill(node.store, peerRangeFetcher(node.swarm), {
    toHeight,
    ...(maxBlocks ? {maxBlocks} : {}),
    onBlock: page => {
      n += 1;
      dash.block(page.height, page.blockId, false);
      if (n === 1 || n % 10 === 0) {
        log.info(
          `backfilled #${page.height} ${short(page.blockId)} (${n} total)`,
        );
      }
    },
  });
  log.info(
    `Backfill done: stored ${result.stored} (of ${result.requested} requested), ` +
      `#${result.toHeight}..#${result.fromHeight}; stopped: ${result.stopped}`,
  );
  clearInterval(noteSync);
  await syncNotes();
  if (dashboard) await dashboard.stop();
  await node.stop();
};

const runVerify = async (): Promise<void> => {
  const store = BlockStore.open(DATA_DIR);
  const result = verifyChain(store);
  log.info(
    `chain verify: ${result.ok ? 'OK' : 'ISSUES'} — checked ${result.checked} ` +
      `block(s) (#${result.fromHeight}..#${result.toHeight})`,
  );
  for (const issue of result.issues) log.warn(issue);

  if (process.argv.includes('--recompute')) {
    const tip = store.getTip();
    const limit = Number(argValue('--recompute') ?? '20') || 20;
    let idOk = 0;
    let idBad = 0;
    let stripped = 0;
    let powOk = 0;
    let powBad = 0;
    if (tip) {
      for (const {blockId} of store.getCanonicalDescending(tip.height, limit)) {
        const body = store.getBody(blockId);
        if (!body) continue;
        const {id, pow} = verifyBlockBody(body);
        if (id.status === 'ok') idOk += 1;
        else if (id.status === 'stripped') stripped += 1;
        else {
          idBad += 1;
          log.error(
            `block-id mismatch: stored ${id.stored} != computed ${id.computed}`,
          );
        }
        if (pow.status === 'ok') powOk += 1;
        else if (pow.status !== 'no-proof') {
          powBad += 1;
          log.error(`pow ${pow.status} for ${short(blockId)}`);
        }
      }
    }
    log.info(
      `block-id recompute: ${idOk} ok, ${idBad} mismatch, ` +
        `${stripped} stripped/skipped (limit ${limit})`,
    );
    log.info(
      `pow (puzzle+target): ${powOk} ok, ${powBad} bad ` +
        '(STARK soundness + state-transition need the kernel)',
    );
  }

  const endpoint = process.env.ROSE_NODE_GRPC ?? argValue('--grpc');
  if (endpoint) {
    try {
      const cc = await crossCheckGrpc(store, new RpcClient(endpoint), 50);
      log.info(
        `gRPC cross-check vs ${endpoint}: ${cc.ok ? 'OK' : 'MISMATCH'} — ` +
          `oracle tip #${cc.oracleHeight}, compared ${cc.compared}, ` +
          `matched ${cc.matches}, not-yet-local ${cc.missingLocally.length}`,
      );
      for (const m of cc.mismatches) {
        log.error(`#${m.height}: local ${m.local} != oracle ${m.oracle}`);
      }
    } catch (err) {
      log.error(`gRPC cross-check failed: ${String(err)}`);
    }
  } else {
    log.info(
      '(pass --grpc <endpoint> or set ROSE_NODE_GRPC for the gRPC oracle cross-check)',
    );
  }
  await store.close();
};

const main = async (): Promise<void> => {
  if (process.argv.includes('backfill')) {
    await runBackfill();
    return;
  }
  if (process.argv.includes('verify')) {
    await runVerify();
    return;
  }

  log.info('Starting rose-node (index-only)…');

  let txCount = 0;
  let firstBlockCaptured = false;
  const capturePath = process.env.ROSE_NODE_CAPTURE; // optional fixture dump
  const dash = new DashboardState();

  const rpc = new GrpcRuntime();
  const node = await createRoseNode(nodeConfig, {
    onBlock: (page, result, message, ctx) => {
      dash.block(page.height, page.blockId, result.newTip);
      if (ctx) rpc.noteBlock(ctx.peerId.toString());
      rpc.emit(message);
      const flags = [
        result.stored ? 'new' : 'dup',
        result.newTip ? 'TIP' : '',
        result.reorg ? 'REORG' : '',
      ]
        .filter(Boolean)
        .join(',');
      log.info(
        `block #${page.height} ${short(page.blockId)} ` +
          `parent=${short(page.parent)} work=${page.accumulatedWork} ` +
          `txs=${page.txIds.length} coinbase=${page.coinbaseRecipients} [${flags}]`,
      );
      if (capturePath && !firstBlockCaptured) {
        writeFileSync(capturePath, message);
        firstBlockCaptured = true;
        log.info(`captured first block → ${capturePath}`);
      }
    },
    onTx: (_tx, isNew, _ctx, message) => {
      dash.tx(isNew);
      if (isNew) txCount += 1;
      if (message) rpc.emit(message);
    },
    onRejected: (page, validation) => {
      dash.rejected(page.height, validation.reason);
      log.warn(
        `rejected block #${page.height} ${short(page.blockId)}: ${validation.reason}`,
      );
    },
    onError: err => {
      dash.error();
      log.debug(`gossip parse error: ${String(err)}`);
    },
  });

  log.info(`Local peer id: ${node.swarm.peerId.toString()}`);
  const resumed = node.store.getTip();
  if (resumed) {
    log.info(
      `Resumed from persisted tip #${resumed.height} ${short(resumed.blockId)}`,
    );
  }

  node.swarm.addEventListener('peer:identify', evt => {
    const reqRes = evt.detail.protocols.filter(p => p.includes('nockchain'));
    if (reqRes.length > 0) {
      log.debug(
        `identify ${short(evt.detail.peerId.toString())}: ${reqRes.join(', ')}`,
      );
    }
  });

  const dialed = await node.start();
  log.info(`Dialed ${dialed.length} backbone addr(s): ${dialed.join(', ')}`);

  rpc.listPeers = () =>
    [...node.swarm.getConnections()].map(connection => ({
      id: connection.remotePeer.toString(),
    }));
  rpc.broadcast = async message => {
    const peers = [
      ...new Map(
        node.swarm
          .getConnections()
          .map(connection => [
            connection.remotePeer.toString(),
            connection.remotePeer,
          ]),
      ).values(),
    ].slice(0, 3);
    let sent = 0;
    for (const peer of peers) {
      try {
        await sendAuthenticatedGossip(node.swarm, peer, message);
        sent += 1;
      } catch {
        rpc.noteFailure(peer.toString());
      }
    }
    return sent;
  };

  // Optionally serve the public v2 gRPC block API from the index.
  const dashboardPort = Number(
    argValue('--dashboard-port') ??
      process.env.ROSE_NODE_DASHBOARD_PORT ??
      '8787',
  );
  let dashboard: Awaited<ReturnType<typeof startDashboard>> | undefined;
  if (Number.isFinite(dashboardPort) && dashboardPort > 0) {
    dashboard = await startDashboard(node.store, dash, {
      port: dashboardPort,
      host: process.env.ROSE_NODE_DASHBOARD_HOST ?? '127.0.0.1',
      peers: () => peerCount(node),
      runtime: rpc,
    });
    log.info(
      `dashboard http://${process.env.ROSE_NODE_DASHBOARD_HOST ?? '127.0.0.1'}:${dashboard.port}`,
    );
  }

  const grpcPort = Number(
    argValue('--grpc-port') ?? process.env.ROSE_NODE_GRPC_PORT ?? '',
  );
  let grpcServer: GrpcServerHandle | undefined;
  if (Number.isFinite(grpcPort) && grpcPort > 0) {
    grpcServer = await startGrpcServer(node.store, {
      port: grpcPort,
      runtime: rpc,
    });
    log.info(`gRPC public API serving on :${grpcServer.port}`);
  }

  const privatePort = Number(
    argValue('--private-grpc-port') ??
      process.env.ROSE_NODE_PRIVATE_GRPC_PORT ??
      '',
  );
  let privateGrpc: GrpcServerHandle | undefined;
  if (Number.isFinite(privatePort) && privatePort > 0) {
    privateGrpc = await startGrpcServer(node.store, {
      port: privatePort,
      host: '127.0.0.1',
      runtime: rpc,
      surface: 'private',
    });
    log.info(
      `gRPC private NockApp and monitoring on 127.0.0.1:${privateGrpc.port}`,
    );
  }

  // Optionally serve grpc-web (browser clients) from the same index.
  const grpcWebPort = Number(
    argValue('--grpc-web-port') ?? process.env.ROSE_NODE_GRPC_WEB_PORT ?? '',
  );
  let grpcWebServer: GrpcWebServerHandle | undefined;
  if (Number.isFinite(grpcWebPort) && grpcWebPort > 0) {
    grpcWebServer = await startGrpcWebServer(node.store, {
      port: grpcWebPort,
      runtime: rpc,
    });
    log.info(
      `grpc-web NockchainBlockService serving on :${grpcWebServer.port}`,
    );
  }

  let stopping = false;
  let syncingNotes = false;
  const syncNotes = async (): Promise<void> => {
    if (syncingNotes || stopping) return;
    syncingNotes = true;
    try {
      const result = await syncTransactionNotes(node.swarm, node.store);
      if (result.fetched > 0 || result.indexed > 0) {
        log.info(
          `notes: fetched ${result.fetched} tx(s), indexed ${result.indexed} block(s)`,
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`note sync failed: ${message}`);
    } finally {
      syncingNotes = false;
    }
  };
  void syncNotes();
  const noteSync = setInterval(() => void syncNotes(), 30_000);
  noteSync.unref();

  // A fresh index has no genesis block. Fill every ancestor down to height 0,
  // and resume that fill after a restart until the stored chain reaches 0.
  let fillingHistory = false;
  const fillHistory = async (): Promise<void> => {
    if (fillingHistory || stopping) return;
    fillingHistory = true;
    try {
      for (let i = 0; i < 60 && !stopping; i++) {
        if (node.store.getTip() && peerCount(node) > 0) break;
        await delay(1000);
      }
      if (stopping || !node.store.getTip() || peerCount(node) === 0) {
        log.warn('history sync waiting for a tip and a peer');
        return;
      }
      const floor = historySpan(node.store).floorHeight;
      if (floor === 0n) return;
      log.info(
        floor == null
          ? 'syncing history from block 0'
          : `resuming history sync below block #${floor}`,
      );
      const filled = await backfill(node.store, peerRangeFetcher(node.swarm), {
        toHeight: 0n,
        onBlock: page => {
          dash.block(page.height, page.blockId, false);
        },
      });
      log.info(
        `history sync: stored ${filled.stored} block(s), stopped: ${filled.stopped}`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`history sync failed: ${message}`);
    } finally {
      fillingHistory = false;
    }
  };
  void fillHistory();
  const historySync = setInterval(() => void fillHistory(), 30_000);
  historySync.unref();

  const status = setInterval(() => {
    const conns = node.swarm.getConnections();
    const peers = new Set(conns.map(c => c.remotePeer.toString())).size;
    const tip = node.store.getTip();
    const tipStr = tip
      ? `tip #${tip.height} ${short(tip.blockId)}`
      : 'tip none';
    log.info(
      `status: ${peers} peer(s), ${tipStr}, ${node.store.txCount()} txs indexed ` +
        `(+${txCount} new this run)`,
    );
  }, STATUS_INTERVAL_MS);
  status.unref();

  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log.info(`Received ${signal}, shutting down…`);
    clearInterval(status);
    clearInterval(noteSync);
    clearInterval(historySync);
    if (privateGrpc) await privateGrpc.stop();
    if (grpcServer) await grpcServer.stop();
    if (grpcWebServer) await grpcWebServer.stop();
    if (dashboard) await dashboard.stop();
    await node.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  const runSecs = Number(process.env.ROSE_NODE_RUN_SECS ?? 0);
  if (runSecs > 0) {
    log.info(`Bounded run: will stop after ${runSecs}s.`);
    setTimeout(() => void shutdown('timeout'), runSecs * 1000).unref();
  }

  const floor = historySpan(node.store).floorHeight;
  log.info(
    floor == null || floor === 0n
      ? 'rose-node running. Syncing from block 0 and following the tip…'
      : `rose-node running. Resuming history sync from block #${floor} and following the tip…`,
  );
};

main().catch((err: unknown) => {
  log.error('fatal:', err);
  process.exit(1);
});
