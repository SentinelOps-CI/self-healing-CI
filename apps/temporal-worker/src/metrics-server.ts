import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import type { Server } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import {
  AlertingService,
  createDefaultAlertingConfig,
} from './services/alerting.js';
import { getMetrics, getSLOComplianceReport } from './services/metrics.js';
import { logger } from './utils/logger.js';

const PORT = Number.parseInt(process.env['METRICS_PORT'] || '9090', 10);
const BIND_HOST =
  process.env['METRICS_BIND_PUBLIC'] === 'true' ? '0.0.0.0' : '127.0.0.1';

function getMetricsAuthToken(): string | undefined {
  const token = process.env['METRICS_AUTH_TOKEN']?.trim();
  return token || undefined;
}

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

/**
 * Require Authorization: Bearer ${METRICS_AUTH_TOKEN} on metrics/alert routes.
 * Health and readiness stay open.
 */
export function requireMetricsAuth(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const openPaths = new Set(['/health', '/ready']);
  if (openPaths.has(req.path)) {
    next();
    return;
  }

  const expected = getMetricsAuthToken();
  if (!expected) {
    res.status(503).json({
      error: 'Service Unavailable',
      message: 'METRICS_AUTH_TOKEN is not configured',
    });
    return;
  }

  if (!bearerMatches(req.headers.authorization, expected)) {
    res.status(401).json({
      error: 'Unauthorized',
      message: 'Missing or invalid Bearer token',
    });
    return;
  }

  next();
}

function createMetricsApp(): Express {
  const app = express();
  const alertingService = new AlertingService(createDefaultAlertingConfig());

  app.use(express.json({ limit: '32kb' }));
  app.use(requireMetricsAuth);

  app.get('/health', (_req, res) => {
    res.json({
      status: 'healthy',
      timestamp: new Date().toISOString(),
      service: 'self-healing-ci-metrics',
      version: '1.0.0',
    });
  });

  app.get('/ready', (_req, res) => {
    res.json({
      status: 'ready',
      timestamp: new Date().toISOString(),
      service: 'self-healing-ci-metrics',
      version: '1.0.0',
    });
  });

  app.get('/metrics', async (_req, res) => {
    try {
      const metrics = await getMetrics();
      res.set('Content-Type', 'text/plain');
      res.send(metrics);
    } catch (error) {
      logger.error('Failed to get metrics', {
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({
        error: 'Failed to get metrics',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.get('/alerts/stats', (_req, res) => {
    try {
      const stats = alertingService.getAlertStatistics();
      res.json(stats);
    } catch (error) {
      logger.error('Failed to get alert statistics', {
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({
        error: 'Failed to get alert statistics',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.get('/alerts/active', (_req, res) => {
    try {
      const alerts = alertingService.getActiveAlerts();
      res.json(alerts);
    } catch (error) {
      logger.error('Failed to get active alerts', {
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({
        error: 'Failed to get active alerts',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post('/alerts/:alertId/acknowledge', async (req, res) => {
    try {
      const { alertId } = req.params;
      await alertingService.acknowledgeAlert(alertId);
      res.json({ success: true, message: 'Alert acknowledged' });
    } catch (error) {
      logger.error('Failed to acknowledge alert', {
        alertId: req.params['alertId'],
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({
        error: 'Failed to acknowledge alert',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post('/alerts/:alertId/resolve', async (req, res) => {
    try {
      const { alertId } = req.params;
      await alertingService.resolveAlert(alertId);
      res.json({ success: true, message: 'Alert resolved' });
    } catch (error) {
      logger.error('Failed to resolve alert', {
        alertId: req.params['alertId'],
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({
        error: 'Failed to resolve alert',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post('/alerts/cleanup', (req, res) => {
    try {
      const body = req.body as { maxAgeMs?: number };
      const maxAgeMs = body.maxAgeMs || 7 * 24 * 60 * 60 * 1000;
      alertingService.cleanupOldAlerts(maxAgeMs);
      res.json({ success: true, message: 'Old alerts cleaned up' });
    } catch (error) {
      logger.error('Failed to cleanup old alerts', {
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({
        error: 'Failed to cleanup old alerts',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.get('/slo/:repository', (req, res) => {
    try {
      const repository = decodeURIComponent(req.params['repository'] || '');
      if (!repository) {
        res.status(400).json({ error: 'repository is required' });
        return;
      }
      const report = getSLOComplianceReport(repository);
      res.json(report);
    } catch (error) {
      logger.error('Failed to get SLO compliance', {
        repository: req.params['repository'],
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({
        error: 'Failed to get SLO compliance',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.use((error: Error, req: Request, res: Response, _next: NextFunction) => {
    logger.error('Unhandled error in metrics server', {
      error: error.message,
      stack: error.stack,
      url: req.url,
      method: req.method,
    });

    res.status(500).json({
      error: 'Internal server error',
      message: error.message,
    });
  });

  return app;
}

let metricsServer: Server | undefined;
let metricsApp: Express | undefined;

export function getMetricsApp(): Express {
  if (!metricsApp) {
    metricsApp = createMetricsApp();
  }
  return metricsApp;
}

/**
 * Start the metrics HTTP server. Defaults to 127.0.0.1; set
 * METRICS_BIND_PUBLIC=true to bind 0.0.0.0.
 */
export function startMetricsServer(): Server {
  const app = getMetricsApp();
  metricsServer = app.listen(PORT, BIND_HOST, () => {
    logger.info('Metrics server started', {
      port: PORT,
      host: BIND_HOST,
      endpoints: [
        '/health',
        '/ready',
        '/metrics',
        '/alerts/stats',
        '/alerts/active',
        '/alerts/:alertId/acknowledge',
        '/alerts/:alertId/resolve',
        '/alerts/cleanup',
        '/slo/:repository',
      ],
    });
  });
  return metricsServer;
}

export async function stopMetricsServer(): Promise<void> {
  const server = metricsServer;
  metricsServer = undefined;
  if (!server) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    server.close(err => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
  logger.info('Metrics server stopped');
}

/** @deprecated Use getMetricsApp(); kept for existing test imports. */
export const app = new Proxy({} as Express, {
  get(_target, prop, receiver) {
    return Reflect.get(getMetricsApp(), prop, receiver);
  },
});
