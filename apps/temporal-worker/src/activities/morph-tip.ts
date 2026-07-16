/**
 * Pure Morph → worker tip mapping (no Morph SDK import).
 * Kept separate so unit tests do not load `@self-healing-ci/morph` ESM under Jest.
 */

export interface MorphTipResult {
  success: boolean;
  branch?: string;
  headSha?: string;
  /** @deprecated Prefer headSha. */
  patchSha?: string;
  filesChanged?: string[];
  error?: string;
}

/**
 * Map Morph apply result to the worker `{ branch, headSha }` contract.
 * Fail closed when the tip SHA is missing — tests must never run on an unknown tip.
 */
export function mapMorphApplyResult(
  result: {
    success: boolean;
    headSha?: string;
    patchSha?: string;
    branch?: string;
    filesChanged?: string[];
    error?: string;
    validationErrors?: string[];
  },
  healingBranch: string
): MorphTipResult {
  if (!result.success) {
    return {
      success: false,
      error:
        result.error || result.validationErrors?.[0] || 'Morph apply failed',
    };
  }

  const tipSha = result.headSha || result.patchSha;
  if (!tipSha) {
    return {
      success: false,
      error: 'Morph response missing headSha/patchSha',
    };
  }

  return {
    success: true,
    branch: result.branch || healingBranch,
    headSha: tipSha,
    patchSha: tipSha,
    filesChanged: result.filesChanged,
  };
}
