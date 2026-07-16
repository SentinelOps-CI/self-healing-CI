import type {
  ExecFileAsyncOptions,
  ExecFileAsyncResult,
} from '@self-healing-ci/exec-safe';
import type { AnalysisIssue, ToolType } from '../types.js';

/** Injectable execFile for unit tests. */
export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options?: ExecFileAsyncOptions
) => Promise<ExecFileAsyncResult>;

export interface AnalyzerContext {
  workingDirectory: string;
  files: string[];
  timeoutMs: number;
}

export interface Analyzer {
  readonly tool: ToolType;
  analyze(context: AnalyzerContext): Promise<AnalysisIssue[]>;
}

export interface ExecCaptureResult {
  stdout: string;
  stderr: string;
  /** Process exit code when the child ran; undefined if spawn failed. */
  exitCode: number | undefined;
}
