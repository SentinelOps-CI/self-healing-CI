import { createRequire } from 'node:module';
import path from 'node:path';
import {
  Severity,
  ToolType,
  type AnalysisIssue,
  type ESLintConfig,
} from '../types.js';
import { filterFilesByExtensions, runAnalyzerCommand } from './run-command.js';
import type { Analyzer, AnalyzerContext, ExecFileFn } from './types.js';

const JS_EXTENSIONS = [
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
] as const;

interface ESLintMessage {
  ruleId?: string | null;
  severity?: number;
  message?: string;
  line?: number;
  column?: number;
  fix?: unknown;
  suggestions?: unknown[];
}

interface ESLintFileResult {
  filePath?: string;
  messages?: ESLintMessage[];
}

function resolveEslintInvocation(workingDirectory: string): {
  file: string;
  prefixArgs: string[];
} {
  try {
    // Resolve from the scanned project (or CWD) so Jest/CJS transforms avoid import.meta.
    const require = createRequire(path.join(workingDirectory, 'package.json'));
    const eslintJs = require.resolve('eslint/bin/eslint.js');
    return { file: process.execPath, prefixArgs: [eslintJs] };
  } catch {
    try {
      const require = createRequire(path.join(process.cwd(), 'package.json'));
      const eslintJs = require.resolve('eslint/bin/eslint.js');
      return { file: process.execPath, prefixArgs: [eslintJs] };
    } catch {
      return { file: 'eslint', prefixArgs: [] };
    }
  }
}

function mapSeverity(severity: number | undefined, fatal?: boolean): Severity {
  if (fatal) {
    return Severity.CRITICAL;
  }
  if (severity === 2) {
    return Severity.HIGH;
  }
  if (severity === 1) {
    return Severity.MEDIUM;
  }
  return Severity.LOW;
}

export function parseESLintJson(stdout: string): AnalysisIssue[] {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('ESLint produced non-JSON output');
  }

  if (!Array.isArray(parsed)) {
    throw new Error('ESLint JSON output must be an array');
  }

  const issues: AnalysisIssue[] = [];
  let index = 0;

  for (const fileResult of parsed as ESLintFileResult[]) {
    const filePath = fileResult.filePath ?? '';
    for (const msg of fileResult.messages ?? []) {
      const rule = msg.ruleId ?? 'eslint';
      const severity = mapSeverity(msg.severity);
      issues.push({
        id: `eslint-${index++}-${rule}`,
        tool: ToolType.ESLINT,
        severity,
        message: msg.message ?? 'ESLint finding',
        file: filePath,
        line: msg.line ?? 0,
        column: msg.column ?? 0,
        rule,
        category: rule.startsWith('security') ? 'security' : 'lint',
        fixable: Boolean(msg.fix) || (msg.suggestions?.length ?? 0) > 0,
      });
    }
  }

  return issues;
}

export class ESLintAnalyzer implements Analyzer {
  readonly tool = ToolType.ESLINT;

  constructor(
    private readonly config: ESLintConfig = {},
    private readonly execFile?: ExecFileFn
  ) {}

  async analyze(context: AnalyzerContext): Promise<AnalysisIssue[]> {
    const targets = filterFilesByExtensions(context.files, JS_EXTENSIONS);
    if (targets.length === 0) {
      return [];
    }

    const { file, prefixArgs } = resolveEslintInvocation(
      context.workingDirectory
    );
    const args = [
      ...prefixArgs,
      '--format',
      'json',
      '--no-error-on-unmatched-pattern',
    ];

    if (this.config.configFile) {
      args.push('--config', this.config.configFile);
    }

    // Pass paths after `--` so they cannot be interpreted as options.
    args.push('--', ...targets);

    const { stdout } = await runAnalyzerCommand(file, args, {
      cwd: context.workingDirectory,
      timeoutMs: context.timeoutMs,
      execFile: this.execFile,
    });

    return parseESLintJson(stdout);
  }
}
