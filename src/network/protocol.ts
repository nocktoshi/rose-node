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

/** Mainnet ("realnet") backbone bootstrap nodes (DNS-addr, recursively resolved). */
export const REALNET_BACKBONE_NODES: readonly string[] = [
  '/dnsaddr/nockchain-backbone.zorp.io',
];

/** Hard byte cap for a single req-res frame (gen2 batch max). */
export const FRAME_MAX_BYTES = 10_000_000;

/** Kademlia max packet size (`16 * 1024 * 4`). */
export const KAD_MAX_PACKET_SIZE = 16 * 1024 * 4;

/** Default QUIC listen address (ephemeral UDP port). */
export const DEFAULT_QUIC_LISTEN = '/ip4/0.0.0.0/udp/0/quic-v1';

/** Connection idle timeout (`SWARM_IDLE_TIMEOUT`, 180s). */
export const SWARM_IDLE_TIMEOUT_MS = 180_000;
