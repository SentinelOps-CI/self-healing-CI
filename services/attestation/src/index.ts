export {
  AttestationService,
  buildCosignSignBlobArgv,
  buildCosignSignEnv,
  buildCosignVerifyBlobArgv,
  evaluatePolicyRule,
  generateSLSAProvenance,
  loadAttestationPolicy,
  resolveAttestationStore,
  storeAttestation,
  validateSLSASchema,
  verifyPolicyCompliance,
  verifySLSAProvenanceSemantics,
} from './attestation-service';
export type {
  AttestationConfig,
  AttestationOptions,
  AttestationPolicy,
  AttestationResult,
  AttestationStoreMode,
  AttestationStoreResult,
  BuildInfo,
  CosignSignature,
  PolicyRule,
  SLSAProvenance,
  StoredAttestationDocument,
  VerificationResult,
} from './types';
export {
  IN_TOTO_STATEMENT_TYPE,
  SLSA_PROVENANCE_PREDICATE_TYPE,
} from './types';

import { AttestationService } from './attestation-service';
export default AttestationService;
