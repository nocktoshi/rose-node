/**
 * Consensus validation seam.
 *
 * A pure-TypeScript node cannot fully validate a Nockchain block: the
 * state-transition function and the STARK proof-of-work verifier live in the
 * Hoon kernel. We therefore split validation behind a {@link Validator}
 * interface so the index-only checks we *can* do today can later be swapped for
 * (or augmented by) a kernel-backed validator compiled to WASM.
 *
 *  - {@link IndexValidator}: structural + linkage checks that need no kernel —
 *    known version, valid digests, parent linkage, height succession, and
 *    monotonic accumulated work. It explicitly does **not** verify PoW or
 *    recompute the block-id (that needs `hash-proof`; see {@link
 *    ../primitives/page.ts}).
 *  - `KernelValidator` (future): pokes blocks into the Hoon kernel for true
 *    PoW/STF validation — the same poke/peek boundary the Rust node uses.
 */

import {digestFromBase58} from '@nockchain/rose-ts/internal';
import {medianOf} from './asert.js';
import type {ChainLookup} from './chain-state.js';
import {checkTarget} from './chain-state.js';
import {checkFundSplit} from './coinbase.js';
import {checkpointId, checkpointsEnabled} from './checkpoints.js';
import {blockWork, MAX_AI_TARGET, proofVersionValid} from './constants.js';
import type {Page} from '../primitives/page.js';
import type {Header} from '../storage/provider.js';

export interface ValidationResult {
  readonly ok: boolean;
  readonly reason?: string;
}

/** Minimal parent fields needed for linkage checks (both Page and stored Header satisfy this). */
export interface ParentRef {
  readonly blockId: string;
  readonly height: bigint;
  readonly accumulatedWork: bigint;
}

export interface Validator {
  /**
   * Validate `page`, optionally against its `parent` (when the parent is known
   * to the store). A missing parent is not by itself a failure — it may be an
   * out-of-order or genesis-adjacent block.
   */
  validate(
    page: Page,
    parent?: ParentRef,
    chain?: ChainLookup,
  ): ValidationResult;
}

const ok: ValidationResult = {ok: true};
const fail = (reason: string): ValidationResult => ({ok: false, reason});

const isValidDigest = (id: string): boolean => {
  try {
    digestFromBase58(id);
    return true;
  } catch {
    return false;
  }
};

/** Known supported page versions. */
const SUPPORTED_VERSIONS = new Set([0, 1]);

const pageAsHeader = (page: Page, chain?: ChainLookup): Header => {
  const timestamps: bigint[] = [page.timestamp];
  if (chain) {
    let cur = chain.getHeader(page.parent);
    while (cur && timestamps.length < 11) {
      timestamps.push(cur.timestamp);
      if (cur.height === 0n) break;
      cur = chain.getHeader(cur.parent);
    }
  }
  return {
    version: page.version,
    blockId: page.blockId,
    parent: page.parent,
    height: page.height,
    timestamp: page.timestamp,
    epochCounter: page.epochCounter,
    target: page.target,
    accumulatedWork: page.accumulatedWork,
    hasPow: page.hasPow,
    txCount: page.txIds.length,
    txIds: page.txIds,
    coinbaseRecipients: page.coinbaseRecipients,
    puzzle: page.puzzle,
    proofVersion: page.proofVersion,
    median: medianOf(timestamps).toString(),
  };
};

/**
 * Index-only validator: everything checkable without the Hoon kernel. Trusts
 * the network's PoW (we cannot verify the STARK), so this guards against
 * malformed/inconsistent data and chain-linkage errors, not invalid work.
 */
export class IndexValidator implements Validator {
  validate(
    page: Page,
    parent?: ParentRef,
    chain?: ChainLookup,
  ): ValidationResult {
    if (!SUPPORTED_VERSIONS.has(page.version)) {
      return fail(`unsupported page version ${page.version}`);
    }
    if (!isValidDigest(page.blockId)) return fail('block-id is not a digest');
    if (!isValidDigest(page.parent)) return fail('parent is not a digest');
    if (page.accumulatedWork <= 0n)
      return fail('non-positive accumulated work');
    if (page.target <= 0n) return fail('non-positive target');

    const puzzle = page.puzzle;
    if (puzzle === 'zk' || puzzle === 'ai') {
      const proofVersion = page.proofVersion;
      if (
        typeof proofVersion !== 'number' ||
        !proofVersionValid(puzzle, proofVersion, page.height)
      ) {
        return fail(
          `proof version ${page.proofVersion} is not valid at height ${page.height}`,
        );
      }
      if (puzzle === 'ai' && page.target > MAX_AI_TARGET) {
        return fail('ai-pow target is outside the minable domain');
      }
      if (page.coinbase) {
        const fund = checkFundSplit(page.height, page.coinbase);
        if (!fund.ok) return fail(fund.reason ?? 'bad coinbase');
      }
    }

    if (checkpointsEnabled()) {
      const pinned = checkpointId(page.height);
      if (pinned !== undefined && pinned !== page.blockId) {
        return fail(
          `checkpoint mismatch at #${page.height}: expected ${pinned}`,
        );
      }
    }

    if (parent) {
      if (page.parent !== parent.blockId) {
        return fail('parent link mismatch');
      }
      if (page.height !== parent.height + 1n) {
        return fail(
          `height ${page.height} does not follow parent ${parent.height}`,
        );
      }
      if (puzzle === 'zk' || puzzle === 'ai') {
        const delta = blockWork(page.height, puzzle, page.target);
        if (page.accumulatedWork !== parent.accumulatedWork + delta) {
          return fail('accumulated work does not match puzzle work');
        }
      } else if (page.accumulatedWork <= parent.accumulatedWork) {
        return fail('accumulated work did not increase over parent');
      }
      if (chain && (puzzle === 'zk' || puzzle === 'ai')) {
        const target = checkTarget(chain, pageAsHeader(page, chain));
        if (target.status === 'mismatch') {
          return fail(`target ${target.got} != scheduled ${target.expected}`);
        }
        if (target.status === 'missing-anchor') {
          return fail('missing ASERT anchor median');
        }
      }
    }
    return ok;
  }
}
