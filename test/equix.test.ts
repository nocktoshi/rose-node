import {describe, expect, it} from 'vitest';
import {solvePow, verifyEquix} from '../src/pow/index.js';

const challengeFor = (nonce: bigint): Uint8Array => {
  const c = new Uint8Array(16);
  new DataView(c.buffer).setBigUint64(0, nonce, true);
  c.set([9, 8, 7, 6, 5, 4, 3, 2], 8);
  return c;
};

describe('EquiX PoW (wasm)', () => {
  it('solves a challenge and verifies the solution', async () => {
    const {pow, nonce} = await solvePow(challengeFor);
    expect(pow).toHaveLength(16);
    expect(verifyEquix(challengeFor(nonce), pow)).toBe(true);
  });

  it('rejects a wrong solution', () => {
    expect(verifyEquix(challengeFor(0n), new Uint8Array(16))).toBe(false);
  });

  it('lets the event loop run while a proof is solved', async () => {
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 10);
    try {
      await solvePow(challengeFor);
      expect(ticks).toBeGreaterThan(0);
    } finally {
      clearInterval(timer);
    }
  });
});
