/**
 * Backfill — walk the chain downward from the tip, fetching ancestor blocks via
 * PoW'd `BlockByHeight` requests and persisting them so the node builds full
 * history below where tip-following started.
 *
 * The reply to a block request is `[%heard-block page]` (the same shape as
 * gossip), so the fetched bytes parse with {@link parseHeardBlock}. We follow
 * parent links: each fetched block must have the expected block-id and height,
 * which both authenticates the response and keeps us on the tip's canonical
 * ancestry. Stored ancestors are written with {@link BlockStore.putBlock} +
 * {@link BlockStore.setCanonical} (the tip never moves — these are lighter).
 */

import type {PeerId} from '@libp2p/interface';
import {
  blockByHeightMessage,
  sendBlockRequest,
  type Swarm,
} from '../network/index.js';
import {parseHeardBlock, type Page} from '../primitives/index.js';
import type {BlockStore} from '../storage/index.js';

export interface BackfilledBlock {
  readonly page: Page;
  /** Raw `[%heard-block page]` bytes to persist as the block body. */
  readonly body: Uint8Array;
}

/** Fetch the block at `height` (returns its parsed page + raw body). */
export type BlockFetcher = (height: bigint) => Promise<BackfilledBlock>;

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
export const peerBlockFetcher = (node: Swarm, attempts = 3): BlockFetcher => {
  return async (height: bigint): Promise<BackfilledBlock> => {
    const peers: PeerId[] = [
      ...new Map(
        node.getConnections().map(c => [c.remotePeer.toString(), c.remotePeer]),
      ).values(),
    ];
    if (peers.length === 0) throw new Error('no connected peers');
    let lastError: unknown;
    for (let i = 0; i < Math.min(attempts, peers.length); i++) {
      const peer = peers[Math.floor(Math.random() * peers.length)]!;
      try {
        const body = await sendBlockRequest(
          node,
          peer,
          blockByHeightMessage(height),
        );
        return {page: parseHeardBlock(body), body};
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error('all peers failed');
  };
};

export const backfill = async (
  store: BlockStore,
  fetch: BlockFetcher,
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
  let expectedId = cur.parent;
  let height = cur.height - 1n;

  let requested = 0;
  let stored = 0;
  let fromHeight: bigint | null = null;
  let toHeight: bigint | null = null;

  while (height >= floor && stored < max) {
    let block: BackfilledBlock;
    try {
      block = await fetch(height);
      requested += 1;
    } catch (err) {
      return {
        requested,
        stored,
        fromHeight,
        toHeight,
        stopped: `fetch failed at #${height}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const {page, body} = block;
    if (page.height !== height) {
      return {
        requested,
        stored,
        fromHeight,
        toHeight,
        stopped: `height mismatch at #${height} (got #${page.height})`,
      };
    }
    if (page.blockId !== expectedId) {
      return {
        requested,
        stored,
        fromHeight,
        toHeight,
        stopped: `fork at #${height}: got ${page.blockId}, expected ${expectedId}`,
      };
    }

    store.putBlock(page, body);
    store.setCanonical(height, page.blockId);
    stored += 1;
    if (fromHeight === null) fromHeight = height;
    toHeight = height;
    options.onBlock?.(page);

    expectedId = page.parent;
    height -= 1n;
  }

  return {
    requested,
    stored,
    fromHeight,
    toHeight,
    stopped: height < floor ? 'reached floor' : 'reached max blocks',
  };
};
