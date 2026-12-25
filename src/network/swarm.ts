/**
 * libp2p swarm construction for a Nockchain node: QUIC transport, Ed25519
 * identity, Kademlia DHT (Nockchain protocol id), Identify and Ping. The
 * request-response protocol is registered separately (see {@link ./reqres.ts})
 * because Nockchain frames it as raw EOF-delimited CBOR rather than via
 * js-libp2p's request-response module.
 */

import {quic} from '@chainsafe/libp2p-quic';
import {identify} from '@libp2p/identify';
import type {PrivateKey} from '@libp2p/interface';
import {kadDHT} from '@libp2p/kad-dht';
import {ping} from '@libp2p/ping';
import {multiaddr, type Multiaddr} from '@multiformats/multiaddr';
import {createLibp2p} from 'libp2p';
import {log, shortId} from '../log.js';
import {loadOrCreateIdentity} from './identity.js';
import {
  DEFAULT_QUIC_LISTEN,
  PROTOCOL,
  SWARM_IDLE_TIMEOUT_MS,
} from './protocol.js';

/** Prefix `keep-alive` tells libp2p's reconnect queue to redial on disconnect. */
const KEEP_ALIVE_TAG = 'keep-alive-nockchain';
const KEEP_ALIVE_AFTER_MS = 10_000;
const RECONNECT_BACKOFF_MS = 15_000;
const FLAP_MS = 2_000;

export interface SwarmOptions {
  /** Explicit Ed25519 private key; takes precedence over `identityPath`. */
  privateKey?: PrivateKey;
  /** File to load/persist a stable identity from (ignored if `privateKey` set). */
  identityPath?: string;
  /** QUIC listen multiaddrs (default: ephemeral UDP port). */
  listen?: string[];
}

export type Swarm = Awaited<ReturnType<typeof createSwarm>>;

export const createSwarm = async (opts: SwarmOptions = {}) => {
  const privateKey =
    opts.privateKey ??
    (opts.identityPath
      ? await loadOrCreateIdentity(opts.identityPath)
      : undefined);

  const node = await createLibp2p({
    ...(privateKey ? {privateKey} : {}),
    addresses: {listen: opts.listen ?? [DEFAULT_QUIC_LISTEN]},
    transports: [quic()],
    // QUIC provides transport security and stream multiplexing, so no separate
    // connection encrypters / muxers are required.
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
      }),
    },
  });

  log.debug(
    `swarm peer ${shortId(node.peerId.toString())} listen ${(
      opts.listen ?? [DEFAULT_QUIC_LISTEN]
    ).join(', ')}`,
  );
  const openedAt = new Map<string, number>();
  const disconnectedAt = new Map<string, number>();
  const dialing = new Set<string>();
  const keepAliveTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const dialPeer = (
    peerId: {toString(): string},
    target: Parameters<typeof node.dial>[0],
  ): void => {
    const key = peerId.toString();
    if (node.getConnections(peerId as never).length > 0) return;
    if (dialing.has(key)) return;
    const lastDrop = disconnectedAt.get(key) ?? 0;
    if (Date.now() - lastDrop < RECONNECT_BACKOFF_MS) return;
    dialing.add(key);
    void node
      .dial(target)
      .catch(err => {
        log.debug(`dial failed ${shortId(key)}: ${String(err)}`);
      })
      .finally(() => {
        dialing.delete(key);
      });
  };

  node.addEventListener('peer:connect', event => {
    const peerId = event.detail;
    const key = peerId.toString();
    openedAt.set(key, Date.now());
    log.debug(`peer connect ${shortId(key)}`);
    const existing = keepAliveTimers.get(key);
    if (existing) clearTimeout(existing);
    // Tag keep-alive only after the connection has stayed up. A peer that
    // drops immediately must not enter libp2p's reconnect loop.
    keepAliveTimers.set(
      key,
      setTimeout(() => {
        keepAliveTimers.delete(key);
        if (node.getConnections(peerId).length === 0) return;
        void node.peerStore
          .merge(peerId, {
            tags: {[KEEP_ALIVE_TAG]: {value: 50}},
          })
          .catch(err => {
            log.debug(
              `keep-alive tag failed ${shortId(key)}: ${String(err)}`,
            );
          });
      }, KEEP_ALIVE_AFTER_MS),
    );
  });
  node.addEventListener('peer:disconnect', event => {
    const peerId = event.detail;
    const key = peerId.toString();
    const lived = Date.now() - (openedAt.get(key) ?? Date.now());
    disconnectedAt.set(key, Date.now());
    log.debug(`peer disconnect ${shortId(key)}`);
    const timer = keepAliveTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      keepAliveTimers.delete(key);
    }
    if (lived < FLAP_MS) {
      void node.peerStore
        .merge(peerId, {
          tags: {[KEEP_ALIVE_TAG]: undefined},
        })
        .catch(() => undefined);
    }
  });
  // Discovery only records peers; the application still has to dial them.
  node.addEventListener('peer:discovery', event => {
    const peer = event.detail;
    const target = peer.multiaddrs.length > 0 ? peer.multiaddrs : peer.id;
    dialPeer(peer.id, target);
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
