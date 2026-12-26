/**
 * TipFollower — gossip ingest.
 *
 * Heard transactions always go into the mempool. Heard blocks update the
 * network tip used as the sync target. A block is stored only when the local
 * chain is a complete prefix from height 0 and the block extends that tip.
 * An unlinked gossip tip is not persisted: without ancestors it cannot be
 * verified.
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
import {verifyIncomingBlock} from '../consensus/incoming.js';
import {indexPageTransactions} from '../consensus/tx/decode.js';
import type {AcceptResult, BlockStore} from '../storage/index.js';
import {log, shortId} from '../log.js';
import {completePrefixHeight} from './plan.js';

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

/** True when `page` may be stored as the next block on a complete prefix. */
export const canFollowTip = (store: BlockStore, page: Page): boolean => {
  const tip = store.getTip();
  const prefix = completePrefixHeight(store);
  if (!tip) return page.height === 0n && prefix === null;
  if (prefix !== tip.height) return false;
  return page.parent === tip.blockId && page.height === tip.height + 1n;
};

export class TipFollower {
  private heardHeight: bigint | null = null;
  private heardWork = 0n;

  constructor(
    private readonly store: BlockStore,
    private readonly validator: Validator,
    private readonly events: TipFollowerEvents = {},
  ) {}

  /** Heaviest gossip tip heard so far, if any. */
  get networkTipHeight(): bigint | null {
    return this.heardHeight;
  }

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
    const validation = verifyIncomingBlock(
      message,
      page,
      parent,
      this.store,
      [],
      undefined,
      this.validator,
    );
    if (!validation.ok) {
      this.events.onRejected?.(page, validation);
      return;
    }

    if (this.heardHeight === null || page.accumulatedWork > this.heardWork) {
      this.heardHeight = page.height;
      this.heardWork = page.accumulatedWork;
      this.store.noteHeardTip(page.height);
    }

    if (!canFollowTip(this.store, page)) {
      log.debug(
        `heard-block #${page.height} noted as network tip; waiting for prefix sync`,
      );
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
