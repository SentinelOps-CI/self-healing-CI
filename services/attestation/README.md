# `@self-healing-ci/attestation`

Supply-chain attestation: **SLSA v1** provenance (in-toto Statement), **cosign** signing via `execFile` (never shell strings), and explicit **store modes**.

## Capabilities

| Piece  | Behavior                                                                                                                                          |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cosign | `execFile('cosign', argv)` through `@self-healing-ci/exec-safe`. Password only via `COSIGN_PASSWORD` env.                                         |
| SLSA   | Emits `_type: https://in-toto.io/Statement/v1` + `predicateType: https://slsa.dev/provenance/v1` with `subject`, `buildDefinition`, `runDetails`. |
| Policy | Dot-path rules (`equals` / `contains` / `regex` / `in`) against provenance.                                                                       |
| Store  | See below — local disk is never labeled as an OPA/OCI registry.                                                                                   |

## Store modes

Set **`ATTESTATION_STORE`** explicitly:

| Value   | Behavior                                                                                    | Required                          |
| ------- | ------------------------------------------------------------------------------------------- | --------------------------------- |
| `local` | Write JSON under `{outputPath}/attestations/`                                               | none                              |
| `oci`   | `PUT {ATTESTATION_REGISTRY_URL}/v2/attestations/{buildId}` (`application/vnd.in-toto+json`) | `ATTESTATION_REGISTRY_URL` + auth |
| `opa`   | `PUT {ATTESTATION_REGISTRY_URL}/v1/data/attestations/{buildId}` (OPA data API)              | `ATTESTATION_REGISTRY_URL` + auth |

Auth (for `oci` / `opa`):

- `ATTESTATION_REGISTRY_TOKEN` → `Authorization: Bearer …`
- or `ATTESTATION_REGISTRY_USERNAME` + `ATTESTATION_REGISTRY_PASSWORD` → Basic

You can also pass `storeMode` / `registryUrl` / token fields on `AttestationConfig` (same semantics).

If `ATTESTATION_STORE` is unset or invalid, resolution **throws** — there is no silent “OPA registry” disk fallback.

## Usage

```ts
import { AttestationService } from '@self-healing-ci/attestation';

const service = new AttestationService({
  buildInfo: {
    /* repository, commit, artifacts with digests, … */
  },
  config: {
    slsaVersion: '1.0',
    builderId: 'https://github.com/example/builder',
    buildType: 'https://slsa.dev/buildTypes/v1',
    cosignKeyPath: '/keys/cosign.key',
    cosignPassword: process.env.COSIGN_PASSWORD ?? '',
    policyPath: '/policies/attestation.json',
    attestationTypes: ['slsa'],
    verificationEnabled: true,
    storeMode: 'local', // or rely on ATTESTATION_STORE
  },
  outputPath: './out/attestation',
  verifyOnly: false,
});

const result = await service.generateAttestation();
```

Pure helpers (unit-tested):

- `buildCosignSignBlobArgv` / `buildCosignVerifyBlobArgv`
- `generateSLSAProvenance` / `validateSLSASchema`
- `verifyPolicyCompliance`
- `resolveAttestationStore` / `storeAttestation`

## Scripts

```bash
pnpm --filter @self-healing-ci/attestation install
pnpm --filter @self-healing-ci/attestation run build
pnpm --filter @self-healing-ci/attestation test
```

## Notes

- Not wired into the Temporal self-healing workflow yet (optional gate comes later).
- Cosign binary must be on `PATH` for real sign/verify; tests inject `execCosign`.
