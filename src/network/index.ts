/** Nockchain P2P networking: swarm, req-res codec, and protocol constants. */

export * from './messages.js';
export {
  decodeRequest,
  decodeResponse,
  encodeRequest,
  encodeResponse,
} from './codec.js';
export {resolveBootstrap, resolveDnsaddr} from './dnsaddr.js';
export {loadOrCreateIdentity} from './identity.js';
export {
  DEFAULT_QUIC_LISTEN,
  FRAME_MAX_BYTES,
  PEER_RESEED_INTERVAL_MS,
  PROTOCOL,
  MAINNET_BACKBONE_NODES,
  REQ_RES_PROTOCOLS,
} from './protocol.js';
export {createPeerHold, createSwarm, dialAddrs} from './swarm.js';
export type {Swarm, SwarmOptions} from './swarm.js';
export {reseedSwarmWhenEmpty, reseedWhenEmpty} from './maintain.js';
export type {PeerReseeder, ReseedEmptyDeps} from './maintain.js';
export {registerReqRes, sendRequest} from './reqres.js';
export type {PeerContext, ReqResHandlers} from './reqres.js';
export {
  DataRequest,
  dataRequestFromNoun,
  nounToDataRequest,
  servePeerRequest,
} from './serve.js';
export type {DataRequestNoun} from './serve.js';
export {buildRequestChallenge} from './pow.js';
export {
  blockByHeightMessage,
  blockRangeWithTxsMessage,
  blockWithTxsByHeightMessage,
  rawTxByIdMessage,
  sendAuthenticatedGossip,
  sendBatchItems,
  sendBatchRequest,
  sendBlockRequest,
} from './request.js';
export type {BatchItem} from './request.js';
