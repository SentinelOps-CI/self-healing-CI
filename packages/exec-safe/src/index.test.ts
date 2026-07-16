import { describe, expect, it } from '@jest/globals';
import { assertGitCommitSha, parseTestCommandArgv } from './index.js';

describe('assertGitCommitSha', () => {
  it('accepts short and full hex SHAs', () => {
    expect(assertGitCommitSha('abc1234')).toBe('abc1234');
    expect(assertGitCommitSha('a'.repeat(40))).toBe('a'.repeat(40));
  });

  it('rejects shell injection and invalid SHAs', () => {
    expect(() => assertGitCommitSha('abc1234; rm -rf /')).toThrow(/Invalid/);
    expect(() => assertGitCommitSha('../main')).toThrow(/Invalid/);
    expect(() => assertGitCommitSha('short')).toThrow(/Invalid/);
  });
});

describe('parseTestCommandArgv', () => {
  it('parses JSON argv arrays', () => {
    expect(parseTestCommandArgv('["pnpm","test"]')).toEqual(['pnpm', 'test']);
    expect(parseTestCommandArgv('["node","-e","process.exit(0)"]')).toEqual([
      'node',
      '-e',
      'process.exit(0)',
    ]);
  });

  it('parses allowlisted string commands without metacharacters', () => {
    expect(parseTestCommandArgv('pnpm test')).toEqual(['pnpm', 'test']);
    expect(parseTestCommandArgv('cargo test --lib')).toEqual([
      'cargo',
      'test',
      '--lib',
    ]);
  });

  it('rejects shell metacharacters and non-allowlisted binaries', () => {
    expect(() => parseTestCommandArgv('pnpm test; rm -rf /')).toThrow(
      /metacharacter/
    );
    expect(() => parseTestCommandArgv('bash -c "evil"')).toThrow(/allowlisted/);
    expect(() => parseTestCommandArgv('["bash","-c","evil"]')).toThrow(
      /allowlisted/
    );
  });
});
