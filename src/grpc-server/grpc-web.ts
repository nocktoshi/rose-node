/**
 * grpc-web endpoint for browser clients.
 *
 * Standard gRPC needs HTTP/2 trailers, which browsers can't do, so browser
 * grpc-web clients speak a framed protocol over plain HTTP and read trailers
 * from a final length-prefixed frame. The full node enables this with
 * `tonic_web::GrpcWebLayer` + CORS; we serve the equivalent here over `node:http`,
 * reusing the proto codecs ({@link ./proto.ts}) and the shared dispatcher
 * ({@link ./block-service.ts}).
 *
 * Frame layout: `[1 flag byte][4-byte big-endian length][payload]`. Flag `0x00`
 * = message, `0x80` = trailers (`grpc-status` / `grpc-message`). Supports both
 * `application/grpc-web+proto` (binary) and `application/grpc-web-text` (base64).
 */

import * as grpc from '@grpc/grpc-js';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type {BlockStore} from '../storage/index.js';
import {dispatchBlock} from './block-service.js';
import {
  blockServiceDefinition,
  metricsServiceDefinition,
  walletV1Definition,
  walletV2Definition,
} from './proto.js';
import {GrpcRuntime} from './runtime.js';
import {dispatchMetrics, dispatchWallet, type Dispatch} from './services.js';

interface MethodCodec {
  requestDeserialize(bytes: Buffer): unknown;
  responseSerialize(value: unknown): Buffer;
}

interface Route {
  readonly methods: Record<string, MethodCodec>;
  dispatch(method: string, request: unknown): Dispatch<unknown>;
}

const codecs = (
  definition: grpc.ServiceDefinition,
): Record<string, MethodCodec> =>
  definition as unknown as Record<string, MethodCodec>;

const frame = (flag: number, payload: Uint8Array): Buffer => {
  const out = Buffer.allocUnsafe(5 + payload.length);
  out[0] = flag;
  out.writeUInt32BE(payload.length, 1);
  Buffer.from(payload).copy(out, 5);
  return out;
};

const trailerFrame = (status: grpc.status, message = ''): Buffer => {
  const text = `grpc-status:${status}\r\ngrpc-message:${encodeURIComponent(message)}\r\n`;
  return frame(0x80, Buffer.from(text, 'utf8'));
};

/** Payload of the first (message) frame in a grpc-web request body. */
const readMessageFrame = (body: Buffer): Buffer => {
  if (body.length < 5) throw new Error('truncated grpc-web frame');
  const len = body.readUInt32BE(1);
  return body.subarray(5, 5 + len);
};

const collectBody = (req: IncomingMessage): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

export interface GrpcWebServerHandle {
  readonly port: number;
  stop(): Promise<void>;
}

export interface GrpcWebServerOptions {
  port?: number;
  host?: string;
  /** Access-Control-Allow-Origin (default '*'). */
  corsOrigin?: string;
  runtime?: GrpcRuntime;
}

export const startGrpcWebServer = async (
  store: BlockStore,
  options: GrpcWebServerOptions = {},
): Promise<GrpcWebServerHandle> => {
  const runtime = options.runtime ?? new GrpcRuntime();
  const routes: Record<string, Route> = {
    'nockchain.public.v2.NockchainBlockService': {
      methods: codecs(blockServiceDefinition),
      dispatch: (method, request) => dispatchBlock(store, method, request),
    },
    'nockchain.public.v2.NockchainService': {
      methods: codecs(walletV2Definition),
      dispatch: (method, request) =>
        dispatchWallet(store, runtime, method, request, 'v2'),
    },
    'nockchain.public.v1.NockchainService': {
      methods: codecs(walletV1Definition),
      dispatch: (method, request) =>
        dispatchWallet(store, runtime, method, request, 'v1'),
    },
    'nockchain.public.v2.NockchainMetricsService': {
      methods: codecs(metricsServiceDefinition),
      dispatch: method => dispatchMetrics(store, runtime, method),
    },
  };
  const corsOrigin =
    options.corsOrigin ?? process.env.ROSE_NODE_CORS_ORIGIN ?? '*';

  const setCors = (res: ServerResponse): void => {
    res.setHeader('access-control-allow-origin', corsOrigin);
    res.setHeader('access-control-allow-methods', 'POST, OPTIONS');
    res.setHeader(
      'access-control-allow-headers',
      'content-type,x-grpc-web,x-user-agent,grpc-timeout',
    );
    res.setHeader('access-control-expose-headers', 'grpc-status,grpc-message');
    res.setHeader('access-control-max-age', '86400');
  };

  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    setCors(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    const contentType = String(req.headers['content-type'] ?? '');
    const isText = contentType.includes('grpc-web-text');
    const respType = isText
      ? 'application/grpc-web-text+proto'
      : 'application/grpc-web+proto';

    const reply = (body: Buffer): void => {
      res.writeHead(200, {'content-type': respType});
      res.end(isText ? Buffer.from(body.toString('base64'), 'utf8') : body);
    };

    if (req.method !== 'POST') {
      reply(trailerFrame(grpc.status.UNIMPLEMENTED, 'POST required'));
      return;
    }

    const segments = (req.url ?? '').split('?')[0]!.split('/').filter(Boolean);
    const method = segments.at(-1) ?? '';
    const service = segments.at(-2) ?? '';
    const route = routes[service];
    const codec = route?.methods[method];
    if (!route || !codec) {
      reply(
        trailerFrame(grpc.status.UNIMPLEMENTED, `unknown method ${method}`),
      );
      return;
    }

    try {
      let body = await collectBody(req);
      if (isText) body = Buffer.from(body.toString('utf8'), 'base64');
      const request = codec.requestDeserialize(readMessageFrame(body));
      const started = Date.now();
      const result = route.dispatch(method, request);
      runtime.recordRpc(method, Date.now() - started);
      if ('error' in result) {
        reply(trailerFrame(result.error.code, result.error.message));
        return;
      }
      const message = codec.responseSerialize(result.response);
      reply(
        Buffer.concat([frame(0x00, message), trailerFrame(grpc.status.OK)]),
      );
    } catch (err) {
      reply(
        trailerFrame(
          grpc.status.INTERNAL,
          err instanceof Error ? err.message : String(err),
        ),
      );
    }
  };

  const server = createServer((req, res) => void handle(req, res));
  const host = options.host ?? '0.0.0.0';
  const port = options.port ?? 8080;
  const boundPort = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    });
  });

  return {
    port: boundPort,
    stop: () =>
      new Promise<void>((resolve, reject) =>
        server.close(err => (err ? reject(err) : resolve())),
      ),
  };
};
