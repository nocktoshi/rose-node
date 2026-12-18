/**
 * Stored blocks arrive as pages: the tx ids are on the page, the raw
 * transactions are not. Ask peers for each missing raw tx and fold the
 * outputs into the note set. Safe to run repeatedly.
 */

import type {PeerId} from '@libp2p/interface';
import {indexPageTransactions} from '../consensus/tx/decode.js';
import {
  rawTxByIdMessage,
  sendBatchItems,
  type Swarm,
} from '../network/index.js';
import {parseHeardBlock} from '../primitives/page.js';
import type {BlockStore, Header} from '../storage/provider.js';

const TX_BATCH = 8;
const TX_TIMEOUT_MS = 12_000;
const PEER_ATTEMPTS = 6;

const peersOf = (node: Swarm): PeerId[] => [
  ...new Map(
    node.getConnections().map(c => [c.remotePeer.toString(), c.remotePeer]),
  ).values(),
];

const needsBody = (store: BlockStore, txId: string): boolean =>
  store.getTx(txId) === undefined;

const readyToIndex = (store: BlockStore, header: Header): boolean =>
  header.txIds.length > 0 &&
  header.txIds.every(txId => store.getTx(txId) !== undefined) &&
  header.txIds.some(txId => store.getTxRecord(txId) === undefined);

const fetchTxs = async (
  node: Swarm,
  store: BlockStore,
  txIds: readonly string[],
): Promise<number> => {
  const pending = new Map<number, string>();
  txIds.forEach((txId, itemId) => pending.set(itemId, txId));
  let stored = 0;
  const peers = [...peersOf(node)].sort(() => Math.random() - 0.5);
  for (const peer of peers.slice(0, Math.min(PEER_ATTEMPTS, peers.length))) {
    if (pending.size === 0) break;
    const items = [...pending.entries()].map(([itemId, txId]) => ({
      itemId,
      message: rawTxByIdMessage(txId),
    }));
    try {
      const response = await sendBatchItems(node, peer, items, TX_TIMEOUT_MS);
      if (response.kind !== 'BatchResult') continue;
      for (const item of response.results) {
        const txId = pending.get(item.itemId);
        if (!txId || item.status !== 'Result') continue;
        const message = item.envelope?.message;
        if (!message || item.envelope?.kind !== 'HeardTx') continue;
        store.putTx(txId, message);
        pending.delete(item.itemId);
        stored += 1;
      }
    } catch {
      // The next peer may have the transaction.
    }
  }
  return stored;
};

export interface TxSyncResult {
  readonly fetched: number;
  readonly indexed: number;
}

/** Fetch raw transactions missing from stored blocks and index their notes. */
export const syncTransactionNotes = async (
  node: Swarm,
  store: BlockStore,
): Promise<TxSyncResult> => {
  const tip = store.getTip();
  if (!tip) return {fetched: 0, indexed: 0};
  const blocks = store.getCanonicalDescending(tip.height, 1_000_000);
  const missing: string[] = [];
  for (const {blockId} of blocks) {
    const header = store.getHeader(blockId);
    if (!header) continue;
    for (const txId of header.txIds) {
      if (needsBody(store, txId)) missing.push(txId);
    }
  }

  let fetched = 0;
  if (missing.length > 0 && peersOf(node).length > 0) {
    for (let i = 0; i < missing.length; i += TX_BATCH) {
      fetched += await fetchTxs(node, store, missing.slice(i, i + TX_BATCH));
    }
  }

  let indexed = 0;
  for (const {blockId} of blocks) {
    const header = store.getHeader(blockId);
    const body = store.getBody(blockId);
    if (!header || !body || !readyToIndex(store, header)) continue;
    try {
      indexPageTransactions(store, parseHeardBlock(body));
      indexed += 1;
    } catch {
      // A body that is not a heard-block page cannot contribute notes.
    }
  }
  return {fetched, indexed};
};
