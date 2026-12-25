import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {cueTree} from '@nockchain/rose-ts/internal';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {decodeResponse, encodeResponse} from '../src/network/codec.js';
import {
  blockByHeightMessage,
  blockRangeWithTxsMessage,
  blockWithTxsByHeightMessage,
  rawTxByIdMessage,
} from '../src/network/request.js';
import {
  DataRequest,
  dataRequestFromNoun,
  nounToDataRequest,
  servePeerRequest,
} from '../src/network/serve.js';
import {parseHeardBlock, parseHeardTx} from '../src/primitives/index.js';
import {BlockStore} from '../src/storage/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const blockFixture = join(here, 'fixtures', 'heard-block.jam');
const txFixture = join(here, 'fixtures', 'heard-tx.jam');
const hasFixtures = existsSync(blockFixture) && existsSync(txFixture);

describe('DataRequest', () => {
  it('reads block, bundle, range, and raw-tx request nouns', () => {
    expect(new DataRequest(blockByHeightMessage(12n)).fields).toEqual({
      kind: 'block',
      height: 12n,
    });
    expect(new DataRequest(blockWithTxsByHeightMessage(12n)).fields).toEqual({
      kind: 'block-with-txs',
      height: 12n,
    });
    expect(new DataRequest(blockRangeWithTxsMessage(12n, 4)).fields).toEqual({
      kind: 'block-range',
      start: 12n,
      len: 4,
    });
  });

  it('converts a cued request noun through DataRequestNoun', () => {
    const noun = cueTree(blockWithTxsByHeightMessage(12n));
    expect(noun).toBeTruthy();
    const typed = nounToDataRequest(noun!);
    expect(typed).toEqual({
      tag: 'request',
      kind: 'block-with-txs',
      op: 'by-height',
      height: 12n,
    });
    expect(dataRequestFromNoun(typed)).toEqual({
      kind: 'block-with-txs',
      height: 12n,
    });
  });
});

describe.skipIf(!hasFixtures)('servePeerRequest', () => {
  let dir: string;
  let store: BlockStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rose-node-serve-'));
    store = BlockStore.open(dir);
  });
  afterEach(async () => {
    await store.close();
    rmSync(dir, {recursive: true, force: true});
  });

  it('answers a gen2 batch with HeardBlockWithTxs from the index', async () => {
    const block = readFileSync(blockFixture);
    const page = parseHeardBlock(block);
    store.acceptBlock(page, block);
    const tx = readFileSync(txFixture);
    const parsedTx = parseHeardTx(tx);
    if (page.txIds.includes(parsedTx.txId)) {
      store.putTx(parsedTx.txId, tx);
    }

    const response = await servePeerRequest(store, {
      kind: 'BatchRequest',
      pow: new Uint8Array(16),
      nonce: 1n,
      items: [
        {itemId: 7, message: blockWithTxsByHeightMessage(page.height)},
        {itemId: 8, message: blockByHeightMessage(page.height + 1n)},
      ],
    });

    expect(response.kind).toBe('BatchResult');
    if (response.kind !== 'BatchResult') return;
    expect(response.results[0]?.status).toBe('Result');
    expect(response.results[0]?.envelope?.kind).toBe('HeardBlockWithTxs');
    expect(response.results[0]?.envelope?.blockId).toBe(page.blockId);
    expect(response.results[1]).toEqual({itemId: 8, status: 'NotFound'});

    const encoded = encodeResponse(response);
    expect(decodeResponse(encoded)).toEqual(response);
  });

  it('serves a stored raw transaction and a contiguous range', async () => {
    const block = readFileSync(blockFixture);
    const page = parseHeardBlock(block);
    store.acceptBlock(page, block);
    const tx = readFileSync(txFixture);
    const parsedTx = parseHeardTx(tx);
    store.putTx(parsedTx.txId, tx);

    const txResponse = await servePeerRequest(store, {
      kind: 'BatchRequest',
      pow: new Uint8Array(16),
      nonce: 1n,
      items: [{itemId: 1, message: rawTxByIdMessage(parsedTx.txId)}],
    });
    expect(txResponse.kind).toBe('BatchResult');
    if (txResponse.kind !== 'BatchResult') return;
    expect(txResponse.results[0]?.envelope?.kind).toBe('HeardTx');
    expect(txResponse.results[0]?.envelope?.txId).toBe(parsedTx.txId);

    const rangeResponse = await servePeerRequest(store, {
      kind: 'BatchRequest',
      pow: new Uint8Array(16),
      nonce: 1n,
      items: [{itemId: 2, message: blockRangeWithTxsMessage(page.height, 2)}],
    });
    expect(rangeResponse.kind).toBe('BatchResult');
    if (rangeResponse.kind !== 'BatchResult') return;
    expect(rangeResponse.results[0]?.envelope?.kind).toBe(
      'HeardBlockRangeWithTxs',
    );
    expect(rangeResponse.results[0]?.envelope?.rangeBlocks).toHaveLength(1);
    const encoded = encodeResponse(rangeResponse);
    expect(decodeResponse(encoded)).toEqual(rangeResponse);
  });

  it('answers a gen1 Request with a Result body', async () => {
    const block = readFileSync(blockFixture);
    const page = parseHeardBlock(block);
    store.acceptBlock(page, block);
    const response = await servePeerRequest(store, {
      kind: 'Request',
      pow: new Uint8Array(16),
      nonce: 1n,
      message: blockByHeightMessage(page.height),
    });
    expect(response.kind).toBe('Result');
    if (response.kind !== 'Result') return;
    expect(parseHeardBlock(response.message).blockId).toBe(page.blockId);
  });
});
