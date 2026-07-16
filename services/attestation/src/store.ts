import fs from 'fs-extra';
import path from 'path';
import type {
  AttestationConfig,
  AttestationStoreMode,
  AttestationStoreResult,
  CosignSignature,
  SLSAProvenance,
  StoredAttestationDocument,
} from './types';

export interface ResolvedAttestationStore {
  mode: AttestationStoreMode;
  registryUrl?: string;
  registryToken?: string;
  registryUsername?: string;
  registryPassword?: string;
}

export interface StoreAttestationInput {
  slsaProvenance: SLSAProvenance;
  cosignSignature: CosignSignature;
  repository: string;
  commit: string;
  buildId: string;
  outputPath: string;
  store: ResolvedAttestationStore;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

type EnvLike = Record<string, string | undefined>;

/**
 * Resolve store mode from options + env.
 *
 * - ATTESTATION_STORE=local → disk only (never labeled as OPA/OCI registry)
 * - ATTESTATION_STORE=oci|opa → requires ATTESTATION_REGISTRY_URL (+ auth)
 */
export function resolveAttestationStore(
  config: Pick<
    AttestationConfig,
    | 'storeMode'
    | 'registryUrl'
    | 'registryToken'
    | 'registryUsername'
    | 'registryPassword'
  >,
  env: EnvLike = process.env as EnvLike
): ResolvedAttestationStore {
  const modeRaw = (config.storeMode ?? env['ATTESTATION_STORE'] ?? '')
    .toString()
    .trim()
    .toLowerCase();

  if (modeRaw !== 'local' && modeRaw !== 'oci' && modeRaw !== 'opa') {
    throw new Error(
      'ATTESTATION_STORE must be explicitly set to "local", "oci", or "opa". ' +
        'Local disk storage is never advertised as an OPA or OCI registry.'
    );
  }

  const mode = modeRaw as AttestationStoreMode;

  if (mode === 'local') {
    return { mode: 'local' };
  }

  const registryUrl = (
    config.registryUrl ??
    env['ATTESTATION_REGISTRY_URL'] ??
    ''
  ).trim();

  if (!registryUrl) {
    throw new Error(
      `ATTESTATION_REGISTRY_URL is required when ATTESTATION_STORE=${mode}`
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(registryUrl);
  } catch {
    throw new Error('ATTESTATION_REGISTRY_URL must be a valid absolute URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('ATTESTATION_REGISTRY_URL must use http or https');
  }

  return {
    mode,
    registryUrl: registryUrl.replace(/\/$/, ''),
    registryToken:
      config.registryToken ?? env['ATTESTATION_REGISTRY_TOKEN'] ?? undefined,
    registryUsername:
      config.registryUsername ??
      env['ATTESTATION_REGISTRY_USERNAME'] ??
      undefined,
    registryPassword:
      config.registryPassword ??
      env['ATTESTATION_REGISTRY_PASSWORD'] ??
      undefined,
  };
}

function buildAuthHeaders(
  store: ResolvedAttestationStore
): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
  };

  if (store.registryToken) {
    headers['authorization'] = `Bearer ${store.registryToken}`;
  } else if (store.registryUsername && store.registryPassword) {
    const token = Buffer.from(
      `${store.registryUsername}:${store.registryPassword}`,
      'utf8'
    ).toString('base64');
    headers['authorization'] = `Basic ${token}`;
  }

  return headers;
}

function buildDocument(
  input: StoreAttestationInput
): StoredAttestationDocument {
  const clock = input.now ?? (() => new Date());
  return {
    slsaProvenance: input.slsaProvenance,
    cosignSignature: input.cosignSignature,
    metadata: {
      repository: input.repository,
      commit: input.commit,
      timestamp: clock().toISOString(),
      buildId: input.buildId,
    },
  };
}

async function storeLocal(
  input: StoreAttestationInput,
  document: StoredAttestationDocument
): Promise<AttestationStoreResult> {
  const safeId = input.buildId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const dir = path.join(input.outputPath, 'attestations');
  await fs.ensureDir(dir);
  const attestationPath = path.join(dir, `${safeId}.json`);
  await fs.writeJson(attestationPath, document, { spaces: 2 });

  return {
    mode: 'local',
    path: attestationPath,
  };
}

/**
 * Push attestation JSON to an OCI registry HTTP endpoint.
 * Expects ATTESTATION_REGISTRY_URL to accept PUT/POST of the attestation blob
 * at `{url}/v2/attestations/{buildId}` (ORAS-style companion API) or the bare URL.
 */
async function storeOci(
  input: StoreAttestationInput,
  document: StoredAttestationDocument
): Promise<AttestationStoreResult> {
  const fetchFn = input.fetchImpl ?? fetch;
  const base = input.store.registryUrl!;
  const safeId = encodeURIComponent(input.buildId);
  const location = `${base}/v2/attestations/${safeId}`;

  const response = await fetchFn(location, {
    method: 'PUT',
    headers: {
      ...buildAuthHeaders(input.store),
      'content-type': 'application/vnd.in-toto+json',
    },
    body: JSON.stringify(document),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `OCI registry store failed (${response.status}): ${body.slice(0, 200)}`
    );
  }

  return { mode: 'oci', location };
}

/**
 * Push attestation as OPA data via the OPA REST Data API.
 * PUT `{ATTESTATION_REGISTRY_URL}/v1/data/attestations/{buildId}`
 */
async function storeOpa(
  input: StoreAttestationInput,
  document: StoredAttestationDocument
): Promise<AttestationStoreResult> {
  const fetchFn = input.fetchImpl ?? fetch;
  const base = input.store.registryUrl!;
  const safeId = encodeURIComponent(input.buildId);
  const location = `${base}/v1/data/attestations/${safeId}`;

  const response = await fetchFn(location, {
    method: 'PUT',
    headers: buildAuthHeaders(input.store),
    body: JSON.stringify(document),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `OPA bundle/data API store failed (${response.status}): ${body.slice(0, 200)}`
    );
  }

  return { mode: 'opa', location };
}

/**
 * Persist attestation according to resolved store mode.
 * Never labels a local write as an OPA/OCI registry operation.
 */
export async function storeAttestation(
  input: StoreAttestationInput
): Promise<AttestationStoreResult> {
  const document = buildDocument(input);

  switch (input.store.mode) {
    case 'local':
      return storeLocal(input, document);
    case 'oci':
      return storeOci(input, document);
    case 'opa':
      return storeOpa(input, document);
    default: {
      const _exhaustive: never = input.store.mode;
      throw new Error(`Unsupported attestation store mode: ${_exhaustive}`);
    }
  }
}
