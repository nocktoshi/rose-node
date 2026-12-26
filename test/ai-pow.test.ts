import {
  atom,
  cons,
  jamTree,
  UBig,
  type NounTree,
} from '@nockchain/rose-ts/internal';
import {describe, expect, it} from 'vitest';
import {verifyAiPow} from '../src/consensus/ai-pow.js';

const belt = (n: bigint): NounTree => atom(UBig.from(n));

const digest = (n: bigint): NounTree =>
  cons(belt(n), cons(belt(n), cons(belt(n), cons(belt(n), belt(n)))));

const cord = (text: string): NounTree => {
  let value = 0n;
  for (let i = text.length - 1; i >= 0; i--) {
    value = (value << 8n) | BigInt(text.charCodeAt(i));
  }
  return atom(UBig.from(value));
};

const bignum = (n: bigint): NounTree =>
  cons(cord('bn'), cons(belt(n), belt(0n)));

const tuple = (fields: readonly NounTree[]): NounTree => {
  let node = fields[fields.length - 1]!;
  for (let i = fields.length - 2; i >= 0; i--) node = cons(fields[i]!, node);
  return node;
};

const heardAi = (nonce: NounTree, certificate: NounTree): Uint8Array => {
  const artifact = cons(cord('ai-pow'), cons(nonce, certificate));
  const page = tuple([
    belt(1n),
    digest(1n),
    cons(belt(0n), artifact),
    digest(9n),
    belt(0n),
    belt(0n),
    belt(1000n),
    belt(0n),
    bignum(100n),
    bignum(10n),
    belt(126_000n),
    belt(0n),
  ]);
  return jamTree(cons(cord('heard-block'), page));
};

describe('verifyAiPow', () => {
  it('accepts a well-formed ai-pow artifact', () => {
    expect(verifyAiPow(heardAi(belt(1n), belt(1n)))).toEqual({ok: true});
  });

  it('rejects a missing nonce', () => {
    const result = verifyAiPow(heardAi(belt(0n), belt(1n)));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/nonce/);
  });
});
