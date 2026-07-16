import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import Fastify, { type FastifyInstance } from 'fastify';
import { SecurityMiddleware } from '../middleware/security.js';

describe('SecurityMiddleware (Fastify 5)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    process.env['SELF_HEALING_ALLOW_DEGRADED'] = 'true';
    app = Fastify({ logger: false });
    SecurityMiddleware.register(app);
    app.post('/echo', async request => ({ ok: true, body: request.body }));
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('rejects Content-Type headers containing a tab (GHSA-jx2c-rxcm-jvmq defense)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: {
        'content-type': 'application/json\ta',
      },
      payload: '{"x":1}',
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: 'Bad Request',
      message: 'Invalid Content-Type header',
    });
  });

  it('accepts normal application/json', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: {
        'content-type': 'application/json',
      },
      payload: '{"x":1}',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, body: { x: 1 } });
  });
});
