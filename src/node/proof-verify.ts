/**
 * Background proof verification. Sync stores blocks first; this loop checks
 * proofs and state transitions afterward. Failures are warnings: the local
 * verifier may still be wrong, so a failed check does not revert the chain.
 * The last consecutively successful height is persisted in LMDB.
 */

import {availableParallelism} from 'node:os';
import {Worker} from 'node:worker_threads';
import type {ProofCheck} from '../consensus/incoming.js';
import {verifyBlockProof} from '../consensus/incoming.js';
import {verifyBlockTransition} from '../consensus/tx/transition.js';
import {parseHeardBlock} from '../primitives/page.js';
import type {BlockStore} from '../storage/index.js';
import type {NoteDelta, NoteRecord} from '../storage/provider.js';
import {log} from '../log.js';

const IDLE_MS = 250;
const MAX_PROOF_WORKERS = 8;

const workerUrl = (): URL =>
  new URL(
    import.meta.url.endsWith('.ts')
      ? './proof-verify-worker.ts'
      : './proof-verify-worker.js',
    import.meta.url,
  );

const proofWorkerCount = (): number => {
  const cpus = availableParallelism();
  return Math.max(1, Math.min(MAX_PROOF_WORKERS, cpus > 1 ? cpus - 1 : 1));
};

interface ProofPool {
  readonly size: number;
  verify(id: number, body: Uint8Array): Promise<ProofCheck>;
  close(): Promise<void>;
}

const openProofPool = (): ProofPool | undefined => {
  const workers: Worker[] = [];
  try {
    for (let i = 0; i < proofWorkerCount(); i++) {
      const worker = new Worker(workerUrl());
      worker.unref();
      workers.push(worker);
    }
  } catch {
    for (const worker of workers) void worker.terminate();
    return undefined;
  }
  const idleWorkers = [...workers];
  const waiting: {
    id: number;
    body: Uint8Array;
    resolve: (result: ProofCheck) => void;
    reject: (err: Error) => void;
  }[] = [];

  const start = (worker: Worker, job: (typeof waiting)[number]): void => {
    const onMessage = (reply: {id: number; result: ProofCheck}): void => {
      if (reply.id !== job.id) return;
      worker.off('message', onMessage);
      worker.off('error', onError);
      idleWorkers.push(worker);
      job.resolve(reply.result);
      pump();
    };
    const onError = (err: Error): void => {
      worker.off('message', onMessage);
      worker.off('error', onError);
      idleWorkers.push(worker);
      job.reject(err);
      pump();
    };
    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.postMessage({id: job.id, body: job.body});
  };

  const pump = (): void => {
    while (idleWorkers.length > 0 && waiting.length > 0) {
      const worker = idleWorkers.pop();
      const job = waiting.shift();
      if (!worker || !job) return;
      start(worker, job);
    }
  };

  return {
    size: workers.length,
    verify: (id, body) =>
      new Promise((resolve, reject) => {
        waiting.push({id, body, resolve, reject});
        pump();
      }),
    close: async () => {
      await Promise.all(workers.map(worker => worker.terminate()));
    },
  };
};

const verifyLocal = (body: Uint8Array): ProofCheck => {
  const page = parseHeardBlock(body);
  return verifyBlockProof(body, page);
};

const idle = (): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, IDLE_MS));

const applyDelta = (notes: Map<string, NoteRecord>, delta: NoteDelta): void => {
  for (const name of delta.spent) notes.delete(name);
  for (const note of delta.created) notes.set(note.name, note);
};

/** Replay indexed note deltas through `through` so spends see parent state. */
const replayNotes = (
  store: BlockStore,
  through: bigint,
): Map<string, NoteRecord> => {
  const notes = new Map<string, NoteRecord>();
  if (through < 0n) return notes;
  for (let height = 0n; height <= through; height++) {
    const blockId = store.getCanonicalId(height);
    if (!blockId) break;
    const delta = store.getNoteDelta(blockId);
    if (delta) applyDelta(notes, delta);
  }
  return notes;
};

const collectTxs = (
  store: BlockStore,
  txIds: readonly string[],
): {txId: string; body: Uint8Array}[] | undefined => {
  const txs: {txId: string; body: Uint8Array}[] = [];
  for (const txId of txIds) {
    const body = store.getTx(txId);
    if (!body) return undefined;
    txs.push({txId, body});
  }
  return txs;
};

const needsIndex = (txCount: number, coinbaseRecipients: number): boolean =>
  txCount > 0 || coinbaseRecipients > 0;

/** Verify stored proofs behind the sync tip until aborted. */
export const verifyStoredProofs = async (
  store: BlockStore,
  signal?: AbortSignal,
): Promise<void> => {
  store.rewindVerified();
  let verified = store.getVerified()?.height ?? -1n;
  let cursor = verified;
  let notes = replayNotes(store, verified);
  const pool = openProofPool();
  let jobId = 1;
  let nextDispatch = verified + 1n;
  let generation = 0;
  const proofs = new Map<bigint, Promise<ProofCheck>>();

  const reset = (height: bigint): void => {
    verified = height;
    cursor = height;
    nextDispatch = height + 1n;
    notes = replayNotes(store, verified);
    proofs.clear();
    generation += 1;
  };

  while (!signal?.aborted) {
    store.rewindVerified();
    const marked = store.getVerified()?.height ?? -1n;
    if (marked < verified) reset(marked);

    const tip = store.getTip();
    if (!tip || cursor >= tip.height) {
      await idle();
      continue;
    }

    const window = BigInt(pool?.size ?? 1);
    while (nextDispatch <= tip.height && nextDispatch <= cursor + window) {
      const header = store.getBlockByHeight(nextDispatch);
      const body = header ? store.getBody(header.blockId) : undefined;
      if (!header || !body) break;
      const height = nextDispatch;
      const id = jobId++;
      proofs.set(
        height,
        (pool
          ? pool.verify(id, body)
          : Promise.resolve(verifyLocal(body))
        ).catch(() => verifyLocal(body)),
      );
      nextDispatch += 1n;
    }

    const height = cursor + 1n;
    const pendingProof = proofs.get(height);
    if (!pendingProof) {
      await idle();
      continue;
    }
    const header = store.getBlockByHeight(height);
    const body = header ? store.getBody(header.blockId) : undefined;
    if (!header || !body) {
      await idle();
      continue;
    }

    const started = generation;
    const result = await pendingProof;
    if (started !== generation) continue;
    proofs.delete(height);
    if (!result.ok && !result.pending) {
      log.warn(`verify #${height} proof: ${result.reason ?? 'rejected'}`);
    }

    const txs = collectTxs(store, header.txIds);
    if (!txs) {
      proofs.set(height, Promise.resolve(result));
      await idle();
      continue;
    }
    if (
      needsIndex(header.txIds.length, header.coinbaseRecipients) &&
      !store.hasNoteDelta(header.blockId)
    ) {
      proofs.set(height, Promise.resolve(result));
      await idle();
      continue;
    }

    let stateOk = false;
    try {
      const page = parseHeardBlock(body);
      const transition = verifyBlockTransition(store, page, txs, notes);
      stateOk = transition.ok;
      if (!transition.ok) {
        log.warn(`verify #${height} state: ${transition.reason ?? 'rejected'}`);
      }
    } catch (err) {
      log.warn(
        `verify #${height} state: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const delta = store.getNoteDelta(header.blockId);
    if (delta) applyDelta(notes, delta);

    cursor = height;
    if (result.pending) {
      log.debug(
        `proof #${height} pending: ${result.reason ?? 'not yet verified'}`,
      );
      continue;
    }
    if (result.ok && stateOk && height === verified + 1n) {
      verified = height;
      store.setVerified({blockId: header.blockId, height});
      log.debug(`proof #${height} verified`);
    }
  }

  await pool?.close();
};
