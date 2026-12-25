/**
 * Block-parse thread. The parent posts jammed heard-block messages and
 * transaction bodies; this worker returns pages and decoded transactions so
 * cueing and seed hashing stay off the event loop while peers keep sending.
 */

import {parentPort} from 'node:worker_threads';
import {decodePageTxs, type DecodedTx} from '../consensus/tx/decode.js';
import {parseHeardBlock, type Page} from '../primitives/page.js';

interface RawTx {
  readonly txId: string;
  readonly body: Uint8Array;
}

interface RawBlock {
  readonly body: Uint8Array;
  readonly txs: readonly RawTx[];
}

interface ParseJob {
  readonly id: number;
  readonly blocks: readonly RawBlock[];
}

interface ParsedBlock {
  readonly page: Page;
  readonly decoded: readonly (DecodedTx | null)[];
}

interface ParseReply {
  readonly id: number;
  readonly blocks?: ParsedBlock[];
  readonly error?: string;
}

if (!parentPort) {
  throw new Error('parse worker requires a parent port');
}

const port = parentPort;

port.on('message', (job: ParseJob) => {
  try {
    const blocks = job.blocks.map(block => {
      const page = parseHeardBlock(block.body);
      return {page, decoded: decodePageTxs(page, block.txs)};
    });
    const reply: ParseReply = {id: job.id, blocks};
    port.postMessage(reply);
  } catch (err) {
    const reply: ParseReply = {
      id: job.id,
      error: err instanceof Error ? err.message : String(err),
    };
    port.postMessage(reply);
  }
});
