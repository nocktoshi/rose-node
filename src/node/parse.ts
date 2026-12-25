/**
 * Parse and decode downloaded blocks on worker threads so range ingest does
 * not stall QUIC, pings, or further downloads.
 */

import {Worker} from 'node:worker_threads';
import {decodePageTxs, type DecodedTx} from '../consensus/tx/decode.js';
import {parseHeardBlock, type Page} from '../primitives/page.js';

export interface RawFetchedTx {
  readonly txId: string;
  readonly body: Uint8Array;
}

export interface RawFetchedBlock {
  readonly height: bigint;
  readonly body: Uint8Array;
  readonly txs: readonly RawFetchedTx[];
}

export interface ProcessedBlock {
  readonly page: Page;
  readonly decoded: readonly (DecodedTx | null)[];
}

interface ParseReply {
  readonly id: number;
  readonly blocks?: ProcessedBlock[];
  readonly error?: string;
}

interface PendingParse {
  readonly blocks: readonly RawFetchedBlock[];
  readonly resolve: (blocks: ProcessedBlock[]) => void;
  readonly reject: (err: Error) => void;
}

interface PoolWorker {
  readonly worker: Worker;
  busy: boolean;
  jobId: number | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const POOL_SIZE = 4;
const JOB_TIMEOUT_MS = 120_000;
const LOCAL_BATCH = 8;

const workers: PoolWorker[] = [];
const waiting: PendingParse[] = [];
const inflight = new Map<number, PendingParse>();
let nextJobId = 1;

const workerUrl = (): URL =>
  new URL(
    import.meta.url.endsWith('.ts') ? './parse-worker.ts' : './parse-worker.js',
    import.meta.url,
  );

const yieldLoop = (): Promise<void> =>
  new Promise(resolve => {
    setImmediate(resolve);
  });

const processLocal = async (
  blocks: readonly RawFetchedBlock[],
): Promise<ProcessedBlock[]> => {
  const processed: ProcessedBlock[] = [];
  for (const block of blocks) {
    const page = parseHeardBlock(block.body);
    processed.push({page, decoded: decodePageTxs(page, block.txs)});
    await yieldLoop();
  }
  return processed;
};

const clearJobTimer = (slot: PoolWorker): void => {
  if (slot.timer === undefined) return;
  clearTimeout(slot.timer);
  slot.timer = undefined;
};

const failWorker = (slot: PoolWorker, err: Error): void => {
  if (!workers.includes(slot) && slot.jobId === undefined) return;
  slot.busy = false;
  clearJobTimer(slot);
  const index = workers.indexOf(slot);
  if (index >= 0) workers.splice(index, 1);
  if (slot.jobId !== undefined) {
    const pending = inflight.get(slot.jobId);
    inflight.delete(slot.jobId);
    slot.jobId = undefined;
    pending?.reject(err);
  }
  void slot.worker.terminate();
  pump();
};

const attach = (slot: PoolWorker): void => {
  slot.worker.on('message', (reply: ParseReply) => {
    const pending = inflight.get(reply.id);
    inflight.delete(reply.id);
    slot.busy = false;
    slot.jobId = undefined;
    clearJobTimer(slot);
    if (!pending) {
      pump();
      return;
    }
    if (reply.error || !reply.blocks) {
      pending.reject(
        new Error(reply.error ?? 'parse worker returned no blocks'),
      );
    } else {
      pending.resolve(reply.blocks);
    }
    pump();
  });
  slot.worker.on('error', err => {
    failWorker(slot, err instanceof Error ? err : new Error(String(err)));
  });
  slot.worker.on('exit', code => {
    failWorker(slot, new Error(`parse worker exited with code ${code}`));
  });
};

const spawnWorker = (): PoolWorker => {
  const slot: PoolWorker = {
    worker: new Worker(workerUrl()),
    busy: false,
    jobId: undefined,
    timer: undefined,
  };
  slot.worker.unref();
  attach(slot);
  workers.push(slot);
  return slot;
};

const pump = (): void => {
  while (waiting.length > 0) {
    let slot = workers.find(item => !item.busy);
    if (!slot && workers.length < POOL_SIZE) slot = spawnWorker();
    if (!slot) return;
    const job = waiting.shift();
    if (!job) return;
    const id = nextJobId++;
    slot.busy = true;
    slot.jobId = id;
    inflight.set(id, job);
    slot.timer = setTimeout(() => {
      failWorker(
        slot,
        new Error(`parse worker timed out after ${JOB_TIMEOUT_MS}ms`),
      );
    }, JOB_TIMEOUT_MS);
    slot.worker.postMessage({
      id,
      blocks: job.blocks.map(block => ({body: block.body, txs: block.txs})),
    });
  }
};

const processOnPool = (
  blocks: readonly RawFetchedBlock[],
): Promise<ProcessedBlock[]> =>
  new Promise((resolve, reject) => {
    waiting.push({blocks, resolve, reject});
    pump();
  });

/** Parse blocks and decode their transactions, preferring worker threads. */
export const processFetchedBlocks = async (
  blocks: readonly RawFetchedBlock[],
): Promise<ProcessedBlock[]> => {
  if (blocks.length === 0) return [];
  try {
    return await processOnPool(blocks);
  } catch {
    try {
      return await processOnPool(blocks);
    } catch {
      if (blocks.length > LOCAL_BATCH) {
        const processed: ProcessedBlock[] = [];
        for (let i = 0; i < blocks.length; i += LOCAL_BATCH) {
          processed.push(
            ...(await processFetchedBlocks(blocks.slice(i, i + LOCAL_BATCH))),
          );
        }
        return processed;
      }
      return await processLocal(blocks);
    }
  }
};

/** Parse one or more heard-block messages, using workers when a range arrives. */
export const parseHeardBlocks = async (
  messages: readonly Uint8Array[],
): Promise<Page[]> => {
  const processed = await processFetchedBlocks(
    messages.map((body, i) => ({height: BigInt(i), body, txs: []})),
  );
  return processed.map(block => block.page);
};
