import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';
import {
  decodeRequest,
  decodeResponse,
  encodeRequest,
  encodeResponse,
} from '../src/network/codec.js';
import type {
  BatchResultItem,
  NockchainRequest,
  NockchainResponse,
  ResponseEnvelope,
} from '../src/network/messages.js';

const here = dirname(fileURLToPath(import.meta.url));

const unhex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'));
const toHex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
/** snake_case fixture labels → PascalCase wire/variant names. */
const pascal = (s: string): string =>
  s
    .split('_')
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');

interface ReqVec {
  id: string;
  variant: string;
  message_hex?: string;
  pow_hex?: string;
  nonce?: number;
  items?: {item_id: number; message_hex: string}[];
  cbor_hex: string;
}
interface EnvVec {
  kind: string;
  block_id: string | null;
  tx_id: string | null;
  message_hex: string;
}
interface ResultVec {
  item_id: number;
  status: string;
  error: string | null;
  envelope: EnvVec | null;
}
interface RespVec {
  id: string;
  variant: string;
  acked?: boolean;
  message_hex?: string;
  results?: ResultVec[];
  cbor_hex: string;
}
interface InvalidVec {
  id: string;
  target: string;
  cbor_hex: string;
}
interface Vectors {
  schema_version: string;
  request_vectors: ReqVec[];
  response_vectors: RespVec[];
  invalid_vectors: InvalidVec[];
}

const load = (name: string): Vectors =>
  JSON.parse(readFileSync(join(here, 'fixtures', name), 'utf8')) as Vectors;

const buildRequest = (v: ReqVec): NockchainRequest => {
  switch (v.variant) {
    case 'gossip':
      return {kind: 'Gossip', message: unhex(v.message_hex ?? '')};
    case 'request':
      return {
        kind: 'Request',
        pow: unhex(v.pow_hex ?? ''),
        nonce: BigInt(v.nonce ?? 0),
        message: unhex(v.message_hex ?? ''),
      };
    case 'authenticated_gossip':
      return {
        kind: 'AuthenticatedGossip',
        pow: unhex(v.pow_hex ?? ''),
        nonce: BigInt(v.nonce ?? 0),
        message: unhex(v.message_hex ?? ''),
      };
    case 'batch_request':
      return {
        kind: 'BatchRequest',
        pow: unhex(v.pow_hex ?? ''),
        nonce: BigInt(v.nonce ?? 0),
        items: (v.items ?? []).map(i => ({
          itemId: i.item_id,
          message: unhex(i.message_hex),
        })),
      };
    default:
      throw new Error(`unhandled request variant ${v.variant}`);
  }
};

const buildEnvelope = (e: EnvVec): ResponseEnvelope => ({
  kind: pascal(e.kind) as ResponseEnvelope['kind'],
  blockId: e.block_id,
  txId: e.tx_id,
  message: unhex(e.message_hex),
});

const buildResultItem = (r: ResultVec): BatchResultItem => {
  const item: {-readonly [K in keyof BatchResultItem]: BatchResultItem[K]} = {
    itemId: r.item_id,
    status: pascal(r.status) as BatchResultItem['status'],
  };
  if (r.error !== null && r.error !== undefined) {
    item.error = pascal(r.error) as BatchResultItem['error'];
  }
  if (r.envelope !== null && r.envelope !== undefined) {
    item.envelope = buildEnvelope(r.envelope);
  }
  return item;
};

const buildResponse = (v: RespVec): NockchainResponse => {
  switch (v.variant) {
    case 'ack':
      return {kind: 'Ack', acked: v.acked ?? false};
    case 'result':
      return {kind: 'Result', message: unhex(v.message_hex ?? '')};
    case 'batch_result':
      return {
        kind: 'BatchResult',
        results: (v.results ?? []).map(buildResultItem),
      };
    default:
      throw new Error(`unhandled response variant ${v.variant}`);
  }
};

const suites: {gen: string; vectors: Vectors}[] = [
  {gen: 'gen1', vectors: load('req_res_gen1_cbor_vectors.json')},
  {gen: 'gen2', vectors: load('req_res_gen2_cbor_vectors.json')},
];

for (const {gen, vectors} of suites) {
  describe(`req-res CBOR codec — ${gen}`, () => {
    for (const v of vectors.request_vectors) {
      it(`encodes request ${v.id} byte-for-byte`, () => {
        expect(toHex(encodeRequest(buildRequest(v)))).toBe(v.cbor_hex);
      });
      it(`decodes request ${v.id} round-trip`, () => {
        expect(decodeRequest(unhex(v.cbor_hex))).toEqual(buildRequest(v));
      });
    }

    for (const v of vectors.response_vectors) {
      it(`encodes response ${v.id} byte-for-byte`, () => {
        expect(toHex(encodeResponse(buildResponse(v)))).toBe(v.cbor_hex);
      });
      it(`decodes response ${v.id} round-trip`, () => {
        expect(decodeResponse(unhex(v.cbor_hex))).toEqual(buildResponse(v));
      });
    }

    for (const v of vectors.invalid_vectors) {
      it(`rejects invalid ${v.target} ${v.id}`, () => {
        const decodeFn =
          v.target === 'request' ? decodeRequest : decodeResponse;
        expect(() => decodeFn(unhex(v.cbor_hex))).toThrow();
      });
    }
  });
}

describe('req-res CBOR codec — range envelope', () => {
  it('round-trips HeardBlockRangeWithTxs with snake_case range blocks', () => {
    const response = {
      kind: 'BatchResult' as const,
      results: [
        {
          itemId: 1,
          status: 'Result' as const,
          envelope: {
            kind: 'HeardBlockRangeWithTxs' as const,
            blockId: null,
            txId: null,
            message: new Uint8Array(),
            rangeBlocks: [
              {
                blockId: 'block-a',
                blockMessage: Uint8Array.from([1, 2, 3]),
                txEnvelopes: [{txId: 'tx-a', message: Uint8Array.from([4, 5])}],
                unincludedTxIds: ['tx-b'],
              },
            ],
          },
        },
      ],
    };
    expect(decodeResponse(encodeResponse(response))).toEqual(response);
  });
});

describe('req-res CBOR codec — large nonce', () => {
  it('round-trips a u64 nonce above MAX_SAFE_INTEGER', () => {
    const req: NockchainRequest = {
      kind: 'Request',
      pow: new Uint8Array(16).fill(7),
      nonce: 18446744073709551615n, // u64::MAX
      message: Uint8Array.from([0xde, 0xad]),
    };
    expect(decodeRequest(encodeRequest(req))).toEqual(req);
  });
});
