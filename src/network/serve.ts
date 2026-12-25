/**
 * Answer inbound Nockchain data requests from the local index.
 *
 * Current peers send gen2 `BatchRequest`s and treat any other response shape
 * as abuse: they cool the peer down, retry elsewhere, and eventually drop the
 * connection. Missing data is `NotFound`; a hit is a `HeardBlock` /
 * `HeardBlockWithTxs` / `HeardBlockRangeWithTxs` / `HeardTx` envelope.
 */

import {
  cueTree,
  digestFromBelts,
  digestToBase58,
  type DigestBelts,
  type NounTree,
} from '@nockchain/rose-ts/internal';
import type {BlockStore} from '../storage/index.js';
import {FRAME_MAX_BYTES} from './protocol.js';
import type {
  BatchResultItem,
  BundledTxEnvelope,
  NockchainRequest,
  NockchainResponse,
  RangeBlock,
  ResponseEnvelope,
} from './messages.js';

const RANGE_MAX_LEN = 255;
const BUNDLE_TX_OVERHEAD = 64;

const yieldTurn = (): Promise<void> =>
  new Promise(resolve => {
    setImmediate(resolve);
  });

type DataRequestFields =
  | {readonly kind: 'block'; readonly height: bigint}
  | {readonly kind: 'elders'}
  | {readonly kind: 'raw-tx'; readonly txId: string}
  | {readonly kind: 'block-with-txs'; readonly height: bigint}
  | {
      readonly kind: 'block-range';
      readonly start: bigint;
      readonly len: number;
    };

/** Serve-path request decoded from jammed `[%request ...]` bytes. */
export class DataRequest {
  readonly fields: DataRequestFields;

  constructor(message: Uint8Array) {
    const noun = cueTree(message);
    if (!noun) throw new Error('request is not a cell');
    this.fields = dataRequestFromNoun(nounToDataRequest(noun));
  }

  get kind(): DataRequestFields['kind'] {
    return this.fields.kind;
  }
}

/** Typed form of a jammed `[%request p=request]` noun. */
export type DataRequestNoun =
  | {
      readonly tag: 'request';
      readonly kind: 'block';
      readonly op: 'by-height';
      readonly height: bigint;
    }
  | {
      readonly tag: 'request';
      readonly kind: 'block';
      readonly op: 'elders';
      readonly blockId: string;
      readonly peer: NounTree;
    }
  | {
      readonly tag: 'request';
      readonly kind: 'block-with-txs';
      readonly op: 'by-height';
      readonly height: bigint;
    }
  | {
      readonly tag: 'request';
      readonly kind: 'block-with-txs';
      readonly op: 'by-range';
      readonly start: bigint;
      readonly len: bigint;
    }
  | {
      readonly tag: 'request';
      readonly kind: 'raw-tx';
      readonly op: 'by-id';
      readonly txId: string;
    };

const asAtom = (n: NounTree): bigint => {
  if (n.tag !== 'atom') throw new TypeError('expected atom');
  return n.value.value;
};

const asCell = (n: NounTree): readonly [NounTree, NounTree] => {
  if (n.tag === 'atom') throw new TypeError('expected cell');
  return [n.head, n.tail];
};

const cordToString = (v: bigint): string => {
  const bytes: number[] = [];
  for (let x = v; x > 0n; x >>= 8n) bytes.push(Number(x & 0xffn));
  return String.fromCharCode(...bytes);
};

const tagOf = (n: NounTree): string => cordToString(asAtom(n));

const readDigest = (n: NounTree): DigestBelts => {
  const belts: bigint[] = [];
  let cur = n;
  for (let i = 0; i < 4; i++) {
    const [head, tail] = asCell(cur);
    belts.push(asAtom(head));
    cur = tail;
  }
  belts.push(asAtom(cur));
  return digestFromBelts(belts);
};

const tagged = (n: NounTree): readonly [string, NounTree] => {
  const [head, tail] = asCell(n);
  return [tagOf(head), tail];
};

/** Convert a cued request noun into {@link DataRequestNoun}. */
export const nounToDataRequest = (noun: NounTree): DataRequestNoun => {
  const [tag, body] = tagged(noun);
  if (tag !== 'request') throw new Error('missing %request tag');
  const [kind, payload] = tagged(body);
  switch (kind) {
    case 'block': {
      const [op, rest] = tagged(payload);
      switch (op) {
        case 'by-height':
          return {tag: 'request', kind, op, height: asAtom(rest)};
        case 'elders': {
          const [idNoun, peer] = asCell(rest);
          return {
            tag: 'request',
            kind,
            op,
            blockId: digestToBase58(readDigest(idNoun)),
            peer,
          };
        }
        default:
          throw new Error('unknown block request');
      }
    }
    case 'block-with-txs': {
      const [op, rest] = tagged(payload);
      switch (op) {
        case 'by-height':
          return {tag: 'request', kind, op, height: asAtom(rest)};
        case 'by-range': {
          const [start, len] = asCell(rest);
          return {
            tag: 'request',
            kind,
            op,
            start: asAtom(start),
            len: asAtom(len),
          };
        }
        default:
          throw new Error('unknown block-with-txs request');
      }
    }
    case 'raw-tx': {
      const [op, idNoun] = tagged(payload);
      switch (op) {
        case 'by-id':
          return {
            tag: 'request',
            kind,
            op,
            txId: digestToBase58(readDigest(idNoun)),
          };
        default:
          throw new Error('unknown raw-tx request');
      }
    }
    default:
      throw new Error(`unknown request kind %${kind}`);
  }
};

/** Convert a typed request noun into the serve-path {@link DataRequestFields}. */
export const dataRequestFromNoun = (
  noun: DataRequestNoun,
): DataRequestFields => {
  switch (noun.kind) {
    case 'block':
      switch (noun.op) {
        case 'by-height':
          return {kind: 'block', height: noun.height};
        case 'elders':
          return {kind: 'elders'};
        default:
          throw new Error('unknown request noun');
      }
    case 'block-with-txs':
      switch (noun.op) {
        case 'by-height':
          return {kind: 'block-with-txs', height: noun.height};
        case 'by-range': {
          const len = Number(noun.len);
          if (len < 1 || len > RANGE_MAX_LEN) {
            throw new Error(`range len ${len} out of 1..=${RANGE_MAX_LEN}`);
          }
          return {kind: 'block-range', start: noun.start, len};
        }
        default:
          throw new Error('unknown request noun');
      }
    case 'raw-tx':
      return {kind: 'raw-tx', txId: noun.txId};
    default:
      throw new Error('unknown request noun');
  }
};

const heardBlock = (
  store: BlockStore,
  height: bigint,
): ResponseEnvelope | undefined => {
  const header = store.getBlockByHeight(height);
  if (!header) return undefined;
  const body = store.getBody(header.blockId);
  if (!body) return undefined;
  return {
    kind: 'HeardBlock',
    blockId: header.blockId,
    txId: null,
    message: body,
  };
};

const bundleTxs = (
  store: BlockStore,
  txIds: readonly string[],
  blockBytes: number,
  cap: number,
): {txEnvelopes: BundledTxEnvelope[]; unincludedTxIds: string[]} => {
  const txEnvelopes: BundledTxEnvelope[] = [];
  const unincludedTxIds: string[] = [];
  let total = blockBytes;
  for (const txId of txIds) {
    const message = store.getTx(txId);
    if (!message) {
      unincludedTxIds.push(txId);
      continue;
    }
    const projected =
      total + message.byteLength + txId.length + BUNDLE_TX_OVERHEAD;
    if (projected > cap) {
      unincludedTxIds.push(txId);
      continue;
    }
    total = projected;
    txEnvelopes.push({txId, message});
  }
  return {txEnvelopes, unincludedTxIds};
};

const heardBlockWithTxs = (
  store: BlockStore,
  height: bigint,
  cap: number,
): ResponseEnvelope | undefined => {
  const header = store.getBlockByHeight(height);
  if (!header) return undefined;
  const body = store.getBody(header.blockId);
  if (!body) return undefined;
  const bundled = bundleTxs(store, header.txIds, body.byteLength, cap);
  return {
    kind: 'HeardBlockWithTxs',
    blockId: header.blockId,
    txId: null,
    message: body,
    txEnvelopes: bundled.txEnvelopes,
    unincludedTxIds: bundled.unincludedTxIds,
  };
};

const heardRange = async (
  store: BlockStore,
  start: bigint,
  len: number,
  cap: number,
): Promise<ResponseEnvelope | undefined> => {
  const rangeBlocks: RangeBlock[] = [];
  let total = 0;
  for (let i = 0; i < len; i++) {
    const height = start + BigInt(i);
    const header = store.getBlockByHeight(height);
    if (!header) break;
    const body = store.getBody(header.blockId);
    if (!body) break;
    const bundled = bundleTxs(
      store,
      header.txIds,
      body.byteLength,
      cap - total,
    );
    const block: RangeBlock = {
      blockId: header.blockId,
      blockMessage: body,
      txEnvelopes: bundled.txEnvelopes,
      unincludedTxIds: bundled.unincludedTxIds,
    };
    const added =
      body.byteLength +
      bundled.txEnvelopes.reduce(
        (sum, tx) => sum + tx.message.byteLength + tx.txId.length,
        0,
      );
    if (rangeBlocks.length > 0 && total + added > cap) break;
    rangeBlocks.push(block);
    total += added;
    await yieldTurn();
  }
  if (rangeBlocks.length === 0) return undefined;
  return {
    kind: 'HeardBlockRangeWithTxs',
    blockId: null,
    txId: null,
    message: new Uint8Array(),
    rangeBlocks,
  };
};

const heardTx = (
  store: BlockStore,
  txId: string,
): ResponseEnvelope | undefined => {
  const message = store.getTx(txId);
  if (!message) return undefined;
  return {
    kind: 'HeardTx',
    blockId: null,
    txId,
    message,
  };
};

const envelopeFor = async (
  store: BlockStore,
  request: DataRequest,
  cap: number,
): Promise<ResponseEnvelope | undefined> => {
  const fields = request.fields;
  switch (fields.kind) {
    case 'block':
      return heardBlock(store, fields.height);
    case 'block-with-txs':
      return heardBlockWithTxs(store, fields.height, cap);
    case 'block-range':
      return heardRange(store, fields.start, fields.len, cap);
    case 'raw-tx':
      return heardTx(store, fields.txId);
    case 'elders':
      return undefined;
  }
};

const gen1Message = (envelope: ResponseEnvelope): Uint8Array => {
  if (envelope.kind === 'HeardBlockRangeWithTxs') {
    return envelope.rangeBlocks?.[0]?.blockMessage ?? envelope.message;
  }
  return envelope.message;
};

const batchItem = async (
  store: BlockStore,
  itemId: number,
  message: Uint8Array,
  cap: number,
): Promise<BatchResultItem> => {
  try {
    const envelope = await envelopeFor(store, new DataRequest(message), cap);
    if (!envelope) return {itemId, status: 'NotFound'};
    return {itemId, status: 'Result', envelope};
  } catch {
    return {itemId, status: 'Error', error: 'Decode'};
  }
};

/** Serve one inbound Request or BatchRequest from `store`. */
export const servePeerRequest = async (
  store: BlockStore,
  req: NockchainRequest,
): Promise<NockchainResponse> => {
  if (req.kind === 'BatchRequest') {
    const results: BatchResultItem[] = [];
    for (const item of req.items) {
      results.push(
        await batchItem(store, item.itemId, item.message, FRAME_MAX_BYTES),
      );
    }
    return {kind: 'BatchResult', results};
  }
  if (req.kind !== 'Request') {
    return {kind: 'Ack', acked: false};
  }
  try {
    const envelope = await envelopeFor(
      store,
      new DataRequest(req.message),
      FRAME_MAX_BYTES,
    );
    if (!envelope) return {kind: 'Ack', acked: true};
    return {kind: 'Result', message: gen1Message(envelope)};
  } catch {
    return {kind: 'Ack', acked: false};
  }
};
