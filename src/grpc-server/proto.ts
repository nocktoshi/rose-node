/**
 * Loads the Nockchain public v2 protobuf service definitions (the same `.proto`
 * the full node serves), so rose-node can answer real gRPC clients over the
 * exact wire format.
 */

import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
// {dist,src}/grpc-server/proto.* → ../../proto
const PROTO_ROOT = join(here, '..', '..', 'proto');
const PUBLIC_V2 = join(
  PROTO_ROOT,
  'nockchain',
  'public',
  'v2',
  'nockchain.proto',
);

const definition = protoLoader.loadSync(PUBLIC_V2, {
  keepCase: true, // keep proto snake_case field names
  longs: String, // uint64 → string (lossless)
  enums: String,
  defaults: true,
  oneofs: true,
  includeDirs: [PROTO_ROOT],
});

interface V2Package {
  nockchain: {
    public: {
      v2: {NockchainBlockService: grpc.ServiceClientConstructor};
    };
  };
}

const pkg = grpc.loadPackageDefinition(definition) as unknown as V2Package;

export const blockServiceDefinition =
  pkg.nockchain.public.v2.NockchainBlockService.service;
