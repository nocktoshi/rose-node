/**
 * `NockchainBlockService` request handling backed by the local index —
 * byte-compatible with the full node's public v2 gRPC API.
 *
 * The dispatch logic ({@link dispatchBlock}) is transport-agnostic so the same
 * handlers serve both standard gRPC (HTTP/2, {@link ./server.ts}) and grpc-web
 * for browsers ({@link ./grpc-web.ts}).
 *
 * `GetBlocks` is served faithfully from the canonical chain (matching the node's
 * semantics: descending from the cursor/tip, default page 600 / max 1024,
 * hex-height page tokens, `current_height` = tip). The remaining RPCs
 * (`GetBlockDetails`, `GetTransactionBlock`, `GetTransactionDetails`) need page
 * data or state the index does not hold and return `UNIMPLEMENTED`.
 */

import * as grpc from '@grpc/grpc-js';
import {digestFromBase58} from '@nockchain/rose-ts/internal';
import {parseHeardBlock} from '../primitives/index.js';
import type {CoinbaseEntry, Page} from '../primitives/index.js';
import type {BlockStore, Header} from '../storage/index.js';

const DEFAULT_PAGE_SIZE = 600;
const MAX_PAGE_SIZE = 1024;
const HEX = /^[0-9a-fA-F]+$/;

interface PageRequest {
  client_page_items_limit?: number | string;
  page_token?: string;
}
interface GetBlocksRequest {
  page?: PageRequest;
}
interface Belt {
  value: string;
}
interface Hash {
  belt_1: Belt;
  belt_2: Belt;
  belt_3: Belt;
  belt_4: Belt;
  belt_5: Belt;
}
interface BlockEntry {
  block_id: Hash;
  height: string;
  parent: Hash;
  timestamp: string;
  tx_ids: {hash: string}[];
}
interface GetBlocksResponse {
  blocks: {
    blocks: BlockEntry[];
    current_height: string;
    page: {next_page_token: string};
  };
}

export interface RpcError {
  code: grpc.status;
  message: string;
}
export type Dispatch<T> = {response: T} | {error: RpcError};

const toHash = (blockId: string): Hash => {
  const b = digestFromBase58(blockId);
  return {
    belt_1: {value: b[0].toString()},
    belt_2: {value: b[1].toString()},
    belt_3: {value: b[2].toString()},
    belt_4: {value: b[3].toString()},
    belt_5: {value: b[4].toString()},
  };
};

const toBlockEntry = (h: Header): BlockEntry => ({
  block_id: toHash(h.blockId),
  height: h.height.toString(),
  parent: toHash(h.parent),
  timestamp: h.timestamp.toString(),
  tx_ids: h.txIds.map(id => ({hash: id})),
});

const getBlocks = (
  store: BlockStore,
  request: GetBlocksRequest,
): Dispatch<GetBlocksResponse> => {
  const page = request.page;
  if (!page) {
    return {
      error: {code: grpc.status.INVALID_ARGUMENT, message: 'page is required'},
    };
  }
  const requested = Number(page.client_page_items_limit ?? 0);
  const limit =
    requested === 0 ? DEFAULT_PAGE_SIZE : Math.min(requested, MAX_PAGE_SIZE);

  const token = String(page.page_token ?? '');
  let cursor: bigint | null = null;
  if (token.length > 0) {
    if (!HEX.test(token)) {
      return {
        error: {
          code: grpc.status.INVALID_ARGUMENT,
          message: 'invalid page token',
        },
      };
    }
    cursor = BigInt(`0x${token}`);
  }

  const tip = store.getTip();
  const maxHeight = tip ? tip.height : 0n;
  const start = cursor ?? maxHeight;

  const rows = store.getCanonicalDescending(start, limit);
  const blocks: BlockEntry[] = [];
  for (const row of rows) {
    const header = store.getHeader(row.blockId);
    if (header) blocks.push(toBlockEntry(header));
  }

  const last = rows.at(-1);
  const nextHeight = last ? last.height - 1n : 0n;
  const nextPageToken = nextHeight > 0n ? nextHeight.toString(16) : '';

  return {
    response: {
      blocks: {
        blocks,
        current_height: maxHeight.toString(),
        page: {next_page_token: nextPageToken},
      },
    },
  };
};

const leBytes = (value: bigint): Buffer => {
  let hex = value.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const bytes = Buffer.from(hex, 'hex');
  return Buffer.from(bytes.reverse());
};

const bignum = (value: bigint) => ({
  display: value.toString(),
  raw_bytes: leBytes(value),
  hex: value.toString(16),
});

const nicks = (value: bigint) => ({value: value.toString()});

const coinbaseMessage = (entries: readonly CoinbaseEntry[]) => ({
  v1: {
    entries: entries.map(entry => ({
      lock_hash: {hash: entry.id},
      amount: nicks(entry.coins),
    })),
  },
});

const pageOf = (store: BlockStore, header: Header): Page | undefined => {
  const body = store.getBody(header.blockId);
  if (!body) return undefined;
  try {
    return parseHeardBlock(body);
  } catch {
    return undefined;
  }
};

const getBlockDetails = (
  store: BlockStore,
  request: {height?: string | number; block_id?: {hash?: string}},
): Dispatch<unknown> => {
  const header =
    request.block_id?.hash !== undefined
      ? store.getHeader(request.block_id.hash)
      : request.height !== undefined
        ? store.getBlockByHeight(BigInt(request.height))
        : undefined;
  if (!header) {
    return {
      response: {
        error: {code: 8, message: 'block not found'},
      },
    };
  }
  const body = store.getBody(header.blockId);
  const page = pageOf(store, header);
  return {
    response: {
      details: {
        block_id: toHash(header.blockId),
        height: header.height.toString(),
        parent: toHash(header.parent),
        pow: {present: header.hasPow && page?.hasPow === true},
        timestamp: header.timestamp.toString(),
        epoch_counter: header.epochCounter.toString(),
        target: bignum(header.target),
        accumulated_work: bignum(header.accumulatedWork),
        tx_ids: header.txIds.map(id => ({hash: id})),
        coinbase: coinbaseMessage(page?.coinbase ?? []),
        msg: {raw: page?.msg ?? Buffer.alloc(0), decoded: ''},
        tx_count: header.txCount,
        has_pow: header.hasPow,
        version: header.version,
        raw_page_bytes: body ? body.byteLength.toString() : '0',
      },
    },
  };
};

const getTransactionBlock = (
  store: BlockStore,
  request: {tx_id?: {hash?: string}},
): Dispatch<unknown> => {
  const txId = request.tx_id?.hash;
  if (!txId) {
    return {response: {error: {code: 1, message: 'tx_id is required'}}};
  }
  if (store.hasTx(txId) && store.getTxBlock(txId) === undefined) {
    return {response: {pending: {}}};
  }
  const blockId = store.getTxBlock(txId);
  const header = blockId ? store.getHeader(blockId) : undefined;
  if (!header) {
    return {response: {error: {code: 8, message: 'transaction not found'}}};
  }
  return {
    response: {
      block: {
        block_id: toHash(header.blockId),
        height: header.height.toString(),
        parent: toHash(header.parent),
        timestamp: header.timestamp.toString(),
      },
    },
  };
};

const getTransactionDetails = (
  store: BlockStore,
  request: {tx_id?: {hash?: string}},
): Dispatch<unknown> => {
  const txId = request.tx_id?.hash;
  if (!txId) {
    return {response: {error: {code: 1, message: 'tx_id is required'}}};
  }
  const record = store.getTxRecord(txId);
  if (!record) {
    if (store.hasTx(txId)) return {response: {pending: {}}};
    return {response: {error: {code: 8, message: 'transaction not found'}}};
  }
  const header = record.blockId ? store.getHeader(record.blockId) : undefined;
  return {
    response: {
      details: {
        tx_id: record.txId,
        block_id: header
          ? toHash(header.blockId)
          : toHash(record.blockId ?? record.txId),
        height: record.height ?? '0',
        timestamp: record.timestamp ?? '0',
        version: record.version,
        size_bytes: record.sizeBytes.toString(),
        total_input: nicks(BigInt(record.totalInput)),
        total_output: nicks(BigInt(record.totalOutput)),
        fee: nicks(BigInt(record.fee)),
        inputs: record.inputs.map(input => ({
          note_name_b58: input.noteName,
          amount: nicks(BigInt(input.amount)),
          source_tx_id: input.sourceTx,
          coinbase: input.coinbase,
          signer_pubkey_b58: [...input.signers],
        })),
        outputs: record.outputs.map(output => ({
          note_name_b58: output.noteName,
          amount: nicks(BigInt(output.amount)),
          lock_summary: output.lockSummary,
          note_data: output.noteData
            ? {entries: [{key: 'data', blob: Buffer.from(output.noteData)}]}
            : undefined,
        })),
        parent: header ? toHash(header.parent) : toHash(record.txId),
      },
    },
  };
};

/** Transport-agnostic dispatch for a NockchainBlockService method. */
export const dispatchBlock = (
  store: BlockStore,
  method: string,
  request: unknown,
): Dispatch<unknown> => {
  switch (method) {
    case 'GetBlocks':
      return getBlocks(store, request as GetBlocksRequest);
    case 'GetBlockDetails':
      return getBlockDetails(
        store,
        request as {height?: string; block_id?: {hash?: string}},
      );
    case 'GetTransactionBlock':
      return getTransactionBlock(store, request as {tx_id?: {hash?: string}});
    case 'GetTransactionDetails':
      return getTransactionDetails(store, request as {tx_id?: {hash?: string}});
    default:
      return {
        error: {
          code: grpc.status.UNIMPLEMENTED,
          message: `unknown method ${method}`,
        },
      };
  }
};

/** grpc-js (HTTP/2) service implementation. */
export const makeBlockService = (
  store: BlockStore,
): grpc.UntypedServiceImplementation => {
  const handler =
    (method: string) =>
    (
      call: grpc.ServerUnaryCall<unknown, unknown>,
      callback: grpc.sendUnaryData<unknown>,
    ): void => {
      const result = dispatchBlock(store, method, call.request);
      if ('error' in result) callback(result.error);
      else callback(null, result.response);
    };

  return {
    GetBlocks: handler('GetBlocks') as grpc.UntypedHandleCall,
    GetBlockDetails: handler('GetBlockDetails') as grpc.UntypedHandleCall,
    GetTransactionBlock: handler(
      'GetTransactionBlock',
    ) as grpc.UntypedHandleCall,
    GetTransactionDetails: handler(
      'GetTransactionDetails',
    ) as grpc.UntypedHandleCall,
  };
};
