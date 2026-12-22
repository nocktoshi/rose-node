/**
 * Loads the Nockchain protobuf services the full node serves, so rose-node can
 * answer the same wire format.
 */

import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const PROTO_ROOT = join(here, '..', '..', 'proto');

const loaderOptions = {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
  includeDirs: [PROTO_ROOT],
};

const definition = (files: readonly string[]): protoLoader.PackageDefinition =>
  protoLoader.loadSync(
    files.map(file => join(PROTO_ROOT, file)),
    loaderOptions,
  );

const load = (relative: string): grpc.GrpcObject =>
  grpc.loadPackageDefinition(definition([relative]));

/** Descriptors advertised by gRPC reflection on the public port. */
export const publicPackageDefinition = definition([
  'nockchain/public/v2/nockchain.proto',
  'nockchain/public/v1/nockchain.proto',
]);

/** Descriptors advertised by gRPC reflection on the private port. */
export const privatePackageDefinition = definition([
  'nockchain/private/v1/nockapp.proto',
  'nockchain/monitoring/v1/monitoring.proto',
]);

const serviceOf = (
  pkg: grpc.GrpcObject,
  path: readonly string[],
): grpc.ServiceDefinition => {
  let cursor: unknown = pkg;
  for (const key of path) {
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return (cursor as grpc.ServiceClientConstructor).service;
};

const v2 = load('nockchain/public/v2/nockchain.proto');
const v1 = load('nockchain/public/v1/nockchain.proto');
const priv = load('nockchain/private/v1/nockapp.proto');
const mon = load('nockchain/monitoring/v1/monitoring.proto');

export const blockServiceDefinition = serviceOf(v2, [
  'nockchain',
  'public',
  'v2',
  'NockchainBlockService',
]);
export const walletV2Definition = serviceOf(v2, [
  'nockchain',
  'public',
  'v2',
  'NockchainService',
]);
export const metricsServiceDefinition = serviceOf(v2, [
  'nockchain',
  'public',
  'v2',
  'NockchainMetricsService',
]);
export const walletV1Definition = serviceOf(v1, [
  'nockchain',
  'public',
  'v1',
  'NockchainService',
]);
export const nockAppDefinition = serviceOf(priv, [
  'nockchain',
  'private',
  'v1',
  'NockAppService',
]);
export const monitoringDefinition = serviceOf(mon, [
  'nockchain',
  'monitoring',
  'v1',
  'MonitoringService',
]);
