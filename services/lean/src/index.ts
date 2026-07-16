export { LeanClient } from './lean-client.js';
export type { ValidateProofFilesRequest } from './lean-client.js';
export { discoverProofFiles } from './proof-discovery.js';
export type {
  ProofDiscoveryInput,
  ProofDiscoveryResult,
  ProofDiscoverySource,
} from './proof-discovery.js';
export {
  containsSorryOrAdmit,
  evaluateSorryPolicy,
  isSorryAllowed,
  stripLeanComments,
} from './sorry-policy.js';
export type { SorryPolicyDecision } from './sorry-policy.js';
export {
  DEFAULT_INVARIANTS,
  DEFAULT_LEAN_TEMPLATE,
  DEFAULT_PROOF_VALIDATION_CONFIG,
  LEAN_TACTICS,
  ProofStrategy,
} from './types/proofs.js';
export type {
  BoundarySpec,
  Invariant,
  ProofGenerationRequest,
  ProofGenerationResult,
  ProofValidationRequest,
  ProofValidationResult,
  Theorem,
} from './types/proofs.js';
