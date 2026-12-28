#!/usr/bin/env node
/**
 * rose-node — connect to the Nockchain P2P network and index the chain.
 *
 * `rose-node start` brings up the swarm, serves the dashboard and gRPC, and
 * syncs missing history in the background.
 * `rose-node status` prints live sync progress from the running node.
 * `rose-node verify` checks the local index.
 */

import {existsSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {debugEnabled, log, shortId} from '../log.js';
import {planSync} from '../node/plan.js';
import {formatProgress} from '../dashboard/progress.js';
import {runStatus} from '../dashboard/status.js';
import {BlockStore} from '../storage/index.js';

const DATA_DIR = process.env.ROSE_NODE_DATA ?? join(process.cwd(), 'data');
const STATUS_INTERVAL_MS = 15_000;
const PID_PATH = join(DATA_DIR, 'rose-node.pid');
const short = shortId;

const syncTarget = (node: {
  store: BlockStore;
  follower: {networkTipHeight: bigint | null};
}): bigint | null => {
  const heard = node.follower.networkTipHeight;
  const stored = node.store.getHeardTip();
  if (heard === null) return stored;
  if (stored === null) return heard;
  return heard > stored ? heard : stored;
};

const bootstrapOverride = process.env.ROSE_NODE_BOOTSTRAP?.split(',')
  .map(s => s.trim())
  .filter(Boolean);
const maxMempoolEnv = Number(process.env.ROSE_NODE_MAX_MEMPOOL ?? '');
const nodeConfig = {
  dataDir: DATA_DIR,
  ...(bootstrapOverride?.length ? {bootstrap: bootstrapOverride} : {}),
  ...(Number.isFinite(maxMempoolEnv) && maxMempoolEnv >= 0
    ? {maxMempoolTxs: maxMempoolEnv}
    : {}),
};

const argValue = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

const command = (): string => {
  const arg = process.argv[2];
  if (!arg || arg.startsWith('-')) return '';
  return arg;
};

const dashboardPort = (): number =>
  Number(
    argValue('--dashboard-port') ??
      process.env.ROSE_NODE_DASHBOARD_PORT ??
      '8787',
  );

const dashboardHost = (): string =>
  process.env.ROSE_NODE_DASHBOARD_HOST ?? '127.0.0.1';

const dashboardUrl = (host: string, port: number): string => {
  const authority = host.includes(':') ? `[${host}]` : host;
  return `http://${authority}:${port}`;
};

const peerCount = (node: {
  swarm: {getConnections(): {remotePeer: {toString(): string}}[]};
}): number =>
  new Set(node.swarm.getConnections().map(c => c.remotePeer.toString())).size;

const printHelp = (): void => {
  console.log(`rose-node start          start the node and sync
rose-node stop           stop a local node
rose-node status         show sync progress
rose-node status --watch keep the progress line updated
rose-node status --tui   open the terminal dashboard
rose-node verify         check the local index`);
};

const runVerify = async (): Promise<void> => {
  const {RpcClient} = await import('@nockchain/rose-ts');
  const {verifyBlockBody} = await import('../consensus/index.js');
  const {crossCheckGrpc, verifyChain} = await import('../node/index.js');
  const shortId = (id: string): string => `…${id.slice(-8)}`;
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
          log.error(`pow ${pow.status} for ${shortId(blockId)}`);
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

const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const runStop = async (): Promise<void> => {
  if (!existsSync(PID_PATH)) {
    console.error('rose-node is not running');
    process.exit(1);
  }
  const pid = Number(readFileSync(PID_PATH, 'utf8').trim());
  if (!Number.isFinite(pid) || pid <= 0 || !processAlive(pid)) {
    console.error('rose-node is not running');
    process.exit(1);
  }
  process.kill(pid, 'SIGTERM');
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) {
      console.log('rose-node stopped');
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  console.error('rose-node did not stop within 30s');
  process.exit(1);
};

const runStart = async (): Promise<void> => {
  const {createRoseNode, syncFromPeers, verifyStoredProofs} =
    await import('../node/index.js');
  const {GrpcRuntime, startGrpcServer, startGrpcWebServer} =
    await import('../grpc-server/index.js');
  const {sendAuthenticatedGossip} = await import('../network/index.js');
  const {startDashboard} = await import('../dashboard/server.js');
  const {DashboardState} = await import('../dashboard/state.js');
  type GrpcServerHandle = import('../grpc-server/index.js').GrpcServerHandle;
  type GrpcWebServerHandle =
    import('../grpc-server/index.js').GrpcWebServerHandle;

  log.info('starting rose-node');
  if (debugEnabled()) {
    log.debug(`debug logging on, data=${DATA_DIR}`);
  }

  const dash = new DashboardState();
  const rpc = new GrpcRuntime();
  const node = await createRoseNode(nodeConfig, {
    onBlock: (page, result, message, ctx) => {
      dash.block(page.height, page.blockId, result.newTip);
      if (result.stored) rpc.noteRefresh(true);
      if (result.newTip) rpc.markSeedReady();
      if (ctx) rpc.noteBlock(ctx.peerId.toString(), page.timestamp);
      rpc.emit(message);
      log.debug(
        `tip block #${page.height} ${short(page.blockId)} ` +
          `parent=${short(page.parent)} work=${page.accumulatedWork} ` +
          `txs=${page.txIds.length} stored=${result.stored} ` +
          `newTip=${result.newTip} reorg=${result.reorg}`,
      );
    },
    onTx: (tx, isNew, _ctx, message) => {
      dash.tx(isNew);
      if (message) rpc.emit(message);
      log.debug(`mempool tx ${short(tx.txId)} ${isNew ? 'new' : 'seen'}`);
    },
    onRejected: (page, validation) => {
      dash.rejected(page.height, validation.reason);
      rpc.noteRefresh(false);
      log.warn(
        `rejected block #${page.height} ${short(page.blockId)}: ${validation.reason}`,
      );
    },
    onError: err => {
      dash.error();
      rpc.noteRefresh(false);
      log.debug(`gossip parse error: ${String(err)}`);
    },
  });

  writeFileSync(PID_PATH, `${process.pid}\n`);
  if (node.store.getTip()) rpc.markSeedReady();

  const dialed = await node.start();
  log.debug(`dialed ${dialed.length} backbone addr(s)`);

  rpc.listPeers = () => [
    ...new Map(
      [...node.swarm.getConnections()].map(connection => [
        connection.remotePeer.toString(),
        {
          id: connection.remotePeer.toString(),
          since: connection.timeline.open,
        },
      ]),
    ).values(),
  ];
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
      } catch (err) {
        log.debug(`broadcast failed ${short(peer.toString())}: ${String(err)}`);
      }
    }
    return sent;
  };

  const port = dashboardPort();
  const host = dashboardHost();
  let dashboard: Awaited<ReturnType<typeof startDashboard>> | undefined;
  if (Number.isFinite(port) && port > 0) {
    dashboard = await startDashboard(node.store, dash, {
      port,
      host,
      peers: () => peerCount(node),
      runtime: rpc,
    });
    log.info(`dashboard ${dashboardUrl(host, dashboard.port)}`);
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
    log.info(`grpc :${grpcServer.port}`);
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
    log.info(`private grpc 127.0.0.1:${privateGrpc.port}`);
  }

  const grpcWebPort = Number(
    argValue('--grpc-web-port') ?? process.env.ROSE_NODE_GRPC_WEB_PORT ?? '',
  );
  let grpcWebServer: GrpcWebServerHandle | undefined;
  if (Number.isFinite(grpcWebPort) && grpcWebPort > 0) {
    grpcWebServer = await startGrpcWebServer(node.store, {
      port: grpcWebPort,
      runtime: rpc,
    });
    log.info(`grpc-web :${grpcWebServer.port}`);
  }

  const abort = new AbortController();
  let stopping = false;
  const samples: {at: number; complete: number}[] = [];

  const refreshProgress = (): void => {
    const plan = planSync(node.store, syncTarget(node));
    dash.plan = plan;
    const now = Date.now();
    samples.push({at: now, complete: plan.complete});
    while (samples.length > 0 && now - samples[0]!.at > 60_000) samples.shift();
    const first = samples[0];
    const elapsedMin = first ? (now - first.at) / 60_000 : 0;
    const gained = first ? plan.complete - first.complete : 0;
    dash.throughput = elapsedMin > 0 ? gained / elapsedMin : 0;
    dash.etaSeconds =
      dash.throughput > 0 ? plan.missing / (dash.throughput / 60) : null;
    dash.synced = plan.tipHeight !== null && plan.missing === 0;
  };

  const progress = setInterval(() => {
    refreshProgress();
    const plan = dash.plan ?? planSync(node.store, syncTarget(node));
    log.info(
      formatProgress({
        tipHeight: plan.tipHeight,
        percent: plan.percent,
        throughput: dash.throughput,
        etaSeconds: dash.etaSeconds,
        synced: dash.synced,
      }),
    );
  }, STATUS_INTERVAL_MS);
  progress.unref();

  const verifying = verifyStoredProofs(node.store, abort.signal).catch(
    (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      log.debug(`proof verify stopped: ${message}`);
    },
  );

  const syncing = syncFromPeers(node.swarm, node.store, {
    signal: abort.signal,
    onBlock: page => {
      dash.block(page.height, page.blockId, false);
      rpc.noteBackfill(true);
      log.debug(
        `sync block #${page.height} ${short(page.blockId)} txs=${page.txIds.length}`,
      );
    },
    onError: () => {
      rpc.noteBackfill(false);
    },
    onPlan: () => {
      refreshProgress();
    },
    concurrency: 8,
    targetHeight: () => node.follower.networkTipHeight,
  }).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    log.debug(`sync stopped: ${message}`);
  });

  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log.debug(`received ${signal}, shutting down`);
    abort.abort();
    clearInterval(progress);
    await syncing;
    await verifying;
    await node.stop();
    if (privateGrpc) await privateGrpc.stop();
    if (grpcServer) await grpcServer.stop();
    if (grpcWebServer) await grpcWebServer.stop();
    if (dashboard) await dashboard.stop();
    await node.closeStore();
    if (existsSync(PID_PATH)) unlinkSync(PID_PATH);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  const runSecs = Number(process.env.ROSE_NODE_RUN_SECS ?? 0);
  if (runSecs > 0) {
    setTimeout(() => void shutdown('timeout'), runSecs * 1000).unref();
  }

  refreshProgress();
  log.info(
    formatProgress({
      tipHeight:
        dash.plan?.tipHeight ??
        planSync(node.store, syncTarget(node)).tipHeight,
      percent:
        dash.plan?.percent ?? planSync(node.store, syncTarget(node)).percent,
      throughput: dash.throughput,
      etaSeconds: dash.etaSeconds,
      synced: dash.synced,
    }),
  );
};

const main = async (): Promise<void> => {
  const cmd = command();
  if (cmd === '' || cmd === 'help' || process.argv.includes('--help')) {
    printHelp();
    return;
  }
  if (cmd === 'verify') {
    await runVerify();
    return;
  }
  if (cmd === 'stop') {
    await runStop();
    return;
  }
  if (cmd === 'status') {
    const code = await runStatus({
      port: dashboardPort(),
      watch: process.argv.includes('--watch'),
      tui: process.argv.includes('--tui'),
    });
    process.exit(code);
  }
  if (cmd === 'start') {
    await runStart();
    return;
  }
  printHelp();
  process.exit(1);
};

main().catch((err: unknown) => {
  log.error('fatal:', err);
  process.exit(1);
});
