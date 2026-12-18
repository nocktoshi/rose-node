/** Node assembly: builder, ingest pipeline. */

export {createRoseNode} from './builder.js';
export type {NodeConfig, RoseNode} from './builder.js';
export {TipFollower} from './tip-follower.js';
export type {TipFollowerEvents} from './tip-follower.js';
export {verifyChain} from './verify.js';
export type {ChainCheckOptions, ChainCheckResult} from './verify.js';
export {crossCheckGrpc} from './crosscheck.js';
export type {
  BlockOracle,
  CrossCheckMismatch,
  CrossCheckResult,
} from './crosscheck.js';
export {backfill, peerBlockFetcher, peerRangeFetcher} from './backfill.js';
export {syncTransactionNotes} from './tx-sync.js';
export type {TxSyncResult} from './tx-sync.js';
export type {
  BackfilledBlock,
  BackfillOptions,
  BackfillResult,
  BlockFetcher,
  RangeFetcher,
} from './backfill.js';
