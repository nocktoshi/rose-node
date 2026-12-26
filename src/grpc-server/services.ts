/**
 * Public v1/v2 wallet and metrics RPCs, plus private peek/poke/effects and
 * monitoring ping. Every answer is an LMDB or process-stat read.
 */

import {
  atom,
  cons,
  cueTree,
  digestFromBase58,
  jamTree,
  UBig,
  type NounTree,
} from '@nockchain/rose-ts/internal';
import {jam, rawTxFromProtobuf, type RawTxV1} from '@nockchain/rose-ts';
import {checkSpend} from '../consensus/tx/spend.js';
import {
  balanceLocks,
  decodeHeardTx,
  decodeRawTxV1,
  hashNoteRecord,
  heardTxMessage,
  noteKey,
} from '../consensus/tx/decode.js';
import {reqResStats} from '../network/stats.js';
import type {BlockStore, NoteRecord} from '../storage/provider.js';
import {historySpan} from '../dashboard/state.js';
import {urbitTimestampUnixMs} from '../network/peer-stats.js';
import type {GrpcRuntime} from './runtime.js';

export interface RpcError {
  code: number;
  message: string;
}
export type Dispatch<T> = {response: T} | {error: RpcError};

const errorStatus = (code: string, message: string) => ({
  error: {code, message},
});

const toHash = (blockId: string) => {
  try {
    const belts = digestFromBase58(blockId);
    return {
      belt_1: {value: belts[0].toString()},
      belt_2: {value: belts[1].toString()},
      belt_3: {value: belts[2].toString()},
      belt_4: {value: belts[3].toString()},
      belt_5: {value: belts[4].toString()},
    };
  } catch {
    return {
      belt_1: {value: '0'},
      belt_2: {value: '0'},
      belt_3: {value: '0'},
      belt_4: {value: '0'},
      belt_5: {value: '0'},
    };
  }
};

const noteEntry = (note: NoteRecord) => {
  const [first, last] = note.name.split('.');
  const name = {
    first: toHash(first ?? note.lockFirst),
    last: toHash(last ?? note.lockFirst),
  };
  return {
    name,
    note:
      note.version === 0
        ? {
            legacy: {
              version: {value: 0},
              origin_page: {value: note.origin},
              name,
              assets: {value: note.assets},
            },
          }
        : {
            v1: {
              version: {value: 1},
              origin_page: {value: note.origin},
              name,
              note_data: {
                entries: (note.noteData ?? []).map(([key, noun]) => ({
                  key,
                  blob: [...jam(noun)],
                })),
              },
              assets: {value: note.assets},
            },
          },
  };
};

const balancePage = (
  store: BlockStore,
  lock: string,
  request: {
    page?: {client_page_items_limit?: number | string; page_token?: string};
  },
) => {
  const tip = store.getTip();
  const requested = Number(request.page?.client_page_items_limit ?? 0);
  const limit = requested === 0 ? 100 : Math.min(requested, 1024);
  const after = request.page?.page_token ?? '';
  const seen = new Set<string>();
  const notes = balanceLocks(lock)
    .flatMap(key => store.notesForLock(key, after, limit))
    .filter(note => {
      if (seen.has(note.name)) return false;
      seen.add(note.name);
      return true;
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, limit);
  const last = notes.at(-1);
  return {
    notes: notes.map(noteEntry),
    height: {value: tip?.height.toString() ?? '0'},
    block_id: tip ? toHash(tip.blockId) : undefined,
    page: {next_page_token: notes.length === limit && last ? last.name : ''},
  };
};

const lockOf = (request: {
  address?: string | {key?: string};
  first_name?: {hash?: string};
}): string => {
  if (typeof request.address === 'string') return request.address;
  return request.first_name?.hash ?? request.address?.key ?? '';
};

export const dispatchWallet = (
  store: BlockStore,
  runtime: GrpcRuntime,
  method: string,
  request: unknown,
  version: 'v1' | 'v2',
): Dispatch<unknown> => {
  const body = (request ?? {}) as {
    address?: string | {key?: string};
    first_name?: {hash?: string};
    page?: {client_page_items_limit?: number | string; page_token?: string};
    tx_id?: {hash?: string; belt_1?: {value?: string}};
    raw_tx?: unknown;
  };
  if (method === 'WalletGetBalance') {
    const lock = lockOf(body);
    if (!lock) {
      return {
        response: errorStatus(
          'ERROR_CODE_INVALID_REQUEST',
          'address or first_name is required',
        ),
      };
    }
    return {response: {balance: balancePage(store, lock, body)}};
  }
  if (method === 'TransactionAccepted') {
    const txId = body.tx_id?.hash ?? '';
    if (!txId) {
      return {
        response: errorStatus(
          'ERROR_CODE_INVALID_REQUEST',
          'tx_id is required',
        ),
      };
    }
    const accepted = store.hasTx(txId) || store.getTxBlock(txId) !== undefined;
    return {response: {accepted}};
  }
  if (method === 'WalletSendTransaction') {
    if (version === 'v1') {
      return {
        response: errorStatus(
          'ERROR_CODE_INVALID_REQUEST',
          'public v1 raw transactions are not stored; use public v2',
        ),
      };
    }
    let raw: RawTxV1;
    try {
      raw = rawTxFromProtobuf(
        body.raw_tx as Parameters<typeof rawTxFromProtobuf>[0],
      );
    } catch (err) {
      return {
        response: errorStatus(
          'ERROR_CODE_INVALID_REQUEST',
          err instanceof Error ? err.message : 'invalid raw transaction',
        ),
      };
    }
    for (const [name, spend] of raw.spends) {
      const note = store.getNote(noteKey(name.first, name.last));
      if (!note) {
        return {
          response: errorStatus(
            'ERROR_CODE_NOT_FOUND',
            `input ${noteKey(name.first, name.last)} is not in the note set`,
          ),
        };
      }
      const gifts = spend.seeds.reduce(
        (sum, seed) => sum + BigInt(seed.gift),
        0n,
      );
      const checked = checkSpend({
        height: store.getTip()?.height ?? 0n,
        origin: BigInt(note.origin || '0'),
        lockFirst: note.lockFirst,
        assets: BigInt(note.assets || '0'),
        parentHash: hashNoteRecord(note),
        seedParentHashes: spend.seeds.map(seed => seed.parent_hash),
        seedWords: BigInt(spend.seeds.length),
        witnessWords: 1n,
        fee: BigInt(spend.fee),
        gifts,
        fundNote: note.coinbase && note.lockFirst.length > 0,
        noteVersion: note.version === 0 ? 0 : 1,
      });
      if (!checked.ok) {
        return {
          response: errorStatus(
            'ERROR_CODE_INVALID_REQUEST',
            checked.reason ?? 'spend rejected',
          ),
        };
      }
    }
    const decoded = decodeRawTxV1(
      raw,
      JSON.stringify(body.raw_tx ?? {}).length,
    );
    const belts = digestFromBase58(decoded.record.txId);
    const idNoun = cons(
      atom(UBig.from(belts[0])),
      cons(
        atom(UBig.from(belts[1])),
        cons(
          atom(UBig.from(belts[2])),
          cons(atom(UBig.from(belts[3])), atom(UBig.from(belts[4]))),
        ),
      ),
    );
    const message = heardTxMessage(
      cons(atom(UBig.from(1n)), cons(idNoun, atom(UBig.zero()))),
    );
    store.putTx(decoded.record.txId, message);
    store.indexTransactions([decoded.record]);
    void runtime.broadcast(message);
    runtime.emit(message);
    return {response: {ack: {}}};
  }
  return {error: {code: 12, message: `unknown method ${method}`}};
};

const num = (value: number | bigint | null | undefined): string =>
  value === null || value === undefined ? '0' : value.toString();

export const dispatchMetrics = (
  store: BlockStore,
  runtime: GrpcRuntime,
  method: string,
): Dispatch<unknown> => {
  if (method === 'GetExplorerMetrics') {
    const now = Date.now();
    const history = historySpan(store);
    const activity = runtime.explorerActivity(now);
    const tip = store.getTip();
    const tipHeader = tip ? store.getHeader(tip.blockId) : undefined;
    const tipUnixMs = tipHeader
      ? urbitTimestampUnixMs(tipHeader.timestamp)
      : undefined;
    const cacheAgeSeconds =
      tipUnixMs === undefined ? 0 : Math.max(0, (now - tipUnixMs) / 1000);
    const lowest = store.getLowestCanonicalHeight();
    const blocks = runtime.latency('GetBlocks');
    const details = runtime.latency('GetBlockDetails');
    const verified = store.getVerified();
    return {
      response: {
        metrics: {
          cache_height: num(history.tipHeight),
          heaviest_height: num(history.tipHeight),
          cache_lowest_height: num(lowest ?? history.floorHeight),
          cache_span: history.indexed.toString(),
          cache_coverage_ratio: history.ratio / 100,
          refresh_age_seconds: activity.refreshAgeSeconds ?? cacheAgeSeconds,
          backfill_age_seconds: activity.backfillAgeSeconds ?? cacheAgeSeconds,
          seed_ready: activity.seedReady || history.indexed > 0,
          seed_time_seconds: activity.seedTimeSeconds,
          backfill_resume_height: history.floorHeight?.toString() ?? '-1',
          cache_age_seconds: cacheAgeSeconds,
          refresh_success_count: activity.refreshSuccessCount.toString(),
          refresh_error_count: activity.refreshErrorCount.toString(),
          backfill_success_count: history.indexed.toString(),
          backfill_error_count: activity.backfillErrorCount.toString(),
          get_blocks_p50_ms: blocks.p50,
          get_blocks_p90_ms: blocks.p90,
          get_blocks_p99_ms: blocks.p99,
          get_block_details_p50_ms: details.p50,
          get_block_details_p90_ms: details.p90,
          get_block_details_p99_ms: details.p99,
          ...(verified ? {verified_height: verified.height.toString()} : {}),
        },
      },
    };
  }
  if (method === 'GetPeerStats') {
    const now = Date.now();
    return {
      response: {
        stats: {
          collected_at_unix_ms: now.toString(),
          peers: runtime.peers().map(peer => ({
            peer_id: peer.id,
            protocol_generation:
              peer.generation === 2
                ? 'PEER_REQ_RES_GENERATION_GEN2'
                : peer.generation === 1
                  ? 'PEER_REQ_RES_GENERATION_GEN1'
                  : 'PEER_REQ_RES_GENERATION_UNSPECIFIED',
            request_count: peer.requests.toString(),
            bytes_sent: peer.bytesSent.toString(),
            bytes_received: peer.bytesReceived.toString(),
            average_round_trip_ms: peer.averageRoundTripMs,
            average_batch_size: peer.averageBatchSize,
            failure_count: peer.failures.toString(),
            timeout_count: peer.timeouts.toString(),
            blocks_received: peer.blocks.toString(),
            average_block_propagation_ms: peer.averageBlockPropagationMs,
            connection_duration_seconds: Math.floor(
              (now - peer.since) / 1000,
            ).toString(),
          })),
        },
      },
    };
  }
  if (method === 'GetReqResMetrics') {
    return {
      response: {
        metrics: {
          gen1_outbound_timeouts: '0',
          gen2_outbound_timeouts: reqResStats.gen2Timeouts.toString(),
          gen2_batch_requests_sent: reqResStats.gen2Sent.toString(),
          gen2_batch_requests_received: reqResStats.received.toString(),
          req_res_fallback_total: reqResStats.gen2Errors.toString(),
          req_res_block_by_height_gen1_routed: '0',
        },
      },
    };
  }
  return {error: {code: 12, message: `unknown method ${method}`}};
};

const asAtom = (noun: NounTree): bigint => {
  if (noun.tag !== 'atom') throw new TypeError('expected atom');
  return noun.value.value;
};

const cordString = (value: bigint): string => {
  const bytes: number[] = [];
  for (let x = value; x > 0n; x >>= 8n) bytes.push(Number(x & 0xffn));
  return String.fromCharCode(...bytes);
};

const cord = (text: string): NounTree => {
  let value = 0n;
  for (let i = text.length - 1; i >= 0; i--) {
    value = (value << 8n) | BigInt(text.charCodeAt(i));
  }
  return atom(UBig.from(value));
};

const peekNoun = (path: unknown): NounTree | null => {
  if (typeof path === 'string' && path.length > 0) {
    if (path.startsWith('page:')) {
      return cons(cord('page'), atom(UBig.from(BigInt(path.slice(5)))));
    }
    if (path.startsWith('balance:'))
      return cons(cord('balance'), cord(path.slice(8)));
    return cons(cord(path), atom(UBig.zero()));
  }
  if (path instanceof Uint8Array || Buffer.isBuffer(path)) {
    try {
      return cueTree(Buffer.from(path));
    } catch {
      return null;
    }
  }
  return null;
};

export const dispatchPeek = (
  store: BlockStore,
  request: {path?: Uint8Array | Buffer | string},
): Dispatch<unknown> => {
  const noun = peekNoun(request.path);
  if (!noun || noun.tag === 'atom') {
    return {
      response: errorStatus(
        'ERROR_CODE_PEEK_FAILED',
        'peek path is not stored',
      ),
    };
  }
  let tag = '';
  try {
    tag = cordString(asAtom(noun.head));
  } catch {
    tag = '';
  }
  if (tag === 'tip') {
    const tip = store.getTip();
    if (!tip) {
      return {
        response: errorStatus('ERROR_CODE_PEEK_RETURNED_NO_DATA', 'no tip'),
      };
    }
    const body = store.getBody(tip.blockId);
    if (!body) {
      return {
        response: errorStatus(
          'ERROR_CODE_PEEK_RETURNED_NO_DATA',
          'no tip body',
        ),
      };
    }
    return {response: {data: body}};
  }
  if (tag === 'page') {
    try {
      const height = asAtom(noun.tail);
      const header = store.getBlockByHeight(height);
      const body = header ? store.getBody(header.blockId) : undefined;
      if (!body) {
        return {
          response: errorStatus(
            'ERROR_CODE_PEEK_RETURNED_NO_DATA',
            `no page at #${height}`,
          ),
        };
      }
      return {response: {data: body}};
    } catch {
      return {
        response: errorStatus(
          'ERROR_CODE_PEEK_FAILED',
          'page path is not stored',
        ),
      };
    }
  }
  if (tag === 'balance') {
    let lock = '';
    try {
      lock = noun.tail.tag === 'atom' ? cordString(asAtom(noun.tail)) : '';
    } catch {
      lock = '';
    }
    const notes = lock
      ? balanceLocks(lock).flatMap(key => store.notesForLock(key, '', 1024))
      : [];
    const summary = jamTree(
      cons(
        atom(UBig.from(BigInt(notes.length))),
        atom(
          UBig.from(
            notes.reduce((sum, note) => sum + BigInt(note.assets || '0'), 0n),
          ),
        ),
      ),
    );
    return {response: {data: summary}};
  }
  return {
    response: errorStatus(
      'ERROR_CODE_PEEK_FAILED',
      `peek path %${tag || '?'} is not stored`,
    ),
  };
};

export const dispatchPoke = async (
  store: BlockStore,
  runtime: GrpcRuntime,
  request: {payload?: Uint8Array | Buffer},
): Promise<Dispatch<unknown>> => {
  const payload = request.payload
    ? Buffer.from(request.payload)
    : Buffer.alloc(0);
  const decoded = decodeHeardTx(payload);
  if (!decoded) {
    return {
      response: errorStatus(
        'ERROR_CODE_POKE_FAILED',
        'poke payload is not a stored heard-tx',
      ),
    };
  }
  store.putTx(decoded.record.txId, payload);
  store.indexTransactions([decoded.record]);
  await runtime.broadcast(payload);
  runtime.emit(payload);
  return {response: {acknowledged: true}};
};

export const dispatchPing = (): Dispatch<unknown> => ({
  response: {succ: 0},
});

const WALLET = new Set([
  'WalletGetBalance',
  'WalletSendTransaction',
  'TransactionAccepted',
]);
const METRICS = new Set([
  'GetExplorerMetrics',
  'GetPeerStats',
  'GetReqResMetrics',
]);
const BLOCK = new Set([
  'GetBlocks',
  'GetBlockDetails',
  'GetTransactionBlock',
  'GetTransactionDetails',
]);

export const dispatchPublic = (
  store: BlockStore,
  runtime: GrpcRuntime,
  service: string,
  method: string,
  request: unknown,
): Dispatch<unknown> => {
  if (service.endsWith('NockchainBlockService') || BLOCK.has(method)) {
    if (!BLOCK.has(method)) {
      return {error: {code: 12, message: `unknown method ${method}`}};
    }
    return {error: {code: 12, message: 'use dispatchBlock'}};
  }
  if (service.endsWith('NockchainMetricsService') || METRICS.has(method)) {
    return dispatchMetrics(store, runtime, method);
  }
  if (service.includes('public.v1') && WALLET.has(method)) {
    return dispatchWallet(store, runtime, method, request, 'v1');
  }
  if (WALLET.has(method)) {
    return dispatchWallet(store, runtime, method, request, 'v2');
  }
  if (method === 'Ping') return dispatchPing();
  return {error: {code: 12, message: `unknown method ${method}`}};
};
