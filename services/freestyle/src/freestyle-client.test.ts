import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { evaluateDeterministicRetrySuccess } from './freestyle-client.js';

describe('evaluateDeterministicRetrySuccess', () => {
  const ENV = 'FREESTYLE_SUCCESS_QUORUM';
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env[ENV];
    delete process.env[ENV];
  });

  afterEach(() => {
    if (saved === undefined) delete process.env[ENV];
    else process.env[ENV] = saved;
  });

  it('requires all deterministic retries to pass', () => {
    expect(
      evaluateDeterministicRetrySuccess(
        [{ success: true }, { success: true }],
        true,
        2
      )
    ).toBe(true);
    expect(
      evaluateDeterministicRetrySuccess(
        [{ success: true }, { success: false }],
        true,
        2
      )
    ).toBe(false);
  });

  it('allows any-pass for non-deterministic suites', () => {
    expect(
      evaluateDeterministicRetrySuccess(
        [{ success: false }, { success: true }],
        false,
        2
      )
    ).toBe(true);
  });

  it('returns false for empty results', () => {
    expect(evaluateDeterministicRetrySuccess([], true, 2)).toBe(false);
  });
});
