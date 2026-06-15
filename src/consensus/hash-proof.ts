/**
 * `hash-proof` — the tip5 hash of a STARK proof (`hoon/common/ztd/four.hoon`).
 *
 * This is the Fiat-Shamir transcript hash: each `proof-data` object is turned
 * into a `hashable` and `hash-hashable`d to a digest, those digests are absorbed
 * into a tip5 sponge (16-element state, Montgomery space, rate padding), and the
 * sponge is then squeezed for 5 belts via the `tog` PRNG.
 *
 * It is the one heavy dependency of full block-id recomputation
 * ({@link ./block-id.ts}) — porting it faithfully requires the sponge
 * absorb/squeeze, the `tog` rng, and `hashable-proof-data` for all ten proof
 * variants (m-root, puzzle, comp-m, heights, codeword, evals, terms, poly,
 * m-pathbf, m-path) including the `mary`/`bpoly`/`fpoly` array algebra
 * (`change-step`, `bpoly-to-list`). Not yet implemented.
 *
 * Until it lands, the {@link ./block-id.ts computeBlockCommitment} (everything
 * except the proof) is available, and full `computeBlockId` works for proofless
 * pages (`pow=~`).
 */

import type {DigestBelts, NounTree} from '@nockchain/rose-ts/internal';

export class HashProofNotImplementedError extends Error {
  constructor() {
    super(
      'hash-proof (STARK Fiat-Shamir transcript) is not yet implemented; ' +
        'full block-id recompute of a block carrying a proof is unavailable',
    );
    this.name = 'HashProofNotImplementedError';
  }
}

/** Placeholder until the sponge/proof-object port lands. */
export const hashProof = (proof: NounTree): DigestBelts => {
  void proof;
  throw new HashProofNotImplementedError();
};
