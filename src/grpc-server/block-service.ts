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

const UNIMPLEMENTED: RpcError = {
  code: grpc.status.UNIMPLEMENTED,
  message:
    'rose-node serves NockchainBlockService.GetBlocks; this RPC needs page ' +
    'data or chain state the index does not hold',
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
    case 'GetTransactionBlock':
    case 'GetTransactionDetails':
      return {error: UNIMPLEMENTED};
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
