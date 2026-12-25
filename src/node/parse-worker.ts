/**
 * Block-parse thread. The parent posts jammed heard-block messages; this
 * worker returns the indexed {@link Page} fields so cueing stays off the
 * event loop while peers keep sending.
 */

import {parentPort} from 'node:worker_threads';
import {parseHeardBlock, type Page} from '../primitives/page.js';

interface ParseJob {
  readonly id: number;
  readonly messages: readonly Uint8Array[];
}

interface ParseReply {
  readonly id: number;
  readonly pages?: Page[];
  readonly error?: string;
}

if (!parentPort) {
  throw new Error('parse worker requires a parent port');
}

const port = parentPort;

port.on('message', (job: ParseJob) => {
  try {
    const pages = job.messages.map(message => parseHeardBlock(message));
    const reply: ParseReply = {id: job.id, pages};
    port.postMessage(reply);
  } catch (err) {
    const reply: ParseReply = {
      id: job.id,
      error: err instanceof Error ? err.message : String(err),
    };
    port.postMessage(reply);
  }
});
