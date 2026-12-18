/**
 * Backfill — walk the chain downward from the tip, fetching ancestor blocks via
 * gen2 `BatchRequest`s of `BlockByHeight` and persisting them so the node
 * builds full history below where tip-following started.
 *
 * Each item's envelope carries a `[%heard-block page]` (the same shape as
 * gossip), parsed with {@link parseHeardBlock}. We follow parent links: each
 * fetched block must have the expected block-id and height, which both
 * authenticates the response and keeps us on the tip's canonical ancestry.
 * Stored ancestors are written with {@link BlockStore.putBlockRange} (the tip
 * never moves — these are lighter).
 */

import type {PeerId} from '@libp2p/interface';
import {indexChainState} from '../consensus/chain-state.js';
import {
  blockByHeightMessage,
  sendBatchItems,
  type Swarm,
} from '../network/index.js';
import {parseHeardBlock, type Page} from '../primitives/index.js';
import type {BlockStore} from '../storage/index.js';

/** Heights per batch. Eight ~150 KB blocks stay under the 4 MB decode budget. */
const WINDOW = 8;
/** Fewer concurrent batches so a peer can answer before the request times out. */
const MAX_IN_FLIGHT = 3;
const PEER_ATTEMPTS = 8;
const BATCH_TIMEOUT_MS = 20_000;

/** Fetch the block at `height` (returns its parsed page + raw body). */
export type BlockFetcher = (height: bigint) => Promise<BackfilledBlock>;

/** Fetch an ascending inclusive range `[start, start+len)`. */
export interface RangeFetcher {
  fetchRange(start: bigint, len: number): Promise<BackfilledBlock[]>;
}

export interface FetchedTx {
  readonly txId: string;
  readonly body: Uint8Array;
}

export interface BackfilledBlock {
  readonly page: Page;
  readonly body: Uint8Array;
  readonly txs?: readonly FetchedTx[];
}

export interface BackfillOptions {
  /** Lowest height to backfill down to (default 0 = genesis). */
  readonly toHeight?: bigint;
  /** Maximum blocks to fetch this run. */
  readonly maxBlocks?: number;
  /** Called for each stored ancestor. */
  readonly onBlock?: (page: Page) => void;
}

export interface BackfillResult {
  readonly requested: number;
  readonly stored: number;
  /** Highest height filled this run (null if none). */
  readonly fromHeight: bigint | null;
  /** Lowest height reached this run (null if none). */
  readonly toHeight: bigint | null;
  readonly stopped: string;
}

/**
 * Build a fetcher that requests blocks from random connected peers, retrying a
 * few peers on failure.
 */
const connectedPeers = (node: Swarm): PeerId[] => [
  ...new Map(
    node.getConnections().map(c => [c.remotePeer.toString(), c.remotePeer]),
  ).values(),
];

const heardBlock = (message: Uint8Array): BackfilledBlock => ({
  page: parseHeardBlock(message),
  body: message,
});

/**
 * One EquiX proof per window. Asks several peers, because some answer
 * `NotFound` or drop the stream for heights another peer serves.
 */
export const peerRangeFetcher = (
  node: Swarm,
  attempts = PEER_ATTEMPTS,
): RangeFetcher => ({
  fetchRange: async (start, len) => {
    const peers = connectedPeers(node);
    if (peers.length === 0) throw new Error('no connected peers');
    const pending = new Map<number, bigint>();
    for (let i = 0; i < len; i++) pending.set(i, start + BigInt(i));
    const found = new Map<bigint, BackfilledBlock>();
    let lastError: unknown;
    const order = [...peers].sort(() => Math.random() - 0.5);
    for (const peer of order.slice(0, Math.min(attempts, order.length))) {
      if (pending.size === 0) break;
      const items = [...pending.entries()].map(([itemId, height]) => ({
        itemId,
        message: blockByHeightMessage(height),
      }));
      try {
        const response = await sendBatchItems(
          node,
          peer,
          items,
          BATCH_TIMEOUT_MS,
        );
        if (response.kind !== 'BatchResult') {
          throw new Error(`expected BatchResult, got ${response.kind}`);
        }
        for (const item of response.results) {
          const height = pending.get(item.itemId);
          if (height === undefined || item.status !== 'Result') continue;
          const message = item.envelope?.message;
          if (!message || item.envelope?.kind !== 'HeardBlock') continue;
          const block = heardBlock(message);
          if (block.page.height !== height) continue;
          found.set(height, block);
          pending.delete(item.itemId);
        }
        if (pending.size > 0) {
          lastError = new Error(
            `not found: ${[...pending.values()].map(h => `#${h}`).join(', ')}`,
          );
        }
      } catch (err) {
        lastError = err;
      }
    }
    if (pending.size > 0) {
      throw lastError instanceof Error
        ? lastError
        : new Error('all peers failed');
    }
    const out: BackfilledBlock[] = [];
    for (let i = 0n; i < BigInt(len); i++) {
      const block = found.get(start + i);
      if (!block) throw new Error(`missing #${start + i}`);
      out.push(block);
    }
    return out;
  },
});

export const peerBlockFetcher = (
  node: Swarm,
  attempts = PEER_ATTEMPTS,
): BlockFetcher => {
  const range = peerRangeFetcher(node, attempts);
  return async (height: bigint): Promise<BackfilledBlock> => {
    const [block] = await range.fetchRange(height, 1);
    if (!block) throw new Error(`missing #${height}`);
    return block;
  };
};

const asRange = (fetch: BlockFetcher | RangeFetcher): RangeFetcher =>
  typeof fetch === 'function'
    ? {
        fetchRange: async (start, len) => {
          const out: BackfilledBlock[] = [];
          for (let i = 0n; i < BigInt(len); i++)
            out.push(await fetch(start + i));
          return out;
        },
      }
    : fetch;

export const backfill = async (
  store: BlockStore,
  fetch: BlockFetcher | RangeFetcher,
  options: BackfillOptions = {},
): Promise<BackfillResult> => {
  const empty = (stopped: string): BackfillResult => ({
    requested: 0,
    stored: 0,
    fromHeight: null,
    toHeight: null,
    stopped,
  });

  const tip = store.getTip();
  if (!tip) return empty('no tip to backfill from');
  let cur = store.getHeader(tip.blockId);
  if (!cur) return empty('tip header missing');

  // Descend to the lowest already-stored ancestor, then start below it.
  for (let parent = store.getHeader(cur.parent); parent; ) {
    cur = parent;
    parent = store.getHeader(cur.parent);
  }

  const floor = options.toHeight ?? 0n;
  const max = options.maxBlocks ?? Number.MAX_SAFE_INTEGER;
  const rangeFetch = asRange(fetch);
  let expectedId = cur.parent;
  const height = cur.height - 1n;

  let requested = 0;
  let stored = 0;
  let fromHeight: bigint | null = null;
  let toHeight: bigint | null = null;

  interface Window {
    readonly start: bigint;
    readonly len: number;
    readonly top: bigint;
  }
  const windows: Window[] = [];
  let budget = max;
  let cursor = height;
  while (cursor >= floor && budget > 0) {
    const span = Number(cursor - floor + 1n);
    const len = Math.min(WINDOW, budget, span);
    const start = cursor - BigInt(len) + 1n;
    windows.push({start, top: cursor, len});
    cursor = start - 1n;
    budget -= len;
  }

  const finish = (stopped: string): BackfillResult => {
    if (stored > 0) indexChainState(store, tip.height);
    return {requested, stored, fromHeight, toHeight, stopped};
  };

  /** Store one window. Returns a stop reason when the chain does not match. */
  const commit = (window: Window, blocks: BackfilledBlock[]): string | null => {
    const byHeight = new Map(blocks.map(block => [block.page.height, block]));
    const ordered: BackfilledBlock[] = [];
    for (let h = window.top; h >= window.start; h--) {
      const block = byHeight.get(h);
      if (!block) return `height mismatch at #${h} (missing)`;
      if (block.page.blockId !== expectedId) {
        return `fork at #${h}: got ${block.page.blockId}, expected ${expectedId}`;
      }
      ordered.push(block);
      expectedId = block.page.parent;
    }
    store.putBlockRange(
      ordered.map(block => ({page: block.page, body: block.body})),
    );
    for (const block of ordered) {
      if (!block.txs?.length) continue;
      store.indexTransactions(
        block.txs.map(tx => ({
          txId: tx.txId,
          blockId: block.page.blockId,
          height: block.page.height.toString(),
          timestamp: block.page.timestamp.toString(),
          version: 1,
          sizeBytes: tx.body.byteLength,
          totalInput: '0',
          totalOutput: '0',
          fee: '0',
          inputs: [],
          outputs: [],
        })),
      );
    }
    for (const block of ordered) {
      stored += 1;
      if (fromHeight === null) fromHeight = block.page.height;
      toHeight = block.page.height;
      options.onBlock?.(block.page);
    }
    return null;
  };

  for (let i = 0; i < windows.length; i += MAX_IN_FLIGHT) {
    const slice = windows.slice(i, i + MAX_IN_FLIGHT);
    const got = await Promise.allSettled(
      slice.map(window => rangeFetch.fetchRange(window.start, window.len)),
    );
    for (let j = 0; j < slice.length; j++) {
      const window = slice[j]!;
      const result = got[j]!;
      if (result.status === 'rejected') {
        const err: unknown = result.reason;
        return finish(
          `fetch failed at #${window.top}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      requested += result.value.length;
      const reason = commit(window, result.value);
      if (reason) return finish(reason);
    }
  }

  return finish(cursor < floor ? 'reached floor' : 'reached max blocks');
};
