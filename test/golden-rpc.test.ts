/**
 * Compare rose-node's public RPC answers with rpc.nockchain.net.
 *
 * The golden node is the consensus reference. The local node is the dashboard
 * on 127.0.0.1:8787, or ROSE_NODE_LOCAL_RPC. Last few stored blocks are enough:
 * backfill may still be filling older history, so balance checks only notes
 * whose origin is inside that recent window.
 */

import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {beforeAll, describe, expect, it} from 'vitest';

const GOLDEN = process.env.ROSE_NODE_GOLDEN_RPC ?? 'https://rpc.nockchain.net';
const LOCAL = process.env.ROSE_NODE_LOCAL_RPC ?? 'http://127.0.0.1:8787';
const RECENT = 4;
const ADDRESS = '8TznE6kxtCYhEC12vQVCygoA9aaDxU2mY9TkGhWQf4HgP46pbQUyTBL';
const FIRST_NAME = 'BM8iPAz2VwaUddwKLRiePsqSnEU5nTYADze6UHSLCzYvDbK56ejH9dK';

const here = dirname(fileURLToPath(import.meta.url));
const PROTO_ROOT = join(here, '..', 'proto');

const load = (relative: string): grpc.GrpcObject =>
  grpc.loadPackageDefinition(
    protoLoader.loadSync(join(PROTO_ROOT, relative), {
      keepCase: true,
      longs: String,
      enums: String,
      defaults: true,
      oneofs: true,
      includeDirs: [PROTO_ROOT],
    }),
  );

const v2 = load('nockchain/public/v2/nockchain.proto');
const v1 = load('nockchain/public/v1/nockchain.proto');

interface Codec {
  requestSerialize(value: unknown): Buffer;
  responseDeserialize(bytes: Buffer): unknown;
}

const codecOf = (pkg: grpc.GrpcObject, path: string, method: string): Codec => {
  let cursor: unknown = pkg;
  for (const part of path.split('.')) {
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return (cursor as {service: Record<string, Codec>}).service[method]!;
};

const goldenCall = async (
  pkg: grpc.GrpcObject,
  service: string,
  method: string,
  request: unknown,
): Promise<unknown> => {
  const codec = codecOf(pkg, service, method);
  const payload = Buffer.from(codec.requestSerialize(request));
  const frame = Buffer.alloc(5 + payload.length);
  frame.writeUInt32BE(payload.length, 1);
  payload.copy(frame, 5);
  let res: Response | undefined;
  for (let attempt = 0; attempt < 5; attempt++) {
    res = await fetch(`${GOLDEN}/${service}/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/grpc-web+proto',
        'x-grpc-web': '1',
      },
      body: frame,
    });
    if (res.status !== 429) break;
    await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
  }
  if (!res || !res.ok) {
    throw new Error(`${method}: golden HTTP ${res?.status ?? 'none'}`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  let offset = 0;
  let message: Buffer | undefined;
  let trailer = '';
  while (offset + 5 <= bytes.length) {
    const flag = bytes[offset]!;
    const len = bytes.readUInt32BE(offset + 1);
    const payload = bytes.subarray(offset + 5, offset + 5 + len);
    if ((flag & 0x80) === 0) message = payload;
    else trailer = payload.toString();
    offset += 5 + len;
  }
  if (!message) {
    throw new Error(
      `${method}: golden response had no message (${res.status} ${trailer || 'no trailer'})`,
    );
  }
  return codec.responseDeserialize(message);
};

const localCall = async (
  method: string,
  request: unknown,
): Promise<unknown> => {
  const res = await fetch(`${LOCAL}/api/rpc`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({method, request}),
  });
  if (!res.ok) throw new Error(`${method}: local HTTP ${res.status}`);
  return res.json();
};

/** Drop protobuf bookkeeping and turn bytes into hex so both sides compare. */
const plain = (value: unknown): unknown => {
  if (value === null || value === undefined) return value;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return Buffer.from(value).toString('hex');
  }
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value === 'number' || typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  if (record.type === 'Buffer' && Array.isArray(record.data)) {
    return Buffer.from(record.data as number[]).toString('hex');
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    if (
      key === 'result' ||
      key === 'note_version' ||
      (key === 'version' && (item === 'v0' || item === 'v1')) ||
      key === 'amount_required' ||
      key === 'total_output_required' ||
      key === 'fee_required' ||
      key.startsWith('_')
    ) {
      continue;
    }
    if (item === null || item === undefined) continue;
    out[key] = plain(item);
  }
  return out;
};

const pick = (value: unknown, keys: readonly string[]): unknown => {
  const record = plain(value) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of keys) out[key] = record[key];
  return out;
};

interface BlockRow {
  height: string;
  tx_ids: {hash: string}[];
}

let localTip = 0;
let heights: string[] = [];
let txIds: string[] = [];

const reachable = async (): Promise<boolean> => {
  try {
    const golden = (await goldenCall(
      v2,
      'nockchain.public.v2.NockchainBlockService',
      'GetBlocks',
      {page: {client_page_items_limit: 1, page_token: '', max_bytes: '0'}},
    )) as {blocks?: {blocks?: BlockRow[]}};
    const local = (await localCall('GetBlocks', {
      page: {client_page_items_limit: 1, page_token: ''},
    })) as {blocks?: {blocks?: BlockRow[]}};
    return Boolean(
      golden.blocks?.blocks?.length && local.blocks?.blocks?.length,
    );
  } catch {
    return false;
  }
};

const online = await reachable();

describe.skipIf(!online)('public RPC matches rpc.nockchain.net', () => {
  beforeAll(async () => {
    const local = (await localCall('GetBlocks', {
      page: {client_page_items_limit: 32, page_token: ''},
    })) as {blocks: {blocks: BlockRow[]; current_height: string}};
    localTip = Number(local.blocks.current_height);
    const withTx = local.blocks.blocks.filter(block => block.tx_ids.length > 0);
    const chosen = (withTx.length > 0 ? withTx : local.blocks.blocks).slice(
      0,
      RECENT,
    );
    heights = chosen.map(block => block.height);
    txIds = chosen.flatMap(block => block.tx_ids.map(tx => tx.hash));
  }, 60_000);

  it('GetBlocks returns the same recent blocks', async () => {
    const request = {
      page: {client_page_items_limit: RECENT, page_token: '', max_bytes: '0'},
    };
    const golden = (await goldenCall(
      v2,
      'nockchain.public.v2.NockchainBlockService',
      'GetBlocks',
      request,
    )) as {blocks: {blocks: BlockRow[]; current_height: string}};
    const local = (await localCall('GetBlocks', request)) as {
      blocks: {blocks: BlockRow[]; current_height: string};
    };
    const goldenByHeight = new Map(
      golden.blocks.blocks.map(block => [block.height, plain(block)]),
    );
    expect(local.blocks.blocks.length).toBeGreaterThan(0);
    for (const block of local.blocks.blocks) {
      const peer = goldenByHeight.get(block.height);
      if (!peer) continue;
      expect(plain(block)).toEqual(peer);
    }
    expect(
      local.blocks.blocks.some(block => goldenByHeight.has(block.height)),
    ).toBe(true);
  });

  it('GetBlockDetails matches for the last few stored blocks', async () => {
    const fields = [
      'block_id',
      'height',
      'parent',
      'timestamp',
      'epoch_counter',
      'target',
      'accumulated_work',
      'tx_ids',
      'coinbase',
      'msg',
      'tx_count',
      'has_pow',
      'version',
      'raw_page_bytes',
    ] as const;
    for (const height of heights) {
      const golden = (await goldenCall(
        v2,
        'nockchain.public.v2.NockchainBlockService',
        'GetBlockDetails',
        {height},
      )) as {details: Record<string, unknown>};
      const local = (await localCall('GetBlockDetails', {height})) as {
        details: Record<string, unknown>;
      };
      expect(pick(local.details, fields)).toEqual(pick(golden.details, fields));
      expect(plain((local.details.pow as {present: boolean}).present)).toBe(
        plain((golden.details.pow as {present: boolean}).present),
      );
    }
  });

  it('GetTransactionBlock and GetTransactionDetails match recent transactions', async () => {
    expect(txIds.length).toBeGreaterThan(0);
    for (const txId of txIds) {
      const request = {tx_id: {hash: txId}};
      const goldenBlock = await goldenCall(
        v2,
        'nockchain.public.v2.NockchainBlockService',
        'GetTransactionBlock',
        request,
      );
      const localBlock = await localCall('GetTransactionBlock', request);
      expect(plain(localBlock)).toEqual(plain(goldenBlock));

      const goldenTx = (await goldenCall(
        v2,
        'nockchain.public.v2.NockchainBlockService',
        'GetTransactionDetails',
        request,
      )) as {details: Record<string, unknown>};
      const localTx = (await localCall('GetTransactionDetails', request)) as {
        details: Record<string, unknown>;
      };
      const fields = [
        'tx_id',
        'block_id',
        'height',
        'timestamp',
        'version',
        'size_bytes',
        'total_output',
        'fee',
        'inputs',
        'outputs',
        'parent',
      ] as const;
      expect(pick(localTx.details, fields)).toEqual(
        pick(goldenTx.details, fields),
      );
    }
  });

  it('WalletGetBalance returns the same recent notes as the golden node', async () => {
    const window = new Set(heights);
    const goldenNotes = new Map<string, unknown>();
    let token = '';
    for (let page = 0; page < 12; page++) {
      const golden = (await goldenCall(
        v2,
        'nockchain.public.v2.NockchainService',
        'WalletGetBalance',
        {
          first_name: {hash: FIRST_NAME},
          page: {
            client_page_items_limit: 200,
            page_token: token,
            max_bytes: '0',
          },
        },
      )) as {
        balance: {
          notes: {note: {v1: {origin_page: {value: string}}}}[];
          page: {next_page_token: string};
        };
      };
      for (const note of golden.balance.notes) {
        if (!window.has(note.note.v1.origin_page.value)) continue;
        const key = JSON.stringify(plain(note));
        goldenNotes.set(key, plain(note));
      }
      token = golden.balance.page.next_page_token;
      if (!token) break;
    }

    const local = (await localCall('WalletGetBalance', {
      address: ADDRESS,
      page: {client_page_items_limit: 100, page_token: ''},
    })) as {
      balance: {notes: {note: {v1: {origin_page: {value: string}}}}[]};
    };
    const localRecent = local.balance.notes
      .filter(note => window.has(note.note.v1.origin_page.value))
      .map(note => JSON.stringify(plain(note)))
      .sort();
    expect(goldenNotes.size).toBeGreaterThan(0);
    expect(localRecent).toEqual([...goldenNotes.keys()].sort());

    const byName = (await localCall('WalletGetBalance', {
      first_name: {hash: FIRST_NAME},
      page: {client_page_items_limit: 100, page_token: ''},
    })) as {balance: {notes: unknown[]}};
    expect(byName.balance.notes.length).toBe(local.balance.notes.length);
  });

  it('v1 WalletGetBalance and TransactionAccepted agree with the golden node', async () => {
    const golden = (await goldenCall(
      v1,
      'nockchain.public.v1.NockchainService',
      'WalletGetBalance',
      {
        address: ADDRESS,
        page: {client_page_items_limit: 20, page_token: '', max_bytes: '0'},
      },
    )) as {balance?: {notes?: unknown[]}; error?: unknown};
    const local = (await localCall('WalletGetBalance', {
      address: ADDRESS,
      page: {client_page_items_limit: 20, page_token: ''},
    })) as {balance?: {notes?: unknown[]}; error?: unknown};
    expect(Boolean(local.error)).toBe(Boolean(golden.error));
    if (golden.balance && local.balance) {
      expect(Array.isArray(local.balance.notes)).toBe(true);
    }

    const txId = txIds[0];
    if (!txId) return;
    const goldenAccepted = await goldenCall(
      v2,
      'nockchain.public.v2.NockchainService',
      'TransactionAccepted',
      {tx_id: {hash: txId}},
    );
    const localAccepted = await localCall('TransactionAccepted', {
      tx_id: {hash: txId},
    });
    expect(plain(localAccepted)).toEqual(plain(goldenAccepted));
  });

  it('metrics, peer stats, req-res metrics, and ping answer', async () => {
    const goldenMetrics = (await goldenCall(
      v2,
      'nockchain.public.v2.NockchainMetricsService',
      'GetExplorerMetrics',
      {},
    )) as {metrics: {heaviest_height: string}};
    const localMetrics = (await localCall('GetExplorerMetrics', {})) as {
      metrics: {heaviest_height: string};
    };
    expect(localMetrics.metrics.heaviest_height).toBe(String(localTip));
    expect(Number(goldenMetrics.metrics.heaviest_height)).toBeGreaterThan(0);

    for (const method of ['GetPeerStats', 'GetReqResMetrics', 'Ping']) {
      const local = await localCall(method, {});
      expect(local).toBeTruthy();
    }
  });
});
