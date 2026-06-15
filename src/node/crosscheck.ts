/**
 * Cross-check the local index against an independent oracle.
 *
 * The official node's public v2 gRPC `GetBlocks` is the canonical oracle (via
 * rose-ts `RpcClient`, which implements {@link BlockOracle}). We fetch a page of
 * recent blocks and confirm that, for every height we also have, our canonical
 * block-id matches the oracle's — proving rose-node parsed and followed the same
 * chain. Requires a reachable grpc-web endpoint; the comparison itself is pure
 * and unit-tested with a mock oracle.
 *
 * For an offline, dependency-free check see {@link ./verify.ts}.
 */

import type {GrpcBlocks} from '@nockchain/rose-ts';
import type {BlockStore} from '../storage/index.js';

/** Anything that can return a page of recent blocks (rose-ts `RpcClient`). */
export interface BlockOracle {
  getBlocks(limit?: number): Promise<GrpcBlocks>;
}

export interface CrossCheckMismatch {
  readonly height: bigint;
  readonly local: string;
  readonly oracle: string;
}

export interface CrossCheckResult {
  readonly ok: boolean;
  /** The oracle's current tip height. */
  readonly oracleHeight: bigint;
  /** Number of heights present on both sides and compared. */
  readonly compared: number;
  /** Of those, how many block-ids matched. */
  readonly matches: number;
  /** Block-id disagreements (a real divergence — should be empty). */
  readonly mismatches: CrossCheckMismatch[];
  /** Oracle heights we have not indexed locally (normal while tip-following). */
  readonly missingLocally: bigint[];
}

export const crossCheckGrpc = async (
  store: BlockStore,
  oracle: BlockOracle,
  limit = 50,
): Promise<CrossCheckResult> => {
  const {currentHeight, blocks} = await oracle.getBlocks(limit);

  const mismatches: CrossCheckMismatch[] = [];
  const missingLocally: bigint[] = [];
  let compared = 0;
  let matches = 0;

  for (const block of blocks) {
    const local = store.getBlockByHeight(block.height);
    if (!local) {
      missingLocally.push(block.height);
      continue;
    }
    compared += 1;
    if (local.blockId === block.blockId) {
      matches += 1;
    } else {
      mismatches.push({
        height: block.height,
        local: local.blockId,
        oracle: block.blockId,
      });
    }
  }

  return {
    ok: mismatches.length === 0,
    oracleHeight: currentHeight,
    compared,
    matches,
    mismatches,
    missingLocally,
  };
};
