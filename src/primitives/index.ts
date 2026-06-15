/** Block ("page") primitives: types and parsing. */

export type {GossipKind, HeardTx, Page} from './page.js';
export {
  gossipKind,
  parseHeardBlock,
  parseHeardTx,
  parsePage,
  stripPageProof,
} from './page.js';
