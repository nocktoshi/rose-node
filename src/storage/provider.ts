/**
 * Block store / Provider (Reth "Provider" over MDBX + static files).
 *
 * Immutable block bodies live in append-only {@link StaticFiles}; an embedded
 * LMDB key-value store holds the consensus index:
 *
 *  - `headers`:   block-id → {@link StoredHeader}
 *  - `locator`:   block-id → {@link BodyLocator} (into the static files)
 *  - `canonical`: height → block-id (the heaviest chain)
 *  - `meta`:      'tip' → {@link StoredTip}
 *
 * A block is persisted body-first (fsync'd static file) then index-second (one
 * atomic LMDB transaction), so a crash never leaves an index entry pointing at
 * an absent body. Fork choice follows greatest `accumulated-work`; on a heavier
 * tip the canonical height→id map is rewritten back to the common ancestor.
 */

import {open, type Database, type RootDatabase} from 'lmdb';
import {join} from 'node:path';
import {stripPageProof, type Page} from '../primitives/page.js';
import {StaticFiles, type BodyLocator} from './static-files.js';

/** Default mempool cap (~600B/tx → ~30 MB at the default). */
const DEFAULT_MAX_MEMPOOL_TXS = 50_000;

export interface BlockStoreOptions {
  /**
   * Persist the full block body including the STARK proof-of-work proof
   * (~116 KB/block). When false (default) the proof is stripped before storage
   * (~1–2 KB/block) — the block-id is unchanged, but the body can no longer be
   * used for self-validation or re-serving. Keep proofs for a validating node.
   */
  readonly storeProofs?: boolean;
  /** Maximum transactions retained in the mempool (FIFO eviction). 0 = unbounded. */
  readonly maxMempoolTxs?: number;
}

/** Indexed block header (consensus-relevant fields). */
export interface Header {
  readonly version: number;
  readonly blockId: string;
  readonly parent: string;
  readonly height: bigint;
  readonly timestamp: bigint;
  readonly epochCounter: bigint;
  readonly target: bigint;
  readonly accumulatedWork: bigint;
  readonly hasPow: boolean;
  readonly txCount: number;
  readonly txIds: readonly string[];
  readonly coinbaseRecipients: number;
}

export interface Tip {
  readonly blockId: string;
  readonly height: bigint;
  readonly accumulatedWork: bigint;
}

export interface AcceptResult {
  /** True if this block was not already stored. */
  readonly stored: boolean;
  /** True if this block became the new canonical tip. */
  readonly newTip: boolean;
  /** True if becoming tip required a reorg (new tip's parent != old tip). */
  readonly reorg: boolean;
}

// On-disk shapes: bigints are stored as decimal strings for portability.
interface StoredHeader {
  version: number;
  blockId: string;
  parent: string;
  height: string;
  timestamp: string;
  epochCounter: string;
  target: string;
  accumulatedWork: string;
  hasPow: boolean;
  txCount: number;
  txIds: string[];
  coinbaseRecipients: number;
}
interface StoredTip {
  blockId: string;
  height: string;
  accumulatedWork: string;
}

const headerFromPage = (page: Page): Header => ({
  version: page.version,
  blockId: page.blockId,
  parent: page.parent,
  height: page.height,
  timestamp: page.timestamp,
  epochCounter: page.epochCounter,
  target: page.target,
  accumulatedWork: page.accumulatedWork,
  hasPow: page.hasPow,
  txCount: page.txIds.length,
  txIds: page.txIds,
  coinbaseRecipients: page.coinbaseRecipients,
});

const encodeHeader = (h: Header): StoredHeader => ({
  version: h.version,
  blockId: h.blockId,
  parent: h.parent,
  height: h.height.toString(),
  timestamp: h.timestamp.toString(),
  epochCounter: h.epochCounter.toString(),
  target: h.target.toString(),
  accumulatedWork: h.accumulatedWork.toString(),
  hasPow: h.hasPow,
  txCount: h.txCount,
  txIds: [...h.txIds],
  coinbaseRecipients: h.coinbaseRecipients,
});

const decodeHeader = (s: StoredHeader): Header => ({
  version: s.version,
  blockId: s.blockId,
  parent: s.parent,
  height: BigInt(s.height),
  timestamp: BigInt(s.timestamp),
  epochCounter: BigInt(s.epochCounter),
  target: BigInt(s.target),
  accumulatedWork: BigInt(s.accumulatedWork),
  hasPow: s.hasPow,
  txCount: s.txCount,
  txIds: s.txIds ?? [],
  coinbaseRecipients: s.coinbaseRecipients,
});

export class BlockStore {
  /** Next mempool insertion sequence (for FIFO eviction). */
  private nextTxSeq = 0;

  private constructor(
    private readonly env: RootDatabase,
    private readonly headers: Database<StoredHeader, string>,
    private readonly locators: Database<BodyLocator, string>,
    private readonly canonical: Database<string, number>,
    private readonly meta: Database<StoredTip, string>,
    private readonly txs: Database<Uint8Array, string>,
    private readonly txOrder: Database<string, number>,
    private readonly bodies: StaticFiles,
    private readonly storeProofs: boolean,
    private readonly maxMempoolTxs: number,
  ) {}

  static open(dir: string, options: BlockStoreOptions = {}): BlockStore {
    const env = open({path: join(dir, 'index'), compression: false});
    const headers = env.openDB<StoredHeader, string>({name: 'headers'});
    const locators = env.openDB<BodyLocator, string>({name: 'locator'});
    const canonical = env.openDB<string, number>({name: 'canonical'});
    const meta = env.openDB<StoredTip, string>({name: 'meta'});
    // Mempool: tx-id → raw gossip frame, plus an insertion-ordered index for
    // FIFO eviction. Small values, kept inline in LMDB.
    const txs = env.openDB<Uint8Array, string>({
      name: 'txs',
      encoding: 'binary',
    });
    const txOrder = env.openDB<string, number>({name: 'tx_order'});
    const bodies = new StaticFiles(join(dir, 'static'));
    bodies.open();

    const store = new BlockStore(
      env,
      headers,
      locators,
      canonical,
      meta,
      txs,
      txOrder,
      bodies,
      options.storeProofs ?? false,
      options.maxMempoolTxs ?? DEFAULT_MAX_MEMPOOL_TXS,
    );
    const highest = [...txOrder.getKeys({reverse: true, limit: 1})][0];
    store.nextTxSeq = (highest ?? -1) + 1;
    return store;
  }

  has(blockId: string): boolean {
    return this.headers.get(blockId) !== undefined;
  }

  getHeader(blockId: string): Header | undefined {
    const stored = this.headers.get(blockId);
    return stored ? decodeHeader(stored) : undefined;
  }

  /** Raw jammed page body, or undefined if unknown. */
  getBody(blockId: string): Uint8Array | undefined {
    const locator = this.locators.get(blockId);
    return locator ? this.bodies.read(locator) : undefined;
  }

  getCanonicalId(height: bigint): string | undefined {
    return this.canonical.get(Number(height));
  }

  getBlockByHeight(height: bigint): Header | undefined {
    const id = this.getCanonicalId(height);
    return id ? this.getHeader(id) : undefined;
  }

  /**
   * Up to `limit` canonical `{height, blockId}` entries with height ≤
   * `fromHeight`, in descending order (gaps skipped). Backs paginated
   * tip-down block listing.
   */
  getCanonicalDescending(
    fromHeight: bigint,
    limit: number,
  ): {height: bigint; blockId: string}[] {
    const out: {height: bigint; blockId: string}[] = [];
    const from = Number(fromHeight);
    for (const {key, value} of this.canonical.getRange({
      start: from,
      reverse: true,
    })) {
      if (key > from) continue;
      out.push({height: BigInt(key), blockId: value});
      if (out.length >= limit) break;
    }
    return out;
  }

  getTip(): Tip | undefined {
    const stored = this.meta.get('tip');
    if (!stored) return undefined;
    return {
      blockId: stored.blockId,
      height: BigInt(stored.height),
      accumulatedWork: BigInt(stored.accumulatedWork),
    };
  }

  // --- mempool (heard transactions) ---

  /** Index a heard transaction (tx-id → raw gossip frame). Returns true if new. */
  putTx(txId: string, body: Uint8Array): boolean {
    if (this.txs.get(txId) !== undefined) return false;
    const seq = this.nextTxSeq++;
    this.env.transactionSync(() => {
      void this.txs.put(txId, body);
      void this.txOrder.put(seq, txId);
    });
    this.evictTxs();
    return true;
  }

  /** Drop oldest transactions until the mempool is within its cap. */
  private evictTxs(): void {
    if (this.maxMempoolTxs <= 0) return; // unbounded
    while (this.txs.getCount() > this.maxMempoolTxs) {
      const oldestSeq = [...this.txOrder.getKeys({limit: 1})][0];
      if (oldestSeq === undefined) break;
      const txId = this.txOrder.get(oldestSeq);
      this.env.transactionSync(() => {
        if (txId !== undefined) void this.txs.remove(txId);
        void this.txOrder.remove(oldestSeq);
      });
    }
  }

  hasTx(txId: string): boolean {
    return this.txs.get(txId) !== undefined;
  }

  getTx(txId: string): Uint8Array | undefined {
    const value = this.txs.get(txId);
    // lmdb binary values are volatile (reused) — copy out into a stable array.
    return value === undefined ? undefined : Uint8Array.from(value);
  }

  txCount(): number {
    return this.txs.getCount();
  }

  /**
   * Persist a block's body + header + locator (no tip / canonical change).
   * Idempotent on the block-id; returns true if it was newly stored. Used by
   * backfill to store ancestors below the tip.
   */
  putBlock(page: Page, body: Uint8Array): boolean {
    if (!this.has(page.blockId)) {
      // Optionally prune the ~116KB STARK proof from the stored body.
      const toStore = this.storeProofs ? body : stripPageProof(body);
      // Body-first: durable in static files before the index references it.
      const locator = this.bodies.append(toStore);
      const header = encodeHeader(headerFromPage(page));
      this.env.transactionSync(() => {
        void this.headers.put(page.blockId, header);
        void this.locators.put(page.blockId, locator);
      });
      return true;
    }
    return false;
  }

  /** Map a height to a block-id on the canonical chain. */
  setCanonical(height: bigint, blockId: string): void {
    this.env.transactionSync(() => {
      void this.canonical.put(Number(height), blockId);
    });
  }

  /**
   * Persist `page` (body + header + locator) and update the canonical chain if
   * it is the new heaviest tip. Idempotent on the block-id.
   */
  acceptBlock(page: Page, body: Uint8Array): AcceptResult {
    const header = headerFromPage(page);
    const isNew = this.putBlock(page, body);

    const tip = this.getTip();
    if (tip && page.accumulatedWork <= tip.accumulatedWork) {
      return {stored: isNew, newTip: false, reorg: false};
    }

    const reorg = tip !== undefined && page.parent !== tip.blockId;
    this.env.transactionSync(() => {
      void this.meta.put('tip', {
        blockId: page.blockId,
        height: page.height.toString(),
        accumulatedWork: page.accumulatedWork.toString(),
      });
      this.rewriteCanonical(header);
    });
    return {stored: isNew, newTip: true, reorg};
  }

  /** Walk parent links from `head`, setting canonical height→id to the common ancestor. */
  private rewriteCanonical(head: Header): void {
    let cur: Header | undefined = head;
    while (cur) {
      const h = Number(cur.height);
      if (this.canonical.get(h) === cur.blockId) break; // already aligned
      void this.canonical.put(h, cur.blockId);
      const parent: Header | undefined = this.getHeader(cur.parent);
      if (!parent) break; // tip-following: parent not (yet) stored
      cur = parent;
    }
  }

  async close(): Promise<void> {
    this.bodies.close();
    await this.env.close();
  }
}
