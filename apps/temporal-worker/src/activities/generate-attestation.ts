import { AttestationService } from '@self-healing-ci/attestation';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { log } from '@temporalio/activity';
import { getSelfHealingEnv } from '../config/self-healing-env.js';
import { withTracing } from '../services/tracing.js';
import { logger } from '../utils/logger.js';

export interface GenerateAttestationInput {
  repository: string;
  headSha: string;
  branch: string;
  workflowId?: string;
  workflowRunId?: number;
}

export interface GenerateAttestationResult {
  skipped: boolean;
  success: boolean;
  /** When true, merge must not proceed (verify failed). */
  blocksMerge: boolean;
  storeMode?: string;
  slsaVerified?: boolean;
  cosignVerified?: boolean;
  policyVerified?: boolean;
  durationMs: number;
  error?: string;
}

/**
 * Optional gate: produce and verify SLSA/cosign attestation for the healing commit.
 * Enabled only when SELF_HEALING_ATTESTATION=true; blocks merge if verification fails.
 */
export async function generateAttestation(
  input: GenerateAttestationInput
): Promise<GenerateAttestationResult> {
  return withTracing(
    'generateAttestation',
    {
      repository: input.repository,
      headSha: input.headSha,
      branch: input.branch,
    },
    async () => {
      const startTime = Date.now();
      log.info('generateAttestation', {
        repository: input.repository,
        headSha: input.headSha,
      });

      const env = getSelfHealingEnv();
      if (!env.attestationEnabled) {
        return {
          skipped: true,
          success: true,
          blocksMerge: false,
          durationMs: Date.now() - startTime,
        };
      }

      if (env.dryRun) {
        return {
          skipped: true,
          success: true,
          blocksMerge: false,
          durationMs: Date.now() - startTime,
        };
      }

      const cosignKeyPath = process.env['COSIGN_KEY_PATH']?.trim();
      if (!cosignKeyPath) {
        return {
          skipped: false,
          success: false,
          blocksMerge: true,
          durationMs: Date.now() - startTime,
          error:
            'SELF_HEALING_ATTESTATION=true requires COSIGN_KEY_PATH (and ATTESTATION_STORE)',
        };
      }

      let outputPath: string | undefined;
      try {
        outputPath = await mkdtemp(path.join(tmpdir(), 'attest-'));
        const buildId =
          input.workflowId ||
          `heal-${input.workflowRunId ?? 'run'}-${input.headSha.slice(0, 12)}`;
        const artifactDigest = createHash('sha256')
          .update(`${input.repository}@${input.headSha}`)
          .digest('hex');

        const service = new AttestationService({
          buildInfo: {
            repository: input.repository,
            commit: input.headSha,
            branch: input.branch,
            buildId,
            buildType: 'https://self-healing-ci.dev/buildTypes/heal@v1',
            externalParameters: {
              repository: input.repository,
              commit: input.headSha,
              branch: input.branch,
            },
            internalParameters: {},
            dependencies: [],
            artifacts: [
              {
                uri: `git+https://github.com/${input.repository}@${input.headSha}`,
                digest: { sha256: artifactDigest },
              },
            ],
            byproducts: [],
          },
          config: {
            slsaVersion: '1.0',
            builderId:
              process.env['ATTESTATION_BUILDER_ID']?.trim() ||
              'https://self-healing-ci.dev/builder/temporal-worker@v1',
            buildType: 'https://self-healing-ci.dev/buildTypes/heal@v1',
            cosignKeyPath,
            cosignPassword: process.env['COSIGN_PASSWORD'] || '',
            policyPath:
              process.env['ATTESTATION_POLICY_PATH']?.trim() ||
              path.join(outputPath, 'policy.json'),
            attestationTypes: ['slsa-provenance', 'cosign-signature'],
            verificationEnabled: true,
            storeMode: (process.env['ATTESTATION_STORE']
              ?.trim()
              .toLowerCase() || 'local') as 'local' | 'oci' | 'opa',
            registryUrl: process.env['ATTESTATION_REGISTRY_URL']?.trim(),
            registryToken: process.env['ATTESTATION_REGISTRY_TOKEN']?.trim(),
            registryUsername:
              process.env['ATTESTATION_REGISTRY_USERNAME']?.trim(),
            registryPassword:
              process.env['ATTESTATION_REGISTRY_PASSWORD']?.trim(),
          },
          outputPath,
          verifyOnly: false,
        });

        const result = await service.generateAttestation();
        const verification = result.verification;
        const blocksMerge =
          !result.success ||
          verification.errors.length > 0 ||
          !verification.slsaVerified ||
          !verification.cosignVerified;

        logger.info('Attestation completed', {
          repository: input.repository,
          blocksMerge,
          storeMode: result.store.mode,
          slsaVerified: verification.slsaVerified,
          cosignVerified: verification.cosignVerified,
          policyVerified: verification.policyVerified,
        });

        return {
          skipped: false,
          success: !blocksMerge,
          blocksMerge,
          storeMode: result.store.mode,
          slsaVerified: verification.slsaVerified,
          cosignVerified: verification.cosignVerified,
          policyVerified: verification.policyVerified,
          durationMs: Date.now() - startTime,
          error: blocksMerge
            ? verification.errors.join('; ') ||
              'Attestation verification failed'
            : undefined,
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Unknown error';
        logger.error('Attestation failed', {
          repository: input.repository,
          error: message,
        });
        return {
          skipped: false,
          success: false,
          blocksMerge: true,
          durationMs: Date.now() - startTime,
          error: message,
        };
      } finally {
        if (outputPath) {
          await rm(outputPath, { recursive: true, force: true }).catch(() => {
            /* best-effort cleanup */
          });
        }
      }
    }
  );
}
