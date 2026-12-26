import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  atom,
  cons,
  digestFromBelts,
  digestToBase58,
  jamTree,
  UBig,
} from '@nockchain/rose-ts/internal';
import {describe, expect, it} from 'vitest';
import {emissionAt} from '../src/consensus/constants.js';
import {verifyBlockTransition} from '../src/consensus/tx/transition.js';
import type {Page} from '../src/primitives/page.js';
import {BlockStore} from '../src/storage/index.js';
import type {NoteRecord} from '../src/storage/provider.js';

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
const digestId = (n: bigint): string =>
  digestToBase58(digestFromBelts([n, n, n, n, n]));

const page = (over: Partial<Page> = {}): Page => ({
  version: 1,
  blockId: 'b0',
  hasPow: true,
  parent: 'genesis',
  txIds: [],
  coinbaseRecipients: 0,
  timestamp: 1000n,
  epochCounter: 0n,
  target: 100n,
  accumulatedWork: 10n,
  height: 1n,
  coinbase: [{id: 'miner', coins: 1n << 32n}],
  ...over,
});

describe('verifyBlockTransition', () => {
  it('accepts a coinbase that pays the block emission', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rose-node-stf-'));
    const store = BlockStore.open(dir);
    try {
      // Height 1 emission is 2^32 nocks.
      expect(verifyBlockTransition(store, page(), []).ok).toBe(true);
    } finally {
      void store.close();
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('rejects a coinbase that does not conserve emission', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rose-node-stf-'));
    const store = BlockStore.open(dir);
    try {
      const result = verifyBlockTransition(
        store,
        page({coinbase: [{id: 'miner', coins: 1n}]}),
        [],
      );
      expect(result.ok).toBe(false);
      expect(result.reason).toMatch(/coinbase/);
    } finally {
      void store.close();
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('checks spends against the provided note set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rose-node-stf-'));
    const store = BlockStore.open(dir);
    const fee = 65_536n;
    const gifts = 10n;
    const name = cons(
      digest(1n, 1n, 1n, 1n, 1n),
      cons(digest(2n, 2n, 2n, 2n, 2n), belt(0n)),
    );
    const seed = cons(
      belt(0n),
      cons(
        digest(3n, 3n, 3n, 3n, 3n),
        cons(belt(0n), cons(belt(gifts), digest(4n, 4n, 4n, 4n, 4n))),
      ),
    );
    const seeds = cons(seed, cons(belt(0n), belt(0n)));
    const spend = cons(belt(1n), cons(belt(0n), cons(seeds, belt(fee))));
    const item = cons(name, spend);
    const spends = cons(item, cons(belt(0n), belt(0n)));
    const raw = cons(belt(1n), cons(digest(9n, 9n, 9n, 9n, 9n), spends));
    const body = jamTree(cons(cord('heard-tx'), raw));
    const txId = digestId(9n);
    const noteName = `${digestId(1n)}.${digestId(2n)}`;
    const note: NoteRecord = {
      name: noteName,
      assets: (gifts + fee).toString(),
      origin: '0',
      lockFirst: 'lock',
      parentHash: '',
      coinbase: true,
      sourceTx: 'coinbase',
    };
    const notes = new Map([[noteName, note]]);
    try {
      const spendPage = page({
        txIds: [txId],
        coinbase: [{id: 'miner', coins: emissionAt(1n) + fee}],
      });
      expect(verifyBlockTransition(store, spendPage, [{txId, body}]).ok).toBe(
        false,
      );
      expect(
        verifyBlockTransition(store, spendPage, [{txId, body}], notes),
      ).toEqual({ok: true});
    } finally {
      void store.close();
      rmSync(dir, {recursive: true, force: true});
    }
  });
});
