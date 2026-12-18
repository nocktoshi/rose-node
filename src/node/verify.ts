/**
 * Chain verification.
 *
 * {@link verifyChain} is an offline, always-available consistency check over
 * the locally indexed chain: walking parent links down from the tip it
 * confirms height succession, monotonic accumulated work, canonical alignment,
 * and (optionally) that each stored body round-trips to its block-id. It needs
 * no network and catches parse/index/storage bugs.
 *
 * For an *independent* cross-check against the canonical network, see
 * {@link ./crosscheck.ts} (gRPC v2 oracle).
 */

import {blockWork} from '../consensus/constants.js';
import {checkTarget, indexChainState} from '../consensus/chain-state.js';
import {parseHeardBlock} from '../primitives/index.js';
import type {BlockStore} from '../storage/index.js';

export interface ChainCheckOptions {
  /** Stop after walking this many blocks down from the tip. */
  readonly maxDepth?: number;
  /** Re-parse each stored body and confirm it matches its block-id (default true). */
  readonly checkBodies?: boolean;
}

export interface ChainCheckResult {
  readonly ok: boolean;
  /** Number of blocks walked. */
  readonly checked: number;
  /** Lowest contiguous height reached. */
  readonly fromHeight: bigint;
  /** Tip height. */
  readonly toHeight: bigint;
  /** Human-readable problems found (empty when ok). */
  readonly issues: string[];
}

export const verifyChain = (
  store: BlockStore,
  options: ChainCheckOptions = {},
): ChainCheckResult => {
  const checkBodies = options.checkBodies ?? true;
  const maxDepth = options.maxDepth ?? Number.MAX_SAFE_INTEGER;
  const issues: string[] = [];

  const tip = store.getTip();
  if (!tip) {
    return {ok: true, checked: 0, fromHeight: 0n, toHeight: 0n, issues};
  }
  indexChainState(store, tip.height);

  let cur = store.getHeader(tip.blockId);
  const toHeight = cur?.height ?? tip.height;
  let fromHeight = toHeight;
  let checked = 0;

  while (cur && checked < maxDepth) {
    const at = `#${cur.height} ${cur.blockId.slice(-8)}`;
    fromHeight = cur.height;
    checked += 1;

    if (store.getCanonicalId(cur.height) !== cur.blockId) {
      issues.push(`${at}: not canonical at its height`);
    }

    if (checkBodies) {
      const body = store.getBody(cur.blockId);
      if (!body) {
        issues.push(`${at}: body missing`);
      } else {
        try {
          if (parseHeardBlock(body).blockId !== cur.blockId) {
            issues.push(`${at}: stored body does not match block-id`);
          }
        } catch {
          issues.push(`${at}: stored body is unparseable`);
        }
      }
    }

    const parent = store.getHeader(cur.parent);
    if (parent) {
      if (cur.height !== parent.height + 1n) {
        issues.push(`${at}: height does not follow parent #${parent.height}`);
      }
      if (cur.puzzle === 'zk' || cur.puzzle === 'ai') {
        const delta = blockWork(cur.height, cur.puzzle, cur.target);
        if (cur.accumulatedWork !== parent.accumulatedWork + delta) {
          issues.push(`${at}: accumulated work does not match puzzle work`);
        }
      } else if (cur.accumulatedWork <= parent.accumulatedWork) {
        issues.push(`${at}: accumulated work did not increase over parent`);
      }
      if (cur.puzzle === 'zk' || cur.puzzle === 'ai') {
        const target = checkTarget(store, cur);
        if (target.status === 'mismatch') {
          issues.push(
            `${at}: target ${target.got} != scheduled ${target.expected}`,
          );
        } else if (target.status === 'missing-anchor') {
          issues.push(`${at}: missing ASERT anchor median`);
        }
      }
    }
    cur = parent;
  }

  return {ok: issues.length === 0, checked, fromHeight, toHeight, issues};
};
