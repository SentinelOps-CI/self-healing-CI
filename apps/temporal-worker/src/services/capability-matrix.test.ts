import { describe, expect, it } from '@jest/globals';
import {
  evaluateMergeGate,
  resolveHealingHeadSha,
} from '../workflows/merge-decision.js';
import {
  getCostCaps,
  getSelfHealingEnv,
  proofsSatisfyMergePolicy,
} from '../config/self-healing-env.js';

/**
 * Parameterized matrix: TEST_EXECUTION_MODE × PATCH_BACKEND × Lean × peripheral flags.
 */
describe('capability matrix', () => {
  const testModes = ['disabled', 'local', 'http', 'docker'] as const;
  const patchBackends = ['github', 'morph'] as const;
  const leanModes = ['disabled', 'http', 'local', 'auto'] as const;
  const peripheralCombos = [
    { staticAnalysis: false, fuzz: false, attest: false },
    { staticAnalysis: true, fuzz: false, attest: false },
    { staticAnalysis: false, fuzz: true, attest: false },
    { staticAnalysis: false, fuzz: false, attest: true },
    { staticAnalysis: true, fuzz: true, attest: true },
  ] as const;

  function withEnv(
    env: Record<string, string | undefined>,
    fn: () => void
  ): void {
    const saved: Record<string, string | undefined> = {};
    for (const key of Object.keys(env)) {
      saved[key] = process.env[key];
      const v = env[key];
      if (v === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = v;
      }
    }
    try {
      fn();
    } finally {
      for (const [key, v] of Object.entries(saved)) {
        if (v === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = v;
        }
      }
    }
  }

  it.each([...testModes])(
    'parses TEST_EXECUTION_MODE=%s without throwing',
    mode => {
      withEnv({ SELF_HEALING_TEST_EXECUTION_MODE: mode }, () => {
        expect(process.env['SELF_HEALING_TEST_EXECUTION_MODE']).toBe(mode);
        expect(getCostCaps().maxClaudeTokens).toBeGreaterThan(0);
      });
    }
  );

  it.each([...patchBackends])('PATCH_BACKEND=%s', backend => {
    withEnv({ PATCH_BACKEND: backend }, () => {
      expect(getSelfHealingEnv().patchBackend).toBe(backend);
    });
  });

  it.each([...leanModes])(
    'Lean mode=%s affects requireProofs default',
    mode => {
      withEnv(
        {
          LEAN_PROOFS_EXECUTION_MODE: mode,
          SELF_HEALING_REQUIRE_PROOFS: undefined,
          LEAN_API_URL:
            mode === 'http' || mode === 'auto'
              ? 'https://lean.test'
              : undefined,
          LEAN_API_KEY: mode === 'http' || mode === 'auto' ? 'k' : undefined,
          LEAN_LOCAL_WORKSPACE: mode === 'local' ? '/tmp/lean' : undefined,
        },
        () => {
          const env = getSelfHealingEnv();
          if (mode === 'disabled') {
            expect(env.requireProofs).toBe(false);
          } else if (mode === 'http' || mode === 'auto' || mode === 'local') {
            expect(env.requireProofs).toBe(true);
          }
          if (env.requireProofs) {
            expect(proofsSatisfyMergePolicy('skipped', true)).toBe(false);
          }
        }
      );
    }
  );

  it.each(peripheralCombos.map(c => [c.staticAnalysis, c.fuzz, c.attest, c]))(
    'peripheral flags static=%s fuzz=%s attest=%s',
    (staticAnalysis, fuzz, attest) => {
      withEnv(
        {
          SELF_HEALING_STATIC_ANALYSIS: staticAnalysis ? 'true' : undefined,
          SELF_HEALING_FUZZ: fuzz ? 'true' : undefined,
          SELF_HEALING_ATTESTATION: attest ? 'true' : undefined,
        },
        () => {
          const env = getSelfHealingEnv();
          expect(env.staticAnalysisEnabled).toBe(staticAnalysis);
          expect(env.fuzzEnabled).toBe(fuzz);
          expect(env.attestationEnabled).toBe(attest);
        }
      );
    }
  );

  it('dry-run keeps merge gate independent of LLM (cost ≈ 0 path)', () => {
    withEnv({ SELF_HEALING_DRY_RUN: 'true' }, () => {
      expect(getSelfHealingEnv().dryRun).toBe(true);
      const gate = evaluateMergeGate({
        testsPassed: true,
        satisfiesMergePolicy: proofsSatisfyMergePolicy('skipped', false),
        staticBlocksMerge: false,
        fuzzBlocksMerge: false,
        attestBlocksMerge: false,
      });
      expect(gate.shouldAttemptMerge).toBe(true);
      expect(resolveHealingHeadSha('a', 'b')).toBe('b');
    });
  });
});
