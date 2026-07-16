import { execFile, type ExecFileOptions } from 'node:child_process';
import { promisify } from 'node:util';

const execFilePromisified = promisify(execFile);

export type ExecFileAsyncOptions = ExecFileOptions & {
  encoding?: BufferEncoding;
};

export interface ExecFileAsyncResult {
  stdout: string;
  stderr: string;
}

/**
 * Run a binary with an argv array. Never interpolates into a shell string.
 */
export async function execFileAsync(
  file: string,
  args: readonly string[],
  options: ExecFileAsyncOptions = {}
): Promise<ExecFileAsyncResult> {
  if (!file || typeof file !== 'string') {
    throw new Error('execFileAsync: file must be a non-empty string');
  }
  if (!Array.isArray(args) || args.some(a => typeof a !== 'string')) {
    throw new Error('execFileAsync: args must be a string array');
  }

  const { encoding = 'utf8', ...rest } = options;
  const result = await execFilePromisified(file, [...args], {
    ...rest,
    encoding,
    shell: false,
    windowsHide: true,
  });

  return {
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  };
}

/** Git commit SHA validation (short or full). */
export const GIT_COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

export function assertGitCommitSha(commit: string): string {
  const trimmed = commit.trim();
  if (!GIT_COMMIT_SHA_RE.test(trimmed)) {
    throw new Error(
      `Invalid git commit SHA (expected 7-40 hex chars): ${commit.slice(0, 16)}`
    );
  }
  return trimmed;
}

/** Binaries allowed when parsing a free-form local test command string. */
export const ALLOWED_TEST_BINARIES = new Set([
  'pnpm',
  'npm',
  'yarn',
  'cargo',
  'pytest',
  'go',
  'make',
  'node',
]);

const SHELL_METACHAR_RE = /[;&|`$<>(){}[\]\\!\n\r]/;

/**
 * Parse a test command into argv for execFile.
 * Prefer JSON array: `["pnpm","test"]`.
 * String form is whitespace-split and must start with an allowlisted binary
 * with no shell metacharacters.
 */
export function parseTestCommandArgv(command: string): string[] {
  const trimmed = command.trim();
  if (!trimmed) {
    throw new Error('Test command must be a non-empty string');
  }

  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('Test command JSON argv array is malformed');
    }
    if (
      !Array.isArray(parsed) ||
      parsed.length === 0 ||
      parsed.some(x => typeof x !== 'string')
    ) {
      throw new Error('Test command JSON must be a non-empty string array');
    }
    const argv = parsed as string[];
    validateArgvBinary(argv[0]!);
    for (const arg of argv) {
      if (arg.includes('\0')) {
        throw new Error('Test command arguments must not contain null bytes');
      }
    }
    return argv;
  }

  if (SHELL_METACHAR_RE.test(trimmed)) {
    throw new Error(
      'Test command contains shell metacharacters; use a JSON argv array instead'
    );
  }

  const argv = trimmed.split(/\s+/).filter(Boolean);
  if (argv.length === 0) {
    throw new Error('Test command produced an empty argv');
  }
  validateArgvBinary(argv[0]!);
  return argv;
}

function validateArgvBinary(binary: string): void {
  const base = binary.replace(/\.exe$/i, '').replace(/\.cmd$/i, '');
  const leaf =
    base.includes('/') || base.includes('\\')
      ? base.split(/[/\\]/).pop()!
      : base;
  if (!ALLOWED_TEST_BINARIES.has(leaf.toLowerCase())) {
    throw new Error(
      `Test command binary "${leaf}" is not allowlisted. Allowed: ${[
        ...ALLOWED_TEST_BINARIES,
      ].join(', ')}. Prefer JSON argv and container isolation in production.`
    );
  }
}
