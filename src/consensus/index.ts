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
export type {BlockIdResult, BlockCheck} from './block-verify.js';
export {bodyHasProof, verifyIncomingBlock} from './incoming.js';
export type {IncomingTx} from './incoming.js';
export {proofToPow, digestToAtom} from './hash-proof.js';
export {verifyPow} from './pow.js';
export type {PowCheckResult} from './pow.js';
