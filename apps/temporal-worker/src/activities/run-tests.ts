import { log } from '@temporalio/activity';
import { parseMaxDiagnosisRetries } from '../config/self-healing-env.js';
import { executeTests } from '../services/test-execution.js';
import { logger } from '../utils/logger.js';

export interface RunTestsInput {
  repository: string;
  /** Healing tip SHA (not the original failing commit). */
  headSha: string;
  /** Healing branch name. */
  branch: string;
  /** Defaults to SELF_HEALING_TEST_COMMAND or `pnpm test`. */
  testCommand?: string;
  timeoutMs?: number;
  /**
   * How many diagnosis→patch→test loops have already completed (0 = first test after initial diagnose).
   * Used with SELF_HEALING_MAX_DIAGNOSIS_RETRIES to set retryDiagnosis.
   */
  diagnosisAttempt?: number;
}

export interface RunTestsResult {
  success: boolean;
  output: string | undefined;
  error: string | undefined;
  duration: number;
  retryDiagnosis: boolean | undefined;
}

const INFRA_FAILURE_RE =
  /timeout|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|docker|unavailable|disabled|not configured|no test backend|Invalid healing headSha|Failed to sync workdir|metacharacter|allowlisted|empty argv/i;

/**
 * Non-infra test failures may trigger another diagnose loop when under the retry cap.
 */
export function isEligibleForDiagnosisRetry(
  success: boolean,
  error: string | undefined,
  diagnosisAttempt: number,
  maxRetries: number = parseMaxDiagnosisRetries()
): boolean {
  if (success) {
    return false;
  }
  if (diagnosisAttempt >= maxRetries) {
    return false;
  }
  if (error && INFRA_FAILURE_RE.test(error)) {
    return false;
  }
  return true;
}

/**
 * Activity to run tests against the patched healing tip.
 */
export async function runTests(input: RunTestsInput): Promise<RunTestsResult> {
  const startTime = Date.now();
  const timeoutMs =
    input.timeoutMs ??
    parseInt(process.env['SELF_HEALING_TEST_TIMEOUT_MS'] || '600000', 10);
  const testCommand =
    input.testCommand ||
    process.env['SELF_HEALING_TEST_COMMAND'] ||
    'pnpm test';
  const diagnosisAttempt = input.diagnosisAttempt ?? 0;

  const activityId = log.info('Running tests', {
    repository: input.repository,
    headSha: input.headSha,
    branch: input.branch,
    testCommand,
    diagnosisAttempt,
  });

  try {
    const testResult = await executeTests({
      repository: input.repository,
      headSha: input.headSha,
      branch: input.branch,
      testCommand,
      timeoutMs,
    });

    const retryDiagnosis = isEligibleForDiagnosisRetry(
      testResult.success,
      testResult.error,
      diagnosisAttempt
    );

    logger.info('Tests completed', {
      activityId,
      repository: input.repository,
      success: testResult.success,
      duration: testResult.duration,
      retryDiagnosis,
    });

    return {
      success: testResult.success,
      output: testResult.output || undefined,
      error: testResult.error || undefined,
      duration: testResult.duration,
      retryDiagnosis,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    const retryDiagnosis = isEligibleForDiagnosisRetry(
      false,
      message,
      diagnosisAttempt
    );

    logger.error('Test execution failed', {
      activityId,
      repository: input.repository,
      headSha: input.headSha,
      error: message,
      duration: Date.now() - startTime,
      retryDiagnosis,
    });

    return {
      success: false,
      output: undefined,
      error: message,
      duration: Date.now() - startTime,
      retryDiagnosis,
    };
  }
}
