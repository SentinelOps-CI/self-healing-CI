import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import express from 'express';
import type { Server } from 'node:http';
import { requireMetricsAuth } from './metrics-server.js';

describe('requireMetricsAuth', () => {
  let server: Server;
  let baseUrl: string;
  const savedToken = process.env['METRICS_AUTH_TOKEN'];

  beforeEach(async () => {
    process.env['METRICS_AUTH_TOKEN'] = 'test-metrics-token';
    const app = express();
    app.use(requireMetricsAuth);
    app.get('/health', (_req, res) => {
      res.json({ ok: true });
    });
    app.get('/metrics', (_req, res) => {
      res.type('text/plain').send('metric 1');
    });
    app.post('/alerts/cleanup', (_req, res) => {
      res.json({ success: true });
    });

    await new Promise<void>(resolve => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('expected TCP address');
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    if (savedToken === undefined) {
      delete process.env['METRICS_AUTH_TOKEN'];
    } else {
      process.env['METRICS_AUTH_TOKEN'] = savedToken;
    }
    await new Promise<void>((resolve, reject) => {
      server.close(err => (err ? reject(err) : resolve()));
    });
  });

  it('allows health without auth', async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
  });

  it('rejects metrics without bearer token', async () => {
    const res = await fetch(`${baseUrl}/metrics`);
    expect(res.status).toBe(401);
  });

  it('allows metrics with valid bearer token', async () => {
    const res = await fetch(`${baseUrl}/metrics`, {
      headers: { Authorization: 'Bearer test-metrics-token' },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('metric 1');
  });

  it('rejects mutate routes without auth', async () => {
    const res = await fetch(`${baseUrl}/alerts/cleanup`, { method: 'POST' });
    expect(res.status).toBe(401);
  });
});
