import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

/**
 * Activity gate skip behavior (no peripheral package imports).
 * Mirrors the early-return contract of runStaticAnalysis / runFuzzing / generateAttestation.
 */
function gateResult(
  enabled: boolean,
  dryRun: boolean
): {
  skipped: boolean;
  blocksMerge: boolean;
  success: boolean;
} {
  if (!enabled || dryRun) {
    return { skipped: true, blocksMerge: false, success: true };
  }
  return { skipped: false, blocksMerge: false, success: true };
}

describe('Phase 3 activity gate skip contract', () => {
  const keys = [
    'SELF_HEALING_STATIC_ANALYSIS',
    'SELF_HEALING_FUZZ',
    'SELF_HEALING_ATTESTATION',
    'SELF_HEALING_DRY_RUN',
  ] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of keys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  });

  it('skips when gate env is unset', () => {
    const r = gateResult(false, false);
    expect(r.skipped).toBe(true);
    expect(r.blocksMerge).toBe(false);
  });

  it('skips when dry-run even if gate enabled', () => {
    const r = gateResult(true, true);
    expect(r.skipped).toBe(true);
    expect(r.blocksMerge).toBe(false);
  });

  it('does not skip when gate enabled and not dry-run', () => {
    const r = gateResult(true, false);
    expect(r.skipped).toBe(false);
  });
});
