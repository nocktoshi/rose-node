// gRPC-Web client for the public Nockchain API at https://rpc.nockchain.net
import nockchainPb from '../proto/nockchain/public/v2/nockchain_pb.js';
import commonPb from '../proto/nockchain/common/v1/primitives_pb.js';
import paginationPb from '../proto/nockchain/common/v1/pagination_pb.js';
import {RPC_BASE} from '../rpc';

const nockchain_pb = nockchainPb as any;
const common_pb = commonPb as any;
const pagination_pb = paginationPb as any;

const BASE_URL = RPC_BASE;

const DEFAULT_TIMEOUT = 30000;
const LONG_TIMEOUT = 60000;

export class GrpcError extends Error {
  constructor(
    message: string,
    public code: number,
    public details?: unknown,
  ) {
    super(message);
    this.name = 'GrpcError';
  }
}

export class NockchainGrpcService {
  private static frameRequest(messageBytes: Uint8Array): Uint8Array {
    const len = messageBytes.length >>> 0;
    const framed = new Uint8Array(5 + len);
    framed[0] = 0x00;
    framed[1] = (len >>> 24) & 0xff;
    framed[2] = (len >>> 16) & 0xff;
    framed[3] = (len >>> 8) & 0xff;
    framed[4] = len & 0xff;
    framed.set(messageBytes, 5);
    return framed;
  }

  private static parseGrpcWebUnaryResponse(
    url: string,
    responseBytes: Uint8Array,
    responseType: any,
  ): any {
    let offset = 0;
    let firstMessage: any | null = null;
    let trailersText: string | null = null;

    const decodeMessage = (payload: Uint8Array) => {
      if (responseType && typeof responseType.deserializeBinary === 'function') {
        return responseType.deserializeBinary(payload);
      }
      const msg = new responseType();
      if (msg && typeof msg.deserializeBinary === 'function') {
        msg.deserializeBinary(payload);
        return msg;
      }
      throw new GrpcError('Response type cannot deserializeBinary', -1, {
        url,
        responseType: String(responseType),
      });
    };

    while (offset + 5 <= responseBytes.length) {
      const flags = responseBytes[offset];
      const len =
        (responseBytes[offset + 1] << 24) |
        (responseBytes[offset + 2] << 16) |
        (responseBytes[offset + 3] << 8) |
        responseBytes[offset + 4];
      offset += 5;

      if (offset + len > responseBytes.length) {
        throw new GrpcError('Invalid gRPC response: incomplete frame', -1, {
          url,
          expected: offset + len,
          actual: responseBytes.length,
        });
      }

      const payload = responseBytes.slice(offset, offset + len);
      offset += len;

      if ((flags & 0x80) === 0x80) {
        trailersText = new TextDecoder().decode(payload);
        continue;
      }

      if ((flags & 0x01) === 0x01) {
        throw new GrpcError(
          `protocol error: received message with invalid compression flag: ${flags} (valid flags are 0 and 1)`,
          -1,
          {url, flags},
        );
      }

      if (!firstMessage) {
        const msg = decodeMessage(payload);
        firstMessage = typeof msg?.toObject === 'function' ? msg.toObject() : msg;
      }
    }

    if (trailersText) {
      const lines = trailersText.split(/\r?\n/).filter(Boolean);
      const map: Record<string, string> = {};
      for (const line of lines) {
        const idx = line.indexOf(':');
        if (idx === -1) continue;
        const k = line.slice(0, idx).trim().toLowerCase();
        const v = line.slice(idx + 1).trim();
        map[k] = v;
      }
      if (map['grpc-status'] && map['grpc-status'] !== '0') {
        throw new GrpcError(
          map['grpc-message']
            ? decodeURIComponent(map['grpc-message'])
            : `gRPC error status: ${map['grpc-status']}`,
          parseInt(map['grpc-status'], 10),
          {url, trailers: map},
        );
      }
    }

    return firstMessage ?? {};
  }

  private static async makeUnaryCall(
    fullUrl: string,
    requestMessage: any,
    responseType: any,
    timeout: number = DEFAULT_TIMEOUT,
  ): Promise<any> {
    const requestData = NockchainGrpcService.frameRequest(
      requestMessage.serializeBinary(),
    );
    const url = fullUrl;

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeout);

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/grpc-web+proto',
          'X-Grpc-Web': '1',
          Accept: 'application/grpc-web+proto',
        },
        body: requestData as unknown as BodyInit,
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        throw new GrpcError(
          `HTTP ${response.status}: ${response.statusText}`,
          response.status,
          {url, status: response.status},
        );
      }

      const buffer = await response.arrayBuffer();
      const uint8Array = new Uint8Array(buffer);

      return NockchainGrpcService.parseGrpcWebUnaryResponse(
        url,
        uint8Array,
        responseType,
      );
    } catch (error: any) {
      if (error.name === 'AbortError') {
        throw new GrpcError(`Request timeout after ${timeout}ms`, 4, {
          url,
          timeout,
        });
      }

      if (error instanceof GrpcError) {
        throw error;
      }

      throw new GrpcError(error.message || 'Network error', -1, {
        url,
        originalError: error,
      });
    }
  }

  static async walletGetBalance(request: {
    address?: string;
    firstName?: string;
    page?: {
      clientPageItemsLimit?: number;
      pageToken?: string;
      maxBytes?: number;
    };
  }): Promise<any> {
    const protoRequest = new nockchain_pb.WalletGetBalanceRequest();

    if (request.address) {
      const address = new common_pb.Base58Pubkey();
      address.setKey(request.address);
      protoRequest.setAddress(address);
    } else if (request.firstName) {
      const firstName = new common_pb.Base58Hash();
      firstName.setHash(request.firstName);
      protoRequest.setFirstName(firstName);
    }

    const pageRequest = new pagination_pb.PageRequest();
    if (request.page) {
      if (request.page.clientPageItemsLimit) {
        pageRequest.setClientPageItemsLimit(request.page.clientPageItemsLimit);
      }
      if (request.page.pageToken) {
        pageRequest.setPageToken(request.page.pageToken);
      }
      if (request.page.maxBytes) {
        pageRequest.setMaxBytes(request.page.maxBytes);
      }
    }
    if (!pageRequest.getClientPageItemsLimit()) {
      pageRequest.setClientPageItemsLimit(50);
    }
    protoRequest.setPage(pageRequest);

    return NockchainGrpcService.makeUnaryCall(
      BASE_URL + '/nockchain.public.v2.NockchainService/WalletGetBalance',
      protoRequest,
      nockchain_pb.WalletGetBalanceResponse,
    );
  }

  static async walletSendTransaction(_request: {
    txId: string;
    rawTx: any;
  }): Promise<any> {
    const protoRequest = new nockchain_pb.WalletSendTransactionRequest();

    const hash = new common_pb.Hash();
    protoRequest.setTxId(hash);

    return NockchainGrpcService.makeUnaryCall(
      BASE_URL + '/nockchain.public.v2.NockchainService/WalletSendTransaction',
      protoRequest,
      nockchain_pb.WalletSendTransactionResponse,
    );
  }

  static async transactionAccepted(request: {txId: string}): Promise<any> {
    const protoRequest = new nockchain_pb.TransactionAcceptedRequest();

    const txId = new common_pb.Base58Hash();
    txId.setHash(request.txId);
    protoRequest.setTxId(txId);

    return NockchainGrpcService.makeUnaryCall(
      BASE_URL + '/nockchain.public.v2.NockchainService/TransactionAccepted',
      protoRequest,
      nockchain_pb.TransactionAcceptedResponse,
    );
  }

  static async getBlocks(
    request: {
      page?: {
        clientPageItemsLimit?: number;
        pageToken?: string;
        maxBytes?: number;
      };
    } = {},
  ): Promise<any> {
    const protoRequest = new nockchain_pb.GetBlocksRequest();

    const pageRequest = new pagination_pb.PageRequest();
    if (request.page) {
      if (request.page.clientPageItemsLimit) {
        pageRequest.setClientPageItemsLimit(request.page.clientPageItemsLimit);
      }
      if (request.page.pageToken) {
        pageRequest.setPageToken(request.page.pageToken);
      }
      if (request.page.maxBytes) {
        pageRequest.setMaxBytes(request.page.maxBytes);
      }
    }
    if (!pageRequest.getClientPageItemsLimit()) {
      pageRequest.setClientPageItemsLimit(50);
    }
    protoRequest.setPage(pageRequest);

    return NockchainGrpcService.makeUnaryCall(
      BASE_URL + '/nockchain.public.v2.NockchainBlockService/GetBlocks',
      protoRequest,
      nockchain_pb.GetBlocksResponse,
      LONG_TIMEOUT,
    );
  }

  static async getBlockDetails(request: {
    height?: number;
    blockId?: string;
  }): Promise<any> {
    const protoRequest = new nockchain_pb.GetBlockDetailsRequest();

    if (request.height !== undefined) {
      protoRequest.setHeight(request.height);
    } else if (request.blockId) {
      const blockId = new common_pb.Base58Hash();
      blockId.setHash(request.blockId);
      protoRequest.setBlockId(blockId);
    }

    return NockchainGrpcService.makeUnaryCall(
      BASE_URL + '/nockchain.public.v2.NockchainBlockService/GetBlockDetails',
      protoRequest,
      nockchain_pb.GetBlockDetailsResponse,
      LONG_TIMEOUT,
    );
  }

  static async getBlockProof(request: {
    height?: number;
    blockId?: string;
  }): Promise<any> {
    const protoRequest = new nockchain_pb.GetBlockProofRequest();

    if (request.height !== undefined) {
      protoRequest.setHeight(request.height);
    } else if (request.blockId) {
      const blockId = new common_pb.Base58Hash();
      blockId.setHash(request.blockId);
      protoRequest.setBlockId(blockId);
    }

    return NockchainGrpcService.makeUnaryCall(
      BASE_URL + '/nockchain.public.v2.NockchainBlockService/GetBlockProof',
      protoRequest,
      nockchain_pb.GetBlockProofResponse,
      LONG_TIMEOUT,
    );
  }

  static async getTransactionBlock(request: {txId: string}): Promise<any> {
    const protoRequest = new nockchain_pb.GetTransactionBlockRequest();

    const txId = new common_pb.Base58Hash();
    txId.setHash(request.txId);
    protoRequest.setTxId(txId);

    return NockchainGrpcService.makeUnaryCall(
      BASE_URL + '/nockchain.public.v2.NockchainBlockService/GetTransactionBlock',
      protoRequest,
      nockchain_pb.GetTransactionBlockResponse,
    );
  }

  static async getTransactionDetails(request: {txId: string}): Promise<any> {
    const protoRequest = new nockchain_pb.GetTransactionDetailsRequest();

    const txId = new common_pb.Base58Hash();
    txId.setHash(request.txId);
    protoRequest.setTxId(txId);

    return NockchainGrpcService.makeUnaryCall(
      BASE_URL +
        '/nockchain.public.v2.NockchainBlockService/GetTransactionDetails',
      protoRequest,
      nockchain_pb.GetTransactionDetailsResponse,
    );
  }

  static async getExplorerMetrics(): Promise<any> {
    const protoRequest = new nockchain_pb.GetExplorerMetricsRequest();

    return NockchainGrpcService.makeUnaryCall(
      BASE_URL +
        '/nockchain.public.v2.NockchainMetricsService/GetExplorerMetrics',
      protoRequest,
      nockchain_pb.GetExplorerMetricsResponse,
    );
  }

  static async getPeerStats(): Promise<any> {
    const protoRequest = new nockchain_pb.GetPeerStatsRequest();

    return NockchainGrpcService.makeUnaryCall(
      BASE_URL + '/nockchain.public.v2.NockchainMetricsService/GetPeerStats',
      protoRequest,
      nockchain_pb.GetPeerStatsResponse,
    );
  }
}
