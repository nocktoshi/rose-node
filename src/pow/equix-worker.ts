/**
 * EquiX solver thread. The parent posts challenge bytes; this worker loads the
 * wasm module once and returns the 16-byte solution, or null when the nonce
 * has no solution.
 */

import {createRequire} from 'node:module';
import {parentPort} from 'node:worker_threads';

interface EquixModule {
  solve(challenge: Uint8Array): Uint8Array | undefined;
}

interface SolveJob {
  readonly id: number;
  readonly challenge: Uint8Array;
}

if (!parentPort) {
  throw new Error('equix worker requires a parent port');
}

const require = createRequire(import.meta.url);
const equix = require('../../equix-wasm/pkg/equix_wasm.js') as EquixModule;
const port = parentPort;

port.on('message', (job: SolveJob) => {
  try {
    const solution = equix.solve(job.challenge);
    port.postMessage({id: job.id, solution: solution ?? null});
  } catch (err) {
    port.postMessage({
      id: job.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
