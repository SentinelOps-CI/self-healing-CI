import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { validateProofs } from './lean-proof-client.js';
import {
  proofsSatisfyMergePolicy,
  resolveRequireProofs,
} from '../config/self-healing-env.js';

const ENV_KEYS = [
  'LEAN_API_URL',
  'LEAN_API_KEY',
  'LEAN_PROOFS_EXECUTION_MODE',
  'LEAN_LOCAL_WORKSPACE',
  'SELF_HEALING_REQUIRE_PROOFS',
] as const;

describe('lean-proof-client', () => {
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {};
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = savedEnv[k];
      }
    }
  });

  it('empty proofFiles → skipped, never success', async () => {
    process.env['SELF_HEALING_REQUIRE_PROOFS'] = 'false';
    const r = await validateProofs({
      repository: 'a/b',
      headSha: 'x',
      branch: 'main',
      proofFiles: [],
    });
    expect(r.status).toBe('skipped');
    expect(r.success).toBe(false);
    expect(r.totalProofs).toBe(0);
    expect(r.satisfiesMergePolicy).toBe(true);
  });

  it('empty proofs block merge when REQUIRE_PROOFS=true', async () => {
    process.env['SELF_HEALING_REQUIRE_PROOFS'] = 'true';
    const r = await validateProofs({
      repository: 'a/b',
      headSha: 'x',
      branch: 'main',
      proofFiles: [],
    });
    expect(r.status).toBe('skipped');
    expect(r.satisfiesMergePolicy).toBe(false);
  });

  it('http mode fails fast when API is not configured', async () => {
    process.env['LEAN_PROOFS_EXECUTION_MODE'] = 'http';
    const r = await validateProofs({
      repository: 'a/b',
      headSha: 'x',
      branch: 'main',
      proofFiles: ['Proofs/Foo.lean'],
    });
    expect(r.status).toBe('failed');
    expect(r.success).toBe(false);
    expect(r.errors.some(e => /LEAN_API/i.test(e))).toBe(true);
  });

  it('parses a successful Lean HTTP response as passed', async () => {
    const nock = (await import('nock')).default;
    process.env['LEAN_PROOFS_EXECUTION_MODE'] = 'http';
    process.env['LEAN_API_URL'] = 'https://lean.test';
    process.env['LEAN_API_KEY'] = 'secret';

    nock('https://lean.test').post('/v1/proofs/validate').reply(200, {
      success: true,
      validatedProofs: 3,
      totalProofs: 3,
      errors: [],
    });

    const r = await validateProofs({
      repository: 'a/b',
      headSha: 'x',
      branch: 'main',
      proofFiles: ['a.lean'],
    });
    expect(r.status).toBe('passed');
    expect(r.success).toBe(true);
    expect(r.validatedProofs).toBe(3);
    expect(r.satisfiesMergePolicy).toBe(true);
    nock.cleanAll();
  });
});

describe('proofsSatisfyMergePolicy', () => {
  it('allows passed always', () => {
    expect(proofsSatisfyMergePolicy('passed', true)).toBe(true);
    expect(proofsSatisfyMergePolicy('passed', false)).toBe(true);
  });

  it('allows skipped only when proofs not required', () => {
    expect(proofsSatisfyMergePolicy('skipped', false)).toBe(true);
    expect(proofsSatisfyMergePolicy('skipped', true)).toBe(false);
  });

  it('never allows failed', () => {
    expect(proofsSatisfyMergePolicy('failed', false)).toBe(false);
    expect(proofsSatisfyMergePolicy('failed', true)).toBe(false);
  });
});

describe('resolveRequireProofs', () => {
  const keys = [
    'SELF_HEALING_REQUIRE_PROOFS',
    'LEAN_PROOFS_EXECUTION_MODE',
    'LEAN_API_URL',
    'LEAN_API_KEY',
    'LEAN_LOCAL_WORKSPACE',
  ] as const;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = {};
    for (const k of keys) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('defaults true when Lean HTTP is configured', () => {
    process.env['LEAN_PROOFS_EXECUTION_MODE'] = 'auto';
    process.env['LEAN_API_URL'] = 'https://lean.test';
    process.env['LEAN_API_KEY'] = 'k';
    expect(resolveRequireProofs()).toBe(true);
  });

  it('defaults false when Lean is disabled', () => {
    process.env['LEAN_PROOFS_EXECUTION_MODE'] = 'disabled';
    expect(resolveRequireProofs()).toBe(false);
  });
});
