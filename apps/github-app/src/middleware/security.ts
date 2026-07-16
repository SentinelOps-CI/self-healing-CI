import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type Redis from 'ioredis';
import { logger } from '../utils/logger.js';
import { SecurityUtils } from '../utils/security.js';

/**
 * Security middleware for the owned Fastify 5 server.
 * Relies on Probot createNodeMiddleware for webhook HMAC (raw body).
 * Does not re-verify JSON.stringify(body) signatures.
 */
export class SecurityMiddleware {
  private static redis: Redis | null = null;

  static setRedis(redis: Redis | null): void {
    this.redis = redis;
  }

  /**
   * Register security middleware with Fastify
   */
  static register(app: FastifyInstance, redis?: Redis | null): void {
    if (redis !== undefined) {
      this.redis = redis;
    }

    app.addHook('onRequest', this.rejectTabContentType);
    app.addHook('onRequest', this.addSecurityHeaders);
    app.addHook('onRequest', this.handleCORS);
    app.addHook('onRequest', this.rateLimit);
    app.addHook('preValidation', this.validateRequest);
    app.setErrorHandler(this.handleError);

    logger.info('Security middleware registered');
  }

  /**
   * Defense in depth for Content-Type tab bypass (GHSA-jx2c-rxcm-jvmq).
   * Fastify >=5.7.2 patches this; reject tabs regardless.
   */
  private static rejectTabContentType(
    request: FastifyRequest,
    reply: FastifyReply,
    done: () => void
  ): void {
    const contentType = request.headers['content-type'];
    if (typeof contentType === 'string' && contentType.includes('\t')) {
      reply.status(400).send({
        error: 'Bad Request',
        message: 'Invalid Content-Type header',
      });
      return;
    }
    done();
  }

  /**
   * Add security headers without unsafe-inline / unsafe-eval.
   */
  private static addSecurityHeaders(
    request: FastifyRequest,
    reply: FastifyReply,
    done: () => void
  ): void {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('X-XSS-Protection', '1; mode=block');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    reply.header(
      'Permissions-Policy',
      'geolocation=(), microphone=(), camera=()'
    );

    const csp = [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data: https:",
      "font-src 'self'",
      "connect-src 'self' https://api.github.com https://api.anthropic.com",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "object-src 'none'",
    ].join('; ');

    reply.header('Content-Security-Policy', csp);

    if (request.protocol === 'https') {
      reply.header(
        'Strict-Transport-Security',
        'max-age=31536000; includeSubDomains; preload'
      );
    }

    done();
  }

  private static handleCORS(
    request: FastifyRequest,
    reply: FastifyReply,
    done: () => void
  ): void {
    const origin = request.headers.origin;

    if (origin && SecurityUtils.validateOrigin(origin)) {
      reply.header('Access-Control-Allow-Origin', origin);
      reply.header(
        'Access-Control-Allow-Methods',
        'GET, POST, PUT, DELETE, OPTIONS'
      );
      reply.header(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-GitHub-Event, X-GitHub-Delivery, X-Hub-Signature-256'
      );
      reply.header('Access-Control-Max-Age', '86400');
    }

    if (request.method === 'OPTIONS') {
      reply.status(200).send();
      return;
    }

    done();
  }

  /**
   * Redis sliding-window rate limiting (async Fastify hook).
   */
  private static async rateLimit(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    const clientId = request.ip || 'unknown';
    const allowed = await SecurityUtils.checkRateLimit(clientId, this.redis);

    if (!allowed) {
      await reply.status(429).send({
        error: 'Too Many Requests',
        message: 'Rate limit exceeded. Please try again later.',
        retryAfter: 60,
      });
    }
  }

  /**
   * Validate incoming requests. Webhook signature verification is left to Probot.
   */
  private static validateRequest(
    request: FastifyRequest,
    reply: FastifyReply,
    done: () => void
  ): void {
    try {
      const contentLength = parseInt(request.headers['content-length'] || '0');
      if (contentLength > 10 * 1024 * 1024) {
        reply.status(413).send({
          error: 'Payload Too Large',
          message: 'Request body too large',
        });
        return;
      }

      if (request.method === 'POST') {
        const contentType = request.headers['content-type'];
        // Probot webhook posts are application/json; skip strict check for health tools
        if (
          contentType &&
          !contentType.includes('application/json') &&
          !contentType.includes('application/x-www-form-urlencoded')
        ) {
          reply.status(400).send({
            error: 'Bad Request',
            message: 'Invalid content type. Expected application/json',
          });
          return;
        }
      }

      done();
    } catch (error) {
      logger.error('Request validation failed:', error);
      reply.status(400).send({
        error: 'Bad Request',
        message: 'Request validation failed',
      });
    }
  }

  private static handleError(
    error: Error,
    request: FastifyRequest,
    reply: FastifyReply
  ): void {
    logger.error('Unhandled error:', {
      error: SecurityUtils.sanitizeError(error),
      url: request.url,
      method: request.method,
      ip: request.ip,
      userAgent: request.headers['user-agent'],
    });

    const statusCode = reply.statusCode || 500;
    const isClientError = statusCode >= 400 && statusCode < 500;

    if (isClientError) {
      reply.status(statusCode).send({
        error: error.name || 'Bad Request',
        message: SecurityUtils.sanitizeError(error),
      });
    } else {
      reply.status(500).send({
        error: 'Internal Server Error',
        message: 'An unexpected error occurred',
      });
    }
  }
}
