import { execFileAsync } from '@self-healing-ci/exec-safe';
import type { ExecFileFn, ExecCaptureResult } from './types.js';

interface ExecErrorLike {
  code?: string | number;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
  message?: string;
}

/**
 * Run a linter/analyzer via argv. Non-zero exits are expected when tools
 * report findings — stdout/stderr are still returned.
 */
export async function runAnalyzerCommand(
  file: string,
  args: readonly string[],
  options: {
    cwd: string;
    timeoutMs: number;
    env?: NodeJS.ProcessEnv;
    execFile?: ExecFileFn;
  }
): Promise<ExecCaptureResult> {
  const execFile = options.execFile ?? execFileAsync;

  try {
    const result = await execFile(file, args, {
      cwd: options.cwd,
      timeout: options.timeoutMs,
      maxBuffer: 20 * 1024 * 1024,
      env: options.env ?? process.env,
    });
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: 0,
    };
  } catch (err: unknown) {
    const e = err as ExecErrorLike;
    const hasOutput = e.stdout !== undefined || e.stderr !== undefined;
    if (typeof e.code === 'number' && hasOutput) {
      return {
        stdout: String(e.stdout ?? ''),
        stderr: String(e.stderr ?? ''),
        exitCode: e.code,
      };
    }
    const detail = e.message ?? String(err);
    throw new Error(
      `Failed to run ${file}: ${detail}` +
        (typeof e.code === 'string' ? ` (${e.code})` : '')
    );
  }
}

export function filterFilesByExtensions(
  files: string[],
  extensions: readonly string[]
): string[] {
  const set = new Set(extensions.map(e => e.toLowerCase()));
  return files.filter(f => {
    const lower = f.toLowerCase();
    for (const ext of set) {
      if (lower.endsWith(ext)) {
        return true;
      }
    }
    return false;
  });
}
