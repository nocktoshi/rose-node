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
export {hashProof} from './hash-proof.js';
export {verifyBlockId, verifyBlockBody} from './block-verify.js';
export type {BlockIdResult} from './block-verify.js';
