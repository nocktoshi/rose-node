/**
 * grpc-js handlers for every service the full node advertises.
 */

import * as grpc from '@grpc/grpc-js';
import {cueTree} from '@nockchain/rose-ts/internal';
import type {BlockStore} from '../storage/index.js';
import {dispatchBlock} from './block-service.js';
import type {GrpcRuntime} from './runtime.js';
import {
  dispatchMetrics,
  dispatchPeek,
  dispatchPoke,
  dispatchPing,
  dispatchWallet,
  type Dispatch,
} from './services.js';

type Unary = grpc.UntypedHandleCall;

const finish = (
  runtime: GrpcRuntime,
  method: string,
  started: number,
  result: Dispatch<unknown>,
  callback: grpc.sendUnaryData<unknown>,
): void => {
  runtime.recordRpc(method, Date.now() - started);
  if ('error' in result) {
    callback({code: result.error.code, message: result.error.message});
    return;
  }
  callback(null, result.response);
};

const unary = (
  runtime: GrpcRuntime,
  method: string,
  run: (request: unknown) => Dispatch<unknown> | Promise<Dispatch<unknown>>,
  authorize = false,
): Unary =>
  ((
    call: grpc.ServerUnaryCall<unknown, unknown>,
    callback: grpc.sendUnaryData<unknown>,
  ) => {
    if (authorize && !authorized(call)) {
      callback({
        code: grpc.status.PERMISSION_DENIED,
        message: 'private grpc token required',
      });
      return;
    }
    const started = Date.now();
    void Promise.resolve(run(call.request))
      .then(result => finish(runtime, method, started, result, callback))
      .catch((err: unknown) => {
        callback({
          code: grpc.status.INTERNAL,
          message: err instanceof Error ? err.message : String(err),
        });
      });
  }) as Unary;

const authorized = (call: {metadata?: grpc.Metadata}): boolean => {
  const token = process.env.ROSE_NODE_PRIVATE_GRPC_TOKEN;
  if (!token) return true;
  const values = call.metadata?.get('authorization') ?? [];
  return values.some(value => value === token || value === `Bearer ${token}`);
};

const headBytes = (effect: Uint8Array): Buffer | null => {
  const noun = cueTree(effect);
  if (!noun || noun.tag === 'atom' || noun.head.tag !== 'atom') return null;
  const bytes: number[] = [];
  for (let value = noun.head.value.value; value > 0n; value >>= 8n) {
    bytes.push(Number(value & 0xffn));
  }
  return Buffer.from(bytes);
};

export const makeBlockHandlers = (
  store: BlockStore,
  runtime: GrpcRuntime,
): grpc.UntypedServiceImplementation => {
  const method = (name: string): Unary =>
    unary(runtime, name, request => dispatchBlock(store, name, request));
  return {
    GetBlocks: method('GetBlocks'),
    GetBlockDetails: method('GetBlockDetails'),
    GetTransactionBlock: method('GetTransactionBlock'),
    GetTransactionDetails: method('GetTransactionDetails'),
    GetBlockProof: method('GetBlockProof'),
  };
};

export const makeWalletHandlers = (
  store: BlockStore,
  runtime: GrpcRuntime,
  version: 'v1' | 'v2',
): grpc.UntypedServiceImplementation => {
  const method = (name: string): Unary =>
    unary(runtime, name, request =>
      dispatchWallet(store, runtime, name, request, version),
    );
  return {
    WalletGetBalance: method('WalletGetBalance'),
    WalletSendTransaction: method('WalletSendTransaction'),
    TransactionAccepted: method('TransactionAccepted'),
  };
};

export const makeMetricsHandlers = (
  store: BlockStore,
  runtime: GrpcRuntime,
): grpc.UntypedServiceImplementation => {
  const method = (name: string): Unary =>
    unary(runtime, name, () => dispatchMetrics(store, runtime, name));
  return {
    GetExplorerMetrics: method('GetExplorerMetrics'),
    GetPeerStats: method('GetPeerStats'),
    GetReqResMetrics: method('GetReqResMetrics'),
  };
};

export const makeMonitoringHandlers = (
  runtime: GrpcRuntime,
): grpc.UntypedServiceImplementation => ({
  Ping: unary(runtime, 'Ping', () => dispatchPing(), true),
});

export const makeNockAppHandlers = (
  store: BlockStore,
  runtime: GrpcRuntime,
): grpc.UntypedServiceImplementation => ({
  Peek: unary(
    runtime,
    'Peek',
    request => dispatchPeek(store, request as {path?: Uint8Array}),
    true,
  ),
  Poke: unary(
    runtime,
    'Poke',
    request => dispatchPoke(store, runtime, request as {payload?: Uint8Array}),
    true,
  ),
  WatchEffects: ((
    call: grpc.ServerWritableStream<
      {head_filter?: Uint8Array[]},
      {effect: Uint8Array}
    >,
  ) => {
    if (!authorized(call)) {
      call.destroy(
        Object.assign(new Error('private grpc token required'), {
          code: grpc.status.PERMISSION_DENIED,
        }),
      );
      return;
    }
    const filters = (call.request.head_filter ?? []).map(item =>
      Buffer.from(item),
    );
    const unsubscribe = runtime.subscribe(effect => {
      if (filters.length > 0) {
        const head = headBytes(effect);
        if (!head || !filters.some(filter => filter.equals(head))) return;
      }
      call.write({effect});
    });
    const stop = (): void => unsubscribe();
    call.on('cancelled', stop);
    call.on('close', stop);
    call.on('error', stop);
  }) as Unary,
});
