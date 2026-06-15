/** Consensus validation seam (index-only now; kernel-backed later). */

export {IndexValidator} from './validator.js';
export type {ParentRef, Validator, ValidationResult} from './validator.js';
export {
  computeBlockId,
  computeBlockIdBelts,
  computeBlockCommitment,
  storedBlockId,
  hashPair,
  leafHash,
} from './block-id.js';
export type {HashProofFn} from './block-id.js';
export {hashProof, HashProofNotImplementedError} from './hash-proof.js';
