/**
 * libp2p swarm construction for a Nockchain node: QUIC transport, Ed25519
 * identity, Kademlia DHT (Nockchain protocol id), Identify and Ping. The
 * request-response protocol is registered separately (see {@link ./reqres.ts})
 * because Nockchain frames it as raw EOF-delimited CBOR rather than via
 * js-libp2p's request-response module.
 */

import {quic} from '@chainsafe/libp2p-quic';
import {identify} from '@libp2p/identify';
import type {PeerId, PrivateKey} from '@libp2p/interface';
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
/** Wait until a connection has stayed up before asking libp2p to keep it. */
export const KEEP_ALIVE_AFTER_MS = 10_000;
/** After a connection that dies immediately, refuse redial/inbound for a while. */
export const RECONNECT_BACKOFF_MS = 15_000;
/** Connections shorter than this are treated as flaps, not healthy drops. */
export const FLAP_MS = 2_000;

export interface SwarmOptions {
  /** Explicit Ed25519 private key; takes precedence over `identityPath`. */
  privateKey?: PrivateKey;
  /** File to load/persist a stable identity from (ignored if `privateKey` set). */
  identityPath?: string;
  /** QUIC listen multiaddrs (default: ephemeral UDP port). */
  listen?: string[];
}

export type Swarm = Awaited<ReturnType<typeof createSwarm>>;

/** Tracks short-lived connections so a flap cannot become a redial storm. */
export const createPeerHold = () => {
  const openedAt = new Map<string, number>();
  const holdUntil = new Map<string, number>();

  const blocked = (key: string, now = Date.now()): boolean =>
    (holdUntil.get(key) ?? 0) > now;

  return {
    connect: (key: string, now = Date.now()): void => {
      openedAt.set(key, now);
    },
    disconnect: (key: string, now = Date.now()): boolean => {
      const lived = now - (openedAt.get(key) ?? now);
      openedAt.delete(key);
      if (lived < FLAP_MS) {
        holdUntil.set(key, now + RECONNECT_BACKOFF_MS);
        return true;
      }
      return false;
    },
    blocked,
  };
};

export const createSwarm = async (opts: SwarmOptions = {}) => {
  const privateKey =
    opts.privateKey ??
    (opts.identityPath
      ? await loadOrCreateIdentity(opts.identityPath)
      : undefined);

  const hold = createPeerHold();
  const dialing = new Set<string>();
  const keepAliveTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const node = await createLibp2p({
    ...(privateKey ? {privateKey} : {}),
    addresses: {listen: opts.listen ?? [DEFAULT_QUIC_LISTEN]},
    transports: [quic()],
    // QUIC provides transport security and stream multiplexing, so no separate
    // connection encrypters / muxers are required.
    connectionManager: {
      maxConnections: 64,
      reconnectRetryInterval: 2_000,
    },
    connectionGater: {
      denyDialPeer: peerId => hold.blocked(peerId.toString()),
      denyInboundEncryptedConnection: peerId => hold.blocked(peerId.toString()),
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

  const clearKeepAliveTimer = (key: string): void => {
    const timer = keepAliveTimers.get(key);
    if (!timer) return;
    clearTimeout(timer);
    keepAliveTimers.delete(key);
  };

  const dialPeer = (
    peerId: PeerId,
    target: Parameters<typeof node.dial>[0],
  ): void => {
    const key = peerId.toString();
    if (node.getConnections(peerId).length > 0) return;
    if (dialing.has(key) || hold.blocked(key)) return;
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

  node.addEventListener('connection:open', event => {
    const connection = event.detail;
    log.debug(
      `connection open ${shortId(connection.remotePeer.toString())} ` +
        `${connection.direction} ${connection.remoteAddr.toString()}`,
    );
  });
  node.addEventListener('peer:connect', event => {
    const peerId = event.detail;
    const key = peerId.toString();
    hold.connect(key);
    log.debug(`peer connect ${shortId(key)}`);
    clearKeepAliveTimer(key);
    // Tag keep-alive only after the connection has stayed up. js-libp2p
    // reconnects a tagged peer immediately on disconnect, with no backoff
    // when the redial itself succeeds, so a peer that drops in milliseconds
    // would otherwise flap forever.
    const timer = setTimeout(() => {
      keepAliveTimers.delete(key);
      if (node.getConnections(peerId).length === 0) return;
      void node.peerStore
        .merge(peerId, {
          tags: {[KEEP_ALIVE_TAG]: {value: 50}},
        })
        .catch(err => {
          log.debug(`keep-alive tag failed ${shortId(key)}: ${String(err)}`);
        });
    }, KEEP_ALIVE_AFTER_MS);
    timer.unref();
    keepAliveTimers.set(key, timer);
  });
  node.addEventListener('peer:disconnect', event => {
    const peerId = event.detail;
    const key = peerId.toString();
    const flapped = hold.disconnect(key);
    log.debug(`peer disconnect ${shortId(key)}`);
    clearKeepAliveTimer(key);
    if (!flapped) return;
    log.debug(
      `peer ${shortId(key)} flapped; holding reconnects for ${RECONNECT_BACKOFF_MS}ms`,
    );
    void node.peerStore
      .merge(peerId, {
        tags: {[KEEP_ALIVE_TAG]: undefined},
      })
      .catch(() => undefined);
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
