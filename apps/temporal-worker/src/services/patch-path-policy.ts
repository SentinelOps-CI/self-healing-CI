/**
 * Patch path policy: normalize and enforce allow/deny for GitHub Contents writes.
 */

const DEFAULT_DENY_GLOBS = [
  '.github/workflows/**',
  '**/*secret*',
  '**/.env',
  '**/.env.*',
  '**/.env*',
  '**/id_rsa',
  '**/id_rsa*',
  '**/id_ed25519',
  '**/id_ed25519*',
  '**/id_dsa*',
  '**/*credentials*',
  '**/credentials.json',
  '**/*.pem',
  '**/*.key',
  '**/secrets/**',
  '**/.git/**',
  '.git/**',
];

export interface PathPolicyConfig {
  denyGlobs: string[];
  allowGlobs: string[];
}

export interface PathPolicyResult {
  allowed: boolean;
  path: string;
  reason?: string;
}

function parseGlobList(envValue: string | undefined): string[] {
  if (!envValue?.trim()) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(envValue);
    if (!Array.isArray(parsed) || parsed.some(x => typeof x !== 'string')) {
      throw new Error('must be a JSON string array');
    }
    return parsed as string[];
  } catch (error) {
    throw new Error(
      `Invalid path policy JSON: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

export function loadPathPolicyConfig(
  env: NodeJS.ProcessEnv = process.env
): PathPolicyConfig {
  const denyExtra = parseGlobList(env['SELF_HEALING_PATCH_DENY_GLOBS']);
  const allowGlobs = parseGlobList(env['SELF_HEALING_PATCH_ALLOW_GLOBS']);
  return {
    denyGlobs: [...DEFAULT_DENY_GLOBS, ...denyExtra],
    allowGlobs,
  };
}

/**
 * Normalize a repo-relative path. Rejects traversal, absolute paths, null bytes, .git/.
 */
export function normalizeRepoPath(raw: string): string {
  if (!raw || typeof raw !== 'string') {
    throw new Error('Path must be a non-empty string');
  }
  if (raw.includes('\0')) {
    throw new Error('Path contains null byte');
  }

  let p = raw.replace(/\\/g, '/').trim();
  if (p.startsWith('a/') || p.startsWith('b/')) {
    p = p.slice(2);
  }

  if (p === '/dev/null' || p === 'dev/null') {
    throw new Error('Path resolves to /dev/null (delete/create marker)');
  }

  if (p.startsWith('/') || /^[a-zA-Z]:\//.test(p)) {
    throw new Error(`Absolute paths are not allowed: ${raw}`);
  }

  const segments = p.split('/').filter(s => s.length > 0 && s !== '.');
  if (segments.some(s => s === '..')) {
    throw new Error(`Path traversal is not allowed: ${raw}`);
  }

  const normalized = segments.join('/');
  if (!normalized) {
    throw new Error('Path is empty after normalization');
  }

  if (
    normalized === '.git' ||
    normalized.startsWith('.git/') ||
    segments.includes('.git')
  ) {
    throw new Error(`Modifying .git paths is not allowed: ${raw}`);
  }

  return normalized;
}

/**
 * Minimal glob match: supports ** , * , and literal segments.
 */
export function matchGlob(pattern: string, path: string): boolean {
  const normPattern = pattern.replace(/\\/g, '/');
  const normPath = path.replace(/\\/g, '/');

  const regex = globToRegExp(normPattern);
  return regex.test(normPath);
}

function globToRegExp(glob: string): RegExp {
  let i = 0;
  let out = '^';
  while (i < glob.length) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        out += '(?:.*/)?';
        i += 3;
      } else {
        out += '.*';
        i += 2;
      }
      continue;
    }
    if (c === '*') {
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (c === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    if ('\\.[]{}()+-^$|'.includes(c)) {
      out += `\\${c}`;
    } else {
      out += c;
    }
    i += 1;
  }
  out += '$';
  return new RegExp(out, 'i');
}

export function evaluatePathPolicy(
  rawPath: string,
  config: PathPolicyConfig = loadPathPolicyConfig()
): PathPolicyResult {
  let path: string;
  try {
    path = normalizeRepoPath(rawPath);
  } catch (error) {
    return {
      allowed: false,
      path: rawPath,
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  for (const deny of config.denyGlobs) {
    if (matchGlob(deny, path)) {
      if (
        config.allowGlobs.length > 0 &&
        config.allowGlobs.some(a => matchGlob(a, path))
      ) {
        continue;
      }
      return {
        allowed: false,
        path,
        reason: `Path denied by policy glob: ${deny}`,
      };
    }
  }

  if (config.allowGlobs.length > 0) {
    const allowed = config.allowGlobs.some(a => matchGlob(a, path));
    if (!allowed) {
      return {
        allowed: false,
        path,
        reason: 'Path not in allowlist',
      };
    }
  }

  return { allowed: true, path };
}

export function assertPathsAllowed(
  paths: string[],
  config?: PathPolicyConfig
): string[] {
  const cfg = config ?? loadPathPolicyConfig();
  const normalized: string[] = [];
  for (const raw of paths) {
    const result = evaluatePathPolicy(raw, cfg);
    if (!result.allowed) {
      throw new Error(
        `Patch path policy violation for "${raw}": ${result.reason}`
      );
    }
    normalized.push(result.path);
  }
  return normalized;
}

/**
 * Resolve the Contents API target path from a parse-diff file entry.
 * Handles renames and /dev/null create/delete markers.
 */
export function resolveDiffFileTarget(file: {
  to?: string;
  from?: string;
}): { action: 'write' | 'delete'; path: string } | null {
  const toRaw = file.to?.replace(/\\/g, '/');
  const fromRaw = file.from?.replace(/\\/g, '/');
  const isDevNull = (p: string | undefined) =>
    p === '/dev/null' || p === 'dev/null';

  if (isDevNull(toRaw) && fromRaw && !isDevNull(fromRaw)) {
    return { action: 'delete', path: normalizeRepoPath(fromRaw) };
  }

  if (isDevNull(fromRaw) && toRaw && !isDevNull(toRaw)) {
    return { action: 'write', path: normalizeRepoPath(toRaw) };
  }

  if (toRaw && !isDevNull(toRaw)) {
    return { action: 'write', path: normalizeRepoPath(toRaw) };
  }

  if (fromRaw && !isDevNull(fromRaw)) {
    return { action: 'write', path: normalizeRepoPath(fromRaw) };
  }

  return null;
}
