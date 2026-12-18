/** gRPC server exposing the Nockchain public v2 block API from the index. */

export {startGrpcServer} from './server.js';
export type {GrpcServerHandle, GrpcServerOptions} from './server.js';
export {startGrpcWebServer} from './grpc-web.js';
export type {GrpcWebServerHandle, GrpcWebServerOptions} from './grpc-web.js';
export {makeBlockService, dispatchBlock} from './block-service.js';
export {GrpcRuntime} from './runtime.js';
export {
  dispatchMetrics,
  dispatchPeek,
  dispatchPoke,
  dispatchPing,
  dispatchPublic,
  dispatchWallet,
} from './services.js';
