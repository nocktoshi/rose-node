import {readFileSync} from 'node:fs';
import {
  atom,
  cons,
  digestFromBelts,
  digestToBase58,
  jamTree,
  UBig,
} from '@nockchain/rose-ts/internal';
import {describe, expect, it} from 'vitest';
import {
  balanceLocks,
  decodeHeardTx,
  noteFirstName,
  noteKey,
} from '../src/consensus/tx/decode.js';
import {dispatchPeek, dispatchWallet} from '../src/grpc-server/services.js';
import {GrpcRuntime} from '../src/grpc-server/runtime.js';
import type {BlockStore} from '../src/storage/index.js';

const belt = (n: bigint) => atom(UBig.from(n));
const digest = (a: bigint, b: bigint, c: bigint, d: bigint, e: bigint) =>
  cons(belt(a), cons(belt(b), cons(belt(c), cons(belt(d), belt(e)))));
const cord = (text: string) => {
  let value = 0n;
  for (let i = text.length - 1; i >= 0; i--) {
    value = (value << 8n) | BigInt(text.charCodeAt(i));
  }
  return atom(UBig.from(value));
};

describe('heard-tx decoder', () => {
  it('reads a v1 spend into a note and an input', () => {
    const name = cons(
      digest(1n, 1n, 1n, 1n, 1n),
      cons(digest(2n, 2n, 2n, 2n, 2n), belt(0n)),
    );
    const seed = cons(
      belt(0n),
      cons(
        digest(3n, 3n, 3n, 3n, 3n),
        cons(belt(0n), cons(belt(10n), digest(4n, 4n, 4n, 4n, 4n))),
      ),
    );
    const seeds = cons(seed, cons(belt(0n), belt(0n)));
    const spend = cons(belt(1n), cons(belt(0n), cons(seeds, belt(1n))));
    const item = cons(name, spend);
    const spends = cons(item, cons(belt(0n), belt(0n)));
    const raw = cons(belt(1n), cons(digest(9n, 9n, 9n, 9n, 9n), spends));
    const message = jamTree(cons(cord('heard-tx'), raw));
    const decoded = decodeHeardTx(message, {
      blockId: 'block',
      height: 5n,
      timestamp: 10n,
    });
    expect(decoded).not.toBeNull();
    expect(decoded?.record.fee).toBe('1');
    expect(decoded?.record.outputs[0]?.amount).toBe('10');
    expect(decoded?.spent[0]).toBe(
      noteKey(
        decoded!.record.inputs[0]!.noteName.split('.')[0]!,
        decoded!.record.inputs[0]!.noteName.split('.')[1]!,
      ),
    );
    expect(decoded?.created[0]?.assets).toBe('10');
    const lockRoot = digestToBase58(digestFromBelts([3n, 3n, 3n, 3n, 3n]));
    expect(decoded?.created[0]?.lockFirst).toBe(noteFirstName(lockRoot));
    expect(decoded?.created[0]?.lockFirst).not.toBe(lockRoot);
  });

  it('indexes a mainnet payment under the recipient first-name', () => {
    const message = readFileSync(
      new URL('./fixtures/dcxu-heard-tx.bin', import.meta.url),
    );
    const decoded = decodeHeardTx(message, {
      blockId: 'block',
      height: 202904n,
      timestamp: 0n,
    });
    const address = '8TznE6kxtCYhEC12vQVCygoA9aaDxU2mY9TkGhWQf4HgP46pbQUyTBL';
    const first = 'BM8iPAz2VwaUddwKLRiePsqSnEU5nTYADze6UHSLCzYvDbK56ejH9dK';
    expect(decoded?.created[0]?.lockFirst).toBe(first);
    expect(decoded?.created[0]?.name).toBe(
      `${first}.BjT8i2H3CmEtt4HKJqt4ygg6rj4d1XEqeVTjHQGfCAmXej74KD5GtBR`,
    );
    expect(decoded?.created[0]?.assets).toBe('2621194240');
    expect(decoded?.created[0]?.parentHash).toBe(
      '2AeXtmx7cgLSEAVticVFmv8A5tpPJ97CAvrw4QDWqK4jKr6KQpdXmwg',
    );
    expect(decoded?.created[0]?.parentHash).not.toBe(
      'HzphTxcFcodeeKpgyuZAq4ebuJTfE8qTVjHMLDR6EGN3En9KeqHASe',
    );
    expect(decoded?.record.sizeBytes).toBe(4760);
    expect(decoded?.record.totalOutput).toBe('2621194240');
    expect(balanceLocks(address)).toContain(first);
  });

  it('decodes a v0 raw transaction and births its output notes', () => {
    const zero = belt(0n);
    const one = belt(1n);
    const lock = cons(one, cons(digest(7n, 7n, 7n, 7n, 7n), cons(zero, zero)));
    const parent = digest(4n, 4n, 4n, 4n, 4n);
    const seed = cons(zero, cons(lock, cons(zero, cons(belt(10n), parent))));
    const seeds = cons(seed, cons(zero, zero));
    const spend = cons(zero, cons(seeds, belt(1n)));
    const name = cons(
      digest(1n, 1n, 1n, 1n, 1n),
      cons(digest(2n, 2n, 2n, 2n, 2n), zero),
    );
    const source = cons(digest(3n, 3n, 3n, 3n, 3n), one);
    const note = cons(
      cons(zero, cons(belt(5n), zero)),
      cons(name, cons(lock, cons(source, belt(11n)))),
    );
    const input = cons(note, spend);
    const inputs = cons(cons(name, input), cons(zero, zero));
    const raw = cons(
      digest(9n, 9n, 9n, 9n, 9n),
      cons(inputs, cons(zero, belt(1n))),
    );
    const message = jamTree(cons(cord('heard-tx'), raw));
    const decoded = decodeHeardTx(message, {
      blockId: 'block',
      height: 5629n,
      timestamp: 10n,
    });
    expect(decoded).not.toBeNull();
    expect(decoded?.record.version).toBe(0);
    expect(decoded?.record.txId).toBe(
      digestToBase58(digestFromBelts([9n, 9n, 9n, 9n, 9n])),
    );
    expect(decoded?.spent).toHaveLength(1);
    expect(decoded?.created).toHaveLength(1);
    expect(decoded?.created[0]?.version).toBe(0);
    expect(decoded?.created[0]?.assets).toBe('10');
    expect(decoded?.created[0]?.origin).toBe('5629');
    expect(decoded?.created[0]?.parentHash).toMatch(/^[1-9A-HJ-NP-Za-km-z]+$/);
  });
});

describe('wallet and peek dispatch', () => {
  const store = {
    getTip: () => undefined,
    getNote: () => undefined,
    notesForLock: () => [],
    hasTx: () => false,
    getTxBlock: () => undefined,
    getBody: () => undefined,
    getBlockByHeight: () => undefined,
  } as unknown as BlockStore;

  it('requires a lock for balance', () => {
    const result = dispatchWallet(
      store,
      new GrpcRuntime(),
      'WalletGetBalance',
      {},
      'v2',
    );
    expect('response' in result && result.response).toMatchObject({
      error: {message: expect.stringContaining('required') as string},
    });
  });

  it('rejects an unknown peek', () => {
    const result = dispatchPeek(store, {path: 'mine'});
    expect('response' in result && result.response).toMatchObject({
      error: {code: 'ERROR_CODE_PEEK_FAILED'},
    });
  });
});
