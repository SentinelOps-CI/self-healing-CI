import { describe, expect, it } from '@jest/globals';
import path from 'node:path';
import { StaticAnalysisService } from './static-analysis-service.js';
import { Severity, ToolType, createDefaultAnalysisConfig } from './types.js';
import type { ExecFileFn } from './analyzers/types.js';

const fixturesDir = path.join(process.cwd(), 'src', '__fixtures__');

describe('StaticAnalysisService', () => {
  it('aggregates findings and applies severity policy', async () => {
    const execFile: ExecFileFn = async (file, args) => {
      if (file === 'ruff') {
        return {
          stdout: JSON.stringify([
            {
              code: 'E501',
              message: 'line too long',
              filename: path.join(fixturesDir, 'sample.py'),
              location: { row: 1, column: 90 },
            },
          ]),
          stderr: '',
        };
      }
      if (args.includes('--format') && args.includes('json')) {
        return {
          stdout: JSON.stringify([
            {
              filePath: path.join(fixturesDir, 'sample.ts'),
              messages: [
                {
                  ruleId: 'no-eval',
                  severity: 2,
                  message: 'eval is evil',
                  line: 1,
                  column: 1,
                },
              ],
            },
          ]),
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    };

    const service = new StaticAnalysisService(
      {
        repository: 'org/repo',
        branch: 'main',
        commit: 'abc1234',
        workingDirectory: fixturesDir,
        config: createDefaultAnalysisConfig({
          enabledTools: [ToolType.ESLINT, ToolType.RUFF],
          severityThreshold: Severity.HIGH,
          includePatterns: ['**/*'],
          excludePatterns: [],
          maxIssues: 100,
          timeoutMs: 10_000,
        }),
      },
      { execFile }
    );

    const result = await service.analyze();

    expect(result.tools.every(t => t.success)).toBe(true);
    expect(result.summary.totalIssues).toBeGreaterThanOrEqual(1);
    expect(result.blockingIssues.some(i => i.severity === Severity.HIGH)).toBe(
      true
    );
    expect(result.success).toBe(false);
    expect(service.shouldBlockMerge(result)).toBe(true);
    expect(service.getBlockingReason(result)).toMatch(/high severity/i);
  });

  it('passes when only medium-severity issues exist under high threshold', async () => {
    const execFile: ExecFileFn = async (_file, args) => {
      if (args.includes('--format') && args.includes('json')) {
        return {
          stdout: JSON.stringify([
            {
              filePath: path.join(fixturesDir, 'sample.ts'),
              messages: [
                {
                  ruleId: 'semi',
                  severity: 1,
                  message: 'Missing semicolon.',
                  line: 1,
                  column: 10,
                },
              ],
            },
          ]),
          stderr: '',
        };
      }
      return { stdout: '[]', stderr: '' };
    };

    const service = new StaticAnalysisService(
      {
        repository: 'org/repo',
        branch: 'main',
        commit: 'abc1234',
        workingDirectory: fixturesDir,
        config: createDefaultAnalysisConfig({
          enabledTools: [ToolType.ESLINT],
          severityThreshold: Severity.HIGH,
          includePatterns: ['**/*'],
          excludePatterns: [],
        }),
      },
      { execFile }
    );

    const result = await service.analyze();
    expect(result.summary.totalIssues).toBe(1);
    expect(result.blockingIssues).toHaveLength(0);
    expect(result.success).toBe(true);
  });

  it('marks tool failure when exec cannot spawn', async () => {
    const execFile: ExecFileFn = async () => {
      throw Object.assign(new Error('spawn failed'), { code: 'ENOENT' });
    };

    const service = new StaticAnalysisService(
      {
        repository: 'org/repo',
        branch: 'main',
        commit: 'abc1234',
        workingDirectory: fixturesDir,
        config: createDefaultAnalysisConfig({
          enabledTools: [ToolType.SEMGREP],
          includePatterns: ['**/*'],
          excludePatterns: [],
        }),
      },
      { execFile }
    );

    const result = await service.analyze();
    expect(result.tools).toHaveLength(1);
    expect(result.tools[0]?.success).toBe(false);
  });
});
