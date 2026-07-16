import {
  Severity,
  ToolType,
  type AnalysisIssue,
  type RuffConfig,
} from '../types.js';
import { filterFilesByExtensions, runAnalyzerCommand } from './run-command.js';
import type { Analyzer, AnalyzerContext, ExecFileFn } from './types.js';

interface RuffDiagnostic {
  code?: string;
  message?: string;
  filename?: string;
  location?: { row?: number; column?: number };
  end_location?: { row?: number; column?: number };
  fix?: { applicability?: string } | null;
  noqa_row?: number | null;
}

function mapRuffCode(code: string | undefined): Severity {
  if (!code) {
    return Severity.MEDIUM;
  }
  // Security / bugbear / pyflakes errors tend to be higher severity.
  if (code.startsWith('S') || code.startsWith('B') || code.startsWith('E9')) {
    return Severity.HIGH;
  }
  if (code.startsWith('F') || code.startsWith('E')) {
    return Severity.MEDIUM;
  }
  return Severity.LOW;
}

export function parseRuffJson(stdout: string): AnalysisIssue[] {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('Ruff produced non-JSON output');
  }

  if (!Array.isArray(parsed)) {
    throw new Error('Ruff JSON output must be an array');
  }

  const issues: AnalysisIssue[] = [];
  let index = 0;

  for (const diag of parsed as RuffDiagnostic[]) {
    const rule = diag.code ?? 'ruff';
    issues.push({
      id: `ruff-${index++}-${rule}`,
      tool: ToolType.RUFF,
      severity: mapRuffCode(diag.code),
      message: diag.message ?? 'Ruff finding',
      file: diag.filename ?? '',
      line: diag.location?.row ?? 0,
      column: diag.location?.column ?? 0,
      rule,
      category: rule.charAt(0) === 'S' ? 'security' : 'lint',
      fixable: Boolean(diag.fix),
    });
  }

  return issues;
}

export class RuffAnalyzer implements Analyzer {
  readonly tool = ToolType.RUFF;

  constructor(
    private readonly config: RuffConfig = {
      select: [],
      ignore: [],
      lineLength: 88,
      targetVersion: 'py311',
    },
    private readonly execFile?: ExecFileFn
  ) {}

  async analyze(context: AnalyzerContext): Promise<AnalysisIssue[]> {
    const targets = filterFilesByExtensions(context.files, ['.py', '.pyi']);
    if (targets.length === 0) {
      return [];
    }

    const args = ['check', '--output-format', 'json', '--quiet'];

    if (this.config.select.length > 0) {
      args.push('--select', this.config.select.join(','));
    }
    if (this.config.ignore.length > 0) {
      args.push('--ignore', this.config.ignore.join(','));
    }
    if (this.config.lineLength > 0) {
      args.push('--line-length', String(this.config.lineLength));
    }
    if (this.config.targetVersion) {
      args.push('--target-version', this.config.targetVersion);
    }

    args.push('--', ...targets);

    const { stdout } = await runAnalyzerCommand('ruff', args, {
      cwd: context.workingDirectory,
      timeoutMs: context.timeoutMs,
      execFile: this.execFile,
    });

    return parseRuffJson(stdout);
  }
}
