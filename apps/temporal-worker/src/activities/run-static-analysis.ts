import {
  StaticAnalysisService,
  Severity,
  ToolType,
  createDefaultAnalysisConfig,
} from '@self-healing-ci/static-analysis';
import { log } from '@temporalio/activity';
import { getSelfHealingEnv } from '../config/self-healing-env.js';
import { withTracing } from '../services/tracing.js';
import { logger } from '../utils/logger.js';

export interface RunStaticAnalysisInput {
  repository: string;
  headSha: string;
  branch: string;
  /** Checkout to scan; defaults to SELF_HEALING_TEST_WORKDIR or cwd. */
  workingDirectory?: string;
}

export interface RunStaticAnalysisResult {
  skipped: boolean;
  success: boolean;
  /** When true, merge must not proceed. */
  blocksMerge: boolean;
  highSeverityCount: number;
  criticalSeverityCount: number;
  totalIssues: number;
  blockingIssueCount: number;
  durationMs: number;
  error?: string;
}

function resolveWorkingDirectory(explicit?: string): string {
  const fromInput = explicit?.trim();
  if (fromInput) {
    return fromInput;
  }
  const fromEnv = process.env['SELF_HEALING_TEST_WORKDIR']?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  return process.cwd();
}

/**
 * Optional gate: static analysis on the healing tip.
 * Enabled only when SELF_HEALING_STATIC_ANALYSIS=true; blocks merge on high+ findings.
 */
export async function runStaticAnalysis(
  input: RunStaticAnalysisInput
): Promise<RunStaticAnalysisResult> {
  return withTracing(
    'runStaticAnalysis',
    {
      repository: input.repository,
      headSha: input.headSha,
      branch: input.branch,
    },
    async () => {
      const startTime = Date.now();
      log.info('runStaticAnalysis', {
        repository: input.repository,
        headSha: input.headSha,
      });

      const env = getSelfHealingEnv();
      if (!env.staticAnalysisEnabled) {
        return {
          skipped: true,
          success: true,
          blocksMerge: false,
          highSeverityCount: 0,
          criticalSeverityCount: 0,
          totalIssues: 0,
          blockingIssueCount: 0,
          durationMs: Date.now() - startTime,
        };
      }

      if (env.dryRun) {
        return {
          skipped: true,
          success: true,
          blocksMerge: false,
          highSeverityCount: 0,
          criticalSeverityCount: 0,
          totalIssues: 0,
          blockingIssueCount: 0,
          durationMs: Date.now() - startTime,
        };
      }

      try {
        const workingDirectory = resolveWorkingDirectory(
          input.workingDirectory
        );
        const toolsRaw =
          process.env['SELF_HEALING_STATIC_ANALYSIS_TOOLS']?.trim();
        const enabledTools = toolsRaw
          ? toolsRaw
              .split(',')
              .map(t => t.trim().toLowerCase())
              .filter(Boolean)
              .map(t => {
                if (t === 'eslint') return ToolType.ESLINT;
                if (t === 'clippy' || t === 'rust-clippy')
                  return ToolType.RUST_CLIPPY;
                if (t === 'ruff') return ToolType.RUFF;
                if (t === 'semgrep') return ToolType.SEMGREP;
                return undefined;
              })
              .filter((t): t is ToolType => t !== undefined)
          : [ToolType.ESLINT, ToolType.RUFF];

        const service = new StaticAnalysisService({
          repository: input.repository,
          branch: input.branch,
          commit: input.headSha,
          workingDirectory,
          config: createDefaultAnalysisConfig({
            enabledTools:
              enabledTools.length > 0 ? enabledTools : [ToolType.ESLINT],
            severityThreshold: Severity.HIGH,
            timeoutMs: 120_000,
          }),
        });

        const result = await service.analyze();
        const highSeverityCount = result.summary.bySeverity[Severity.HIGH] ?? 0;
        const criticalSeverityCount =
          result.summary.bySeverity[Severity.CRITICAL] ?? 0;
        const blocksMerge = service.shouldBlockMerge(result);

        logger.info('Static analysis completed', {
          repository: input.repository,
          blocksMerge,
          totalIssues: result.summary.totalIssues,
          highSeverityCount,
          criticalSeverityCount,
          durationMs: result.duration,
        });

        return {
          skipped: false,
          success: !blocksMerge,
          blocksMerge,
          highSeverityCount,
          criticalSeverityCount,
          totalIssues: result.summary.totalIssues,
          blockingIssueCount: result.blockingIssues.length,
          durationMs: Date.now() - startTime,
          error: blocksMerge
            ? service.getBlockingReason(result) ||
              'Static analysis found high+ severity issues'
            : undefined,
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Unknown error';
        logger.error('Static analysis failed', {
          repository: input.repository,
          error: message,
        });
        // Fail closed when the gate is enabled: cannot verify → block merge
        return {
          skipped: false,
          success: false,
          blocksMerge: true,
          highSeverityCount: 0,
          criticalSeverityCount: 0,
          totalIssues: 0,
          blockingIssueCount: 0,
          durationMs: Date.now() - startTime,
          error: message,
        };
      }
    }
  );
}
