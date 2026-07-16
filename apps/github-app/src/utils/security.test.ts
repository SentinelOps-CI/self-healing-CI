import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { DeduplicationService } from '../services/deduplication.js';
import { SecurityUtils } from './security.js';

describe('SecurityUtils PEM validation', () => {
  it('accepts PKCS#8 and RSA PEM markers', () => {
    expect(
      SecurityUtils.isValidPrivateKeyPem(
        '-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----'
      )
    ).toBe(true);
    expect(
      SecurityUtils.isValidPrivateKeyPem(
        '-----BEGIN RSA PRIVATE KEY-----\nABC\n-----END RSA PRIVATE KEY-----'
      )
    ).toBe(true);
    expect(
      SecurityUtils.isValidPrivateKeyPem(
        '-----BEGIN EC PRIVATE KEY-----\nABC\n-----END EC PRIVATE KEY-----'
      )
    ).toBe(true);
  });

  it('rejects non-PEM material', () => {
    expect(SecurityUtils.isValidPrivateKeyPem('not-a-key')).toBe(false);
  });
});

describe('SecurityUtils.checkRateLimit', () => {
  const savedDegraded = process.env['SELF_HEALING_ALLOW_DEGRADED'];

  afterEach(() => {
    if (savedDegraded === undefined) {
      delete process.env['SELF_HEALING_ALLOW_DEGRADED'];
    } else {
      process.env['SELF_HEALING_ALLOW_DEGRADED'] = savedDegraded;
    }
  });

  it('denies when Redis is null and degraded is not enabled', async () => {
    delete process.env['SELF_HEALING_ALLOW_DEGRADED'];
    await expect(SecurityUtils.checkRateLimit('ip-1', null)).resolves.toBe(
      false
    );
  });

  it('allows when Redis is null and degraded is enabled', async () => {
    process.env['SELF_HEALING_ALLOW_DEGRADED'] = 'true';
    await expect(SecurityUtils.checkRateLimit('ip-1', null)).resolves.toBe(
      true
    );
  });

  it('enforces sliding window with a mock Redis', async () => {
    delete process.env['SELF_HEALING_ALLOW_DEGRADED'];
    const zset: Array<{ score: number; member: string }> = [];
    const redis = {
      pipeline() {
        const ops: Array<() => unknown> = [];
        return {
          zremrangebyscore(_k: string, _min: number, max: number) {
            ops.push(() => {
              for (let i = zset.length - 1; i >= 0; i--) {
                if (zset[i]!.score <= max) {
                  zset.splice(i, 1);
                }
              }
              return 0;
            });
            return this;
          },
          zadd(_k: string, score: number, member: string) {
            ops.push(() => {
              zset.push({ score, member });
              return 1;
            });
            return this;
          },
          zcard() {
            ops.push(() => zset.length);
            return this;
          },
          pexpire() {
            ops.push(() => 1);
            return this;
          },
          async exec() {
            return ops.map(fn => [null, fn()]);
          },
        };
      },
    };

    const cfg = { rateLimitWindowMs: 60_000, maxRequestsPerWindow: 2 };
    expect(
      await SecurityUtils.checkRateLimit('a', redis as never, 1000, cfg)
    ).toBe(true);
    expect(
      await SecurityUtils.checkRateLimit('a', redis as never, 1001, cfg)
    ).toBe(true);
    expect(
      await SecurityUtils.checkRateLimit('a', redis as never, 1002, cfg)
    ).toBe(false);
  });
});

describe('DeduplicationService fail-closed budget', () => {
  const savedDegraded = process.env['SELF_HEALING_ALLOW_DEGRADED'];

  beforeEach(() => {
    delete process.env['SELF_HEALING_ALLOW_DEGRADED'];
  });

  afterEach(() => {
    if (savedDegraded === undefined) {
      delete process.env['SELF_HEALING_ALLOW_DEGRADED'];
    } else {
      process.env['SELF_HEALING_ALLOW_DEGRADED'] = savedDegraded;
    }
  });

  it('denies budget when Redis cannot initialize (fail-closed)', async () => {
    const svc = new DeduplicationService({
      redisUrl: 'redis://127.0.0.1:1',
      dynamoEnabled: false,
      connectTimeoutMs: 200,
    });
    await expect(svc.consumeSelfHealingBudget('acme/repo', 10)).resolves.toBe(
      false
    );
    await svc.close();
  });

  it('allows budget in degraded mode when Redis is down', async () => {
    process.env['SELF_HEALING_ALLOW_DEGRADED'] = 'true';
    const svc = new DeduplicationService({
      redisUrl: 'redis://127.0.0.1:1',
      dynamoEnabled: false,
      connectTimeoutMs: 200,
    });
    await expect(svc.consumeSelfHealingBudget('acme/repo', 10)).resolves.toBe(
      true
    );
    await svc.close();
  });

  it('treats Redis-down as duplicate when fail-closed', async () => {
    const svc = new DeduplicationService({
      redisUrl: 'redis://127.0.0.1:1',
      dynamoEnabled: false,
      connectTimeoutMs: 200,
    });
    await expect(svc.isDuplicate('acme/repo', 1, 'abc')).resolves.toBe(true);
    await svc.close();
  });

  it('isReady is Redis-primary (DynamoDB optional)', async () => {
    const svc = new DeduplicationService({ dynamoEnabled: false });
    // Not initialized → not ready
    await expect(svc.isReady()).resolves.toBe(false);
  });
});
