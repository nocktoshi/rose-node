/**
 * Background proof verification. Sync stores blocks first; this loop checks
 * proofs and state transitions afterward. Failures are warnings: the local
 * verifier may still be wrong, so a failed check does not revert the chain.
 * The last consecutively successful height is persisted in LMDB.
 */

import {Worker} from 'node:worker_threads';
import type {ProofCheck} from '../consensus/incoming.js';
import {verifyBlockProof} from '../consensus/incoming.js';
import {verifyBlockTransition} from '../consensus/tx/transition.js';
import {parseHeardBlock} from '../primitives/page.js';
import type {BlockStore} from '../storage/index.js';
import type {NoteDelta, NoteRecord} from '../storage/provider.js';
import {log} from '../log.js';

const IDLE_MS = 250;

const workerUrl = (): URL =>
  new URL(
    import.meta.url.endsWith('.ts')
      ? './proof-verify-worker.ts'
      : './proof-verify-worker.js',
    import.meta.url,
  );

const verifyOnWorker = (
  worker: Worker,
  id: number,
  body: Uint8Array,
): Promise<ProofCheck> =>
  new Promise((resolve, reject) => {
    const onMessage = (reply: {id: number; result: ProofCheck}): void => {
      if (reply.id !== id) return;
      worker.off('message', onMessage);
      worker.off('error', onError);
      resolve(reply.result);
    };
    const onError = (err: Error): void => {
      worker.off('message', onMessage);
      worker.off('error', onError);
      reject(err);
    };
    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.postMessage({id, body});
  });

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
  let worker: Worker | undefined;
  let jobId = 1;
  try {
    worker = new Worker(workerUrl());
    worker.unref();
  } catch {
    worker = undefined;
  }

  while (!signal?.aborted) {
    store.rewindVerified();
    const marked = store.getVerified()?.height ?? -1n;
    if (marked < verified) {
      verified = marked;
      cursor = marked;
      notes = replayNotes(store, verified);
    }
    const tip = store.getTip();
    if (!tip || cursor >= tip.height) {
      await idle();
      continue;
    }
    const height = cursor + 1n;
    const header = store.getBlockByHeight(height);
    const body = header ? store.getBody(header.blockId) : undefined;
    if (!header || !body) {
      await idle();
      continue;
    }
    let result: ProofCheck;
    try {
      result = worker
        ? await verifyOnWorker(worker, jobId++, body)
        : verifyLocal(body);
    } catch {
      result = verifyLocal(body);
    }
    if (!result.ok && !result.pending) {
      log.warn(`verify #${height} proof: ${result.reason ?? 'rejected'}`);
    }

    const txs = collectTxs(store, header.txIds);
    if (!txs) {
      await idle();
      continue;
    }
    if (
      needsIndex(header.txIds.length, header.coinbaseRecipients) &&
      !store.hasNoteDelta(header.blockId)
    ) {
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

  await worker?.terminate();
};
