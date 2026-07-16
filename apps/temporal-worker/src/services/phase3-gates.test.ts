import { afterEach, describe, expect, it } from '@jest/globals';
import {
  getCostCaps,
  getFuzzDurationMs,
  getSelfHealingEnv,
  isEnvFlagTrue,
} from '../config/self-healing-env.js';

const GATE_ENV_KEYS = [
  'SELF_HEALING_STATIC_ANALYSIS',
  'SELF_HEALING_FUZZ',
  'SELF_HEALING_ATTESTATION',
  'SELF_HEALING_DRY_RUN',
  'SELF_HEALING_MAX_LOG_CHARS',
  'SELF_HEALING_MAX_CLAUDE_TOKENS',
  'SELF_HEALING_MAX_FAILED_JOB_LOGS',
  'SELF_HEALING_MAX_COST_TOKENS_PER_RUN',
  'SELF_HEALING_FUZZ_DURATION_MS',
  'SELF_HEALING_TRIAGE_FIRST',
  'SELF_HEALING_TRIAGE_MODEL',
  'SELF_HEALING_CLAUDE_MODEL',
] as const;

describe('Phase 3 gates env and cost caps', () => {
  const saved: Record<string, string | undefined> = {};

  afterEach(() => {
    for (const key of GATE_ENV_KEYS) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
      delete saved[key];
    }
  });

  function setEnv(
    key: (typeof GATE_ENV_KEYS)[number],
    value: string | undefined
  ) {
    saved[key] = process.env[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  it('defaults peripheral gates to off and autoMerge false', () => {
    for (const key of [
      'SELF_HEALING_STATIC_ANALYSIS',
      'SELF_HEALING_FUZZ',
      'SELF_HEALING_ATTESTATION',
    ] as const) {
      setEnv(key, undefined);
    }
    const env = getSelfHealingEnv();
    expect(env.staticAnalysisEnabled).toBe(false);
    expect(env.fuzzEnabled).toBe(false);
    expect(env.attestationEnabled).toBe(false);
    expect(env.autoMerge).toBe(false);
  });

  it('enables peripheral gates only for true/1', () => {
    setEnv('SELF_HEALING_STATIC_ANALYSIS', 'true');
    setEnv('SELF_HEALING_FUZZ', '1');
    setEnv('SELF_HEALING_ATTESTATION', 'yes');
    const env = getSelfHealingEnv();
    expect(env.staticAnalysisEnabled).toBe(true);
    expect(env.fuzzEnabled).toBe(true);
    expect(env.attestationEnabled).toBe(false);
  });

  it('isEnvFlagTrue only accepts true/1', () => {
    setEnv('SELF_HEALING_STATIC_ANALYSIS', 'yes');
    expect(isEnvFlagTrue('SELF_HEALING_STATIC_ANALYSIS')).toBe(false);
    setEnv('SELF_HEALING_STATIC_ANALYSIS', 'true');
    expect(isEnvFlagTrue('SELF_HEALING_STATIC_ANALYSIS')).toBe(true);
  });

  it('cost caps use safe defaults', () => {
    for (const key of [
      'SELF_HEALING_MAX_LOG_CHARS',
      'SELF_HEALING_MAX_CLAUDE_TOKENS',
      'SELF_HEALING_MAX_FAILED_JOB_LOGS',
      'SELF_HEALING_MAX_COST_TOKENS_PER_RUN',
    ] as const) {
      setEnv(key, undefined);
    }
    const caps = getCostCaps();
    expect(caps.maxLogChars).toBe(100_000);
    expect(caps.maxClaudeTokens).toBe(8192);
    expect(caps.maxFailedJobZips).toBe(5);
    expect(caps.maxTokensPerRun).toBe(50_000);
    expect(caps.triageFirst).toBe(false);
  });

  it('cost caps honor overrides', () => {
    setEnv('SELF_HEALING_MAX_LOG_CHARS', '50000');
    setEnv('SELF_HEALING_MAX_CLAUDE_TOKENS', '4096');
    setEnv('SELF_HEALING_MAX_FAILED_JOB_LOGS', '2');
    setEnv('SELF_HEALING_MAX_COST_TOKENS_PER_RUN', '10000');
    setEnv('SELF_HEALING_TRIAGE_FIRST', 'true');
    setEnv('SELF_HEALING_TRIAGE_MODEL', 'claude-3-haiku-20240307');
    setEnv('SELF_HEALING_CLAUDE_MODEL', 'claude-3-5-sonnet-20241022');
    const caps = getCostCaps();
    expect(caps.maxLogChars).toBe(50_000);
    expect(caps.maxClaudeTokens).toBe(4096);
    expect(caps.maxFailedJobZips).toBe(2);
    expect(caps.maxTokensPerRun).toBe(10_000);
    expect(caps.triageFirst).toBe(true);
    expect(caps.triageModel).toBe('claude-3-haiku-20240307');
    expect(caps.diagnosisModel).toBe('claude-3-5-sonnet-20241022');
  });

  it('getFuzzDurationMs defaults to 60s', () => {
    setEnv('SELF_HEALING_FUZZ_DURATION_MS', undefined);
    expect(getFuzzDurationMs()).toBe(60_000);
    setEnv('SELF_HEALING_FUZZ_DURATION_MS', '120000');
    expect(getFuzzDurationMs()).toBe(120_000);
  });
});
