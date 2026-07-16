/**
 * Temporal WorkflowEnvironment tests for SelfHealingWorkflow.
 *
 * Uses @temporalio/testing (official approach). createLocal() starts an ephemeral
 * Temporal CLI test server (downloads on first run unless TEMPORAL_CLI_PATH is set).
 *
 * These tests are **opt-in** so local runs without Temporal CLI / with TLS
 * interception do not report vacuous green:
 *   SELF_HEALING_RUN_TEMPORAL_TESTS=true   — run (CI sets this)
 *   SELF_HEALING_REQUIRE_TEMPORAL_TESTS=true — alias; same as RUN
 *
 * When unset, the suite is describe.skip (honest skip, not placeholder pass).
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { DefaultLogger, Runtime, Worker } from '@temporalio/worker';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import {
  RootCause,
  SelfHealingWorkflow,
  type SelfHealingWorkflowInput,
} from './self-healing-workflow.js';

const RUN_TEMPORAL =
  process.env['SELF_HEALING_RUN_TEMPORAL_TESTS'] === 'true' ||
  process.env['SELF_HEALING_REQUIRE_TEMPORAL_TESTS'] === 'true';

/** Resolved from package cwd (Jest runs tests with apps/temporal-worker as cwd). */
const WORKFLOWS_PATH = path.join(process.cwd(), 'src', 'workflows', 'index.ts');

const baseInput: SelfHealingWorkflowInput = {
  repository: 'acme/heal-fixture',
  workflowRunId: 42,
  headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  branch: 'main',
  actor: 'ci-bot',
  installationId: 7,
};

type RunTestsCall = { headSha: string; branch: string };
type MergeCall = { headBranch: string };

function buildMockActivities(opts: {
  patchedSha: string;
  healingBranch: string;
  proofStatus: 'passed' | 'failed' | 'skipped';
  requireProofs: boolean;
  satisfiesMergePolicy: boolean;
  staticBlocksMerge?: boolean;
  fuzzBlocksMerge?: boolean;
  attestBlocksMerge?: boolean;
  runTestsCalls: RunTestsCall[];
  mergeCalls: MergeCall[];
}) {
  const noopStatus = async () => ({ success: true as const });
  const noopEvent = async () => ({ success: true as const, delivered: false });

  return {
    collectFailureData: async () => ({
      success: true,
      failureData: {
        buildLogs: 'test failure',
        baseSha: baseInput.headSha,
        changedFiles: ['src/x.ts'],
        commitMessage: 'test',
        author: baseInput.actor,
        duration: 1,
        failedTests: ['x'],
        runner: 'ubuntu',
        os: 'linux',
        nodeVersion: '20',
        dependencies: {},
        environment: {},
        memoryUsage: 0,
        cpuUsage: 0,
        networkRequests: 0,
      },
    }),
    diagnoseFailure: async () => ({
      success: true,
      rootCause: RootCause.API_CHANGE,
      confidence: 0.95,
      explanation: 'mocked diagnosis',
      patch: 'diff --git a/x b/x\n',
      error: undefined,
    }),
    applyPatch: async () => ({
      success: true,
      branch: opts.healingBranch,
      headSha: opts.patchedSha,
      patchSha: opts.patchedSha,
      filesChanged: ['src/x.ts'],
    }),
    runTests: async (input: { headSha: string; branch: string }) => {
      opts.runTestsCalls.push({
        headSha: input.headSha,
        branch: input.branch,
      });
      return {
        success: true,
        output: 'ok',
        retryDiagnosis: false,
      };
    },
    runStaticAnalysis: async () => ({
      success: !opts.staticBlocksMerge,
      skipped: opts.staticBlocksMerge === undefined,
      blocksMerge: opts.staticBlocksMerge === true,
      highSeverityCount: opts.staticBlocksMerge ? 1 : 0,
      error: opts.staticBlocksMerge ? 'high findings' : undefined,
    }),
    runFuzzing: async () => ({
      success: !opts.fuzzBlocksMerge,
      skipped: opts.fuzzBlocksMerge === undefined,
      blocksMerge: opts.fuzzBlocksMerge === true,
      crashCount: opts.fuzzBlocksMerge ? 1 : 0,
      error: opts.fuzzBlocksMerge ? 'crash' : undefined,
    }),
    validateProofs: async () => ({
      status: opts.proofStatus,
      success: opts.proofStatus === 'passed',
      validatedProofs: opts.proofStatus === 'passed' ? 1 : 0,
      totalProofs: opts.proofStatus === 'skipped' ? 0 : 1,
      errors: [] as string[],
      error: undefined as string | undefined,
      proofFiles: opts.proofStatus === 'skipped' ? [] : ['Proof.lean'],
      requireProofs: opts.requireProofs,
      satisfiesMergePolicy: opts.satisfiesMergePolicy,
    }),
    generateAttestation: async () => ({
      success: !opts.attestBlocksMerge,
      skipped: opts.attestBlocksMerge === undefined,
      blocksMerge: opts.attestBlocksMerge === true,
      error: opts.attestBlocksMerge ? 'attest failed' : undefined,
    }),
    mergeChanges: async (input: { headBranch: string }) => {
      opts.mergeCalls.push({ headBranch: input.headBranch });
      return {
        success: true,
        merged: true,
        mergeCommitSha: 'mergedeadbeef',
        prNumber: 99,
      };
    },
    emitCloudEvent: noopEvent,
    updateWorkflowStatus: noopStatus,
  };
}

const describeTemporal = RUN_TEMPORAL ? describe : describe.skip;

describeTemporal('SelfHealingWorkflow (Temporal WorkflowEnvironment)', () => {
  let testEnv: TestWorkflowEnvironment;

  beforeAll(async () => {
    try {
      Runtime.install({
        logger: new DefaultLogger('WARN'),
      });
    } catch {
      // Runtime may already be installed by another suite in this process.
    }

    testEnv = await TestWorkflowEnvironment.createLocal({
      server: {
        ...(process.env['TEMPORAL_CLI_PATH']
          ? {
              executable: {
                type: 'existing-path' as const,
                path: process.env['TEMPORAL_CLI_PATH'],
              },
            }
          : {}),
      },
    });
  }, 180_000);

  afterAll(async () => {
    await testEnv?.teardown();
  });

  it('passes patched SHA to runTests and merges when proofs pass', async () => {
    const patchedSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const healingBranch = 'self-healing-ci/42-aaaaaaa';
    const runTestsCalls: RunTestsCall[] = [];
    const mergeCalls: MergeCall[] = [];

    const worker = await Worker.create({
      connection: testEnv.nativeConnection,
      taskQueue: 'self-healing-temporal-test',
      workflowsPath: WORKFLOWS_PATH,
      activities: buildMockActivities({
        patchedSha,
        healingBranch,
        proofStatus: 'passed',
        requireProofs: true,
        satisfiesMergePolicy: true,
        runTestsCalls,
        mergeCalls,
      }),
    });

    const result = await worker.runUntil(
      testEnv.client.workflow.execute(SelfHealingWorkflow, {
        workflowId: `heal-sha-${randomUUID()}`,
        taskQueue: 'self-healing-temporal-test',
        args: [baseInput],
      })
    );

    expect(runTestsCalls).toHaveLength(1);
    expect(runTestsCalls[0]).toEqual({
      headSha: patchedSha,
      branch: healingBranch,
    });
    expect(runTestsCalls[0]!.headSha).not.toBe(baseInput.headSha);
    expect(mergeCalls).toHaveLength(1);
    expect(result.testsPassed).toBe(true);
    expect(result.proofStatus).toBe('passed');
    expect(result.merged).toBe(true);
    expect(result.metadata['healingHeadSha']).toBe(patchedSha);
  }, 120_000);

  it('blocks merge when proofs skipped and requireProofs=true', async () => {
    const patchedSha = 'cccccccccccccccccccccccccccccccccccccccc';
    const healingBranch = 'self-healing-ci/42-ccccccc';
    const runTestsCalls: RunTestsCall[] = [];
    const mergeCalls: MergeCall[] = [];

    const worker = await Worker.create({
      connection: testEnv.nativeConnection,
      taskQueue: 'self-healing-proofs-block',
      workflowsPath: WORKFLOWS_PATH,
      activities: buildMockActivities({
        patchedSha,
        healingBranch,
        proofStatus: 'skipped',
        requireProofs: true,
        satisfiesMergePolicy: false,
        runTestsCalls,
        mergeCalls,
      }),
    });

    const result = await worker.runUntil(
      testEnv.client.workflow.execute(SelfHealingWorkflow, {
        workflowId: `heal-proofs-${randomUUID()}`,
        taskQueue: 'self-healing-proofs-block',
        args: [baseInput],
      })
    );

    expect(runTestsCalls[0]?.headSha).toBe(patchedSha);
    expect(mergeCalls).toHaveLength(0);
    expect(result.testsPassed).toBe(true);
    expect(result.proofStatus).toBe('skipped');
    expect(result.merged).toBe(false);
    expect(result.success).toBe(true);
  }, 120_000);

  it('blocks merge when peripheral static gate is enabled and fails', async () => {
    const patchedSha = 'dddddddddddddddddddddddddddddddddddddddd';
    const healingBranch = 'self-healing-ci/42-ddddddd';
    const runTestsCalls: RunTestsCall[] = [];
    const mergeCalls: MergeCall[] = [];

    const worker = await Worker.create({
      connection: testEnv.nativeConnection,
      taskQueue: 'self-healing-static-block',
      workflowsPath: WORKFLOWS_PATH,
      activities: buildMockActivities({
        patchedSha,
        healingBranch,
        proofStatus: 'passed',
        requireProofs: true,
        satisfiesMergePolicy: true,
        staticBlocksMerge: true,
        fuzzBlocksMerge: false,
        attestBlocksMerge: false,
        runTestsCalls,
        mergeCalls,
      }),
    });

    const result = await worker.runUntil(
      testEnv.client.workflow.execute(SelfHealingWorkflow, {
        workflowId: `heal-static-${randomUUID()}`,
        taskQueue: 'self-healing-static-block',
        args: [baseInput],
      })
    );

    expect(runTestsCalls[0]?.headSha).toBe(patchedSha);
    expect(mergeCalls).toHaveLength(0);
    expect(result.peripheralGatesPassed).toBe(false);
    expect(result.merged).toBe(false);
  }, 120_000);
});
