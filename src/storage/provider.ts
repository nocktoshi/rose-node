/**
 * Block store / Provider (Reth-style provider over LMDB + static files).
 *
 * Immutable block bodies live in append-only {@link StaticFiles}; an embedded
 * LMDB key-value store holds the consensus index:
 *
 *  - `headers`:   block-id → {@link StoredHeader}
 *  - `locator`:   block-id → {@link BodyLocator} (into the static files)
 *  - `canonical`: height → block-id (the heaviest chain)
 *  - `meta`:      'tip' → {@link StoredTip}; 'verified' → last deep-verified block
 *  - `peer_stats`: peer-id → {@link StoredPeerTraffic} (best-effort counters)
 *
 * A block is persisted body-first (fsync'd static file) then index-second (one
 * atomic LMDB transaction), so a crash never leaves an index entry pointing at
 * an absent body. Fork choice follows greatest `accumulated-work`; on a heavier
 * tip the canonical height→id map is rewritten back to the common ancestor.
 */

import {open, type Database, type RootDatabase} from 'lmdb';
import {join} from 'node:path';
import type {NoteData} from '@nockchain/rose-ts';
import type {TxRecord} from '../consensus/tx/record.js';
import {type Page, type PuzzleKind} from '../primitives/page.js';
import {StaticFiles, type BodyLocator} from './static-files.js';

/** Default mempool cap (~600B/tx → ~30 MB at the default). */
const DEFAULT_MAX_MEMPOOL_TXS = 50_000;

/** Persisted GetPeerStats counters. Operational data, not consensus. */
export interface StoredPeerTraffic {
  generation: number;
  requests: number;
  bytesSent: number;
  bytesReceived: number;
  rttSumMs: number;
  rttCount: number;
  batchSum: number;
  batchCount: number;
  failures: number;
  timeouts: number;
  blocks: number;
  propagationSumMs: number;
  propagationCount: number;
}

export interface StoredPeerStat {
  readonly id: string;
  readonly stats: StoredPeerTraffic;
}

/**
 * LMDB ordered-binary keys. A string containing `\0` is stored and read back
 * as a two-element array, so the lock index uses that pair directly.
 */
type LockIndexKey = [lock: string, name: string];

export interface BlockStoreOptions {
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
  /** Absent on databases written before puzzle classification. */
  readonly puzzle?: PuzzleKind | 'unknown';
  readonly proofVersion?: number | null;
  /** Median-of-11 timestamp, decimal. Absent until this block was indexed with ancestors. */
  readonly median?: string;
  readonly zkCount?: number;
  readonly aiCount?: number;
  readonly zkHead?: string | null;
  readonly aiHead?: string | null;
  readonly zkAnchorMedian?: string | null;
  readonly aiAnchorMedian?: string | null;
}

export interface Tip {
  readonly blockId: string;
  readonly height: bigint;
  readonly accumulatedWork: bigint;
}

/** Last canonical block whose proof and state transition both checked out. */
export interface VerifiedTip {
  readonly blockId: string;
  readonly height: bigint;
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
  puzzle?: PuzzleKind | 'unknown';
  proofVersion?: number | null;
  median?: string;
  zkCount?: number;
  aiCount?: number;
  zkHead?: string | null;
  aiHead?: string | null;
  zkAnchorMedian?: string | null;
  aiAnchorMedian?: string | null;
}
export interface NoteRecord {
  readonly name: string;
  readonly assets: string;
  readonly origin: string;
  readonly lockFirst: string;
  /**
   * `hash(note)`. After Logos, every v1 `%1` seed must echo this value.
   * Pre-activation pages keep the earlier spend rules.
   */
  readonly parentHash: string;
  readonly noteData?: NoteData;
  readonly coinbase: boolean;
  readonly sourceTx: string;
  /** 0 for a v0 note, 1 for a v1 note. Defaults to 1 on older records. */
  readonly version?: 0 | 1;
  readonly v0?: {
    readonly lockNoun: unknown;
    readonly sourceHash: string;
    readonly timelockNoun: unknown;
  };
}

export interface NoteDelta {
  readonly spent: readonly string[];
  readonly created: readonly NoteRecord[];
}

interface StoredTip {
  blockId: string;
  height: string;
  accumulatedWork: string;
}

interface StoredVerified {
  blockId: string;
  height: string;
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
  puzzle: page.puzzle,
  proofVersion: page.proofVersion,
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
  puzzle: h.puzzle,
  proofVersion: h.proofVersion,
  median: h.median,
  zkCount: h.zkCount,
  aiCount: h.aiCount,
  zkHead: h.zkHead,
  aiHead: h.aiHead,
  zkAnchorMedian: h.zkAnchorMedian,
  aiAnchorMedian: h.aiAnchorMedian,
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
  puzzle: s.puzzle ?? 'unknown',
  proofVersion: s.proofVersion,
  median: s.median,
  zkCount: s.zkCount,
  aiCount: s.aiCount,
  zkHead: s.zkHead,
  aiHead: s.aiHead,
  zkAnchorMedian: s.zkAnchorMedian,
  aiAnchorMedian: s.aiAnchorMedian,
});

export class BlockStore {
  /** Next mempool insertion sequence (for FIFO eviction). */
  private nextTxSeq = 0;
  /** Reverse index so confirming a tx does not scan the whole mempool order. */
  private readonly txSeqById = new Map<string, number>();
  /** Bumped on index writes so sync planning can reuse a cached walk. */
  private rev = 0;

  private constructor(
    private readonly env: RootDatabase,
    private readonly headers: Database<StoredHeader, string>,
    private readonly locators: Database<BodyLocator, string>,
    private readonly canonical: Database<string, number>,
    private readonly meta: Database<StoredTip | StoredVerified, string>,
    private readonly txs: Database<Uint8Array, string>,
    private readonly txOrder: Database<string, number>,
    private readonly notes: Database<NoteRecord, string>,
    private readonly notesByLock: Database<string, LockIndexKey>,
    private readonly noteDeltas: Database<NoteDelta, string>,
    private readonly txRecords: Database<TxRecord, string>,
    private readonly txBlocks: Database<string, string>,
    private readonly peerStats: Database<StoredPeerTraffic, string>,
    private readonly bodies: StaticFiles,
    private readonly maxMempoolTxs: number,
  ) {}

  static open(dir: string, options: BlockStoreOptions = {}): BlockStore {
    const env = open({path: join(dir, 'index'), compression: false});
    const headers = env.openDB<StoredHeader, string>({name: 'headers'});
    const locators = env.openDB<BodyLocator, string>({name: 'locator'});
    const canonical = env.openDB<string, number>({name: 'canonical'});
    const meta = env.openDB<StoredTip | StoredVerified, string>({name: 'meta'});
    // Mempool: tx-id → raw gossip frame, plus an insertion-ordered index for
    // FIFO eviction. Small values, kept inline in LMDB.
    const txs = env.openDB<Uint8Array, string>({
      name: 'txs',
      encoding: 'binary',
    });
    const txOrder = env.openDB<string, number>({name: 'tx_order'});
    const notes = env.openDB<NoteRecord, string>({name: 'notes'});
    const notesByLock = env.openDB<string, LockIndexKey>({
      name: 'notes_by_lock',
    });
    const noteDeltas = env.openDB<NoteDelta, string>({name: 'note_deltas'});
    const txRecords = env.openDB<TxRecord, string>({name: 'tx_records'});
    const txBlocks = env.openDB<string, string>({name: 'tx_blocks'});
    const peerStats = env.openDB<StoredPeerTraffic, string>({
      name: 'peer_stats',
    });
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
      notes,
      notesByLock,
      noteDeltas,
      txRecords,
      txBlocks,
      peerStats,
      bodies,
      options.maxMempoolTxs ?? DEFAULT_MAX_MEMPOOL_TXS,
    );
    const highest = [...txOrder.getKeys({reverse: true, limit: 1})][0];
    store.nextTxSeq = (highest ?? -1) + 1;
    for (const seq of txOrder.getKeys()) {
      const txId = txOrder.get(seq);
      if (txId !== undefined) store.txSeqById.set(txId, seq);
    }
    return store;
  }

  /** Monotonic write counter for cached sync plans. */
  get revision(): number {
    return this.rev;
  }

  private bump(): void {
    this.rev += 1;
  }

  has(blockId: string): boolean {
    return this.headers.get(blockId) !== undefined;
  }

  getHeader(blockId: string): Header | undefined {
    const stored = this.headers.get(blockId);
    return stored ? decodeHeader(stored) : undefined;
  }

  /** Replace a header already in the index (chain-state backfill). */
  putHeader(header: Header): void {
    void this.headers.put(header.blockId, encodeHeader(header));
    this.bump();
  }

  /** Raw jammed page body, or undefined if unknown. */
  getBody(blockId: string): Uint8Array | undefined {
    const locator = this.locators.get(blockId);
    return locator ? this.bodies.read(locator) : undefined;
  }

  hasBody(blockId: string): boolean {
    return this.locators.get(blockId) !== undefined;
  }

  hasNoteDelta(blockId: string): boolean {
    return this.noteDeltas.get(blockId) !== undefined;
  }

  /** Note delta recorded for `blockId`, copied out of LMDB. */
  getNoteDelta(blockId: string): NoteDelta | undefined {
    const delta = this.noteDeltas.get(blockId);
    if (!delta) return undefined;
    return {
      spent: [...delta.spent],
      created: delta.created.map(note => ({...note})),
    };
  }

  getCanonicalId(height: bigint): string | undefined {
    return this.canonical.get(Number(height));
  }

  /** Canonical height → id entries in ascending height order. */
  *canonicalEntries(): Generator<{height: bigint; blockId: string}> {
    for (const {key, value} of this.canonical.getRange()) {
      yield {height: BigInt(key), blockId: value};
    }
  }

  /** Lowest canonical height present in the index, if any. */
  getLowestCanonicalHeight(): bigint | undefined {
    const first = [...this.canonical.getKeys({limit: 1})][0];
    return first === undefined ? undefined : BigInt(first);
  }

  /** Highest canonical height present in the index, if any. */
  getHighestCanonicalHeight(): bigint | undefined {
    const last = [...this.canonical.getKeys({reverse: true, limit: 1})][0];
    return last === undefined ? undefined : BigInt(last);
  }

  /** Heaviest gossip tip heard this process, used as the sync target. */
  private heardTip: bigint | null = null;

  noteHeardTip(height: bigint): void {
    if (this.heardTip !== null && height <= this.heardTip) return;
    this.heardTip = height;
    this.bump();
  }

  getHeardTip(): bigint | null {
    return this.heardTip;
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
    if (!stored || !('accumulatedWork' in stored)) return undefined;
    return {
      blockId: stored.blockId,
      height: BigInt(stored.height),
      accumulatedWork: BigInt(stored.accumulatedWork),
    };
  }

  /** Last consecutively deep-verified canonical block, if any. */
  getVerified(): VerifiedTip | undefined {
    const stored = this.meta.get('verified');
    if (!stored || 'accumulatedWork' in stored) return undefined;
    return {blockId: stored.blockId, height: BigInt(stored.height)};
  }

  /** Persist the deep-verification watermark. */
  setVerified(tip: VerifiedTip): void {
    this.env.transactionSync(() => {
      void this.meta.put('verified', {
        blockId: tip.blockId,
        height: tip.height.toString(),
      });
    });
    this.bump();
  }

  /**
   * Keep the verified watermark on the canonical chain. If the marked block
   * left the chain, walk its parents back to the highest ancestor that remains.
   */
  rewindVerified(): void {
    const stored = this.getVerified();
    if (!stored) return;
    if (this.getCanonicalId(stored.height) === stored.blockId) return;
    let header = this.getHeader(stored.blockId);
    while (header) {
      if (this.getCanonicalId(header.height) === header.blockId) {
        this.setVerified({blockId: header.blockId, height: header.height});
        return;
      }
      header = this.getHeader(header.parent);
    }
    this.env.transactionSync(() => {
      void this.meta.remove('verified');
    });
    this.bump();
  }

  // --- mempool (heard transactions) ---

  /** Replace the stored gossip frame for a transaction already in the mempool. */
  replaceTx(txId: string, body: Uint8Array): void {
    if (this.txs.get(txId) === undefined) {
      this.putTx(txId, body);
      return;
    }
    this.env.transactionSync(() => {
      void this.txs.put(txId, body);
    });
    this.bump();
  }

  /** Index a heard transaction (tx-id → raw gossip frame). Returns true if new. */
  putTx(txId: string, body: Uint8Array): boolean {
    if (this.txs.get(txId) !== undefined) return false;
    const seq = this.nextTxSeq++;
    this.env.transactionSync(() => {
      void this.txs.put(txId, body);
      void this.txOrder.put(seq, txId);
    });
    this.txSeqById.set(txId, seq);
    this.evictTxs();
    this.bump();
    return true;
  }

  /**
   * Store confirmed block transactions in one LMDB write. These bodies stay
   * out of the mempool FIFO so the cap cannot delete them.
   */
  putTxs(txs: readonly {txId: string; body: Uint8Array}[]): number {
    let stored = 0;
    this.env.transactionSync(() => {
      for (const tx of txs) {
        if (this.txs.get(tx.txId) === undefined) {
          void this.txs.put(tx.txId, Uint8Array.from(tx.body));
          stored += 1;
        }
      }
    });
    for (const tx of txs) this.protectTx(tx.txId);
    if (stored > 0) this.bump();
    return stored;
  }

  /** Keep a confirmed transaction even when the mempool is over its cap. */
  protectTx(txId: string): void {
    const seq = this.txSeqById.get(txId);
    if (seq === undefined) return;
    this.env.transactionSync(() => {
      void this.txOrder.remove(seq);
    });
    this.txSeqById.delete(txId);
  }

  /** Drop oldest unconfirmed transactions until the mempool is within its cap. */
  private evictTxs(): void {
    if (this.maxMempoolTxs <= 0) return; // unbounded
    while (this.txOrder.getCount() > this.maxMempoolTxs) {
      const oldestSeq = [...this.txOrder.getKeys({limit: 1})][0];
      if (oldestSeq === undefined) break;
      const txId = this.txOrder.get(oldestSeq);
      if (txId !== undefined && this.txBlocks.get(txId) !== undefined) {
        void this.txOrder.remove(oldestSeq);
        this.txSeqById.delete(txId);
        continue;
      }
      this.env.transactionSync(() => {
        if (txId !== undefined) void this.txs.remove(txId);
        void this.txOrder.remove(oldestSeq);
      });
      if (txId !== undefined) this.txSeqById.delete(txId);
      this.bump();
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
      // Body-first: durable in static files before the index references it.
      const locator = this.bodies.append(body);
      const header = encodeHeader(headerFromPage(page));
      this.env.transactionSync(() => {
        void this.headers.put(page.blockId, header);
        void this.locators.put(page.blockId, locator);
      });
      this.bump();
      return true;
    }
    return false;
  }

  /**
   * Store a contiguous window of ancestors. One fsync, then one LMDB
   * transaction. Returns how many blocks were new.
   */
  putBlockRange(blocks: readonly {page: Page; body: Uint8Array}[]): number {
    const fresh = blocks.filter(block => !this.has(block.page.blockId));
    if (fresh.length === 0) return 0;
    const bodies = fresh.map(block => block.body);
    const locators = this.bodies.appendMany(bodies);
    this.env.transactionSync(() => {
      fresh.forEach((block, i) => {
        const locator = locators[i];
        if (!locator) return;
        void this.headers.put(
          block.page.blockId,
          encodeHeader(headerFromPage(block.page)),
        );
        void this.locators.put(block.page.blockId, locator);
        void this.canonical.put(Number(block.page.height), block.page.blockId);
      });
    });
    this.bump();
    return fresh.length;
  }

  /** Map a height to a block-id on the canonical chain. */
  setCanonical(height: bigint, blockId: string): void {
    this.env.transactionSync(() => {
      void this.canonical.put(Number(height), blockId);
    });
    this.bump();
  }

  /** Record `tip` as the local head after a forward commit. */
  setTip(tip: Tip): void {
    this.env.transactionSync(() => {
      void this.meta.put('tip', {
        blockId: tip.blockId,
        height: tip.height.toString(),
        accumulatedWork: tip.accumulatedWork.toString(),
      });
    });
    this.bump();
  }

  /**
   * Drop every canonical height above `height` and rewind notes for those
   * blocks. `null` clears the canonical chain. Orphan headers and bodies stay.
   */
  truncateAfter(height: bigint | null): void {
    const dropped: {height: bigint; blockId: string}[] = [];
    for (const entry of this.canonicalEntries()) {
      if (height === null || entry.height > height) dropped.push(entry);
    }
    dropped.sort((a, b) => (a.height > b.height ? -1 : 1));
    for (const entry of dropped) this.undoNoteDelta(entry.blockId);
    this.env.transactionSync(() => {
      for (const entry of dropped) {
        void this.canonical.remove(Number(entry.height));
      }
      if (height === null) {
        void this.meta.remove('tip');
      } else {
        const id = this.canonical.get(Number(height));
        const header = id ? this.getHeader(id) : undefined;
        if (header) {
          void this.meta.put('tip', {
            blockId: header.blockId,
            height: header.height.toString(),
            accumulatedWork: header.accumulatedWork.toString(),
          });
        } else {
          void this.meta.remove('tip');
        }
      }
    });
    this.rewindVerified();
    this.bump();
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
    if (reorg) this.rewindVerified();
    this.bump();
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

  getNote(name: string): NoteRecord | undefined {
    return this.notes.get(name);
  }

  /** Notes whose lock first-name is `lock`, ordered by note name. */
  notesForLock(lock: string, after = '', limit = 100): NoteRecord[] {
    const out: NoteRecord[] = [];
    for (const {key} of this.notesByLock.getRange({
      start: [lock, after],
      end: [lock, '\uffff'],
    })) {
      const name = key[1];
      if (name === after || name.length === 0) continue;
      const note = this.notes.get(name);
      if (note) out.push(note);
      if (out.length >= limit) break;
    }
    return out;
  }

  private lockKey(note: NoteRecord): LockIndexKey {
    return [note.lockFirst, note.name];
  }

  getTxRecord(txId: string): TxRecord | undefined {
    return this.txRecords.get(txId);
  }

  getTxBlock(txId: string): string | undefined {
    return this.txBlocks.get(txId);
  }

  /**
   * Remember decoded transactions for a stored block.
   * Idempotent per block id. Spend checks run later with proof verification.
   */
  indexTransactions(records: readonly TxRecord[]): void {
    this.env.transactionSync(() => {
      for (const record of records) {
        void this.txRecords.put(record.txId, record);
        if (record.blockId) void this.txBlocks.put(record.txId, record.blockId);
      }
    });
    this.bump();
  }

  applyNoteDelta(
    blockId: string,
    delta: NoteDelta,
    records: readonly TxRecord[],
  ): void {
    if (this.noteDeltas.get(blockId)) return;
    this.env.transactionSync(() => {
      void this.noteDeltas.put(blockId, {
        spent: [...delta.spent],
        created: delta.created.map(note => ({...note})),
      });
      for (const name of delta.spent) {
        const existing = this.notes.get(name);
        if (existing) void this.notesByLock.remove(this.lockKey(existing));
        void this.notes.remove(name);
      }
      for (const note of delta.created) {
        void this.notes.put(note.name, {...note});
        void this.notesByLock.put(this.lockKey(note), note.name);
      }
      for (const record of records) {
        void this.txRecords.put(record.txId, record);
        if (record.blockId) void this.txBlocks.put(record.txId, record.blockId);
      }
    });
    this.bump();
  }

  undoNoteDelta(blockId: string): void {
    const delta = this.noteDeltas.get(blockId);
    if (!delta) return;
    this.env.transactionSync(() => {
      for (const note of delta.created) {
        void this.notesByLock.remove(this.lockKey(note));
        void this.notes.remove(note.name);
      }
      for (const {key, value} of this.txRecords.getRange()) {
        if (value.blockId === blockId) {
          void this.txRecords.remove(key);
          void this.txBlocks.remove(key);
        }
      }
      void this.noteDeltas.remove(blockId);
    });
    for (const name of delta.spent) this.restoreNote(name);
    this.bump();
  }

  /** Find a created note in any remaining delta and put it back. */
  private restoreNote(name: string): void {
    for (const blockId of this.noteDeltas.getKeys()) {
      const delta = this.noteDeltas.get(blockId);
      const note = delta?.created.find(item => item.name === name);
      if (note) {
        void this.notes.put(name, {...note});
        void this.notesByLock.put(this.lockKey(note), note.name);
        return;
      }
    }
  }

  /** Snapshot of persisted peer counters. Values are copied out of LMDB. */
  loadPeerStats(): StoredPeerStat[] {
    const rows: StoredPeerStat[] = [];
    for (const {key, value} of this.peerStats.getRange()) {
      rows.push({id: key, stats: {...value}});
    }
    return rows;
  }

  /**
   * Best-effort peer-stat write. Uses `transactionSync` so this cannot overlap
   * an in-flight async LMDB transaction with block commits.
   */
  async savePeerStats(entries: readonly StoredPeerStat[]): Promise<void> {
    if (entries.length === 0) return;
    this.env.transactionSync(() => {
      for (const {id, stats} of entries) {
        void this.peerStats.put(id, {...stats});
      }
    });
  }

  async close(): Promise<void> {
    this.bodies.close();
    await this.env.close();
  }
}
