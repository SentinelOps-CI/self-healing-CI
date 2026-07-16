import { log } from '@temporalio/activity';
import { MorphClient } from '@self-healing-ci/morph';
import { getSelfHealingEnv } from '../config/self-healing-env.js';
import { applyUnifiedDiffOnGitHub } from '../services/github-healing-patch.js';
import { logger } from '../utils/logger.js';
import { RootCause } from '../workflows/self-healing-workflow.js';
import { mapMorphApplyResult } from './morph-tip.js';

export interface ApplyPatchInput {
  repository: string;
  headSha: string;
  branch: string;
  patch: string;
  rootCause: RootCause;
  installationId: number;
  workflowRunId: number;
}

export interface ApplyPatchResult {
  success: boolean;
  /** Healing branch tip after the patch. */
  branch?: string;
  /** Commit SHA of the healing tip (tests must run against this). */
  headSha?: string;
  /** @deprecated Prefer headSha. */
  patchSha?: string;
  filesChanged?: string[];
  error?: string;
}

export { mapMorphApplyResult } from './morph-tip.js';

/**
 * Activity to apply patches (Morph client when configured, otherwise GitHub branch + PR).
 * On success, returns `{ branch, headSha }` of the healing tip.
 */
export async function applyPatch(
  input: ApplyPatchInput
): Promise<ApplyPatchResult> {
  const startTime = Date.now();
  const activityId = log.info('Applying patch', {
    repository: input.repository,
    headSha: input.headSha,
    branch: input.branch,
    rootCause: input.rootCause,
  });

  const env = getSelfHealingEnv();
  const healingBranch = `self-healing-ci/${input.workflowRunId}-${input.headSha.substring(0, 7)}`;

  try {
    if (env.dryRun) {
      logger.info('Dry run: skipping patch application', { activityId });
      return {
        success: true,
        branch: healingBranch,
        headSha: input.headSha,
        patchSha: 'dry-run',
      };
    }

    if (!input.patch?.trim()) {
      return { success: false, error: 'Empty patch' };
    }

    if (env.patchBackend === 'morph') {
      const morph = MorphClient.fromEnv();
      if (!morph) {
        return {
          success: false,
          error: 'PATCH_BACKEND=morph requires MORPH_API_KEY',
        };
      }

      const result = await morph.applyPatch({
        repository: input.repository,
        headSha: input.headSha,
        branch: input.branch,
        patch: input.patch,
        rootCause: input.rootCause,
        installationId: input.installationId,
        maxRetries: 2,
        healingBranch,
      });

      return mapMorphApplyResult(result, healingBranch);
    }

    const gh = await applyUnifiedDiffOnGitHub({
      repository: input.repository,
      installationId: input.installationId,
      baseBranch: input.branch,
      healingBranch,
      headSha: input.headSha,
      unifiedDiff: input.patch,
      workflowRunId: input.workflowRunId,
    });

    if (!gh.success || !gh.headSha || !gh.branch) {
      return { success: false, error: gh.error || 'GitHub patch failed' };
    }

    logger.info('Patch applied successfully', {
      activityId,
      repository: input.repository,
      branch: gh.branch,
      headSha: gh.headSha,
      filesChanged: gh.filesChanged,
      duration: Date.now() - startTime,
    });

    return {
      success: true,
      branch: gh.branch,
      headSha: gh.headSha,
      patchSha: gh.headSha,
      filesChanged: gh.filesChanged,
    };
  } catch (error) {
    logger.error('Patch application failed', {
      activityId,
      repository: input.repository,
      headSha: input.headSha,
      error: error instanceof Error ? error.message : 'Unknown error',
      duration: Date.now() - startTime,
    });

    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}
