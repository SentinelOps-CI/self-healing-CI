import { describe, expect, it } from '@jest/globals';
import { SecurityUtils } from '../utils/security.js';
import {
  getWorkflowNameAllowlistTokens,
  workflowNameMatchesAllowlist,
} from '../services/self-healing-policy.js';

/**
 * Replace STUB-006 / FAIL-009 smoke placeholders with real capability checks.
 */
describe('GitHub App', () => {
  it('runs under jest test environment', () => {
    expect(process.env.NODE_ENV).toBe('test');
  });

  it('validates private key PEM formats used by Probot', () => {
    expect(
      SecurityUtils.isValidPrivateKeyPem(
        '-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----'
      )
    ).toBe(true);
    expect(SecurityUtils.isValidPrivateKeyPem('not-a-key')).toBe(false);
  });

  it('workflow allowlist matches CI-like names only', () => {
    const tokens = getWorkflowNameAllowlistTokens();
    expect(workflowNameMatchesAllowlist('CI', tokens)).toBe(true);
    expect(workflowNameMatchesAllowlist('Nightly release notes', tokens)).toBe(
      false
    );
  });

  it('rate limiter fails closed without Redis', async () => {
    const prev = process.env['SELF_HEALING_ALLOW_DEGRADED'];
    delete process.env['SELF_HEALING_ALLOW_DEGRADED'];
    try {
      await expect(SecurityUtils.checkRateLimit('ip-x', null)).resolves.toBe(
        false
      );
    } finally {
      if (prev === undefined) {
        delete process.env['SELF_HEALING_ALLOW_DEGRADED'];
      } else {
        process.env['SELF_HEALING_ALLOW_DEGRADED'] = prev;
      }
    }
  });
});
