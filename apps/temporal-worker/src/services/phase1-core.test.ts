import { describe, expect, it } from '@jest/globals';
import { createHash } from 'node:crypto';
import { gitBlobSha } from './git-blob-sha.js';
import { isEligibleForDiagnosisRetry } from '../activities/run-tests.js';

describe('gitBlobSha', () => {
  it('matches git hash-object semantics for a known blob', () => {
    const content = 'hello\n';
    const expected = createHash('sha1')
      .update(`blob ${Buffer.byteLength(content)}\0`)
      .update(content)
      .digest('hex');
    expect(gitBlobSha(content)).toBe(expected);
  });
});

describe('isEligibleForDiagnosisRetry', () => {
  it('allows non-infra failures under the retry cap', () => {
    expect(isEligibleForDiagnosisRetry(false, 'assertion failed', 0, 1)).toBe(
      true
    );
  });

  it('denies when already at max retries', () => {
    expect(isEligibleForDiagnosisRetry(false, 'assertion failed', 1, 1)).toBe(
      false
    );
  });

  it('denies infra-style failures', () => {
    expect(
      isEligibleForDiagnosisRetry(false, 'ECONNREFUSED to docker', 0, 1)
    ).toBe(false);
    expect(
      isEligibleForDiagnosisRetry(false, 'Test execution disabled', 0, 1)
    ).toBe(false);
  });

  it('denies on success', () => {
    expect(isEligibleForDiagnosisRetry(true, undefined, 0, 1)).toBe(false);
  });
});
