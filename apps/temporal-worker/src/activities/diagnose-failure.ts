import { ClaudeClient, FailureReportBuilder } from '@self-healing-ci/claude';
import { log } from '@temporalio/activity';
import { getCostCaps, getSelfHealingEnv } from '../config/self-healing-env.js';
import { mapRootCauseString } from '../lib/root-cause.js';
import { recordWorkflowCost } from '../services/metrics.js';
import { withTracing } from '../services/tracing.js';
import type { FailureData, TestFailure } from '../types/failure-data.js';
import { logger } from '../utils/logger.js';
import { RootCause } from '../workflows/self-healing-workflow.js';

export interface DiagnoseFailureInput {
  repository: string;
  workflowRunId: number;
  headSha: string;
  branch: string;
  installationId: number;
  actor?: string;
  failureData: FailureData;
  testFailure?: TestFailure;
}

export interface DiagnoseFailureResult {
  success: boolean;
  rootCause: RootCause;
  confidence: number;
  explanation: string;
  patch: string | undefined;
  error: string | undefined;
  tokensUsed?: number;
  model?: string;
}

/**
 * Activity to diagnose CI failures using Claude AI.
 * Supports optional cheap triage first-pass and hard token caps (fail-closed).
 */
export async function diagnoseFailure(
  input: DiagnoseFailureInput
): Promise<DiagnoseFailureResult> {
  return withTracing(
    'diagnoseFailure',
    {
      repository: input.repository,
      workflowRunId: input.workflowRunId,
      headSha: input.headSha,
    },
    async () => {
      const startTime = Date.now();
      const activityId = log.info('Diagnosing failure', {
        repository: input.repository,
        workflowRunId: input.workflowRunId,
        headSha: input.headSha,
        branch: input.branch,
      });

      const env = getSelfHealingEnv();
      const caps = getCostCaps();

      try {
        if (env.dryRun) {
          return {
            success: true,
            rootCause: RootCause.UNKNOWN,
            confidence: 0,
            explanation: 'SELF_HEALING_DRY_RUN: diagnosis skipped',
            patch: undefined,
            error: undefined,
            tokensUsed: 0,
          };
        }

        const apiKey = process.env['ANTHROPIC_API_KEY'] || '';
        if (!apiKey) {
          throw new Error('Missing ANTHROPIC_API_KEY');
        }

        const report = new FailureReportBuilder()
          .setMetadata(
            input.workflowRunId,
            input.repository,
            input.headSha,
            input.branch,
            input.actor || 'unknown',
            input.installationId
          )
          .setFailureContext(
            'workflow_failure',
            'github_actions',
            input.failureData.buildLogs.slice(0, 2000) || 'No build logs',
            undefined
          )
          .setLogs({
            workflowLogs: input.failureData.buildLogs,
            buildLogs: input.failureData.buildLogs,
            testLogs: input.testFailure?.output,
            errorLogs: input.testFailure?.error,
          })
          .setGitContext(
            input.failureData.baseSha,
            input.headSha,
            undefined,
            input.failureData.changedFiles,
            input.failureData.commitMessage,
            input.failureData.author
          )
          .setTestOutput({
            testResults: input.testFailure?.output,
            failedTests: [],
          })
          .setEnvironment({
            runner: input.failureData.runner,
            os: input.failureData.os,
            nodeVersion: input.failureData.nodeVersion,
            dependencies: input.failureData.dependencies,
          })
          .setMetrics({
            duration: input.failureData.duration,
            memoryUsage: input.failureData.memoryUsage,
            cpuUsage: input.failureData.cpuUsage,
            networkRequests: input.failureData.networkRequests,
          })
          .build();

        const client = new ClaudeClient(apiKey);
        let tokensUsed = 0;
        let modelUsed = caps.diagnosisModel;

        // Optional cheaper first-pass triage before full diagnose
        if (caps.triageFirst && caps.triageModel) {
          const triageBudget = Math.min(2048, caps.maxClaudeTokens);
          if (tokensUsed + triageBudget > caps.maxTokensPerRun) {
            throw new Error(
              `Token budget exceeded before triage (max ${caps.maxTokensPerRun})`
            );
          }
          const triage = await client.invokeWithFailureReport(report, {
            timeoutMs: 60_000,
            maxTokens: triageBudget,
            model: caps.triageModel,
          });
          tokensUsed += triage.tokensUsed;
          recordWorkflowCost({
            repository: input.repository,
            tokens: triage.tokensUsed,
            phase: 'triage',
            apiCalls: 1,
            service: 'claude',
          });

          const triageRc = mapRootCauseString(triage.response.rootCause);
          const triageConf = Math.min(
            1,
            Math.max(0, triage.response.confidence / 100)
          );
          if (triageRc === RootCause.UNKNOWN || triageConf < 0.25) {
            logger.info('Triage skipped full diagnosis', {
              activityId,
              triageRc,
              triageConf,
              tokensUsed,
            });
            return {
              success: true,
              rootCause: RootCause.UNKNOWN,
              confidence: triageConf,
              explanation: `Triage (${caps.triageModel}): ${triage.response.explanation}`,
              patch: undefined,
              error: undefined,
              tokensUsed,
              model: caps.triageModel,
            };
          }
        }

        const diagnoseBudget = Math.min(
          caps.maxClaudeTokens,
          caps.maxTokensPerRun - tokensUsed
        );
        if (diagnoseBudget <= 0) {
          throw new Error(
            `Token budget exhausted (max ${caps.maxTokensPerRun} per run)`
          );
        }

        const result = await client.invokeWithFailureReport(report, {
          timeoutMs: 120_000,
          maxTokens: diagnoseBudget,
          model: caps.diagnosisModel,
        });
        tokensUsed += result.tokensUsed;
        modelUsed = result.model;

        recordWorkflowCost({
          repository: input.repository,
          tokens: result.tokensUsed,
          phase: 'diagnose',
          apiCalls: 1,
          service: 'claude',
        });

        if (tokensUsed > caps.maxTokensPerRun) {
          throw new Error(
            `Token budget exceeded after diagnose (${tokensUsed} > ${caps.maxTokensPerRun})`
          );
        }

        const rawRc = result.response.rootCause;
        const confidence01 = Math.min(
          1,
          Math.max(0, result.response.confidence / 100)
        );
        let rootCause = mapRootCauseString(rawRc);
        if (confidence01 < 0.3) {
          rootCause = RootCause.UNKNOWN;
        }

        logger.info('Failure diagnosis completed', {
          activityId,
          repository: input.repository,
          rootCause,
          confidence: confidence01,
          tokensUsed,
          model: modelUsed,
          duration: Date.now() - startTime,
        });

        return {
          success: true,
          rootCause,
          confidence: confidence01,
          explanation: result.response.explanation,
          patch: result.response.patch,
          error: undefined,
          tokensUsed,
          model: modelUsed,
        };
      } catch (error) {
        logger.error('Failure diagnosis failed', {
          activityId,
          repository: input.repository,
          workflowRunId: input.workflowRunId,
          error: error instanceof Error ? error.message : 'Unknown error',
          duration: Date.now() - startTime,
        });

        return {
          success: false,
          rootCause: RootCause.UNKNOWN,
          confidence: 0,
          explanation: error instanceof Error ? error.message : 'Unknown error',
          error: error instanceof Error ? error.message : 'Unknown error',
          patch: undefined,
        };
      }
    }
  );
}
