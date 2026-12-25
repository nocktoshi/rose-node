/**
 * NodeBuilder — wires the modular components (network swarm, storage provider,
 * consensus validator, ingest pipeline) into a runnable index-only node.
 *
 * Mirrors the Reth `NodeBuilder` composition: each component is constructed
 * behind its interface so it can be swapped (e.g. an `IndexValidator` today for
 * a kernel-backed `Validator` later).
 */

import {join} from 'node:path';
import {IndexValidator, type Validator} from '../consensus/index.js';
import {
  createSwarm,
  dialAddrs,
  MAINNET_BACKBONE_NODES,
  registerReqRes,
  reseedSwarmWhenEmpty,
  resolveBootstrap,
  servePeerRequest,
  type PeerReseeder,
  type Swarm,
} from '../network/index.js';
import {
  startPeerStatsPersist,
  type PeerStatsPersistHandle,
} from '../network/peer-stats.js';
import {BlockStore} from '../storage/index.js';
import {log} from '../log.js';
import {TipFollower, type TipFollowerEvents} from './tip-follower.js';

export interface NodeConfig {
  /** Directory for the block store + node identity. */
  readonly dataDir: string;
  /** Bootstrap multiaddrs (default: mainnet backbone). */
  readonly bootstrap?: readonly string[];
  /** QUIC listen multiaddrs. */
  readonly listen?: string[];
  /** Override the consensus validator (default: {@link IndexValidator}). */
  readonly validator?: Validator;
  /** Keep full block bodies incl. STARK proofs (default false — strip them). */
  readonly storeProofs?: boolean;
  /** Mempool cap (FIFO eviction); 0 = unbounded. */
  readonly maxMempoolTxs?: number;
}

export interface RoseNode {
  readonly swarm: Swarm;
  readonly store: BlockStore;
  readonly follower: TipFollower;
  /** Resolve + dial the bootstrap peers. */
  start(): Promise<string[]>;
  /** Stop networking. */
  stop(): Promise<void>;
  /** Flush and close the block store after ingest has stopped. */
  closeStore(): Promise<void>;
}

export const createRoseNode = async (
  config: NodeConfig,
  events: TipFollowerEvents = {},
): Promise<RoseNode> => {
  const store = BlockStore.open(config.dataDir, {
    ...(config.storeProofs !== undefined
      ? {storeProofs: config.storeProofs}
      : {}),
    ...(config.maxMempoolTxs !== undefined
      ? {maxMempoolTxs: config.maxMempoolTxs}
      : {}),
  });
  const tip = store.getTip();
  log.debug(
    `store ${config.dataDir} tip=${tip ? `#${tip.height}` : 'none'} ` +
      `proofs=${config.storeProofs !== false}`,
  );
  const peerStats: PeerStatsPersistHandle = startPeerStatsPersist(store);
  const validator = config.validator ?? new IndexValidator();
  const follower = new TipFollower(store, validator, events);

  const swarm = await createSwarm({
    identityPath: join(config.dataDir, 'identity.key'),
    ...(config.listen ? {listen: config.listen} : {}),
  });

  await registerReqRes(swarm, {
    onGossip: (message, ctx) => follower.handleGossip(message, ctx),
    onRequest: req => servePeerRequest(store, req),
  });

  const bootstrap = config.bootstrap ?? MAINNET_BACKBONE_NODES;
  let peers: PeerReseeder | undefined;

  return {
    swarm,
    store,
    follower,
    start: async (): Promise<string[]> => {
      const addrs = await resolveBootstrap(bootstrap);
      log.debug(`bootstrap ${addrs.length} resolved addr(s)`);
      const dialed = await dialAddrs(swarm, addrs);
      log.debug(`dialed ${dialed.length}/${addrs.length} bootstrap addr(s)`);
      peers = reseedSwarmWhenEmpty(swarm, bootstrap);
      if (dialed.length === 0) await peers.tick();
      return dialed.map(a => a.toString());
    },
    stop: async (): Promise<void> => {
      peers?.stop();
      peers = undefined;
      await swarm.stop();
    },
    closeStore: async (): Promise<void> => {
      await peerStats.stop();
      await store.close();
    },
  };
};
