/** Reth-style block storage: append-only static files + LMDB consensus index. */

export {StaticFiles} from './static-files.js';
export type {BodyLocator} from './static-files.js';
export {BlockStore} from './provider.js';
export type {
  AcceptResult,
  Header,
  StoredPeerStat,
  StoredPeerTraffic,
  Tip,
  VerifiedTip,
} from './provider.js';
