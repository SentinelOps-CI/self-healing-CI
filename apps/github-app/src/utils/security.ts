import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import type Redis from 'ioredis';

import { logger } from './logger.js';

/**
 * Security utilities for input validation, sanitization, and security checks
 */

export interface SecurityConfig {
  maxInputLength: number;
  allowedOrigins: string[];
  rateLimitWindowMs: number;
  maxRequestsPerWindow: number;
}

export class SecurityUtils {
  private static readonly DEFAULT_CONFIG: SecurityConfig = {
    maxInputLength: 10000,
    allowedOrigins: ['https://github.com', 'https://api.github.com'],
    rateLimitWindowMs: 60000, // 1 minute
    maxRequestsPerWindow: 100,
  };

  private static readonly XSS_PATTERNS = [
    /<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi,
    /javascript:/gi,
    /on\w+\s*=/gi,
    /<iframe\b[^<]*(?:(?!<\/iframe>)<[^<]*)*<\/iframe>/gi,
    /<object\b[^<]*(?:(?!<\/object>)<[^<]*)*<\/object>/gi,
    /<embed\b[^<]*(?:(?!<\/embed>)<[^<]*)*<\/embed>/gi,
  ];

  private static readonly SQL_INJECTION_PATTERNS = [
    /(\b(union|select|insert|update|delete|drop|create|alter|exec|execute|script)\b)/gi,
    /(--|\/\*|\*\/|xp_|sp_)/gi,
    /(\b(and|or)\s+\d+\s*=\s*\d+)/gi,
  ];

  private static readonly PRIVATE_KEY_MARKERS = [
    '-----BEGIN RSA PRIVATE KEY-----',
    '-----BEGIN PRIVATE KEY-----',
    '-----BEGIN EC PRIVATE KEY-----',
    '-----BEGIN OPENSSH PRIVATE KEY-----',
  ];

  /**
   * Validate and sanitize input strings
   */
  static validateAndSanitizeInput(input: string, maxLength?: number): string {
    if (!input || typeof input !== 'string') {
      throw new Error('Invalid input: must be a non-empty string');
    }

    const maxLen = maxLength || this.DEFAULT_CONFIG.maxInputLength;
    if (input.length > maxLen) {
      throw new Error(`Input too long: maximum ${maxLen} characters allowed`);
    }

    // Remove null bytes and control characters (avoid no-control-regex in ESLint)
    let sanitized = [...input]
      .filter(ch => {
        const c = ch.charCodeAt(0);
        return c >= 32 && c !== 127;
      })
      .join('');

    // Remove XSS patterns
    this.XSS_PATTERNS.forEach(pattern => {
      sanitized = sanitized.replace(pattern, '');
    });

    // Remove SQL injection patterns
    this.SQL_INJECTION_PATTERNS.forEach(pattern => {
      sanitized = sanitized.replace(pattern, '');
    });

    // Trim whitespace
    sanitized = sanitized.trim();

    if (sanitized.length === 0) {
      throw new Error('Input contains only invalid characters');
    }

    return sanitized;
  }

  /**
   * Validate GitHub webhook signature against a raw body string.
   * Prefer Probot's built-in raw-body verification for HTTP webhooks.
   */
  static validateGitHubWebhook(
    payload: string,
    signature: string,
    secret: string
  ): boolean {
    try {
      const expectedSignature = `sha256=${createHmac('sha256', secret)
        .update(payload)
        .digest('hex')}`;

      const sigBuf = Buffer.from(signature);
      const expBuf = Buffer.from(expectedSignature);
      if (sigBuf.length !== expBuf.length) {
        return false;
      }
      return timingSafeEqual(sigBuf, expBuf);
    } catch (error) {
      logger.error('GitHub webhook validation failed:', error);
      return false;
    }
  }

  /**
   * Validate origin for CORS
   */
  static validateOrigin(origin: string): boolean {
    if (!origin) return false;

    try {
      const url = new URL(origin);
      return this.DEFAULT_CONFIG.allowedOrigins.includes(url.origin);
    } catch {
      return false;
    }
  }

  /**
   * Redis sliding-window rate limit.
   * Returns true if the request is allowed.
   * Fail-closed when Redis is unavailable unless SELF_HEALING_ALLOW_DEGRADED=true.
   */
  static async checkRateLimit(
    identifier: string,
    redis: Redis | null,
    currentTime: number = Date.now(),
    config: Pick<
      SecurityConfig,
      'rateLimitWindowMs' | 'maxRequestsPerWindow'
    > = this.DEFAULT_CONFIG
  ): Promise<boolean> {
    if (!redis) {
      if (process.env['SELF_HEALING_ALLOW_DEGRADED'] === 'true') {
        logger.warn('Rate limit skipped: Redis unavailable (degraded mode)');
        return true;
      }
      logger.error('Rate limit deny: Redis unavailable (fail-closed)');
      return false;
    }

    const windowMs = config.rateLimitWindowMs;
    const max = config.maxRequestsPerWindow;
    const key = `rate_limit:${identifier}`;
    const windowStart = currentTime - windowMs;

    try {
      const pipeline = redis.pipeline();
      pipeline.zremrangebyscore(key, 0, windowStart);
      pipeline.zadd(key, currentTime, `${currentTime}:${Math.random()}`);
      pipeline.zcard(key);
      pipeline.pexpire(key, windowMs);
      const results = await pipeline.exec();
      if (!results) {
        throw new Error('Redis pipeline returned null');
      }
      const countEntry = results[2];
      if (!countEntry || countEntry[0]) {
        throw countEntry?.[0] ?? new Error('Redis zcard failed');
      }
      const count = Number(countEntry[1]);
      return count <= max;
    } catch (error) {
      logger.error('Rate limit Redis error', {
        error: error instanceof Error ? error.message : String(error),
      });
      if (process.env['SELF_HEALING_ALLOW_DEGRADED'] === 'true') {
        return true;
      }
      return false;
    }
  }

  /**
   * Validate environment variables for security
   */
  static validateEnvironment(): void {
    const requiredVars = [
      'GITHUB_APP_ID',
      'GITHUB_PRIVATE_KEY',
      'GITHUB_WEBHOOK_SECRET',
    ];

    const missingVars = requiredVars.filter(varName => !process.env[varName]);

    if (missingVars.length > 0) {
      throw new Error(
        `Missing required environment variables: ${missingVars.join(', ')}`
      );
    }

    const privateKey = process.env['GITHUB_PRIVATE_KEY'];
    if (privateKey && !this.isValidPrivateKeyPem(privateKey)) {
      throw new Error(
        'Invalid GitHub private key format (expected PEM: RSA, PKCS#8, EC, or OpenSSH)'
      );
    }

    const webhookSecret = process.env['GITHUB_WEBHOOK_SECRET'];
    if (webhookSecret && webhookSecret.length < 16) {
      throw new Error(
        'GitHub webhook secret must be at least 16 characters long'
      );
    }
  }

  /**
   * Accept RSA, PKCS#8, EC, and OpenSSH PEM private key formats.
   */
  static isValidPrivateKeyPem(privateKey: string): boolean {
    const normalized = privateKey.includes('\\n')
      ? privateKey.replace(/\\n/g, '\n')
      : privateKey;
    return this.PRIVATE_KEY_MARKERS.some(marker => normalized.includes(marker));
  }

  /**
   * Sanitize error messages to prevent information disclosure
   */
  static sanitizeError(error: Error): string {
    const message = error.message || 'Unknown error';

    const sanitized = message
      .replace(/password\s*=\s*[^\s]+/gi, 'password=***')
      .replace(/key\s*=\s*[^\s]+/gi, 'key=***')
      .replace(/secret\s*=\s*[^\s]+/gi, 'secret=***')
      .replace(/token\s*=\s*[^\s]+/gi, 'token=***');

    return sanitized;
  }

  /**
   * Generate secure random string
   */
  static generateSecureToken(length: number = 32): string {
    return randomBytes(length).toString('hex');
  }

  /**
   * Hash sensitive data
   */
  static hashData(data: string, salt?: string): string {
    const hash = createHash('sha256');
    hash.update(data + (salt || ''));
    return hash.digest('hex');
  }

  static getDefaultConfig(): SecurityConfig {
    return { ...this.DEFAULT_CONFIG };
  }
}

export function allowDegradedMode(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env['SELF_HEALING_ALLOW_DEGRADED'] === 'true';
}
