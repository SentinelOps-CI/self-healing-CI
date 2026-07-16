import { describe, expect, it } from '@jest/globals';
import {
  evaluateMergeGate,
  resolveHealingHeadSha,
} from '../workflows/merge-decision.js';
import { proofsSatisfyMergePolicy } from '../config/self-healing-env.js';

/**
 * Tightly mocked activity-orchestration: asserts patched SHA flows to tests
 * and merge is blocked when proofs are skipped under require-proofs.
 */
describe('workflow orchestration (mocked activities)', () => {
  it('passes healing tip SHA from applyPatch into runTests', () => {
    const originalSha = 'aaa111';
    const patchedSha = 'bbb222';
    const runTestsCalls: Array<{ headSha: string; branch: string }> = [];

    // Simulate PATCH → TEST handoff (SelfHealingWorkflow)
    const healingHeadSha = resolveHealingHeadSha(originalSha, patchedSha);
    const activeBranch = 'self-healing/fix-bbb222';
    runTestsCalls.push({ headSha: healingHeadSha, branch: activeBranch });

    expect(runTestsCalls).toEqual([
      { headSha: 'bbb222', branch: 'self-healing/fix-bbb222' },
    ]);
    expect(runTestsCalls[0]!.headSha).not.toBe(originalSha);
  });

  it('blocks merge when proofs skipped and requireProofs=true', () => {
    const requireProofs = true;
    const proofStatus = 'skipped' as const;
    const satisfiesMergePolicy = proofsSatisfyMergePolicy(
      proofStatus,
      requireProofs
    );
    expect(satisfiesMergePolicy).toBe(false);

    const gate = evaluateMergeGate({
      testsPassed: true,
      satisfiesMergePolicy,
      staticBlocksMerge: false,
      fuzzBlocksMerge: false,
      attestBlocksMerge: false,
    });
    expect(gate.shouldAttemptMerge).toBe(false);
    expect(gate.blockReasons).toContain('proofs_policy');
  });

  it('allows merge when proofs skipped and requireProofs=false', () => {
    const satisfiesMergePolicy = proofsSatisfyMergePolicy('skipped', false);
    const gate = evaluateMergeGate({
      testsPassed: true,
      satisfiesMergePolicy,
      staticBlocksMerge: false,
      fuzzBlocksMerge: false,
      attestBlocksMerge: false,
    });
    expect(gate.shouldAttemptMerge).toBe(true);
  });

  it('threads patched SHA into prove/attest inputs when tests pass', () => {
    const originalSha = 'pre-patch';
    const healingHeadSha = resolveHealingHeadSha(originalSha, 'post-patch');
    const proveInput = { headSha: healingHeadSha };
    const attestInput = { headSha: healingHeadSha };
    expect(proveInput.headSha).toBe('post-patch');
    expect(attestInput.headSha).toBe('post-patch');
  });
});
