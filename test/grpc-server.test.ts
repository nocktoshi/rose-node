/* eslint-disable @typescript-eslint/no-explicit-any */
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import {digestFromBelts, digestToBase58} from '@nockchain/rose-ts/internal';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {
  startGrpcServer,
  type GrpcServerHandle,
} from '../src/grpc-server/index.js';
import type {Page} from '../src/primitives/index.js';
import {BlockStore} from '../src/storage/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const PROTO_ROOT = join(here, '..', 'proto');

const mkId = (h: bigint): string =>
  digestToBase58(digestFromBelts([h, 1n, 2n, 3n, 4n]));

const mkPage = (h: bigint, parent: string, txIds: string[] = []): Page => ({
  version: 1,
  blockId: mkId(h),
  hasPow: true,
  parent,
  txIds,
  coinbaseRecipients: 1,
  timestamp: 1000n + h,
  epochCounter: 0n,
  target: 100n,
  accumulatedWork: h * 10n + 10n,
  height: h,
});

const def = protoLoader.loadSync(
  join(PROTO_ROOT, 'nockchain/public/v2/nockchain.proto'),
  {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
    includeDirs: [PROTO_ROOT],
  },
);
const pkg = grpc.loadPackageDefinition(def) as any;

describe('gRPC server — NockchainBlockService.GetBlocks', () => {
  let dir: string;
  let store: BlockStore;
  let handle: GrpcServerHandle;
  let client: any;

  const getBlocks = (req: unknown): Promise<any> =>
    new Promise((resolve, reject) =>
      client.GetBlocks(req, (err: unknown, res: unknown) =>
        err ? reject(err) : resolve(res),
      ),
    );

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'rose-node-grpc-'));
    store = BlockStore.open(dir);
    for (let h = 0n; h <= 4n; h++) {
      const parent = h === 0n ? mkId(1000n) : mkId(h - 1n);
      const txIds = h === 4n ? [mkId(777n)] : [];
      store.acceptBlock(
        mkPage(h, parent, txIds),
        new TextEncoder().encode(`b${h}`),
      );
    }
    handle = await startGrpcServer(store, {port: 0, host: '127.0.0.1'});
    client = new pkg.nockchain.public.v2.NockchainBlockService(
      `127.0.0.1:${handle.port}`,
      grpc.credentials.createInsecure(),
    );
  });

  afterAll(async () => {
    client?.close();
    await handle?.stop();
    await store.close();
    rmSync(dir, {recursive: true, force: true});
  });

  it('lists services through the reflection API', async () => {
    const reflectionDef = protoLoader.loadSync(
      join(
        here,
        '..',
        'node_modules/@grpc/reflection/build/proto/grpc/reflection/v1/reflection.proto',
      ),
    );
    const reflectionPkg = grpc.loadPackageDefinition(reflectionDef) as any;
    const reflection = new reflectionPkg.grpc.reflection.v1.ServerReflection(
      `127.0.0.1:${handle.port}`,
      grpc.credentials.createInsecure(),
    );
    const services = await new Promise<string[]>((resolve, reject) => {
      const call = reflection.ServerReflectionInfo();
      call.on(
        'data',
        (msg: {listServicesResponse?: {service?: {name: string}[]}}) => {
          resolve(
            (msg.listServicesResponse?.service ?? []).map(
              service => service.name,
            ),
          );
          call.end();
        },
      );
      call.on('error', reject);
      call.write({listServices: ''});
    });
    reflection.close();
    expect(services).toContain('nockchain.public.v2.NockchainBlockService');
    expect(services).toContain('nockchain.public.v2.NockchainService');
  });

  it('advertises fully-qualified reflection types grpcurl can resolve', async () => {
    const descriptor = (await import('protobufjs/ext/descriptor/index.js'))
      .default;
    const reflectionDef = protoLoader.loadSync(
      join(
        here,
        '..',
        'node_modules/@grpc/reflection/build/proto/grpc/reflection/v1/reflection.proto',
      ),
    );
    const reflectionPkg = grpc.loadPackageDefinition(reflectionDef) as any;
    const reflection = new reflectionPkg.grpc.reflection.v1.ServerReflection(
      `127.0.0.1:${handle.port}`,
      grpc.credentials.createInsecure(),
    );
    const files = await new Promise<any[]>((resolve, reject) => {
      const call = reflection.ServerReflectionInfo();
      call.on(
        'data',
        (msg: {
          fileDescriptorResponse?: {fileDescriptorProto?: Uint8Array[]};
        }) => {
          const bins = msg.fileDescriptorResponse?.fileDescriptorProto ?? [];
          resolve(
            bins.map(bin => descriptor.FileDescriptorProto.decode(bin) as any),
          );
          call.end();
        },
      );
      call.on('error', reject);
      call.write({
        fileContainingSymbol: 'nockchain.public.v2.NockchainBlockService',
      });
    });
    reflection.close();

    const publicFile = files.find(
      file => file.package === 'nockchain.public.v2',
    );
    const request = publicFile?.messageType?.find(
      (message: {name?: string}) => message.name === 'WalletGetBalanceRequest',
    );
    const address = request?.field?.find(
      (field: {name?: string}) => field.name === 'address',
    );
    expect(address?.typeName).toBe('.nockchain.common.v1.Base58Pubkey');
    expect(publicFile?.dependency).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/common_v1/),
        expect.stringMatching(/common_v2/),
      ]),
    );
    expect(
      files.some(file =>
        (file.messageType ?? []).some(
          (message: {name?: string}) => message.name === 'Base58Pubkey',
        ),
      ),
    ).toBe(true);
  });

  it('returns blocks descending from the tip with correct fields', async () => {
    const res = await getBlocks({
      page: {client_page_items_limit: 10, page_token: ''},
    });
    const data = res.blocks;
    expect(data.current_height).toBe('4');
    expect(data.blocks.map((b: any) => b.height)).toEqual([
      '4',
      '3',
      '2',
      '1',
      '0',
    ]);

    const top = data.blocks[0];
    // block_id round-trips to our digest belts [height, 1, 2, 3, 4].
    expect(top.block_id.belt_1.value).toBe('4');
    expect(top.block_id.belt_5.value).toBe('4');
    expect(top.parent.belt_1.value).toBe('3'); // parent is height 3
    expect(top.timestamp).toBe('1004');
    expect(top.tx_ids).toEqual([{hash: mkId(777n)}]);
  });

  it('paginates with a hex-height page token', async () => {
    const p1 = await getBlocks({
      page: {client_page_items_limit: 2, page_token: ''},
    });
    expect(p1.blocks.blocks.map((b: any) => b.height)).toEqual(['4', '3']);
    expect(p1.blocks.page.next_page_token).toBe('2'); // (3 - 1) in hex

    const p2 = await getBlocks({
      page: {
        client_page_items_limit: 2,
        page_token: p1.blocks.page.next_page_token,
      },
    });
    expect(p2.blocks.blocks.map((b: any) => b.height)).toEqual(['2', '1']);
  });

  it('rejects a request without a page', async () => {
    await expect(getBlocks({})).rejects.toMatchObject({
      code: grpc.status.INVALID_ARGUMENT,
    });
  });

  it('serves GetBlockDetails from the header', async () => {
    const res: any = await new Promise((resolve, reject) =>
      client.GetBlockDetails({height: '4'}, (e: unknown, r: unknown) =>
        e ? reject(e) : resolve(r),
      ),
    );
    expect(res.details.height).toBe('4');
    expect(res.details.version).toBe(1);
    expect(res.details.tx_count).toBe(1);
    expect(res.details.tx_ids).toEqual([{hash: mkId(777n)}]);
  });

  it('serves a transaction that was applied into the index', async () => {
    const txId = mkId(42n);
    store.applyNoteDelta(mkId(4n), {spent: [], created: []}, [
      {
        txId,
        blockId: mkId(4n),
        height: '4',
        timestamp: '1004',
        version: 1,
        sizeBytes: 32,
        totalInput: '1000',
        totalOutput: '744',
        fee: '256',
        inputs: [
          {
            noteName: 'in',
            amount: '1000',
            sourceTx: 'coinbase',
            coinbase: true,
            signers: ['pk'],
          },
        ],
        outputs: [{noteName: 'out', amount: '744', lockSummary: 'pkh'}],
      },
    ]);
    const block: any = await new Promise((resolve, reject) =>
      client.GetTransactionBlock(
        {tx_id: {hash: txId}},
        (e: unknown, r: unknown) => (e ? reject(e) : resolve(r)),
      ),
    );
    expect(block.block.height).toBe('4');
    const details: any = await new Promise((resolve, reject) =>
      client.GetTransactionDetails(
        {tx_id: {hash: txId}},
        (e: unknown, r: unknown) => (e ? reject(e) : resolve(r)),
      ),
    );
    expect(details.details.fee.value).toBe('256');
    expect(details.details.inputs[0].note_name_b58).toBe('in');
    expect(details.details.outputs[0].lock_summary).toBe('lock:out');
  });
});

describe('gRPC server — NockchainBlockService.GetBlockProof', () => {
  it('returns the stored STARK jam for a real block', async () => {
    // STARK verification of the fixture takes several seconds.
    const {readFileSync, existsSync} = await import('node:fs');
    const fixture = join(here, 'fixtures', 'heard-block.jam');
    if (!existsSync(fixture)) return;
    const {parseHeardBlock} = await import('../src/primitives/index.js');
    const {verifyStarkProof} = await import('@nockchain/rose-ts');
    const {cueTree} = await import('@nockchain/rose-ts/internal');

    const dir = mkdtempSync(join(tmpdir(), 'rose-node-proof-'));
    const store = BlockStore.open(dir);
    const body = readFileSync(fixture);
    const page = parseHeardBlock(body);
    store.acceptBlock(page, body);
    const handle = await startGrpcServer(store, {port: 0, host: '127.0.0.1'});
    const client = new pkg.nockchain.public.v2.NockchainBlockService(
      `127.0.0.1:${handle.port}`,
      grpc.credentials.createInsecure(),
    );
    try {
      const res: any = await new Promise((resolve, reject) =>
        client.GetBlockProof(
          {height: page.height.toString()},
          (e: unknown, r: unknown) => (e ? reject(e) : resolve(r)),
        ),
      );
      expect(res.proof.height).toBe(page.height.toString());
      expect(res.proof.puzzle).toBe('zk');
      expect(Buffer.from(res.proof.block_jam).equals(body)).toBe(true);
      const proof = cueTree(res.proof.proof_jam);
      expect(proof).toBeTruthy();
      expect(verifyStarkProof(proof)).toBe(true);
    } finally {
      client.close();
      await handle.stop();
      await store.close();
      rmSync(dir, {recursive: true, force: true});
    }
  });
});
