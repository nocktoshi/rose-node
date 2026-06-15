import {digestFromBase58} from '@nockchain/rose-ts/internal';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';
import {
  gossipKind,
  parseHeardBlock,
  parseHeardTx,
  stripPageProof,
} from '../src/primitives/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixtures', 'heard-block.jam');
const txFixture = join(here, 'fixtures', 'heard-tx.jam');

// The fixtures are real mainnet gossip captured via
// `node scripts/capture-gossip.mjs`. Skip when absent (offline CI).
const hasFixture = existsSync(fixture);
const hasTxFixture = existsSync(txFixture);

describe.skipIf(!hasFixture)('parseHeardBlock — real mainnet block', () => {
  const message = hasFixture ? readFileSync(fixture) : new Uint8Array();

  it('classifies the gossip as %heard-block', () => {
    expect(gossipKind(message)).toBe('heard-block');
  });

  it('parses a coherent v1 page', () => {
    const page = parseHeardBlock(message);

    expect(page.version).toBe(1);
    // block-id and parent are valid 5-belt tip5 digests (round-trip base58).
    expect(() => digestFromBase58(page.blockId)).not.toThrow();
    expect(() => digestFromBase58(page.parent)).not.toThrow();
    expect(page.blockId).not.toBe(page.parent);

    // Sane chain metadata.
    expect(page.height).toBeGreaterThan(0n);
    expect(page.accumulatedWork).toBeGreaterThan(0n);
    expect(page.target).toBeGreaterThan(0n);
    // Timestamp is seconds since the Urbit @da epoch (≈9.2e18), not Unix.
    expect(page.timestamp).toBeGreaterThan(9_223_372_000_000_000_000n);
    expect(page.timestamp).toBeLessThan(9_223_373_000_000_000_000n);

    // A mined block always pays at least one coinbase recipient.
    expect(page.coinbaseRecipients).toBeGreaterThanOrEqual(1);
    // Every tx-id is a valid digest.
    for (const id of page.txIds) {
      expect(() => digestFromBase58(id)).not.toThrow();
    }

    // Mainnet blocks gossiped at the tip carry their PoW proof.
    expect(page.hasPow).toBe(true);
  });

  it('stripPageProof drops the proof but preserves the block-id', () => {
    const original = parseHeardBlock(message);
    const stripped = stripPageProof(message);

    // The proof is the bulk of the block — stripping is a large reduction.
    expect(stripped.length).toBeLessThan(message.length / 10);

    const reparsed = parseHeardBlock(stripped);
    expect(reparsed.blockId).toBe(original.blockId);
    expect(reparsed.parent).toBe(original.parent);
    expect(reparsed.height).toBe(original.height);
    expect(reparsed.accumulatedWork).toBe(original.accumulatedWork);
    expect(reparsed.hasPow).toBe(false); // proof removed
  });
});

describe.skipIf(!hasTxFixture)('parseHeardTx — real mainnet tx', () => {
  const message = hasTxFixture ? readFileSync(txFixture) : new Uint8Array();

  it('classifies the gossip as %heard-tx', () => {
    expect(gossipKind(message)).toBe('heard-tx');
  });

  it('reads a v1 tx-id (valid digest) from the raw-tx', () => {
    const tx = parseHeardTx(message);
    expect(tx.version).toBe(1);
    expect(() => digestFromBase58(tx.txId)).not.toThrow();
  });
});
