import {
  Severity,
  ToolType,
  type AnalysisIssue,
  type ClippyConfig,
} from '../types.js';
import { filterFilesByExtensions, runAnalyzerCommand } from './run-command.js';
import type { Analyzer, AnalyzerContext, ExecFileFn } from './types.js';

interface CargoMessage {
  reason?: string;
  message?: {
    code?: { code?: string } | null;
    level?: string;
    message?: string;
    spans?: Array<{
      file_name?: string;
      line_start?: number;
      column_start?: number;
      is_primary?: boolean;
      suggested_replacement?: string | null;
    }>;
  };
}

function mapClippyLevel(level: string | undefined): Severity {
  switch ((level ?? '').toLowerCase()) {
    case 'error':
      return Severity.HIGH;
    case 'warning':
      return Severity.MEDIUM;
    case 'note':
    case 'help':
      return Severity.LOW;
    default:
      return Severity.MEDIUM;
  }
}

/**
 * Parse `cargo clippy --message-format=json` NDJSON stdout.
 */
export function parseClippyJsonLines(stdout: string): AnalysisIssue[] {
  const issues: AnalysisIssue[] = [];
  let index = 0;

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) {
      continue;
    }

    let msg: CargoMessage;
    try {
      msg = JSON.parse(trimmed) as CargoMessage;
    } catch {
      continue;
    }

    if (msg.reason !== 'compiler-message' || !msg.message) {
      continue;
    }

    const level = msg.message.level;
    if (level === 'note' || level === 'help') {
      continue;
    }

    const primary =
      msg.message.spans?.find(s => s.is_primary) ?? msg.message.spans?.[0];
    const rule = msg.message.code?.code ?? 'clippy';
    const suggested = primary?.suggested_replacement ?? undefined;

    issues.push({
      id: `clippy-${index++}-${rule}`,
      tool: ToolType.RUST_CLIPPY,
      severity: mapClippyLevel(level),
      message: msg.message.message ?? 'Clippy finding',
      file: primary?.file_name ?? '',
      line: primary?.line_start ?? 0,
      column: primary?.column_start ?? 0,
      rule,
      category: rule.startsWith('clippy::') ? 'clippy' : 'rustc',
      fixable: Boolean(suggested),
      ...(suggested ? { suggestedFix: suggested } : {}),
    });
  }

  return issues;
}

export class ClippyAnalyzer implements Analyzer {
  readonly tool = ToolType.RUST_CLIPPY;

  constructor(
    private readonly config: ClippyConfig = {
      deny: [],
      warn: [],
      allow: [],
      forbid: [],
    },
    private readonly execFile?: ExecFileFn
  ) {}

  async analyze(context: AnalyzerContext): Promise<AnalysisIssue[]> {
    const rustFiles = filterFilesByExtensions(context.files, ['.rs']);
    if (rustFiles.length === 0) {
      return [];
    }

    const args = ['clippy', '--message-format=json', '--quiet', '--'];

    for (const lint of this.config.forbid ?? []) {
      args.push(`-F${lint}`);
    }
    for (const lint of this.config.deny ?? []) {
      args.push(`-D${lint}`);
    }
    for (const lint of this.config.warn ?? []) {
      args.push(`-W${lint}`);
    }
    for (const lint of this.config.allow ?? []) {
      args.push(`-A${lint}`);
    }

    const { stdout } = await runAnalyzerCommand('cargo', args, {
      cwd: context.workingDirectory,
      timeoutMs: context.timeoutMs,
      execFile: this.execFile,
    });

    return parseClippyJsonLines(stdout);
  }
}
