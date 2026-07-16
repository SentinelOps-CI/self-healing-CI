import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import { createNodeMiddleware, Probot, type Context } from 'probot';
import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { SecurityMiddleware } from './middleware/security.js';
import { DeduplicationService } from './services/deduplication.js';
import { workflowNameMatchesAllowlist } from './services/self-healing-policy.js';
import { TemporalClient } from './services/temporal.js';
import type { WorkflowRunEvent } from './types/workflow-run.js';
import { logger } from './utils/logger.js';

// Type for environment variables
interface ProcessEnv {
  NODE_ENV?: string;
  npm_package_version?: string;
  [key: string]: string | undefined;
}

type IncomingWithBody = IncomingMessage & { body?: string | Buffer };

function bearerMatches(header: string | undefined, expected: string): boolean {
  if (!header || !header.startsWith('Bearer ')) {
    return false;
  }
  const provided = header.slice('Bearer '.length).trim();
  if (!provided || provided.length !== expected.length) {
    return false;
  }
  try {
    return timingSafeEqual(
      Buffer.from(provided, 'utf8'),
      Buffer.from(expected, 'utf8')
    );
  } catch {
    return false;
  }
}

export class SelfHealingCIApp {
  private app: Probot;
  private server: FastifyInstance;
  private deduplicationService: DeduplicationService;
  private temporalService: TemporalClient;
  private readonly webhooksPath = '/api/github/webhooks';

  constructor() {
    this.app = new Probot({
      appId: (process.env as ProcessEnv)['GITHUB_APP_ID'] || '',
      privateKey: (process.env as ProcessEnv)['GITHUB_PRIVATE_KEY'] || '',
      secret: (process.env as ProcessEnv)['GITHUB_WEBHOOK_SECRET'] || '',
    });

    // Own Fastify 5 (>=5.7.2 clears GHSA-jx2c-rxcm-jvmq). Probot 13 embeds
    // Express; do not cast Probot's server as Fastify.
    this.server = Fastify({
      logger: false,
      trustProxy: true,
      requestTimeout: 30_000,
    });

    this.deduplicationService = new DeduplicationService();
    this.temporalService = new TemporalClient();

    this.configureRawJsonParser();
    SecurityMiddleware.register(this.server);
    this.setupEventHandlers();
    this.setupHealthEndpoints();
    this.setupWebhookRoute();
  }

  /**
   * Preserve raw JSON bytes for Probot HMAC verification while still parsing
   * bodies for non-webhook routes.
   */
  private configureRawJsonParser(): void {
    this.server.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer' },
      (
        request: FastifyRequest,
        body: Buffer,
        done: (err: Error | null, body?: unknown) => void
      ) => {
        const raw = body.toString('utf8');
        (request as FastifyRequest & { rawBody?: string }).rawBody = raw;
        try {
          done(null, raw.length === 0 ? {} : JSON.parse(raw));
        } catch (error) {
          done(error as Error, undefined);
        }
      }
    );
  }

  /**
   * Connect Redis, DynamoDB (if configured), and Temporal before serving traffic.
   */
  async initializeServices(): Promise<void> {
    await this.deduplicationService.initialize().catch(err => {
      if (process.env['SELF_HEALING_ALLOW_DEGRADED'] === 'true') {
        logger.warn('Deduplication initialize failed (degraded mode)', {
          error: err instanceof Error ? err.message : String(err),
        });
      } else {
        logger.error(
          'Deduplication initialize failed — Redis required in production',
          {
            error: err instanceof Error ? err.message : String(err),
          }
        );
        throw err;
      }
    });
    SecurityMiddleware.setRedis(this.deduplicationService.getRedis());
    await this.temporalService.initialize().catch(err => {
      logger.warn('Temporal initialize failed (workflows unavailable)', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  private setupEventHandlers(): void {
    // Handle workflow_run events
    this.app.on('workflow_run', async (context: Context<'workflow_run'>) => {
      try {
        const workflowRunEvent = context.payload as unknown as WorkflowRunEvent;

        logger.info('Received workflow_run event', {
          repository: workflowRunEvent.repository.full_name,
          workflowRunId: workflowRunEvent.workflow_run.id,
          status: workflowRunEvent.workflow_run.status,
          conclusion: workflowRunEvent.workflow_run.conclusion,
        });

        // Check if this is a failure that needs self-healing
        if (this.shouldTriggerSelfHealing(workflowRunEvent)) {
          await this.handleWorkflowFailure(workflowRunEvent);
        }
      } catch (error) {
        logger.error('Error handling workflow_run event', {
          error: error instanceof Error ? error.message : 'Unknown error',
          repository: context.payload.repository?.full_name,
          stack: error instanceof Error ? error.stack : undefined,
        });
      }
    });

    this.app.on(
      'installation.created',
      async (context: Context<'installation.created'>) => {
        logger.info('GitHub App installed', {
          installationId: context.payload.installation.id,
          account: context.payload.installation.account.login,
        });
      }
    );

    this.app.on(
      'installation.deleted',
      async (context: Context<'installation.deleted'>) => {
        logger.info('GitHub App uninstalled', {
          installationId: context.payload.installation.id,
          account: context.payload.installation.account.login,
        });
      }
    );

    // Handle errors
    this.app.onError(async (error: Error) => {
      logger.error('Probot app error', {
        error: error.message,
        stack: error.stack,
      });
    });
  }

  private setupWebhookRoute(): void {
    const middleware = createNodeMiddleware(
      () => {
        // Handlers are already registered on `this.app`.
      },
      {
        probot: this.app,
        webhooksPath: this.webhooksPath,
      }
    );

    this.server.all(this.webhooksPath, async (request, reply) => {
      const rawBody =
        (request as FastifyRequest & { rawBody?: string }).rawBody ??
        (typeof request.body === 'string'
          ? request.body
          : JSON.stringify(request.body ?? {}));

      const raw = request.raw as IncomingWithBody;
      raw.body = rawBody;

      reply.hijack();
      await middleware(raw, reply.raw);
    });

    logger.info('Probot webhook middleware mounted', {
      path: this.webhooksPath,
    });
  }

  private setupHealthEndpoints(): void {
    // Health check endpoint
    this.server.get(
      '/health',
      async (_request: FastifyRequest, reply: FastifyReply) => {
        try {
          const health = {
            status: 'healthy',
            timestamp: new Date().toISOString(),
            uptime: process.uptime(),
            version:
              (process.env as ProcessEnv)['npm_package_version'] ||
              '0.0.0-development',
            services: {
              deduplication: await this.deduplicationService.isHealthy(),
              temporal: await this.temporalService.isHealthy(),
            },
          };

          return reply.status(200).send(health);
        } catch (error) {
          logger.error('Health check failed', {
            error: error instanceof Error ? error.message : 'Unknown error',
          });

          return reply.status(503).send({
            status: 'unhealthy',
            error: error instanceof Error ? error.message : 'Unknown error',
          });
        }
      }
    );

    // Readiness check endpoint
    this.server.get(
      '/ready',
      async (_request: FastifyRequest, reply: FastifyReply) => {
        try {
          const ready = {
            status: 'ready',
            timestamp: new Date().toISOString(),
            services: {
              deduplication: await this.deduplicationService.isReady(),
              temporal: await this.temporalService.isReady(),
            },
          };

          return reply.status(200).send(ready);
        } catch (error) {
          logger.error('Readiness check failed', {
            error: error instanceof Error ? error.message : 'Unknown error',
          });

          return reply.status(503).send({
            status: 'not ready',
            error: error instanceof Error ? error.message : 'Unknown error',
          });
        }
      }
    );

    // Metrics endpoint — requires Bearer METRICS_AUTH_TOKEN
    this.server.get(
      '/metrics',
      async (request: FastifyRequest, reply: FastifyReply) => {
        const expected = process.env['METRICS_AUTH_TOKEN']?.trim();
        if (!expected) {
          return reply.status(503).send({
            error: 'Service Unavailable',
            message: 'METRICS_AUTH_TOKEN is not configured',
          });
        }
        if (!bearerMatches(request.headers.authorization, expected)) {
          return reply.status(401).send({
            error: 'Unauthorized',
            message: 'Missing or invalid Bearer token',
          });
        }

        try {
          const metrics = {
            timestamp: new Date().toISOString(),
            version:
              (process.env as ProcessEnv)['npm_package_version'] ||
              '0.0.0-development',
            uptime: process.uptime(),
            memory: process.memoryUsage(),
            deduplication: await this.deduplicationService.getMetrics(),
            temporal: await this.temporalService.getMetrics(),
          };

          return reply.status(200).send(metrics);
        } catch (error) {
          logger.error('Metrics collection failed', {
            error: error instanceof Error ? error.message : 'Unknown error',
          });

          return reply.status(500).send({
            error: error instanceof Error ? error.message : 'Unknown error',
          });
        }
      }
    );
  }

  private shouldTriggerSelfHealing(event: WorkflowRunEvent): boolean {
    const workflowRun = event.workflow_run;

    // Only trigger on failed workflow runs
    if (workflowRun.conclusion !== 'failure') {
      return false;
    }

    // Check if this is a recent failure (within last 24 hours)
    const runTime = new Date(workflowRun.created_at).getTime();
    const now = Date.now();
    const twentyFourHours = 24 * 60 * 60 * 1000;

    if (now - runTime > twentyFourHours) {
      return false;
    }

    return workflowNameMatchesAllowlist(workflowRun.name);
  }

  private async handleWorkflowFailure(event: WorkflowRunEvent): Promise<void> {
    try {
      const workflowRun = event.workflow_run;
      const repository = event.repository;

      if (process.env['SELF_HEALING_ENABLED'] === 'false') {
        logger.info('Self-healing disabled via SELF_HEALING_ENABLED', {
          repository: repository.full_name,
        });
        return;
      }

      logger.info('Triggering self-healing for workflow failure', {
        repository: repository.full_name,
        workflowRunId: workflowRun.id,
        workflowName: workflowRun.name,
        headSha: workflowRun.head_sha,
      });

      const isDuplicate = await this.deduplicationService.isDuplicate(
        repository.full_name,
        workflowRun.id,
        workflowRun.head_sha
      );

      if (isDuplicate) {
        logger.info('Skipping duplicate workflow failure', {
          repository: repository.full_name,
          workflowRunId: workflowRun.id,
        });
        return;
      }

      const maxPerDay = parseInt(
        process.env['SELF_HEALING_MAX_RUNS_PER_DAY'] || '20',
        10
      );
      const budgetOk = await this.deduplicationService.consumeSelfHealingBudget(
        repository.full_name,
        maxPerDay
      );
      if (!budgetOk) {
        logger.info(
          'Self-healing skipped: daily budget exceeded or Redis unavailable',
          {
            repository: repository.full_name,
          }
        );
        return;
      }

      // Start self-healing workflow
      await this.temporalService.startSelfHealingWorkflow({
        repository: repository.full_name,
        workflowRunId: workflowRun.id,
        headSha: workflowRun.head_sha,
        branch: workflowRun.head_branch,
        installationId: event.installation?.id || 0,
        actor: event.sender.login,
      });

      logger.info('Self-healing workflow started', {
        repository: repository.full_name,
        workflowRunId: workflowRun.id,
      });
    } catch (error) {
      logger.error('Failed to handle workflow failure', {
        error: error instanceof Error ? error.message : 'Unknown error',
        repository: event.repository.full_name,
        workflowRunId: event.workflow_run.id,
      });
    }
  }

  public getApp(): Probot {
    return this.app;
  }

  public getServer(): FastifyInstance {
    return this.server;
  }

  public getDeduplicationService(): DeduplicationService {
    return this.deduplicationService;
  }
}
