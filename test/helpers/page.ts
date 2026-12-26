import {
  atom,
  cons,
  digestFromBelts,
  digestToBase58,
  jamTree,
  UBig,
  type NounTree,
} from '@nockchain/rose-ts/internal';

const belt = (n: bigint): NounTree => atom(UBig.from(n));

const digestNoun = (
  a: bigint,
  b: bigint,
  c: bigint,
  d: bigint,
  e: bigint,
): NounTree =>
  cons(belt(a), cons(belt(b), cons(belt(c), cons(belt(d), belt(e)))));

export const digestId = (
  a: bigint,
  b: bigint,
  c: bigint,
  d: bigint,
  e: bigint,
): string => digestToBase58(digestFromBelts([a, b, c, d, e]));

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

/** A v1 heard-block whose body carries a dummy proof cell so planners see a proof. */
export const heardV1 = (
  id: readonly [bigint, bigint, bigint, bigint, bigint],
  parent: readonly [bigint, bigint, bigint, bigint, bigint],
  height: bigint,
  work: bigint,
): Uint8Array =>
  jamTree(
    cons(
      cord('heard-block'),
      tuple([
        belt(1n),
        digestNoun(...id),
        cons(belt(0n), belt(1n)),
        digestNoun(...parent),
        belt(0n),
        belt(0n),
        belt(1000n),
        belt(0n),
        bignum(100n),
        bignum(work),
        belt(height),
        belt(0n),
      ]),
    ),
  );
