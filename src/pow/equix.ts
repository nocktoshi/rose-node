/**
 * EquiX proof-of-work, via the `equix` Rust crate compiled to WebAssembly
 * (`equix-wasm/`, built with `npm run build:wasm`).
 *
 * Active request-response messages require a PoW solution; passive gossip does
 * not. {@link solvePow} finds a solution over the challenge bytes, bumping the
 * nonce until one is found (most challenges yield ≥1 EquiX solution). Solving
 * runs on worker threads so inbound req-res and pings stay on the main loop.
 * The challenge layout is built by {@link ../network/pow.ts}.
 */

import {createRequire} from 'node:module';
import {Worker} from 'node:worker_threads';
import {log} from '../log.js';

interface EquixModule {
  verify(challenge: Uint8Array, solution: Uint8Array): boolean;
}

interface SolveReply {
  readonly id: number;
  readonly solution?: Uint8Array | null;
  readonly error?: string;
}

interface PendingSolve {
  readonly challenge: Uint8Array;
  readonly queuedAt: number;
  readonly signal?: AbortSignal;
  readonly resolve: (solution: Uint8Array | undefined) => void;
  readonly reject: (err: Error) => void;
}

interface PoolWorker {
  readonly worker: Worker;
  busy: boolean;
  jobId: number | undefined;
}

// Loaded from the wasm-pack (nodejs target) output, by relative path so a
// rebuild is picked up without reinstalling. Built via `npm run build:wasm`.
const require = createRequire(import.meta.url);
const equix = require('../../equix-wasm/pkg/equix_wasm.js') as EquixModule;

/** One solver thread keeps EquiX off the event loop without oversubscribing CPU. */
const POOL_SIZE = 1;

const workers: PoolWorker[] = [];
const waiting: PendingSolve[] = [];
const inflight = new Map<number, PendingSolve>();
let nextJobId = 1;

const workerUrl = (): URL =>
  new URL(
    import.meta.url.endsWith('.ts') ? './equix-worker.ts' : './equix-worker.js',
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
  slot.worker.on('message', (reply: SolveReply) => {
    const pending = inflight.get(reply.id);
    inflight.delete(reply.id);
    slot.busy = false;
    slot.jobId = undefined;
    if (!pending) {
      pump();
      return;
    }
    if (reply.error) pending.reject(new Error(reply.error));
    else pending.resolve(reply.solution ?? undefined);
    pump();
  });
  slot.worker.on('error', err => {
    failWorker(slot, err instanceof Error ? err : new Error(String(err)));
  });
  slot.worker.on('exit', code => {
    if (code !== 0) {
      failWorker(slot, new Error(`equix worker exited with code ${code}`));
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

const abortError = (signal?: AbortSignal): Error => {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new DOMException('This operation was aborted', 'AbortError');
};

const pump = (): void => {
  while (waiting.length > 0) {
    let slot = workers.find(item => !item.busy);
    if (!slot && workers.length < POOL_SIZE) slot = spawnWorker();
    if (!slot) return;
    const job = waiting.shift();
    if (!job) return;
    if (job.signal?.aborted) {
      job.reject(abortError(job.signal));
      continue;
    }
    const id = nextJobId++;
    slot.busy = true;
    slot.jobId = id;
    inflight.set(id, job);
    const waitMs = Date.now() - job.queuedAt;
    if (waitMs >= 500) {
      log.debug(`equix queue wait ${waitMs}ms depth=${waiting.length}`);
    }
    slot.worker.postMessage({id, challenge: job.challenge});
  }
};

const solveChallenge = (
  challenge: Uint8Array,
  signal?: AbortSignal,
): Promise<Uint8Array | undefined> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    const job: PendingSolve = {
      challenge,
      queuedAt: Date.now(),
      signal,
      resolve,
      reject,
    };
    const onAbort = (): void => {
      const index = waiting.indexOf(job);
      if (index < 0) return;
      waiting.splice(index, 1);
      reject(abortError(signal));
    };
    signal?.addEventListener('abort', onAbort, {once: true});
    waiting.push(job);
    pump();
  });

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
export const solvePow = async (
  buildChallenge: (nonce: bigint) => Uint8Array,
  maxAttempts = 1024,
  signal?: AbortSignal,
): Promise<PowResult> => {
  const start = BigInt(Math.floor(Math.random() * 0x1_0000_0000));
  const mask = (1n << 64n) - 1n;
  let nonce = start;
  const t0 = Date.now();
  for (let i = 0; i < maxAttempts; i++) {
    const solution = await solveChallenge(buildChallenge(nonce), signal);
    if (solution) {
      log.debug(`equix solved in ${Date.now() - t0}ms after ${i + 1} nonce(s)`);
      return {pow: solution, nonce};
    }
    nonce = (nonce + 1n) & mask;
  }
  throw new Error(`no EquiX solution found in ${maxAttempts} nonces`);
};
