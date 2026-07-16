import { log } from '@temporalio/activity';
import type { ProofStatus } from '../config/self-healing-env.js';
import { validateProofs as runProofValidation } from '../services/lean-proof-client.js';
import { withTracing } from '../services/tracing.js';
import { logger } from '../utils/logger.js';

export interface ValidateProofsInput {
  repository: string;
  headSha: string;
  branch: string;
  installationId?: number;
  /** When omitted, discovers proof files from the healing tip. */
  proofFiles?: string[];
  diagnosisProofFiles?: string[];
}

export interface ValidateProofsOutput {
  status: ProofStatus;
  success: boolean;
  validatedProofs: number;
  totalProofs: number;
  errors: string[];
  error: string | undefined;
  proofFiles: string[];
  requireProofs: boolean;
  satisfiesMergePolicy: boolean;
}

/**
 * Activity to validate formal proofs using Lean 4 (tri-state result).
 */
export async function validateProofs(
  input: ValidateProofsInput
): Promise<ValidateProofsOutput> {
  return withTracing(
    'validateProofs',
    {
      repository: input.repository,
      headSha: input.headSha,
      branch: input.branch,
    },
    async () => {
      const startTime = Date.now();
      const activityId = log.info('Validating proofs', {
        repository: input.repository,
        headSha: input.headSha,
        branch: input.branch,
        proofFiles: input.proofFiles,
      });

      try {
        const validationResult = await runProofValidation({
          repository: input.repository,
          headSha: input.headSha,
          branch: input.branch,
          installationId: input.installationId,
          proofFiles: input.proofFiles,
          diagnosisProofFiles: input.diagnosisProofFiles,
        });

        logger.info('Proof validation completed', {
          activityId,
          repository: input.repository,
          status: validationResult.status,
          success: validationResult.success,
          validatedProofs: validationResult.validatedProofs,
          totalProofs: validationResult.totalProofs,
          satisfiesMergePolicy: validationResult.satisfiesMergePolicy,
          duration: Date.now() - startTime,
        });

        return {
          status: validationResult.status,
          success: validationResult.success,
          validatedProofs: validationResult.validatedProofs,
          totalProofs: validationResult.totalProofs,
          errors: validationResult.errors,
          error: validationResult.error,
          proofFiles: validationResult.proofFiles,
          requireProofs: validationResult.requireProofs,
          satisfiesMergePolicy: validationResult.satisfiesMergePolicy,
        };
      } catch (error) {
        logger.error('Proof validation failed', {
          activityId,
          repository: input.repository,
          headSha: input.headSha,
          error: error instanceof Error ? error.message : 'Unknown error',
          duration: Date.now() - startTime,
        });

        return {
          status: 'failed',
          success: false,
          validatedProofs: 0,
          totalProofs: (input.proofFiles ?? []).length,
          errors: [error instanceof Error ? error.message : 'Unknown error'],
          error: error instanceof Error ? error.message : 'Unknown error',
          proofFiles: input.proofFiles ?? [],
          requireProofs: true,
          satisfiesMergePolicy: false,
        };
      }
    }
  );
}
