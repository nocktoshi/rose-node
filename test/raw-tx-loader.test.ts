import {
  PrivateKey,
  RpcClient,
  TxBuilder,
  deriveMasterKeyFromMnemonic,
  hashPublicKey,
  hashU64,
  lockFromList,
  noteFromProtobuf,
  noteToProtobuf,
  pkhSingle,
  spendConditionNewPkh,
  txEngineSettingsV1BythosDefault,
} from '@nockchain/rose-ts';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {
  startGrpcWebServer,
  type GrpcWebServerHandle,
} from '../src/grpc-server/index.js';
import {BlockStore} from '../src/storage/index.js';

describe('WalletSendTransaction proto-loader decode', () => {
  let dir: string;
  let store: BlockStore;
  let handle: GrpcWebServerHandle;
  let client: RpcClient;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'rose-node-send-'));
    store = BlockStore.open(dir);
    handle = await startGrpcWebServer(store, {port: 0, host: '127.0.0.1'});
    client = new RpcClient(`http://127.0.0.1:${handle.port}`);
  });

  afterAll(async () => {
    await handle?.stop();
    await store.close();
    rmSync(dir, {recursive: true, force: true});
  });

  it('accepts a rose-ts signed transaction past protobuf decode', async () => {
    const ext = deriveMasterKeyFromMnemonic(
      'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
      '',
    );
    const payer = hashPublicKey(ext.publicKey);
    const note = noteFromProtobuf(
      noteToProtobuf({
        version: 1,
        origin_page: 0,
        name: {first: hashU64(1n), last: hashU64(1000n)},
        note_data: [],
        assets: String(600n * 65536n),
      }),
    );
    const builder = new TxBuilder(txEngineSettingsV1BythosDefault());
    builder.simpleSpend(
      [note],
      [
        {
          lock: lockFromList([spendConditionNewPkh(pkhSingle(payer))]),
          lock_sp_index: 0,
        },
      ],
      '8s29XUK8Do7QWt2MHfPdd1gDSta6db4c3bQrxP1YdJNfXpL3WPzTT5',
      String(500n * 65536n),
      null,
      payer,
      false,
    );
    await builder.sign(PrivateKey.fromBytes(ext.privateKey!));

    await expect(client.sendTransaction(builder.build())).rejects.toThrow(
      /not in the note set/,
    );
  });
});
