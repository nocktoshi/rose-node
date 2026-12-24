/**
 * EquiX proof-of-work, via the `equix` Rust crate compiled to WebAssembly
 * (`equix-wasm/`, built with `npm run build:wasm`).
 *
 * Active request-response messages require a PoW solution; passive gossip does
 * not. {@link solvePow} finds a solution over the challenge bytes, bumping the
 * nonce until one is found (most challenges yield ≥1 EquiX solution). The
 * challenge layout is built by {@link ../network/pow.ts}.
 */

import {createRequire} from 'node:module';
import {log} from '../log.js';

interface EquixModule {
  solve(challenge: Uint8Array): Uint8Array | undefined;
  verify(challenge: Uint8Array, solution: Uint8Array): boolean;
}

// Loaded from the wasm-pack (nodejs target) output, by relative path so a
// rebuild is picked up without reinstalling. Built via `npm run build:wasm`.
const require = createRequire(import.meta.url);
const equix = require('../../equix-wasm/pkg/equix_wasm.js') as EquixModule;

/** Verify a 16-byte EquiX solution against a challenge. */
export const verifyEquix = (
  challenge: Uint8Array,
  solution: Uint8Array,
): boolean => equix.verify(challenge, solution);

export interface PowResult {
  /** 16-byte EquiX solution. */
  readonly pow: Uint8Array;
  /** Nonce for which the solution was found. */
  readonly nonce: bigint;
}

/**
 * Find an EquiX solution for the challenge produced by `buildChallenge(nonce)`,
 * starting from a random nonce and incrementing until one is found.
 */
export const solvePow = (
  buildChallenge: (nonce: bigint) => Uint8Array,
  maxAttempts = 1024,
): PowResult => {
  const start = BigInt(Math.floor(Math.random() * 0x1_0000_0000));
  const mask = (1n << 64n) - 1n;
  let nonce = start;
  const t0 = Date.now();
  for (let i = 0; i < maxAttempts; i++) {
    const solution = equix.solve(buildChallenge(nonce));
    if (solution) {
      log.debug(`equix solved in ${Date.now() - t0}ms after ${i + 1} nonce(s)`);
      return {pow: solution, nonce};
    }
    nonce = (nonce + 1n) & mask;
  }
  throw new Error(`no EquiX solution found in ${maxAttempts} nonces`);
};
