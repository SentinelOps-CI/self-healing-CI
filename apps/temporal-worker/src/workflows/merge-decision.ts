/**
 * Pure merge-gate helpers used by SelfHealingWorkflow (and unit tests).
 * Keep decision logic out of Temporal workflow determinism constraints.
 */

export type ProofStatus = 'passed' | 'failed' | 'skipped';

export interface MergeGateInput {
  testsPassed: boolean;
  /** From validateProofs.satisfiesMergePolicy */
  satisfiesMergePolicy: boolean;
  staticBlocksMerge: boolean;
  fuzzBlocksMerge: boolean;
  attestBlocksMerge: boolean;
}

export interface MergeGateResult {
  peripheralGatesPassed: boolean;
  shouldAttemptMerge: boolean;
  blockReasons: string[];
}

/**
 * Decide whether the workflow may call mergeChanges.
 * Mirrors SelfHealingWorkflow MERGE gate: tests + proofs policy + peripherals.
 */
export function evaluateMergeGate(input: MergeGateInput): MergeGateResult {
  const blockReasons: string[] = [];
  if (!input.testsPassed) {
    blockReasons.push('tests_failed');
  }
  if (!input.satisfiesMergePolicy) {
    blockReasons.push('proofs_policy');
  }
  if (input.staticBlocksMerge) {
    blockReasons.push('static_analysis');
  }
  if (input.fuzzBlocksMerge) {
    blockReasons.push('fuzz');
  }
  if (input.attestBlocksMerge) {
    blockReasons.push('attestation');
  }

  const peripheralGatesPassed =
    !input.staticBlocksMerge &&
    !input.fuzzBlocksMerge &&
    !input.attestBlocksMerge;

  const shouldAttemptMerge =
    input.testsPassed && input.satisfiesMergePolicy && peripheralGatesPassed;

  return { peripheralGatesPassed, shouldAttemptMerge, blockReasons };
}

/**
 * Track healing tip SHA after applyPatch (Phase 1 invariant).
 */
export function resolveHealingHeadSha(
  originalHeadSha: string,
  patchHeadSha: string | undefined | null
): string {
  if (typeof patchHeadSha === 'string' && patchHeadSha.trim() !== '') {
    return patchHeadSha;
  }
  return originalHeadSha;
}
