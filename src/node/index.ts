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
export {ensurePrefix, planSync} from './plan.js';
export type {SyncPlan, SyncRange} from './plan.js';
export {verifyStoredProofs} from './proof-verify.js';
export {peerRangeFetcher, sync, syncFromPeers, syncOnce} from './sync.js';
export type {
  FetchedBlock,
  FetchedTx,
  SyncFetcher,
  SyncOptions,
  SyncResult,
} from './sync.js';
