import {
  DifferentialFuzzingService,
  FuzzingTool,
  Language,
} from '@self-healing-ci/fuzzing';
import { log } from '@temporalio/activity';
import {
  getFuzzDurationMs,
  getSelfHealingEnv,
} from '../config/self-healing-env.js';
import { withTracing } from '../services/tracing.js';
import { logger } from '../utils/logger.js';

export interface RunFuzzingInput {
  repository: string;
  branch: string;
  /** Pre-patch (original failing) commit. */
  prePatchCommit: string;
  /** Post-patch healing tip. */
  postPatchCommit: string;
  /** Optional GitHub token for issue submission (feature-flagged in package). */
  githubToken?: string;
}

export interface RunFuzzingResult {
  skipped: boolean;
  success: boolean;
  /** When true, merge must not proceed (crash / regression / divergence). */
  blocksMerge: boolean;
  crashCount: number;
  regressionCount: number;
  divergenceCount: number;
  durationMs: number;
  error?: string;
}

/**
 * Optional gate: time-boxed differential fuzz smoke.
 * Enabled only when SELF_HEALING_FUZZ=true; blocks merge on crash/diff.
 */
export async function runFuzzing(
  input: RunFuzzingInput
): Promise<RunFuzzingResult> {
  return withTracing(
    'runFuzzing',
    {
      repository: input.repository,
      prePatchCommit: input.prePatchCommit,
      postPatchCommit: input.postPatchCommit,
    },
    async () => {
      const startTime = Date.now();
      log.info('runFuzzing', {
        repository: input.repository,
        prePatchCommit: input.prePatchCommit,
        postPatchCommit: input.postPatchCommit,
      });

      const env = getSelfHealingEnv();
      if (!env.fuzzEnabled) {
        return {
          skipped: true,
          success: true,
          blocksMerge: false,
          crashCount: 0,
          regressionCount: 0,
          divergenceCount: 0,
          durationMs: Date.now() - startTime,
        };
      }

      if (env.dryRun) {
        return {
          skipped: true,
          success: true,
          blocksMerge: false,
          crashCount: 0,
          regressionCount: 0,
          divergenceCount: 0,
          durationMs: Date.now() - startTime,
        };
      }

      if (!input.prePatchCommit || !input.postPatchCommit) {
        return {
          skipped: false,
          success: false,
          blocksMerge: true,
          crashCount: 0,
          regressionCount: 0,
          divergenceCount: 0,
          durationMs: Date.now() - startTime,
          error: 'Fuzzing requires prePatchCommit and postPatchCommit',
        };
      }

      try {
        const durationMs = getFuzzDurationMs();
        const toolsRaw = process.env['SELF_HEALING_FUZZ_TOOLS']?.trim();
        const parsedTools: FuzzingTool[] = [];
        if (toolsRaw) {
          for (const t of toolsRaw
            .split(',')
            .map(s => s.trim().toLowerCase())) {
            if (t === 'cargo-fuzz' || t === 'cargo') {
              parsedTools.push(FuzzingTool.CARGO_FUZZ);
            } else if (t === 'fuzzilli') {
              parsedTools.push(FuzzingTool.FUZZILLI);
            }
          }
        }
        const tools: FuzzingTool[] =
          parsedTools.length > 0 ? parsedTools : [FuzzingTool.CARGO_FUZZ];

        const service = new DifferentialFuzzingService({
          repository: input.repository,
          branch: input.branch,
          prePatchCommit: input.prePatchCommit,
          postPatchCommit: input.postPatchCommit,
          githubToken: input.githubToken,
          submitGitHubIssues:
            process.env['SELF_HEALING_FUZZ_SUBMIT_ISSUES'] === 'true',
          config: {
            languages: [Language.RUST, Language.JAVASCRIPT],
            tools,
            durationMs,
            maxIterations: 100,
            timeoutMs: Math.min(durationMs, 30_000),
            memoryLimit: '1G',
            cpuLimit: 50,
            seedCorpus: [],
            customHarnesses: {
              [Language.RUST]: [],
              [Language.JAVASCRIPT]: [],
              [Language.TYPESCRIPT]: [],
              [Language.PYTHON]: [],
              [Language.GO]: [],
            },
            excludePatterns: ['**/node_modules/**', '**/target/**'],
            includePatterns: ['**/*'],
          },
        });

        const result = await service.runDifferentialFuzzing();
        const crashCount = result.tools.reduce((n, t) => n + t.crashes, 0);
        const regressionCount = result.regressions.length;
        const divergenceCount = result.divergences.length;
        const blocksMerge =
          !result.success ||
          crashCount > 0 ||
          regressionCount > 0 ||
          divergenceCount > 0 ||
          result.criticalIssues.length > 0;

        logger.info('Differential fuzzing completed', {
          repository: input.repository,
          blocksMerge,
          crashCount,
          regressionCount,
          divergenceCount,
          durationMs: result.duration,
        });

        return {
          skipped: false,
          success: !blocksMerge,
          blocksMerge,
          crashCount,
          regressionCount,
          divergenceCount,
          durationMs: Date.now() - startTime,
          error: blocksMerge
            ? `Fuzzing blocked merge: crashes=${crashCount}, regressions=${regressionCount}, divergences=${divergenceCount}`
            : undefined,
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Unknown error';
        logger.error('Fuzzing failed', {
          repository: input.repository,
          error: message,
        });
        return {
          skipped: false,
          success: false,
          blocksMerge: true,
          crashCount: 0,
          regressionCount: 0,
          divergenceCount: 0,
          durationMs: Date.now() - startTime,
          error: message,
        };
      }
    }
  );
}
