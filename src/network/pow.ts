/**
 * Proof-of-work challenge layouts for active request-response messages, mirrored
 * from `crates/nockchain-libp2p-io/src/messages.rs`.
 *
 * gen1 `Request`:  `nonce_le(8) ‖ sender_peer_bytes ‖ receiver_peer_bytes ‖ message`
 *
 * Peer ids are their multihash bytes (libp2p `PeerId::to_bytes()` ==
 * `peerId.toMultihash().bytes`). The challenge is fed to {@link
 * ../pow/equix.ts solvePow}, which solves on a worker thread.
 */

import type {PeerId} from '@libp2p/interface';

const U64_MASK = (1n << 64n) - 1n;

const u64le = (n: bigint): Uint8Array => {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, n & U64_MASK, true);
  return bytes;
};

const peerIdBytes = (peer: PeerId): Uint8Array => peer.toMultihash().bytes;

const concatBytes = (parts: Uint8Array[]): Uint8Array => {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

const DOMAIN = new TextEncoder().encode('nockchain:req-res:gen2:pow:v1');
const GOSSIP_DOMAIN = new TextEncoder().encode(
  'nockchain:req-res:gossip:pow:v1',
);

const u32le = (n: number): Uint8Array => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, n, true);
  return bytes;
};

/**
 * gen2 `BatchRequest` PoW preimage:
 * `domain ‖ nonce_le ‖ sender ‖ receiver ‖ canonical items`.
 */
export const buildBatchChallenge = (
  nonce: bigint,
  sender: PeerId,
  receiver: PeerId,
  items: readonly {itemId: number; message: Uint8Array}[],
): Uint8Array => {
  const parts: Uint8Array[] = [
    DOMAIN,
    u64le(nonce),
    peerIdBytes(sender),
    peerIdBytes(receiver),
    u32le(items.length),
  ];
  for (const item of items) {
    parts.push(
      u32le(item.itemId),
      u32le(item.message.byteLength),
      item.message,
    );
  }
  return concatBytes(parts);
};

/** Authenticated gossip PoW preimage: domain, nonce, peers, and the jammed message. */
export const buildGossipChallenge = (
  nonce: bigint,
  sender: PeerId,
  receiver: PeerId,
  message: Uint8Array,
): Uint8Array =>
  concatBytes([
    GOSSIP_DOMAIN,
    u64le(nonce),
    peerIdBytes(sender),
    peerIdBytes(receiver),
    message,
  ]);

/** gen1 `Request` PoW challenge for a given nonce. */
export const buildRequestChallenge = (
  nonce: bigint,
  sender: PeerId,
  receiver: PeerId,
  message: Uint8Array,
): Uint8Array =>
  concatBytes([
    u64le(nonce),
    peerIdBytes(sender),
    peerIdBytes(receiver),
    message,
  ]);
