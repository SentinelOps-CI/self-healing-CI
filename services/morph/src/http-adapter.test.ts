import { afterEach, describe, expect, it } from '@jest/globals';
import nock from 'nock';
import {
  morphApplyPatchHttp,
  morphHttpOptionsFromEnv,
} from './http-adapter.js';

describe('morph http-adapter', () => {
  afterEach(() => {
    nock.cleanAll();
  });

  it('morphHttpOptionsFromEnv returns null without API key', () => {
    expect(morphHttpOptionsFromEnv({})).toBeNull();
  });

  it('applies patch via /apply and maps patchSha', async () => {
    nock('https://api.morph.dev')
      .post('/apply')
      .reply(200, {
        patchSha: 'abc123',
        filesChanged: ['src/a.ts'],
      });

    const r = await morphApplyPatchHttp({
      apiKey: 'k',
      apiUrl: 'https://api.morph.dev',
      repository: 'o/r',
      headSha: 'deadbeef',
      branch: 'main',
      patch: 'diff --git a/src/a.ts b/src/a.ts\n',
      rootCause: 'UNKNOWN',
      installationId: 1,
    });

    expect(r.success).toBe(true);
    expect(r.patchSha).toBe('abc123');
    expect(r.filesChanged).toEqual(['src/a.ts']);
  });

  it('maps Morph-style patchId/changes payloads', async () => {
    nock('https://api.morph.dev')
      .post('/apply-patch')
      .reply(200, {
        patchId: 'morph-1',
        changes: [{ file: 'x.ts', content: '', operation: 'update' }],
      });

    const r = await morphApplyPatchHttp({
      apiKey: 'k',
      apiUrl: 'https://api.morph.dev',
      applyPath: '/apply-patch',
      repository: 'o/r',
      headSha: 'deadbeef',
      branch: 'main',
      patch: 'diff --git a/x.ts b/x.ts\n',
      rootCause: 'UNKNOWN',
      installationId: 1,
    });

    expect(r.success).toBe(true);
    expect(r.patchSha).toBe('morph-1');
    expect(r.filesChanged).toEqual(['x.ts']);
  });

  it('fails on non-2xx', async () => {
    nock('https://api.morph.dev').post('/apply').reply(500, { error: 'boom' });

    const r = await morphApplyPatchHttp({
      apiKey: 'k',
      apiUrl: 'https://api.morph.dev',
      repository: 'o/r',
      headSha: 'deadbeef',
      branch: 'main',
      patch: 'diff --git a/x.ts b/x.ts\n',
      rootCause: 'UNKNOWN',
      installationId: 1,
    });

    expect(r.success).toBe(false);
    expect(r.error).toMatch(/HTTP 500/);
  });
});
