import type { ToolResult } from '../types';

/**
 * Contract for a language/tool fuzzing runner.
 * Implementations must use execFile/argv arrays (never shell strings).
 */
export interface FuzzRunner {
  run(workDir: string, version: string): Promise<ToolResult>;
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options?: {
    cwd?: string;
    timeout?: number;
    env?: NodeJS.ProcessEnv;
    maxBuffer?: number;
  }
) => Promise<{ stdout: string; stderr: string }>;
