import { describe, expect, it } from '@jest/globals';
import {
  assertPathsAllowed,
  normalizeRepoPath,
} from '../services/patch-path-policy.js';
import { getSelfHealingEnv } from '../config/self-healing-env.js';
import { evaluateMergeGate } from '../workflows/merge-decision.js';

/**
 * Replace STUB-006 / FAIL-009 smoke placeholders with real capability checks.
 */
describe('Temporal Worker', () => {
  it('runs under jest test environment', () => {
    expect(process.env.NODE_ENV).toBe('test');
  });

  it('exports a sane default env snapshot', () => {
    const env = getSelfHealingEnv();
    expect(env.autoMerge).toBe(false);
    expect(env.staticAnalysisEnabled).toBe(false);
    expect(env.fuzzEnabled).toBe(false);
    expect(env.attestationEnabled).toBe(false);
  });

  it('path policy rejects escape diffs (security negative)', () => {
    expect(() => normalizeRepoPath('../etc/passwd')).toThrow(/traversal/i);
    expect(() =>
      assertPathsAllowed(['src/ok.ts', '.github/workflows/deploy.yml'])
    ).toThrow(/policy violation/i);
  });

  it('merge gate blocks when proofs policy fails', () => {
    const gate = evaluateMergeGate({
      testsPassed: true,
      satisfiesMergePolicy: false,
      staticBlocksMerge: false,
      fuzzBlocksMerge: false,
      attestBlocksMerge: false,
    });
    expect(gate.shouldAttemptMerge).toBe(false);
  });
});
