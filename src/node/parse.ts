/**
 * Parse jammed heard-block messages on worker threads so range ingest does
 * not stall QUIC, pings, or further downloads.
 */

import {Worker} from 'node:worker_threads';
import {parseHeardBlock, type Page} from '../primitives/page.js';

interface ParseReply {
  readonly id: number;
  readonly pages?: Page[];
  readonly error?: string;
}

interface PendingParse {
  readonly messages: readonly Uint8Array[];
  readonly resolve: (pages: Page[]) => void;
  readonly reject: (err: Error) => void;
}

interface PoolWorker {
  readonly worker: Worker;
  busy: boolean;
  jobId: number | undefined;
}

const POOL_SIZE = 4;

const workers: PoolWorker[] = [];
const waiting: PendingParse[] = [];
const inflight = new Map<number, PendingParse>();
let nextJobId = 1;

const workerUrl = (): URL =>
  new URL(
    import.meta.url.endsWith('.ts') ? './parse-worker.ts' : './parse-worker.js',
    import.meta.url,
  );

const failWorker = (slot: PoolWorker, err: Error): void => {
  slot.busy = false;
  const index = workers.indexOf(slot);
  if (index >= 0) workers.splice(index, 1);
  if (slot.jobId !== undefined) {
    const pending = inflight.get(slot.jobId);
    inflight.delete(slot.jobId);
    slot.jobId = undefined;
    pending?.reject(err);
  }
  pump();
};

const attach = (slot: PoolWorker): void => {
  slot.worker.on('message', (reply: ParseReply) => {
    const pending = inflight.get(reply.id);
    inflight.delete(reply.id);
    slot.busy = false;
    slot.jobId = undefined;
    if (!pending) {
      pump();
      return;
    }
    if (reply.error || !reply.pages) {
      pending.reject(
        new Error(reply.error ?? 'parse worker returned no pages'),
      );
    } else {
      pending.resolve(reply.pages);
    }
    pump();
  });
  slot.worker.on('error', err => {
    failWorker(slot, err instanceof Error ? err : new Error(String(err)));
  });
  slot.worker.on('exit', code => {
    if (code !== 0) {
      failWorker(slot, new Error(`parse worker exited with code ${code}`));
    }
  });
};

const spawnWorker = (): PoolWorker => {
  const slot: PoolWorker = {
    worker: new Worker(workerUrl()),
    busy: false,
    jobId: undefined,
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
    slot.worker.postMessage({id, messages: job.messages});
  }
};

const parseOnPool = (messages: readonly Uint8Array[]): Promise<Page[]> =>
  new Promise((resolve, reject) => {
    waiting.push({messages, resolve, reject});
    pump();
  });

/** Parse one or more heard-block messages, using workers when a range arrives. */
export const parseHeardBlocks = async (
  messages: readonly Uint8Array[],
): Promise<Page[]> => {
  if (messages.length === 0) return [];
  if (messages.length === 1) return [parseHeardBlock(messages[0]!)];
  try {
    return await parseOnPool(messages);
  } catch {
    return messages.map(message => parseHeardBlock(message));
  }
};
