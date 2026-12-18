import {RpcClient} from '@nockchain/rose-ts';
import {digestFromBelts, digestToBase58} from '@nockchain/rose-ts/internal';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {
  startGrpcWebServer,
  type GrpcWebServerHandle,
} from '../src/grpc-server/index.js';
import type {Page} from '../src/primitives/index.js';
import {BlockStore} from '../src/storage/index.js';

const mkId = (h: bigint): string =>
  digestToBase58(digestFromBelts([h, 1n, 2n, 3n, 4n]));

const mkPage = (h: bigint, parent: string): Page => ({
  version: 1,
  blockId: mkId(h),
  hasPow: true,
  parent,
  txIds: [],
  coinbaseRecipients: 1,
  timestamp: 1000n + h,
  epochCounter: 0n,
  target: 100n,
  accumulatedWork: h * 10n + 10n,
  height: h,
});

// Exercises the browser path end-to-end: rose-ts's grpc-web RpcClient (the same
// transport a browser uses) against rose-node's grpc-web server.
describe('grpc-web server — browser client (rose-ts RpcClient)', () => {
  let dir: string;
  let store: BlockStore;
  let handle: GrpcWebServerHandle;
  let client: RpcClient;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'rose-node-grpcweb-'));
    store = BlockStore.open(dir);
    for (let h = 0n; h <= 4n; h++) {
      store.acceptBlock(
        mkPage(h, h === 0n ? mkId(1000n) : mkId(h - 1n)),
        new TextEncoder().encode(`b${h}`),
      );
    }
    handle = await startGrpcWebServer(store, {port: 0, host: '127.0.0.1'});
    client = new RpcClient(`http://127.0.0.1:${handle.port}`);
  });

  afterAll(async () => {
    await handle?.stop();
    await store.close();
    rmSync(dir, {recursive: true, force: true});
  });

  it('serves GetBlockDetails over grpc-web', async () => {
    const codec = (await import('../src/grpc-server/proto.js'))
      .blockServiceDefinition.GetBlockDetails as {
      requestSerialize(value: unknown): Buffer;
      responseDeserialize(bytes: Buffer): {
        details?: {height?: string; version?: number};
      };
    };
    const payload = codec.requestSerialize({height: '4'});
    const frame = Buffer.alloc(5 + payload.length);
    frame[0] = 0;
    frame.writeUInt32BE(payload.length, 1);
    Buffer.from(payload).copy(frame, 5);
    const res = await fetch(
      `http://127.0.0.1:${handle.port}/nockchain.public.v2.NockchainBlockService/GetBlockDetails`,
      {
        method: 'POST',
        headers: {'content-type': 'application/grpc-web+proto'},
        body: frame,
      },
    );
    const bytes = Buffer.from(await res.arrayBuffer());
    const len = bytes.readUInt32BE(1);
    const decoded = codec.responseDeserialize(bytes.subarray(5, 5 + len));
    expect(decoded.details.height).toBe('4');
    expect(decoded.details.version).toBe(1);
  });

  it('serves GetBlocks over grpc-web', async () => {
    const res = await client.getBlocks(10);
    expect(res.currentHeight).toBe(4n);
    expect(res.blocks.map(b => b.height)).toEqual([4n, 3n, 2n, 1n, 0n]);
    // block-ids decode back to our base58 ids
    expect(res.blocks[0]!.blockId).toBe(mkId(4n));
    expect(res.blocks[0]!.parent).toBe(mkId(3n));
  });
});
