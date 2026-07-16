import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import {
  assertPathsAllowed,
  evaluatePathPolicy,
  loadPathPolicyConfig,
  matchGlob,
  normalizeRepoPath,
  resolveDiffFileTarget,
} from './patch-path-policy.js';

describe('patch-path-policy', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of [
      'SELF_HEALING_PATCH_DENY_GLOBS',
      'SELF_HEALING_PATCH_ALLOW_GLOBS',
    ]) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  });

  describe('normalizeRepoPath', () => {
    it('rejects traversal, absolute, null bytes, and .git', () => {
      expect(() => normalizeRepoPath('../etc/passwd')).toThrow(/traversal/i);
      expect(() => normalizeRepoPath('/etc/passwd')).toThrow(/Absolute/i);
      expect(() => normalizeRepoPath('foo\0bar')).toThrow(/null/i);
      expect(() => normalizeRepoPath('.git/config')).toThrow(/\.git/);
    });

    it('normalizes a/b prefixes', () => {
      expect(normalizeRepoPath('a/src/index.ts')).toBe('src/index.ts');
      expect(normalizeRepoPath('src/index.ts')).toBe('src/index.ts');
    });
  });

  describe('default deny globs', () => {
    it('denies workflow and secret-like paths', () => {
      const cfg = loadPathPolicyConfig();
      expect(evaluatePathPolicy('.github/workflows/ci.yml', cfg).allowed).toBe(
        false
      );
      expect(evaluatePathPolicy('.env', cfg).allowed).toBe(false);
      expect(evaluatePathPolicy('config/.env.local', cfg).allowed).toBe(false);
      expect(evaluatePathPolicy('keys/id_rsa', cfg).allowed).toBe(false);
      expect(evaluatePathPolicy('app/secret-token.txt', cfg).allowed).toBe(
        false
      );
    });

    it('allows ordinary source paths', () => {
      const cfg = loadPathPolicyConfig();
      expect(evaluatePathPolicy('src/app.ts', cfg).allowed).toBe(true);
      expect(evaluatePathPolicy('packages/foo/bar.ts', cfg).allowed).toBe(true);
    });

    it('fail-closes when any path violates policy', () => {
      expect(() =>
        assertPathsAllowed(['src/ok.ts', '.github/workflows/x.yml'])
      ).toThrow(/policy violation/i);
    });
  });

  describe('matchGlob', () => {
    it('matches ** and * patterns', () => {
      expect(matchGlob('**/.env*', 'config/.env.prod')).toBe(true);
      expect(matchGlob('src/*.ts', 'src/a.ts')).toBe(true);
      expect(matchGlob('src/*.ts', 'src/nested/a.ts')).toBe(false);
    });
  });

  describe('resolveDiffFileTarget', () => {
    it('uses to-path for renames and handles /dev/null', () => {
      expect(resolveDiffFileTarget({ from: 'old.ts', to: 'new.ts' })).toEqual({
        action: 'write',
        path: 'new.ts',
      });

      expect(
        resolveDiffFileTarget({ from: '/dev/null', to: 'created.ts' })
      ).toEqual({ action: 'write', path: 'created.ts' });

      expect(
        resolveDiffFileTarget({ from: 'deleted.ts', to: '/dev/null' })
      ).toEqual({ action: 'delete', path: 'deleted.ts' });
    });
  });
});
