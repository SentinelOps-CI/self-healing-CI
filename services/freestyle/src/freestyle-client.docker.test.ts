/**
 * Freestyle Docker integration — real daemon assertions.
 *
 * Opt-in (no vacuous green):
 *   SELF_HEALING_REQUIRE_DOCKER=true  — CI freestyle-docker job
 *   SELF_HEALING_RUN_DOCKER_TESTS=true — local explicit run
 *
 * When unset, the suite is describe.skip.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { FreestyleClient } from './freestyle-client.js';

const RUN_DOCKER =
  process.env['SELF_HEALING_REQUIRE_DOCKER'] === 'true' ||
  process.env['SELF_HEALING_RUN_DOCKER_TESTS'] === 'true';

const SOCKET =
  process.env['DOCKER_SOCKET'] ||
  (process.platform === 'win32'
    ? '//./pipe/docker_engine'
    : '/var/run/docker.sock');

const describeDocker = RUN_DOCKER ? describe : describe.skip;

describeDocker('FreestyleClient Docker integration', () => {
  let client: FreestyleClient;

  beforeAll(async () => {
    client = new FreestyleClient({
      dockerSocket: SOCKET,
      defaultTimeout: 60_000,
      maxRetries: 1,
    });
    const ok = await client.pingDocker();
    if (!ok) {
      throw new Error(
        `Docker required for this suite but ping failed on ${SOCKET}`
      );
    }
  }, 30_000);

  afterAll(() => {
    // containers cleaned in executeTests finally
  });

  it('pings the Docker daemon', async () => {
    expect(await client.pingDocker()).toBe(true);
  });

  it('runs a real alpine container and asserts headSha label + exit 0', async () => {
    const headSha = 'dockerintegrationdeadbeef0123456789abcdef';
    const result = await client.executeTests({
      repository: 'acme/freestyle-docker-fixture',
      headSha,
      branch: 'main',
      testSuite: 'custom',
      customShellCommand: 'printf "FREESTYLE_OK\\n"; exit 0',
      installationId: 1,
      retryCount: 1,
      containerConfig: {
        image: 'alpine',
        tag: '3.19',
        environment: {},
        volumes: [],
        ports: [],
        command: [],
        workingDir: '/workspace',
        timeout: 30_000,
        memory: '128m',
        cpu: '0.5',
      },
    });

    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.testResults.length).toBeGreaterThan(0);
    expect(result.testResults.every(t => t.status === 'passed')).toBe(true);
    expect(result.executionTrace).toBeDefined();
    const trace = JSON.parse(result.executionTrace!);
    expect(trace.headSha).toBe(headSha);
    expect(trace.repository).toBe('acme/freestyle-docker-fixture');
    expect(trace.retryResults[0]?.success).toBe(true);
  }, 120_000);

  it('fails closed when the container command exits non-zero', async () => {
    const result = await client.executeTests({
      repository: 'acme/freestyle-docker-fixture',
      headSha: 'failcase00000000000000000000000000000000',
      branch: 'main',
      testSuite: 'custom',
      customShellCommand: 'printf "boom\\n"; exit 7',
      installationId: 1,
      retryCount: 1,
      containerConfig: {
        image: 'alpine',
        tag: '3.19',
        environment: {},
        volumes: [],
        ports: [],
        command: [],
        workingDir: '/workspace',
        timeout: 30_000,
        memory: '128m',
        cpu: '0.5',
      },
    });

    expect(result.success).toBe(false);
  }, 120_000);
});
