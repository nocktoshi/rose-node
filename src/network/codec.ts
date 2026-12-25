/**
 * CBOR codec for the Nockchain libp2p request-response protocol.
 *
 * Wire format (matches Rust `serde_cbor` over the enums in
 * `crates/nockchain-libp2p-io/src/messages.rs`):
 *  - Enums are **externally tagged**: `{<VariantName>: {<fields...>}}`.
 *  - Struct fields are emitted in **declaration order** (serde does not sort
 *    map keys) — we encode via insertion-ordered `Map`s plus a no-op
 *    `mapSorter` so cborg preserves that order instead of canonicalizing.
 *  - `pow` (equix 16-byte solution) is a CBOR **array of u8**, not a byte
 *    string.
 *  - `message` payloads are CBOR **byte strings** (jammed nouns).
 *  - Unit enum values (status/kind/error class) are plain text strings.
 *
 * Validated byte-for-byte against nockchain's gen1/gen2 conformance vectors
 * (see `test/codec.test.ts`).
 */

import {decode as cborDecode, encode as cborEncode} from 'cborg';
import type {
  BatchRequestItem,
  BatchResultItem,
  NockchainRequest,
  NockchainResponse,
  PowSolution,
  ResponseEnvelope,
} from './messages.js';

/** Preserve `Map` insertion order (serde field order) rather than canonicalize. */
const ENCODE_OPTS = {mapSorter: () => 0} as const;

const enc = (value: unknown): Uint8Array => cborEncode(value, ENCODE_OPTS);

/** u64 that encodes minimally: as a JS number when safe, else a bigint. */
const u64 = (n: bigint): number | bigint =>
  n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n;

/** equix solution → CBOR array of u8 (NOT a byte string). */
const powToArray = (pow: PowSolution): number[] => Array.from(pow);

const itemToMap = (item: BatchRequestItem): Map<string, unknown> =>
  new Map<string, unknown>([
    ['item_id', item.itemId],
    ['message', item.message],
  ]);

const envelopeToMap = (env: ResponseEnvelope): Map<string, unknown> => {
  const m = new Map<string, unknown>([
    ['kind', env.kind],
    ['block_id', env.blockId],
    ['tx_id', env.txId],
    ['message', env.message],
  ]);
  // Remaining fields use serde `skip_serializing_if = Option::is_none`.
  if (env.txEnvelopes !== undefined) {
    m.set(
      'tx_envelopes',
      env.txEnvelopes.map(
        e =>
          new Map<string, unknown>([
            ['tx_id', e.txId],
            ['message', e.message],
          ]),
      ),
    );
  }
  if (env.unincludedTxIds !== undefined) {
    m.set('unincluded_tx_ids', env.unincludedTxIds);
  }
  if (env.rangeBlocks !== undefined) {
    m.set(
      'range_blocks',
      env.rangeBlocks.map(
        block =>
          new Map<string, unknown>([
            ['block_id', block.blockId],
            ['block_message', block.blockMessage],
            [
              'tx_envelopes',
              block.txEnvelopes.map(
                tx =>
                  new Map<string, unknown>([
                    ['tx_id', tx.txId],
                    ['message', tx.message],
                  ]),
              ),
            ],
            ['unincluded_tx_ids', block.unincludedTxIds],
          ]),
      ),
    );
  }
  return m;
};

const resultItemToMap = (item: BatchResultItem): Map<string, unknown> =>
  new Map<string, unknown>([
    ['item_id', item.itemId],
    ['status', item.status],
    ['error', item.error ?? null],
    ['envelope', item.envelope ? envelopeToMap(item.envelope) : null],
  ]);

const variant = (name: string, body: Map<string, unknown>): Uint8Array =>
  enc(new Map<string, unknown>([[name, body]]));

export const encodeRequest = (req: NockchainRequest): Uint8Array => {
  switch (req.kind) {
    case 'Gossip':
      return variant('Gossip', new Map([['message', req.message]]));
    case 'Request':
      return variant(
        'Request',
        new Map<string, unknown>([
          ['pow', powToArray(req.pow)],
          ['nonce', u64(req.nonce)],
          ['message', req.message],
        ]),
      );
    case 'BatchRequest':
      return variant(
        'BatchRequest',
        new Map<string, unknown>([
          ['pow', powToArray(req.pow)],
          ['nonce', u64(req.nonce)],
          ['items', req.items.map(itemToMap)],
        ]),
      );
    case 'AuthenticatedGossip':
      return variant(
        'AuthenticatedGossip',
        new Map<string, unknown>([
          ['pow', powToArray(req.pow)],
          ['nonce', u64(req.nonce)],
          ['message', req.message],
        ]),
      );
  }
};

export const encodeResponse = (resp: NockchainResponse): Uint8Array => {
  switch (resp.kind) {
    case 'Result':
      return variant('Result', new Map([['message', resp.message]]));
    case 'Ack':
      return variant('Ack', new Map([['acked', resp.acked]]));
    case 'BatchResult':
      return variant(
        'BatchResult',
        new Map([['results', resp.results.map(resultItemToMap)]]),
      );
  }
};

// --- decoding ------------------------------------------------------------

type CborMap = Record<string, unknown>;

const asBytes = (v: unknown): Uint8Array => {
  if (v instanceof Uint8Array) return v;
  throw new TypeError('expected CBOR byte string');
};

const asPow = (v: unknown): PowSolution => {
  if (v instanceof Uint8Array) return v; // tolerate byte-string encodings too
  if (Array.isArray(v)) return Uint8Array.from(v as number[]);
  throw new TypeError('expected pow as CBOR array of u8');
};

const asU64 = (v: unknown): bigint => {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(v);
  throw new TypeError('expected u64');
};

const asString = (v: unknown): string => {
  if (typeof v === 'string') return v;
  throw new TypeError('expected text string');
};

const asStringOrNull = (v: unknown): string | null =>
  v === null || v === undefined ? null : asString(v);

/** CBOR `null` and omitted keys both mean an absent optional field. */
const isPresent = (value: unknown): boolean =>
  value !== null && value !== undefined;

/** Externally-tagged enum: a single-key map `{Variant: body}`. */
const splitVariant = (bytes: Uint8Array): [string, CborMap] => {
  const obj = cborDecode(bytes) as CborMap;
  const keys = Object.keys(obj);
  if (keys.length !== 1) {
    throw new Error(`expected single-variant map, got keys: ${keys.join(',')}`);
  }
  const name = keys[0]!;
  return [name, (obj[name] ?? {}) as CborMap];
};

const decodeRequestItem = (v: unknown): BatchRequestItem => {
  const m = v as CborMap;
  return {itemId: Number(asU64(m.item_id)), message: asBytes(m.message)};
};

export const decodeRequest = (bytes: Uint8Array): NockchainRequest => {
  const [name, body] = splitVariant(bytes);
  switch (name) {
    case 'Gossip':
      return {kind: 'Gossip', message: asBytes(body.message)};
    case 'Request':
      return {
        kind: 'Request',
        pow: asPow(body.pow),
        nonce: asU64(body.nonce),
        message: asBytes(body.message),
      };
    case 'BatchRequest':
      return {
        kind: 'BatchRequest',
        pow: asPow(body.pow),
        nonce: asU64(body.nonce),
        items: (body.items as unknown[]).map(decodeRequestItem),
      };
    case 'AuthenticatedGossip':
      return {
        kind: 'AuthenticatedGossip',
        pow: asPow(body.pow),
        nonce: asU64(body.nonce),
        message: asBytes(body.message),
      };
    default:
      throw new Error(`unknown NockchainRequest variant: ${name}`);
  }
};

const decodeEnvelope = (v: unknown): ResponseEnvelope => {
  const m = v as CborMap;
  const env: {-readonly [K in keyof ResponseEnvelope]: ResponseEnvelope[K]} = {
    kind: asString(m.kind) as ResponseEnvelope['kind'],
    blockId: asStringOrNull(m.block_id),
    txId: asStringOrNull(m.tx_id),
    message: asBytes(m.message),
  };
  if (isPresent(m.tx_envelopes)) {
    env.txEnvelopes = (m.tx_envelopes as CborMap[]).map(e => ({
      txId: asString(e.tx_id),
      message: asBytes(e.message),
    }));
  }
  if (isPresent(m.unincluded_tx_ids)) {
    env.unincludedTxIds = (m.unincluded_tx_ids as unknown[]).map(asString);
  }
  if (isPresent(m.range_blocks)) {
    env.rangeBlocks = (m.range_blocks as CborMap[]).map(block => ({
      blockId: asString(block.block_id),
      blockMessage: asBytes(block.block_message),
      txEnvelopes: ((block.tx_envelopes as CborMap[] | undefined) ?? []).map(
        tx => ({
          txId: asString(tx.tx_id),
          message: asBytes(tx.message),
        }),
      ),
      unincludedTxIds: (
        (block.unincluded_tx_ids as unknown[] | undefined) ?? []
      ).map(asString),
    }));
  }
  return env;
};

const decodeResultItem = (v: unknown): BatchResultItem => {
  const m = v as CborMap;
  const item: {-readonly [K in keyof BatchResultItem]: BatchResultItem[K]} = {
    itemId: Number(asU64(m.item_id)),
    status: asString(m.status) as BatchResultItem['status'],
  };
  if (isPresent(m.error))
    item.error = asString(m.error) as BatchResultItem['error'];
  if (isPresent(m.envelope)) item.envelope = decodeEnvelope(m.envelope);
  return item;
};

export const decodeResponse = (bytes: Uint8Array): NockchainResponse => {
  const [name, body] = splitVariant(bytes);
  switch (name) {
    case 'Result':
      return {kind: 'Result', message: asBytes(body.message)};
    case 'Ack':
      return {kind: 'Ack', acked: Boolean(body.acked)};
    case 'BatchResult':
      return {
        kind: 'BatchResult',
        results: (body.results as unknown[]).map(decodeResultItem),
      };
    default:
      throw new Error(`unknown NockchainResponse variant: ${name}`);
  }
};
