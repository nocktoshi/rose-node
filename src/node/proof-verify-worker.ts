/** Proof-verification thread. Keeps STARK checks off the sync event loop. */

import {parentPort} from 'node:worker_threads';
import {verifyBlockProof} from '../consensus/incoming.js';
import {parseHeardBlock} from '../primitives/page.js';

interface VerifyJob {
  readonly id: number;
  readonly body: Uint8Array;
}

if (!parentPort) {
  throw new Error('proof verify worker requires a parent port');
}

const port = parentPort;

port.on('message', (job: VerifyJob) => {
  try {
    const page = parseHeardBlock(job.body);
    const result = verifyBlockProof(job.body, page);
    port.postMessage({id: job.id, result});
  } catch (err) {
    port.postMessage({
      id: job.id,
      result: {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      },
    });
  }
});
