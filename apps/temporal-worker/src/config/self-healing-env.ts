/**
 * Environment-driven controls for self-healing (read in activities / Node only).
 * Workflows must not read process.env — pass derived flags via activity results.
 */

export type ProofStatus = 'passed' | 'failed' | 'skipped';

export function getSelfHealingEnv(): {
  dryRun: boolean;
  autoMerge: boolean;
  patchBackend: 'github' | 'morph';
  maxRunsPerDay: number;
  selfHealingEnabled: boolean;
  maxDiagnosisRetries: number;
  requireProofs: boolean;
  staticAnalysisEnabled: boolean;
  fuzzEnabled: boolean;
  attestationEnabled: boolean;
} {
  return {
    selfHealingEnabled: process.env['SELF_HEALING_ENABLED'] !== 'false',
    dryRun: process.env['SELF_HEALING_DRY_RUN'] === 'true',
    autoMerge: process.env['SELF_HEALING_AUTO_MERGE'] === 'true',
    patchBackend: process.env['PATCH_BACKEND'] === 'morph' ? 'morph' : 'github',
    maxRunsPerDay: parseInt(
      process.env['SELF_HEALING_MAX_RUNS_PER_DAY'] || '20',
      10
    ),
    maxDiagnosisRetries: parseMaxDiagnosisRetries(),
    requireProofs: resolveRequireProofs(),
    staticAnalysisEnabled: isEnvFlagTrue('SELF_HEALING_STATIC_ANALYSIS'),
    fuzzEnabled: isEnvFlagTrue('SELF_HEALING_FUZZ'),
    attestationEnabled: isEnvFlagTrue('SELF_HEALING_ATTESTATION'),
  };
}

/** True only for explicit `true` / `1` (peripheral gates default off). */
export function isEnvFlagTrue(name: string): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  return raw === 'true' || raw === '1';
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) {
    return fallback;
  }
  return n;
}

/**
 * Hard cost / abuse caps (fail-closed when exceeded).
 * Defaults keep log/token download budgets bounded for production safety.
 */
export function getCostCaps(): {
  maxLogChars: number;
  maxClaudeTokens: number;
  maxFailedJobZips: number;
  maxTokensPerRun: number;
  diagnosisModel: string;
  triageModel: string | undefined;
  triageFirst: boolean;
} {
  return {
    // Lower than legacy 400k — still enough for diagnosis context
    maxLogChars: parsePositiveInt(
      process.env['SELF_HEALING_MAX_LOG_CHARS'],
      100_000
    ),
    maxClaudeTokens: parsePositiveInt(
      process.env['SELF_HEALING_MAX_CLAUDE_TOKENS'],
      8192
    ),
    maxFailedJobZips: parsePositiveInt(
      process.env['SELF_HEALING_MAX_FAILED_JOB_LOGS'],
      5
    ),
    maxTokensPerRun: parsePositiveInt(
      process.env['SELF_HEALING_MAX_COST_TOKENS_PER_RUN'],
      50_000
    ),
    diagnosisModel:
      process.env['SELF_HEALING_CLAUDE_MODEL']?.trim() ||
      'claude-3-5-haiku-20241022',
    triageModel: process.env['SELF_HEALING_TRIAGE_MODEL']?.trim() || undefined,
    triageFirst: isEnvFlagTrue('SELF_HEALING_TRIAGE_FIRST'),
  };
}

export function getFuzzDurationMs(): number {
  return parsePositiveInt(process.env['SELF_HEALING_FUZZ_DURATION_MS'], 60_000);
}

export function parseMaxDiagnosisRetries(): number {
  const raw = process.env['SELF_HEALING_MAX_DIAGNOSIS_RETRIES'];
  if (raw === undefined || raw.trim() === '') {
    return 1;
  }
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) {
    return 1;
  }
  return n;
}

/**
 * Lean mode is enabled when proofs execution is not explicitly disabled and a
 * backend is configured (http credentials, local mode, or auto with workspace).
 */
export function isLeanModeEnabled(): boolean {
  const mode =
    process.env['LEAN_PROOFS_EXECUTION_MODE']?.trim().toLowerCase() || 'auto';
  if (mode === 'disabled' || mode === 'off' || mode === 'none') {
    return false;
  }
  if (mode === 'http') {
    return Boolean(
      process.env['LEAN_API_URL']?.trim() && process.env['LEAN_API_KEY']?.trim()
    );
  }
  if (mode === 'local') {
    return true;
  }
  // auto
  if (
    process.env['LEAN_API_URL']?.trim() &&
    process.env['LEAN_API_KEY']?.trim()
  ) {
    return true;
  }
  return Boolean(process.env['LEAN_LOCAL_WORKSPACE']?.trim());
}

/**
 * Default REQUIRE_PROOFS=true when Lean mode is enabled; otherwise false.
 * Explicit SELF_HEALING_REQUIRE_PROOFS overrides.
 */
export function resolveRequireProofs(): boolean {
  const explicit = process.env['SELF_HEALING_REQUIRE_PROOFS']
    ?.trim()
    .toLowerCase();
  if (explicit === 'true' || explicit === '1') {
    return true;
  }
  if (explicit === 'false' || explicit === '0') {
    return false;
  }
  return isLeanModeEnabled();
}

/**
 * Auto-merge proof gate: tests must already have passed.
 * Merge allowed when proofs passed, or proofs skipped and requireProofs is false.
 */
export function proofsSatisfyMergePolicy(
  status: ProofStatus,
  requireProofs: boolean = resolveRequireProofs()
): boolean {
  if (status === 'passed') {
    return true;
  }
  if (status === 'skipped' && !requireProofs) {
    return true;
  }
  return false;
}
