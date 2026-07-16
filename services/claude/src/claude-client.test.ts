import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import nock from 'nock';
import { ClaudeClient } from './claude-client.js';
import type { FailureReport } from './types/failure-report.js';

function sampleFailureReport(): FailureReport {
  return {
    version: 'v1',
    timestamp: new Date().toISOString(),
    workflowRunId: 1,
    repository: 'acme/widget',
    headSha: 'deadbeef',
    branch: 'main',
    actor: 'bot',
    installationId: 42,
    failureType: 'test_failure',
    failureStep: 'test',
    failureMessage: 'AssertionError: expected true',
    logs: { redactedSecrets: [] },
    gitContext: {
      baseSha: 'aaaa',
      headSha: 'deadbeef',
      changedFiles: ['src/a.ts'],
    },
    testOutput: { failedTests: ['a.test.ts'] },
    environment: { environmentVariables: [] },
    metrics: { duration: 12 },
    previousAttempts: [],
  };
}

describe('ClaudeClient contract (nock)', () => {
  beforeEach(() => {
    nock.cleanAll();
  });

  afterEach(() => {
    nock.cleanAll();
  });

  it('parses a successful Anthropic messages response', async () => {
    nock('https://api.anthropic.com')
      .post('/v1/messages')
      .reply(200, {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-3-5-haiku-20241022',
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              rootCause: 'FLAKY_TEST',
              confidence: 80,
              explanation: 'Intermittent assertion',
              patch: 'diff --git a/x.ts b/x.ts\n',
            }),
          },
        ],
        stop_reason: 'end_turn',
        usage: { input_tokens: 100, output_tokens: 50 },
      });

    const client = new ClaudeClient('test-key');
    const result = await client.invokeWithFailureReport(sampleFailureReport(), {
      maxTokens: 1024,
      retryAttempts: 0,
    });

    expect(result.response.rootCause).toBe('FLAKY_TEST');
    expect(result.response.confidence).toBe(80);
    expect(result.tokensUsed).toBe(150);
  });

  it('falls back to UNKNOWN when response is non-JSON', async () => {
    nock('https://api.anthropic.com')
      .post('/v1/messages')
      .reply(200, {
        id: 'msg_2',
        type: 'message',
        role: 'assistant',
        model: 'claude-3-5-haiku-20241022',
        content: [{ type: 'text', text: 'sorry, no json here' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5 },
      });

    const client = new ClaudeClient('test-key');
    const result = await client.invokeWithFailureReport(sampleFailureReport(), {
      maxTokens: 512,
      retryAttempts: 0,
    });

    expect(result.response.rootCause).toBe('UNKNOWN');
    expect(result.response.confidence).toBe(0);
  });

  it('respects maxTokens option in the request body', async () => {
    let capturedMaxTokens: number | undefined;
    nock('https://api.anthropic.com')
      .post('/v1/messages', (body: { max_tokens?: number }) => {
        capturedMaxTokens = body.max_tokens;
        return true;
      })
      .reply(200, {
        id: 'msg_3',
        type: 'message',
        role: 'assistant',
        model: 'claude-3-5-haiku-20241022',
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              rootCause: 'CONFIG_ERROR',
              confidence: 70,
              explanation: 'Missing env',
            }),
          },
        ],
        stop_reason: 'end_turn',
        usage: { input_tokens: 20, output_tokens: 10 },
      });

    const client = new ClaudeClient('test-key');
    await client.invokeWithFailureReport(sampleFailureReport(), {
      maxTokens: 2048,
      retryAttempts: 0,
    });
    expect(capturedMaxTokens).toBe(2048);
  });
});
