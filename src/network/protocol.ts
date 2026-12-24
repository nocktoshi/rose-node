/**
 * Nockchain libp2p protocol identifiers and network constants, mirrored from
 * `crates/nockchain-libp2p-io/src/config.rs` and
 * `crates/nockchain/src/config.rs`.
 */

/** libp2p stream / advertised protocol strings. */
export const PROTOCOL = {
  /** request-response, generation 1 (CBOR, EOF-delimited). */
  reqResGen1: '/nockchain-1-req-res',
  /** request-response, generation 2 (adds batch/bundle variants). */
  reqResGen2: '/nockchain-2-req-res',
  /** Kademlia DHT stream protocol. */
  kad: '/nockchain-1-kad',
  /**
   * Advertised in the Identify payload's `protocolVersion` field. The Identify
   * *stream* protocol itself stays the libp2p-standard `/ipfs/id/1.0.0`, so a
   * stock js-libp2p identify service interoperates.
   */
  identifyVersion: '/nockchain-1-identify',
} as const;

/** Both req-res generations, gen2 preferred (matches the Rust send order). */
export const REQ_RES_PROTOCOLS: readonly string[] = [
  PROTOCOL.reqResGen2,
  PROTOCOL.reqResGen1,
];

/**
 * Mainnet backbone peers, from nockchain
 * `crates/apps/nockchain/src/backbone.rs`. `/dnsaddr` entries are resolved
 * recursively; the rest are dialed as-is.
 */
export const MAINNET_BACKBONE_NODES: readonly string[] = [
  '/ip4/216.158.74.98/udp/33000/quic-v1',
  '/ip4/23.252.122.178/udp/33000/quic-v1',
  '/ip4/173.231.48.98/udp/33000/quic-v1',
  '/dnsaddr/nockchain-backbone.nockbox.org',
  '/dnsaddr/public.nockblocks.com',
  '/ip4/216.158.95.10/udp/33000/quic-v1',
  '/ip4/34.150.94.224/udp/3006/quic-v1',
];

/** Hard byte cap for a single req-res frame (gen2 batch max). */
export const FRAME_MAX_BYTES = 10_000_000;

/** Kademlia max packet size (`16 * 1024 * 4`). */
export const KAD_MAX_PACKET_SIZE = 16 * 1024 * 4;

/** Default QUIC listen address (ephemeral UDP port). */
export const DEFAULT_QUIC_LISTEN = '/ip4/0.0.0.0/udp/0/quic-v1';

/** Connection idle timeout (`SWARM_IDLE_TIMEOUT`, 180s). */
export const SWARM_IDLE_TIMEOUT_MS = 180_000;

/** How often to redial bootstrap while the swarm has no connections. */
export const PEER_RESEED_INTERVAL_MS = 15_000;
