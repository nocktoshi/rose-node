/** Block ("page") primitives: types and parsing. */

export type {
  CoinbaseEntry,
  GossipKind,
  HeardTx,
  Page,
  PuzzleKind,
} from './page.js';
export {
  gossipKind,
  parseHeardBlock,
  parseHeardTx,
  parsePage,
  stripPageProof,
} from './page.js';
