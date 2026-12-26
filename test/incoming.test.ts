import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {describe, expect, it} from 'vitest';
import {
  bodyHasProof,
  verifyBlockProof,
  verifyIncomingBlock,
} from '../src/consensus/incoming.js';
import {parseHeardBlock, stripPageProof} from '../src/primitives/index.js';
import {BlockStore} from '../src/storage/index.js';
import {heardV1} from './helpers/page.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixtures', 'heard-block.jam');
const hasFixture = existsSync(fixture);

describe.skipIf(!hasFixture)('verifyIncomingBlock', () => {
  it('accepts the real mainnet fixture', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rose-node-verify-'));
    const store = BlockStore.open(dir);
    try {
      const body = readFileSync(fixture);
      const page = parseHeardBlock(body);
      const result = verifyIncomingBlock(body, page, undefined, store);
      expect(result).toEqual({ok: true});
    } finally {
      void store.close();
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('detects a stored proof without treating a stripped body as complete', () => {
    const body = readFileSync(fixture);
    expect(bodyHasProof(body)).toBe(true);
    expect(bodyHasProof(stripPageProof(body))).toBe(false);
    expect(
      bodyHasProof(
        heardV1([1n, 1n, 1n, 1n, 1n], [9n, 9n, 9n, 9n, 9n], 0n, 10n),
      ),
    ).toBe(true);
  });

  it('rejects a stripped proof', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rose-node-verify-'));
    const store = BlockStore.open(dir);
    try {
      const body = stripPageProof(readFileSync(fixture));
      const page = parseHeardBlock(body);
      const result = verifyIncomingBlock(body, page, undefined, store);
      expect(result.ok).toBe(false);
      expect(result.reason).toMatch(/proof missing|stripped/);
    } finally {
      void store.close();
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('rejects a mutated digest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rose-node-verify-'));
    const store = BlockStore.open(dir);
    try {
      const body = readFileSync(fixture);
      const page = parseHeardBlock(body);
      const result = verifyIncomingBlock(
        body,
        {...page, blockId: page.parent},
        undefined,
        store,
      );
      expect(result.ok).toBe(true);
      const proof = verifyBlockProof(body, {...page, blockId: page.parent});
      expect(proof.ok).toBe(false);
      expect(proof.reason).toMatch(/block-id/);
    } finally {
      void store.close();
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('rejects a parent-link mismatch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rose-node-verify-'));
    const store = BlockStore.open(dir);
    try {
      const body = readFileSync(fixture);
      const page = parseHeardBlock(body);
      const result = verifyIncomingBlock(
        body,
        page,
        {
          blockId: page.blockId,
          height: page.height - 1n,
          accumulatedWork: page.accumulatedWork,
        },
        store,
      );
      expect(result.ok).toBe(false);
      expect(result.reason).toMatch(/parent/);
    } finally {
      void store.close();
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('rejects a bundled tx whose id does not match the body', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rose-node-verify-'));
    const store = BlockStore.open(dir);
    try {
      const body = readFileSync(fixture);
      const page = parseHeardBlock(body);
      const fakeId = page.blockId;
      const result = verifyIncomingBlock(
        body,
        {...page, txIds: [fakeId]},
        undefined,
        store,
        [{txId: fakeId, body: new Uint8Array([1, 2, 3])}],
      );
      expect(result.ok).toBe(false);
      expect(result.reason).toMatch(/tx/);
    } finally {
      void store.close();
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('stores a dummy proof at ingest and rejects it when the proof is checked', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rose-node-verify-'));
    const store = BlockStore.open(dir);
    try {
      const body = heardV1([1n, 1n, 1n, 1n, 1n], [9n, 9n, 9n, 9n, 9n], 0n, 10n);
      const parsed = parseHeardBlock(body);
      const page = {...parsed, puzzle: undefined, proofVersion: undefined};
      const result = verifyIncomingBlock(body, page, undefined, store);
      expect(result).toEqual({ok: true});
      expect(verifyBlockProof(body, parsed).ok).toBe(false);
    } finally {
      void store.close();
      rmSync(dir, {recursive: true, force: true});
    }
  });
});
