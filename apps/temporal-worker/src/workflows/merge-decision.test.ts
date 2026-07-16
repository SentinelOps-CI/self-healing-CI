import { describe, expect, it } from '@jest/globals';
import { evaluateMergeGate, resolveHealingHeadSha } from './merge-decision.js';

describe('evaluateMergeGate', () => {
  it('allows merge when tests passed, proofs ok, peripherals clear', () => {
    const r = evaluateMergeGate({
      testsPassed: true,
      satisfiesMergePolicy: true,
      staticBlocksMerge: false,
      fuzzBlocksMerge: false,
      attestBlocksMerge: false,
    });
    expect(r.shouldAttemptMerge).toBe(true);
    expect(r.peripheralGatesPassed).toBe(true);
    expect(r.blockReasons).toEqual([]);
  });

  it('blocks merge when proofs skipped and require-proofs policy fails', () => {
    const r = evaluateMergeGate({
      testsPassed: true,
      satisfiesMergePolicy: false,
      staticBlocksMerge: false,
      fuzzBlocksMerge: false,
      attestBlocksMerge: false,
    });
    expect(r.shouldAttemptMerge).toBe(false);
    expect(r.blockReasons).toContain('proofs_policy');
  });

  it('blocks merge when tests failed even if proofs would pass', () => {
    const r = evaluateMergeGate({
      testsPassed: false,
      satisfiesMergePolicy: true,
      staticBlocksMerge: false,
      fuzzBlocksMerge: false,
      attestBlocksMerge: false,
    });
    expect(r.shouldAttemptMerge).toBe(false);
    expect(r.blockReasons).toContain('tests_failed');
  });

  it('blocks merge when any peripheral gate fails', () => {
    expect(
      evaluateMergeGate({
        testsPassed: true,
        satisfiesMergePolicy: true,
        staticBlocksMerge: true,
        fuzzBlocksMerge: false,
        attestBlocksMerge: false,
      }).shouldAttemptMerge
    ).toBe(false);
    expect(
      evaluateMergeGate({
        testsPassed: true,
        satisfiesMergePolicy: true,
        staticBlocksMerge: false,
        fuzzBlocksMerge: true,
        attestBlocksMerge: false,
      }).blockReasons
    ).toContain('fuzz');
    expect(
      evaluateMergeGate({
        testsPassed: true,
        satisfiesMergePolicy: true,
        staticBlocksMerge: false,
        fuzzBlocksMerge: false,
        attestBlocksMerge: true,
      }).blockReasons
    ).toContain('attestation');
  });
});

describe('resolveHealingHeadSha', () => {
  it('prefers patched tip SHA when present', () => {
    expect(resolveHealingHeadSha('original', 'patched-sha')).toBe(
      'patched-sha'
    );
  });

  it('falls back to original when patch SHA missing', () => {
    expect(resolveHealingHeadSha('original', undefined)).toBe('original');
    expect(resolveHealingHeadSha('original', null)).toBe('original');
    expect(resolveHealingHeadSha('original', '')).toBe('original');
  });
});
