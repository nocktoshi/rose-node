/**
 * gRPC server exposing the Nockchain public v2 block API from the local index.
 * Standard gRPC over HTTP/2 (`@grpc/grpc-js`), so any gRPC client built against
 * the node's proto can point at rose-node.
 */

import * as grpc from '@grpc/grpc-js';
import type {BlockStore} from '../storage/index.js';
import {makeBlockService} from './block-service.js';
import {blockServiceDefinition} from './proto.js';

export interface GrpcServerOptions {
  /** Listen port (default 50051; 0 picks a free port). */
  port?: number;
  /** Listen host (default 0.0.0.0). */
  host?: string;
}

export interface GrpcServerHandle {
  readonly port: number;
  stop(): Promise<void>;
}

export const startGrpcServer = async (
  store: BlockStore,
  options: GrpcServerOptions = {},
): Promise<GrpcServerHandle> => {
  const server = new grpc.Server();
  server.addService(blockServiceDefinition, makeBlockService(store));

  const host = options.host ?? '0.0.0.0';
  const port = options.port ?? 50051;
  const boundPort = await new Promise<number>((resolve, reject) => {
    server.bindAsync(
      `${host}:${port}`,
      grpc.ServerCredentials.createInsecure(),
      (err, bound) => (err ? reject(err) : resolve(bound)),
    );
  });

  return {
    port: boundPort,
    stop: () =>
      new Promise<void>(resolve => {
        server.tryShutdown(() => resolve());
      }),
  };
};
