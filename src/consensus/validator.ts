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
import type {Page} from '../primitives/page.js';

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
  validate(page: Page, parent?: ParentRef): ValidationResult;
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
const SUPPORTED_VERSIONS = new Set([1]);

/**
 * Index-only validator: everything checkable without the Hoon kernel. Trusts
 * the network's PoW (we cannot verify the STARK), so this guards against
 * malformed/inconsistent data and chain-linkage errors, not invalid work.
 */
export class IndexValidator implements Validator {
  validate(page: Page, parent?: ParentRef): ValidationResult {
    if (!SUPPORTED_VERSIONS.has(page.version)) {
      return fail(`unsupported page version ${page.version}`);
    }
    if (!isValidDigest(page.blockId)) return fail('block-id is not a digest');
    if (!isValidDigest(page.parent)) return fail('parent is not a digest');
    if (page.accumulatedWork <= 0n)
      return fail('non-positive accumulated work');
    if (page.target <= 0n) return fail('non-positive target');

    if (parent) {
      if (page.parent !== parent.blockId) {
        return fail('parent link mismatch');
      }
      if (page.height !== parent.height + 1n) {
        return fail(
          `height ${page.height} does not follow parent ${parent.height}`,
        );
      }
      if (page.accumulatedWork <= parent.accumulatedWork) {
        return fail('accumulated work did not increase over parent');
      }
    }
    return ok;
  }
}
