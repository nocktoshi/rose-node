/**
 * TipFollower — the Phase 1 ingest path.
 *
 * Wires inbound gossip to the store: a `%heard-block` is parsed into a
 * {@link Page}, index-validated, and persisted via {@link BlockStore.acceptBlock}
 * (which also performs heaviest-chain fork choice). The raw gossip frame
 * (`jam([%heard-block page])`) is stored as the immutable block body.
 *
 * Index-validation that fails structurally (bad version/digest) skips the
 * block; a missing parent is normal while following the tip without backfill
 * and is not a failure.
 */

import type {Validator, ValidationResult} from '../consensus/index.js';
import type {PeerContext} from '../network/index.js';
import {
  gossipKind,
  parseHeardBlock,
  parseHeardTx,
  type HeardTx,
  type Page,
} from '../primitives/index.js';
import {indexPageTransactions} from '../consensus/tx/decode.js';
import type {AcceptResult, BlockStore} from '../storage/index.js';
import {log, shortId} from '../log.js';

const peerTag = (ctx: PeerContext): string =>
  ctx.peerId ? shortId(ctx.peerId.toString()) : '?';

export interface TipFollowerEvents {
  /** A valid block was ingested (whether or not it changed the tip). */
  onBlock?: (
    page: Page,
    result: AcceptResult,
    message: Uint8Array,
    ctx?: PeerContext,
  ) => void;
  /** A block failed index validation and was skipped. */
  onRejected?: (page: Page, validation: ValidationResult) => void;
  /** A transaction announcement was heard and indexed into the mempool. */
  onTx?: (
    tx: HeardTx,
    isNew: boolean,
    ctx: PeerContext,
    message?: Uint8Array,
  ) => void;
  /** A gossip frame could not be parsed. */
  onError?: (err: unknown, ctx: PeerContext) => void;
}

export class TipFollower {
  constructor(
    private readonly store: BlockStore,
    private readonly validator: Validator,
    private readonly events: TipFollowerEvents = {},
  ) {}

  /** Handle one inbound gossip payload (jammed `[%heard-... ...]`). */
  handleGossip(message: Uint8Array, ctx: PeerContext): void {
    let kind: ReturnType<typeof gossipKind>;
    try {
      kind = gossipKind(message);
    } catch (err) {
      this.events.onError?.(err, ctx);
      return;
    }

    if (kind === 'heard-tx') {
      let tx: HeardTx;
      try {
        tx = parseHeardTx(message);
      } catch (err) {
        this.events.onError?.(err, ctx);
        return;
      }
      const isNew = this.store.putTx(tx.txId, message);
      log.debug(
        `heard-tx ${shortId(tx.txId)} ${isNew ? 'new' : 'seen'} ` +
          `from ${peerTag(ctx)} (${message.byteLength}B)`,
      );
      this.events.onTx?.(tx, isNew, ctx, message);
      return;
    }
    if (kind !== 'heard-block') {
      log.debug(
        `gossip ${kind ?? 'unknown'} ignored from ${peerTag(ctx)} ` +
          `(${message.byteLength}B)`,
      );
      return; // heard-elders / unknown: ignored in Phase 1
    }

    let page: Page;
    try {
      page = parseHeardBlock(message);
    } catch (err) {
      this.events.onError?.(err, ctx);
      return;
    }

    log.debug(
      `parsed heard-block: #${page.height} ${shortId(page.blockId, 12)} ` +
        `parent=${shortId(page.parent)} txs=${page.txIds.length} ` +
        `pow=${page.hasPow} from ${peerTag(ctx)}`,
    );

    const parent = this.store.getHeader(page.parent);
    const validation = this.validator.validate(page, parent, this.store);
    if (!validation.ok) {
      this.events.onRejected?.(page, validation);
      return;
    }

    const result = this.store.acceptBlock(page, message);
    indexPageTransactions(this.store, page);
    log.debug(
      `stored heard-block #${page.height} ${shortId(page.blockId)} ` +
        `stored=${result.stored} newTip=${result.newTip} reorg=${result.reorg}`,
    );
    this.events.onBlock?.(page, result, message, ctx);
  }
}
