import {
  Severity,
  ToolType,
  type AnalysisIssue,
  type SemgrepConfig,
} from '../types.js';
import { runAnalyzerCommand } from './run-command.js';
import type { Analyzer, AnalyzerContext, ExecFileFn } from './types.js';

interface SemgrepResultItem {
  check_id?: string;
  path?: string;
  start?: { line?: number; col?: number };
  end?: { line?: number; col?: number };
  extra?: {
    message?: string;
    severity?: string;
    metadata?: { category?: string; confidence?: string };
    fix?: string;
  };
}

interface SemgrepJson {
  results?: SemgrepResultItem[];
  errors?: unknown[];
}

function mapSemgrepSeverity(raw: string | undefined): Severity {
  switch ((raw ?? '').toUpperCase()) {
    case 'ERROR':
      return Severity.HIGH;
    case 'WARNING':
      return Severity.MEDIUM;
    case 'INFO':
      return Severity.LOW;
    case 'CRITICAL':
      return Severity.CRITICAL;
    default:
      return Severity.MEDIUM;
  }
}

export function parseSemgrepJson(stdout: string): AnalysisIssue[] {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return [];
  }

  let parsed: SemgrepJson;
  try {
    parsed = JSON.parse(trimmed) as SemgrepJson;
  } catch {
    throw new Error('Semgrep produced non-JSON output');
  }

  const issues: AnalysisIssue[] = [];
  let index = 0;

  for (const item of parsed.results ?? []) {
    const rule = item.check_id ?? 'semgrep';
    const category =
      item.extra?.metadata?.category ??
      (rule.includes('security') ? 'security' : 'semgrep');

    issues.push({
      id: `semgrep-${index++}-${rule}`,
      tool: ToolType.SEMGREP,
      severity: mapSemgrepSeverity(item.extra?.severity),
      message: item.extra?.message ?? 'Semgrep finding',
      file: item.path ?? '',
      line: item.start?.line ?? 0,
      column: item.start?.col ?? 0,
      rule,
      category,
      fixable: Boolean(item.extra?.fix),
      ...(item.extra?.fix ? { suggestedFix: item.extra.fix } : {}),
    });
  }

  return issues;
}

export class SemgrepAnalyzer implements Analyzer {
  readonly tool = ToolType.SEMGREP;

  constructor(
    private readonly config: SemgrepConfig = {
      rules: ['auto'],
      severity: [],
      categories: [],
      excludePatterns: [],
    },
    private readonly execFile?: ExecFileFn
  ) {}

  async analyze(context: AnalyzerContext): Promise<AnalysisIssue[]> {
    // Semgrep scans the working tree; empty file list still means "whole cwd"
    // when callers pass include **/*. Prefer explicit paths when available.
    const args = ['--json', '--quiet', '--error'];

    const rules =
      this.config.rules.length > 0 ? this.config.rules : (['auto'] as string[]);
    for (const rule of rules) {
      args.push('--config', rule);
    }

    for (const pattern of this.config.excludePatterns) {
      args.push('--exclude', pattern);
    }

    if (context.files.length > 0) {
      args.push('--', ...context.files);
    } else {
      args.push('--', '.');
    }

    const { stdout } = await runAnalyzerCommand('semgrep', args, {
      cwd: context.workingDirectory,
      timeoutMs: context.timeoutMs,
      execFile: this.execFile,
    });

    let issues = parseSemgrepJson(stdout);

    if (this.config.severity.length > 0) {
      const allowed = new Set(this.config.severity);
      issues = issues.filter(i => allowed.has(i.severity));
    }

    if (this.config.categories.length > 0) {
      const allowed = new Set(this.config.categories.map(c => c.toLowerCase()));
      issues = issues.filter(i => allowed.has(i.category.toLowerCase()));
    }

    return issues;
  }
}
