/**
 * libp2p swarm construction for a Nockchain node: QUIC transport, Ed25519
 * identity, Kademlia DHT (Nockchain protocol id), Identify and Ping. The
 * request-response protocol is registered separately (see {@link ./reqres.ts})
 * because Nockchain frames it as raw EOF-delimited CBOR rather than via
 * js-libp2p's request-response module.
 */

import {quic} from '@chainsafe/libp2p-quic';
import {bootstrap} from '@libp2p/bootstrap';
import {identify} from '@libp2p/identify';
import type {PrivateKey} from '@libp2p/interface';
import {kadDHT} from '@libp2p/kad-dht';
import {ping} from '@libp2p/ping';
import {multiaddr, type Multiaddr} from '@multiformats/multiaddr';
import {createLibp2p} from 'libp2p';
import {log, shortId} from '../log.js';
import {resolveBootstrap} from './dnsaddr.js';
import {loadOrCreateIdentity} from './identity.js';
import {
  DEFAULT_QUIC_LISTEN,
  PROTOCOL,
  MAINNET_BACKBONE_NODES,
  SWARM_IDLE_TIMEOUT_MS,
} from './protocol.js';

export interface SwarmOptions {
  /** Explicit Ed25519 private key; takes precedence over `identityPath`. */
  privateKey?: PrivateKey;
  /** File to load/persist a stable identity from (ignored if `privateKey` set). */
  identityPath?: string;
  /** QUIC listen multiaddrs (default: ephemeral UDP port). */
  listen?: string[];
  /** Bootstrap multiaddrs, possibly `/dnsaddr/...` (default: mainnet backbone). */
  bootstrap?: readonly string[];
}

export type Swarm = Awaited<ReturnType<typeof createSwarm>>;

export const createSwarm = async (opts: SwarmOptions = {}) => {
  const privateKey =
    opts.privateKey ??
    (opts.identityPath
      ? await loadOrCreateIdentity(opts.identityPath)
      : undefined);

  const bootstrapList = await resolveBootstrap(
    opts.bootstrap ?? MAINNET_BACKBONE_NODES,
  );

  const node = await createLibp2p({
    ...(privateKey ? {privateKey} : {}),
    addresses: {listen: opts.listen ?? [DEFAULT_QUIC_LISTEN]},
    transports: [quic()],
    // QUIC provides transport security and stream multiplexing, so no separate
    // connection encrypters / muxers are required.
    peerDiscovery:
      bootstrapList.length > 0 ? [bootstrap({list: bootstrapList})] : [],
    connectionManager: {
      maxConnections: 64,
    },
    services: {
      // Identify stream stays the libp2p-standard /ipfs/id/1.0.0, which
      // interoperates with the Rust node (it only advertises a custom
      // protocolVersion string, not a custom stream protocol).
      identify: identify({protocolPrefix: 'ipfs'}),
      ping: ping(),
      dht: kadDHT({
        protocol: PROTOCOL.kad,
        // We index rather than serve records; run as a DHT client.
        clientMode: true,
      }),
    },
  });

  log.debug(
    `swarm peer ${shortId(node.peerId.toString())} listen ${(
      opts.listen ?? [DEFAULT_QUIC_LISTEN]
    ).join(', ')}`,
  );
  node.addEventListener('peer:connect', event => {
    log.debug(`peer connect ${shortId(event.detail.toString())}`);
  });
  node.addEventListener('peer:disconnect', event => {
    log.debug(`peer disconnect ${shortId(event.detail.toString())}`);
  });

  return node;
};

/** Dial concrete (already dnsaddr-resolved) multiaddr strings, best-effort. */
export const dialAddrs = async (
  node: Swarm,
  addrs: readonly string[],
): Promise<Multiaddr[]> => {
  const dialed: Multiaddr[] = [];
  await Promise.all(
    addrs.map(async addr => {
      try {
        const ma = multiaddr(addr);
        await node.dial(ma);
        dialed.push(ma);
        log.debug(`dialed ${addr}`);
      } catch (err) {
        // Best-effort: peer discovery / other addrs may still connect us.
        log.debug(`dial failed ${addr}: ${String(err)}`);
      }
    }),
  );
  return dialed;
};

export const SWARM_IDLE_TIMEOUT = SWARM_IDLE_TIMEOUT_MS;
