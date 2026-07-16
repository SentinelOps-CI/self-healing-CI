/** in-toto Statement/v1 + SLSA provenance v1 predicate */
export const IN_TOTO_STATEMENT_TYPE =
  'https://in-toto.io/Statement/v1' as const;
export const SLSA_PROVENANCE_PREDICATE_TYPE =
  'https://slsa.dev/provenance/v1' as const;

export interface ResourceDescriptor {
  uri: string;
  digest: Record<string, string>;
  name?: string;
  downloadLocation?: string;
  mediaType?: string;
}

export interface SLSASubject {
  name: string;
  digest: Record<string, string>;
}

export interface SLSABuildDefinition {
  buildType: string;
  externalParameters: Record<string, unknown>;
  internalParameters?: Record<string, unknown>;
  resolvedDependencies?: ResourceDescriptor[];
}

export interface SLSARunDetails {
  builder: {
    id: string;
    version?: Record<string, string>;
    builderDependencies?: ResourceDescriptor[];
  };
  metadata?: {
    invocationId?: string;
    startedOn?: string;
    finishedOn?: string;
  };
  byproducts?: ResourceDescriptor[];
}

/**
 * SLSA v1 provenance as an in-toto Statement.
 * @see https://slsa.dev/spec/v1.0/provenance
 */
export interface SLSAProvenance {
  _type: typeof IN_TOTO_STATEMENT_TYPE;
  subject: SLSASubject[];
  predicateType: typeof SLSA_PROVENANCE_PREDICATE_TYPE;
  predicate: {
    buildDefinition: SLSABuildDefinition;
    runDetails: SLSARunDetails;
  };
}

export interface CosignSignature {
  signature: string;
  payload: string;
  certificate: string;
  chain: string[];
  timestamp: string;
}

export type AttestationStoreMode = 'local' | 'oci' | 'opa';

export interface AttestationStoreResult {
  mode: AttestationStoreMode;
  /** Local filesystem path when mode is local */
  path?: string;
  /** Remote location / response URL when mode is oci or opa */
  location?: string;
}

export interface AttestationResult {
  success: boolean;
  slsaProvenance: SLSAProvenance;
  cosignSignature: CosignSignature;
  store: AttestationStoreResult;
  metadata: {
    repository: string;
    commit: string;
    branch: string;
    timestamp: string;
    buildId: string;
    builderId: string;
  };
  artifacts: Array<{
    uri: string;
    digest: Record<string, string>;
    attestations: Array<{
      type: string;
      data: unknown;
    }>;
  }>;
  verification: {
    slsaVerified: boolean;
    cosignVerified: boolean;
    policyVerified: boolean;
    errors: string[];
  };
}

export interface AttestationConfig {
  slsaVersion: string;
  builderId: string;
  buildType: string;
  cosignKeyPath: string;
  cosignPassword: string;
  policyPath: string;
  attestationTypes: string[];
  verificationEnabled: boolean;
  /**
   * Explicit store mode. Prefer env via resolveAttestationStore().
   * local = disk only; oci/opa require registryUrl (+ auth).
   */
  storeMode?: AttestationStoreMode;
  /** Required for oci and opa modes (ATTESTATION_REGISTRY_URL). */
  registryUrl?: string;
  registryToken?: string;
  registryUsername?: string;
  registryPassword?: string;
}

export interface BuildInfo {
  repository: string;
  commit: string;
  branch: string;
  buildId: string;
  buildType: string;
  externalParameters: Record<string, unknown>;
  internalParameters: Record<string, unknown>;
  dependencies: ResourceDescriptor[];
  artifacts: Array<{
    uri: string;
    digest: Record<string, string>;
  }>;
  byproducts: ResourceDescriptor[];
}

export interface AttestationOptions {
  buildInfo: BuildInfo;
  config: AttestationConfig;
  outputPath: string;
  verifyOnly: boolean;
  /** Optional clock for deterministic tests */
  now?: () => Date;
  /** Injected fetch for remote store modes */
  fetchImpl?: typeof fetch;
  /** Injected cosign runner (defaults to execFileAsync) */
  execCosign?: (
    args: readonly string[],
    env: NodeJS.ProcessEnv
  ) => Promise<{ stdout: string; stderr: string }>;
}

export interface VerificationResult {
  success: boolean;
  slsaVerified: boolean;
  cosignVerified: boolean;
  policyVerified: boolean;
  errors: string[];
  warnings: string[];
  details: {
    provenanceVerified: boolean;
    signatureVerified: boolean;
    policyCompliant: boolean;
    dependenciesVerified: boolean;
  };
}

export interface PolicyRule {
  name: string;
  type: 'allow' | 'deny' | 'require';
  conditions: Array<{
    field: string;
    operator: 'equals' | 'contains' | 'regex' | 'in';
    value: unknown;
  }>;
  message: string;
}

export interface AttestationPolicy {
  version: string;
  rules: PolicyRule[];
  metadata: {
    name: string;
    description: string;
    version: string;
    createdBy: string;
    createdAt: string;
  };
}

export interface StoredAttestationDocument {
  slsaProvenance: SLSAProvenance;
  cosignSignature: CosignSignature;
  metadata: {
    repository: string;
    commit: string;
    timestamp: string;
    buildId?: string;
  };
}
