import {
  atom,
  cueTree,
  digestFromBelts,
  PRIME,
  UBig,
  type DigestBelts,
} from '@nockchain/rose-ts/internal';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';
import {
  computeBlockCommitment,
  computeBlockId,
  hashPair,
  hashProof,
  leafHash,
  storedBlockId,
  verifyPow,
} from '../src/consensus/index.js';
import {parseHeardBlock, stripPageProof} from '../src/primitives/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixtures', 'heard-block.jam');
const hasFixture = existsSync(fixture);

const based = (d: DigestBelts): boolean =>
  d.length === 5 && d.every(b => b >= 0n && b < PRIME);
const d = (...b: bigint[]): DigestBelts => digestFromBelts(b);

describe('block-id primitives', () => {
  it('hashPair / leafHash are deterministic, based, and order-sensitive', () => {
    const a = d(1n, 2n, 3n, 4n, 5n);
    const b = d(6n, 7n, 8n, 9n, 10n);
    expect(hashPair(a, b)).toEqual(hashPair(a, b));
    expect(based(hashPair(a, b))).toBe(true);
    expect(hashPair(a, b)).not.toEqual(hashPair(b, a));

    const leaf = leafHash(atom(UBig.from(0)));
    expect(based(leaf)).toBe(true);
    expect(leafHash(atom(UBig.from(0)))).toEqual(leaf);
    expect(leafHash(atom(UBig.from(1)))).not.toEqual(leaf);
  });
});

describe.skipIf(!hasFixture)('computeBlockId — real mainnet block', () => {
  const page = cueTree(readFileSync(fixture)).tail; // [%heard-block page]
  const message = readFileSync(fixture);

  it('reads the stored block-id from the page', () => {
    expect(storedBlockId(page)).toBe(parseHeardBlock(message).blockId);
  });

  it('computes a valid commitment from the real coinbase/bignums/tx-ids', () => {
    expect(based(computeBlockCommitment(page))).toBe(true);
  });

  it('recomputes compute-digest equal to the stored block-id', () => {
    // Full check: hash-hashable over the commitment + hash-proof over the
    // real STARK proof reproduces the block's own digest.
    expect(computeBlockId(page, hashProof)).toBe(storedBlockId(page));
  });

  it('verifies proof-of-work: puzzle commitment + difficulty target', () => {
    const r = verifyPow(page);
    expect(r.status).toBe('ok');
    expect(r.proofHash! <= r.target!).toBe(true);
  });

  it('reports no-proof when the proof has been stripped', () => {
    const strippedPage = cueTree(stripPageProof(readFileSync(fixture))).tail;
    expect(verifyPow(strippedPage).status).toBe('no-proof');
  });
});
