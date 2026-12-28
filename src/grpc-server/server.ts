/**
 * gRPC server exposing the Nockchain public and private APIs from the local
 * index. Standard gRPC over HTTP/2 (`@grpc/grpc-js`).
 */

import * as grpc from '@grpc/grpc-js';
import {ReflectionService} from '@grpc/reflection';
import type {BlockStore} from '../storage/index.js';
import {
  makeBlockHandlers,
  makeMetricsHandlers,
  makeMonitoringHandlers,
  makeNockAppHandlers,
  makeWalletHandlers,
} from './handlers.js';
import {
  blockServiceDefinition,
  metricsServiceDefinition,
  monitoringDefinition,
  nockAppDefinition,
  privatePackageDefinition,
  publicPackageDefinition,
  walletV1Definition,
  walletV2Definition,
} from './proto.js';
import {reflectionDefinition} from './reflection.js';
import {GrpcRuntime} from './runtime.js';

export interface GrpcServerOptions {
  /** Listen port (default 50051; 0 picks a free port). */
  port?: number;
  /** Listen host (default 0.0.0.0 for public, 127.0.0.1 for private). */
  host?: string;
  runtime?: GrpcRuntime;
  /** `private` serves NockApp and monitoring. `public` serves the v1/v2 APIs. */
  surface?: 'public' | 'private';
}

export interface GrpcServerHandle {
  readonly port: number;
  stop(): Promise<void>;
}

export const startGrpcServer = async (
  store: BlockStore,
  options: GrpcServerOptions = {},
): Promise<GrpcServerHandle> => {
  const runtime = options.runtime ?? new GrpcRuntime();
  const surface = options.surface ?? 'public';
  const server = new grpc.Server();
  if (surface === 'public') {
    server.addService(
      blockServiceDefinition,
      makeBlockHandlers(store, runtime),
    );
    server.addService(
      walletV2Definition,
      makeWalletHandlers(store, runtime, 'v2'),
    );
    server.addService(
      walletV1Definition,
      makeWalletHandlers(store, runtime, 'v1'),
    );
    server.addService(
      metricsServiceDefinition,
      makeMetricsHandlers(store, runtime),
    );
  } else {
    server.addService(nockAppDefinition, makeNockAppHandlers(store, runtime));
    server.addService(monitoringDefinition, makeMonitoringHandlers(runtime));
  }

  const reflection = new ReflectionService(
    reflectionDefinition(
      surface === 'public' ? publicPackageDefinition : privatePackageDefinition,
    ),
  );
  reflection.addToServer(server);

  const host =
    options.host ?? (surface === 'private' ? '127.0.0.1' : '0.0.0.0');
  const port = options.port ?? (surface === 'private' ? 5555 : 50051);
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
