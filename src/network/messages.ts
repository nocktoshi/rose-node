/**
 * Typed mirror of the Nockchain libp2p request-response wire enums
 * (`crates/nockchain-libp2p-io/src/messages.rs`).
 *
 * On the wire these are serde **externally-tagged** enums encoded as CBOR: the
 * variant name is the single key of an outer map, and the value is a map of the
 * variant's fields *in declaration order* (serde_cbor does not sort keys). The
 * inner `message` payloads are jammed nouns (decode with rose-ts `cue`).
 *
 * See {@link ./codec.ts} for the encode/decode implementation and the
 * golden-vector tests under `test/`.
 */

/** equix proof-of-work solution: a fixed 16-byte array (CBOR array of u8). */
export type PowSolution = Uint8Array;

// --- NockchainRequest ----------------------------------------------------

/** Gossip a block or TX to a peer. Requires no PoW. */
export interface GossipRequest {
  readonly kind: 'Gossip';
  readonly message: Uint8Array;
}

/** Request a block or TX from a peer; carries an equix PoW solution. */
export interface RequestRequest {
  readonly kind: 'Request';
  readonly pow: PowSolution;
  readonly nonce: bigint;
  readonly message: Uint8Array;
}

/** Request a batch of items from a peer; carries an equix PoW solution. */
export interface BatchRequest {
  readonly kind: 'BatchRequest';
  readonly pow: PowSolution;
  readonly nonce: bigint;
  readonly items: readonly BatchRequestItem[];
}

/** Gossip with a sender-bound equix PoW solution. */
export interface AuthenticatedGossipRequest {
  readonly kind: 'AuthenticatedGossip';
  readonly pow: PowSolution;
  readonly nonce: bigint;
  readonly message: Uint8Array;
}

export type NockchainRequest =
  | GossipRequest
  | RequestRequest
  | BatchRequest
  | AuthenticatedGossipRequest;

export interface BatchRequestItem {
  readonly itemId: number;
  readonly message: Uint8Array;
}

// --- NockchainResponse ---------------------------------------------------

/** Successful payload response to a Request. */
export interface ResultResponse {
  readonly kind: 'Result';
  readonly message: Uint8Array;
}

/** Acknowledgement of a Gossip (the field exists to avoid an empty CBOR enum). */
export interface AckResponse {
  readonly kind: 'Ack';
  readonly acked: boolean;
}

/** Per-item results for a BatchRequest. */
export interface BatchResultResponse {
  readonly kind: 'BatchResult';
  readonly results: readonly BatchResultItem[];
}

export type NockchainResponse =
  | ResultResponse
  | AckResponse
  | BatchResultResponse;

export type BatchResultStatus = 'Result' | 'Ack' | 'NotFound' | 'Error';

export type BatchErrorClass =
  | 'Decode'
  | 'Backpressure'
  | 'TooLarge'
  | 'InvalidPow'
  | 'Internal';

export interface BatchResultItem {
  readonly itemId: number;
  readonly status: BatchResultStatus;
  readonly error?: BatchErrorClass;
  readonly envelope?: ResponseEnvelope;
}

export type EnvelopeKind =
  | 'HeardBlock'
  | 'HeardTx'
  | 'HeardElders'
  | 'HeardBlockWithTxs'
  | 'HeardBlockRangeWithTxs';

export interface BundledTxEnvelope {
  readonly txId: string;
  readonly message: Uint8Array;
}

/**
 * The decoded body carried inside a Result/BatchResult. `blockId`/`txId` are
 * always present (serialized as CBOR null when absent); the remaining optional
 * fields are omitted from the wire when None (`skip_serializing_if`).
 */
export interface ResponseEnvelope {
  readonly kind: EnvelopeKind;
  readonly blockId: string | null;
  readonly txId: string | null;
  readonly message: Uint8Array;
  readonly txEnvelopes?: readonly BundledTxEnvelope[];
  readonly unincludedTxIds?: readonly string[];
  readonly rangeBlocks?: readonly RangeBlock[];
}

export interface RangeBlock {
  readonly blockId: string;
  readonly blockMessage: Uint8Array;
  readonly txEnvelopes: readonly BundledTxEnvelope[];
  readonly unincludedTxIds: readonly string[];
}
