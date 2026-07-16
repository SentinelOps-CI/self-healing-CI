import { afterEach, describe, expect, it } from '@jest/globals';
import {
  containsSorryOrAdmit,
  evaluateSorryPolicy,
  isSorryAllowed,
  stripLeanComments,
} from './sorry-policy.js';

describe('sorry-policy', () => {
  const envKey = 'LEAN_ALLOW_SORRY';
  let saved: string | undefined;

  afterEach(() => {
    if (saved === undefined) delete process.env[envKey];
    else process.env[envKey] = saved;
    saved = undefined;
  });

  function withEnv(value: string | undefined): void {
    saved = process.env[envKey];
    if (value === undefined) delete process.env[envKey];
    else process.env[envKey] = value;
  }

  it('detects sorry and admit outside comments', () => {
    expect(containsSorryOrAdmit('theorem t : True := by sorry')).toBe(true);
    expect(containsSorryOrAdmit('theorem t : True := by admit')).toBe(true);
    expect(containsSorryOrAdmit('theorem t : True := by trivial')).toBe(false);
  });

  it('ignores sorry inside comments', () => {
    expect(
      containsSorryOrAdmit('-- by sorry\ntheorem t : True := by trivial')
    ).toBe(false);
    expect(
      containsSorryOrAdmit('/- sorry -/ theorem t : True := by trivial')
    ).toBe(false);
  });

  it('stripLeanComments removes line and block comments', () => {
    expect(stripLeanComments('a -- b\nc')).toContain('a');
    expect(stripLeanComments('a -- b\nc')).toContain('c');
    expect(stripLeanComments('a /* sorry */ b')).not.toMatch(/\bsorry\b/);
  });

  it('rejects sorry unless LEAN_ALLOW_SORRY=true', () => {
    withEnv(undefined);
    const denied = evaluateSorryPolicy('by sorry', { env: process.env });
    expect(denied.ok).toBe(false);

    withEnv('true');
    const allowed = evaluateSorryPolicy('by sorry', { env: process.env });
    expect(allowed.ok).toBe(true);
    expect(isSorryAllowed(undefined, process.env)).toBe(true);
  });

  it('explicit allowSorry overrides env', () => {
    withEnv('true');
    expect(isSorryAllowed(false, process.env)).toBe(false);
    withEnv(undefined);
    expect(isSorryAllowed(true, process.env)).toBe(true);
  });
});
