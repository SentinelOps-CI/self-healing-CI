import { log, proxyActivities, workflowInfo } from '@temporalio/workflow';
import type * as activities from '../activities/index.js';
import { evaluateMergeGate, resolveHealingHeadSha } from './merge-decision.js';

// Define workflow state enum
export enum WorkflowState {
  NEW = 'NEW',
  DIAGNOSE = 'DIAGNOSE',
  PATCH = 'PATCH',
  TEST = 'TEST',
  PROVE = 'PROVE',
  MERGE = 'MERGE',
  DONE = 'DONE',
  FAILED = 'FAILED',
}

// Define root cause enum
export enum RootCause {
  DEP_UPGRADE = 'DEP_UPGRADE',
  API_CHANGE = 'API_CHANGE',
  FLAKY_TEST = 'FLAKY_TEST',
  CONFIG_ERROR = 'CONFIG_ERROR',
  ENV_ISSUE = 'ENV_ISSUE',
  PERMISSION_ERROR = 'PERMISSION_ERROR',
  TIMEOUT = 'TIMEOUT',
  UNKNOWN = 'UNKNOWN',
}

/** Workflow input (matches github-app Temporal client). */
export interface SelfHealingWorkflowInput {
  repository: string;
  workflowRunId: number;
  headSha: string;
  branch: string;
  actor: string;
  installationId: number;
}

// Define workflow state interface
export interface WorkflowStateData {
  state: WorkflowState;
  timestamp: string;
  data?: Record<string, unknown>;
  error?: string;
}

export type ProofStatus = 'passed' | 'failed' | 'skipped';

// Define workflow result interface
export interface WorkflowResult {
  success: boolean;
  state: WorkflowState;
  rootCause?: RootCause;
  patchApplied?: boolean;
  testsPassed?: boolean;
  /** @deprecated Prefer proofStatus — true only when proofs passed. */
  proofsValidated?: boolean;
  proofStatus?: ProofStatus;
  /** Peripheral gates (static / fuzz / attestation); true when all enabled gates passed or were skipped. */
  peripheralGatesPassed?: boolean;
  merged?: boolean;
  error?: string;
  duration: number;
  metadata: Record<string, unknown>;
}

const retryPolicy = {
  initialInterval: '1s' as const,
  maximumInterval: '1m' as const,
  maximumAttempts: 3,
  backoffCoefficient: 2,
};

/** Cap Temporal retries on LLM diagnosis to limit Anthropic spend (RISK-001/004). */
const diagnoseRetryPolicy = {
  initialInterval: '2s' as const,
  maximumInterval: '30s' as const,
  maximumAttempts: 2,
  backoffCoefficient: 2,
};

const { collectFailureData } = proxyActivities<typeof activities>({
  startToCloseTimeout: '15 minutes',
  retry: retryPolicy,
});

const { diagnoseFailure } = proxyActivities<typeof activities>({
  startToCloseTimeout: '5 minutes',
  retry: diagnoseRetryPolicy,
});

const {
  applyPatch,
  runTests,
  runStaticAnalysis,
  validateProofs,
  generateAttestation,
  mergeChanges,
  emitCloudEvent,
  updateWorkflowStatus,
} = proxyActivities<typeof activities>({
  startToCloseTimeout: '5 minutes',
  retry: retryPolicy,
});

/** Fuzzing can be time-boxed longer than other gates. */
const { runFuzzing } = proxyActivities<typeof activities>({
  startToCloseTimeout: '15 minutes',
  retry: {
    initialInterval: '2s' as const,
    maximumInterval: '1m' as const,
    maximumAttempts: 2,
    backoffCoefficient: 2,
  },
});

/**
 * Main self-healing workflow implementation
 */
export async function SelfHealingWorkflow(
  input: SelfHealingWorkflowInput
): Promise<WorkflowResult> {
  const startTime = Date.now();
  const workflowId = workflowInfo().workflowId;

  log.info('Starting Self-Healing Workflow', {
    workflowId,
    repository: input.repository,
    workflowRunId: input.workflowRunId,
    headSha: input.headSha,
  });

  let currentState: WorkflowState = WorkflowState.NEW;
  let rootCause: RootCause | undefined;
  let patchApplied = false;
  let testsPassed = false;
  let proofStatus: ProofStatus = 'skipped';
  let proofsValidated = false;
  let peripheralGatesPassed = true;
  let merged = false;
  let error: string | undefined;
  let healingHeadSha = input.headSha;
  let activeBranch = input.branch;
  let diagnosisAttempt = 0;

  const statusBase = {
    repository: input.repository,
    commitSha: input.headSha,
    installationId: input.installationId,
  };

  try {
    await updateWorkflowStatus({
      workflowId,
      state: WorkflowState.NEW,
      timestamp: new Date().toISOString(),
      data: { input },
      ...statusBase,
    });

    log.info('Workflow state: NEW', { workflowId });

    const collected = await collectFailureData({
      repository: input.repository,
      workflowRunId: input.workflowRunId,
      headSha: input.headSha,
      branch: input.branch,
      installationId: input.installationId,
    });

    const failureData = collected.failureData;

    currentState = WorkflowState.DIAGNOSE;
    await updateWorkflowStatus({
      workflowId,
      state: currentState,
      timestamp: new Date().toISOString(),
      ...statusBase,
    });

    log.info('Workflow state: DIAGNOSE', { workflowId });

    await emitCloudEvent({
      eventType: 'workflow.state.diagnose',
      source: 'self-healing-ci',
      subject: 'self-healing-ci',
      eventData: {
        workflowId,
        state: currentState,
        repository: input.repository,
        workflowRunId: input.workflowRunId,
        timestamp: new Date().toISOString(),
      },
    });

    let diagnosisResult = await diagnoseFailure({
      repository: input.repository,
      workflowRunId: input.workflowRunId,
      headSha: input.headSha,
      branch: input.branch,
      installationId: input.installationId,
      actor: input.actor,
      failureData,
    });
    rootCause = diagnosisResult.rootCause;

    log.info('Diagnosis completed', {
      workflowId,
      rootCause,
      confidence: diagnosisResult.confidence,
    });

    currentState = WorkflowState.PATCH;
    await updateWorkflowStatus({
      workflowId,
      state: currentState,
      timestamp: new Date().toISOString(),
      data: { diagnosisResult },
      ...statusBase,
    });

    log.info('Workflow state: PATCH', { workflowId });

    await emitCloudEvent({
      eventType: 'workflow.state.patch',
      source: 'self-healing-ci',
      subject: 'self-healing-ci',
      eventData: {
        workflowId,
        state: currentState,
        repository: input.repository,
        workflowRunId: input.workflowRunId,
        rootCause,
        timestamp: new Date().toISOString(),
      },
    });

    if (
      diagnosisResult.rootCause !== RootCause.UNKNOWN &&
      diagnosisResult.patch
    ) {
      const patchResult = await applyPatch({
        repository: input.repository,
        headSha: input.headSha,
        branch: input.branch,
        patch: diagnosisResult.patch,
        rootCause: diagnosisResult.rootCause,
        installationId: input.installationId,
        workflowRunId: input.workflowRunId,
      });

      patchApplied = patchResult.success;

      if (!patchApplied) {
        throw new Error(`Failed to apply patch: ${patchResult.error}`);
      }

      healingHeadSha = resolveHealingHeadSha(
        healingHeadSha,
        patchResult.headSha
      );
      if (patchResult.branch) {
        activeBranch = patchResult.branch;
      }

      log.info('Patch applied successfully', {
        workflowId,
        healingBranch: activeBranch,
        healingHeadSha,
        filesChanged: patchResult.filesChanged,
      });
    } else {
      log.info('No patch to apply', { workflowId, rootCause });
    }

    currentState = WorkflowState.TEST;
    await updateWorkflowStatus({
      workflowId,
      state: currentState,
      timestamp: new Date().toISOString(),
      data: { patchApplied, healingHeadSha, activeBranch },
      ...statusBase,
    });

    log.info('Workflow state: TEST', { workflowId });

    await emitCloudEvent({
      eventType: 'workflow.state.test',
      source: 'self-healing-ci',
      subject: 'self-healing-ci',
      eventData: {
        workflowId,
        state: currentState,
        repository: input.repository,
        workflowRunId: input.workflowRunId,
        patchApplied,
        healingHeadSha,
        timestamp: new Date().toISOString(),
      },
    });

    let testResult = await runTests({
      repository: input.repository,
      headSha: healingHeadSha,
      branch: activeBranch,
      diagnosisAttempt,
    });

    testsPassed = testResult.success;

    // Diagnosis retry loop: activity sets retryDiagnosis when eligible under MAX_DIAGNOSIS_RETRIES
    while (!testsPassed && testResult.retryDiagnosis) {
      diagnosisAttempt += 1;
      log.info('Retrying diagnosis due to test failure', {
        workflowId,
        diagnosisAttempt,
        testError: testResult.error,
      });

      currentState = WorkflowState.DIAGNOSE;
      await updateWorkflowStatus({
        workflowId,
        state: currentState,
        timestamp: new Date().toISOString(),
        data: { testFailure: testResult, diagnosisAttempt },
        ...statusBase,
      });

      diagnosisResult = await diagnoseFailure({
        repository: input.repository,
        workflowRunId: input.workflowRunId,
        headSha: healingHeadSha,
        branch: activeBranch,
        installationId: input.installationId,
        actor: input.actor,
        failureData,
        testFailure: testResult,
      });
      rootCause = diagnosisResult.rootCause;

      if (
        diagnosisResult.rootCause === RootCause.UNKNOWN ||
        !diagnosisResult.patch
      ) {
        break;
      }

      currentState = WorkflowState.PATCH;
      const retryPatchResult = await applyPatch({
        repository: input.repository,
        headSha: healingHeadSha,
        branch: activeBranch,
        patch: diagnosisResult.patch,
        rootCause: diagnosisResult.rootCause,
        installationId: input.installationId,
        workflowRunId: input.workflowRunId,
      });

      if (!retryPatchResult.success) {
        break;
      }

      patchApplied = true;
      healingHeadSha = resolveHealingHeadSha(
        healingHeadSha,
        retryPatchResult.headSha
      );
      if (retryPatchResult.branch) {
        activeBranch = retryPatchResult.branch;
      }

      currentState = WorkflowState.TEST;
      testResult = await runTests({
        repository: input.repository,
        headSha: healingHeadSha,
        branch: activeBranch,
        diagnosisAttempt,
      });
      testsPassed = testResult.success;
    }

    if (!testsPassed) {
      log.warn('Tests failed after patch', {
        workflowId,
        testError: testResult.error,
        testOutput: testResult.output,
        diagnosisAttempt,
      });
    } else {
      log.info('Tests passed after patch', {
        workflowId,
        healingHeadSha,
        activeBranch,
      });
    }

    // --- Optional peripheral gates (default off; activities no-op when disabled) ---
    let staticBlocksMerge = false;
    let fuzzBlocksMerge = false;
    let attestBlocksMerge = false;

    if (testsPassed) {
      const staticResult = await runStaticAnalysis({
        repository: input.repository,
        headSha: healingHeadSha,
        branch: activeBranch,
      });
      staticBlocksMerge = staticResult.blocksMerge;
      if (staticResult.skipped) {
        log.info('Static analysis skipped (gate off)', { workflowId });
      } else if (staticBlocksMerge) {
        log.warn('Static analysis blocked merge', {
          workflowId,
          error: staticResult.error,
          highSeverityCount: staticResult.highSeverityCount,
        });
      } else {
        log.info('Static analysis passed', { workflowId });
      }

      const fuzzResult = await runFuzzing({
        repository: input.repository,
        branch: activeBranch,
        prePatchCommit: input.headSha,
        postPatchCommit: healingHeadSha,
      });
      fuzzBlocksMerge = fuzzResult.blocksMerge;
      if (fuzzResult.skipped) {
        log.info('Fuzzing skipped (gate off)', { workflowId });
      } else if (fuzzBlocksMerge) {
        log.warn('Fuzzing blocked merge', {
          workflowId,
          error: fuzzResult.error,
          crashCount: fuzzResult.crashCount,
        });
      } else {
        log.info('Fuzzing passed', { workflowId });
      }
    }

    currentState = WorkflowState.PROVE;
    await updateWorkflowStatus({
      workflowId,
      state: currentState,
      timestamp: new Date().toISOString(),
      data: {
        testsPassed,
        healingHeadSha,
        staticBlocksMerge,
        fuzzBlocksMerge,
      },
      ...statusBase,
    });

    log.info('Workflow state: PROVE', { workflowId });

    await emitCloudEvent({
      eventType: 'workflow.state.prove',
      source: 'self-healing-ci',
      subject: 'self-healing-ci',
      eventData: {
        workflowId,
        state: currentState,
        repository: input.repository,
        workflowRunId: input.workflowRunId,
        testsPassed,
        timestamp: new Date().toISOString(),
      },
    });

    let satisfiesMergePolicy = false;

    if (testsPassed) {
      const proofResult = await validateProofs({
        repository: input.repository,
        headSha: healingHeadSha,
        branch: activeBranch,
        installationId: input.installationId,
      });

      proofStatus = proofResult.status;
      proofsValidated = proofResult.status === 'passed';
      satisfiesMergePolicy = proofResult.satisfiesMergePolicy;

      if (proofStatus === 'failed') {
        log.warn('Proofs validation failed', {
          workflowId,
          proofError: proofResult.error,
        });
      } else if (proofStatus === 'skipped') {
        log.info('Proofs skipped (empty or Lean disabled)', {
          workflowId,
          requireProofs: proofResult.requireProofs,
          satisfiesMergePolicy,
        });
      } else {
        log.info('Proofs validated successfully', { workflowId });
      }

      const attestResult = await generateAttestation({
        repository: input.repository,
        headSha: healingHeadSha,
        branch: activeBranch,
        workflowId,
        workflowRunId: input.workflowRunId,
      });
      attestBlocksMerge = attestResult.blocksMerge;
      if (attestResult.skipped) {
        log.info('Attestation skipped (gate off)', { workflowId });
      } else if (attestBlocksMerge) {
        log.warn('Attestation blocked merge', {
          workflowId,
          error: attestResult.error,
        });
      } else {
        log.info('Attestation verified', { workflowId });
      }
    } else {
      log.info('Skipping proofs validation due to test failure', {
        workflowId,
      });
      proofStatus = 'skipped';
      satisfiesMergePolicy = false;
    }

    const mergeGate = evaluateMergeGate({
      testsPassed,
      satisfiesMergePolicy,
      staticBlocksMerge,
      fuzzBlocksMerge,
      attestBlocksMerge,
    });
    peripheralGatesPassed = mergeGate.peripheralGatesPassed;

    currentState = WorkflowState.MERGE;
    await updateWorkflowStatus({
      workflowId,
      state: currentState,
      timestamp: new Date().toISOString(),
      data: {
        testsPassed,
        proofStatus,
        proofsValidated,
        satisfiesMergePolicy,
        peripheralGatesPassed,
        staticBlocksMerge,
        fuzzBlocksMerge,
        attestBlocksMerge,
        mergeBlockReasons: mergeGate.blockReasons,
      },
      ...statusBase,
    });

    log.info('Workflow state: MERGE', { workflowId });

    await emitCloudEvent({
      eventType: 'workflow.state.merge',
      source: 'self-healing-ci',
      subject: 'self-healing-ci',
      eventData: {
        workflowId,
        state: currentState,
        repository: input.repository,
        workflowRunId: input.workflowRunId,
        testsPassed,
        proofStatus,
        proofsValidated,
        peripheralGatesPassed,
        timestamp: new Date().toISOString(),
      },
    });

    if (mergeGate.shouldAttemptMerge) {
      const mergeResult = await mergeChanges({
        repository: input.repository,
        installationId: input.installationId,
        baseBranch: input.branch,
        headBranch: activeBranch,
        title: `fix(ci): self-healing for ${rootCause || 'unknown issue'}`,
        body: `Automated fix from Self-Healing CI.\n\n- Root cause: ${String(rootCause)}\n- Patch applied: ${patchApplied}\n- Healing tip: \`${healingHeadSha}\`\n- Tests passed: ${testsPassed}\n- Proofs: ${proofStatus}\n- Peripheral gates: ${peripheralGatesPassed ? 'passed' : 'blocked'}`,
      });

      if (!mergeResult.success) {
        throw new Error(
          `Failed to merge changes: ${mergeResult.error || 'unknown'}`
        );
      }

      merged = mergeResult.merged === true;

      log.info('Merge step finished', {
        workflowId,
        mergeCommitSha: mergeResult.mergeCommitSha,
        prNumber: mergeResult.prNumber,
        skipped: mergeResult.skipped,
        merged,
      });
    } else {
      log.info('Skipping merge due to test, proof, or peripheral gate policy', {
        workflowId,
        testsPassed,
        proofStatus,
        satisfiesMergePolicy,
        peripheralGatesPassed,
        staticBlocksMerge,
        fuzzBlocksMerge,
        attestBlocksMerge,
      });
    }

    currentState = WorkflowState.DONE;
    await updateWorkflowStatus({
      workflowId,
      state: currentState,
      timestamp: new Date().toISOString(),
      data: {
        testsPassed,
        proofStatus,
        proofsValidated,
        peripheralGatesPassed,
        merged,
        healingHeadSha,
      },
      ...statusBase,
    });

    log.info('Workflow state: DONE', { workflowId });

    await emitCloudEvent({
      eventType: 'workflow.state.done',
      source: 'self-healing-ci',
      subject: 'self-healing-ci',
      eventData: {
        workflowId,
        state: currentState,
        repository: input.repository,
        workflowRunId: input.workflowRunId,
        testsPassed,
        proofStatus,
        proofsValidated,
        peripheralGatesPassed,
        merged,
        healingHeadSha,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (err) {
    currentState = WorkflowState.FAILED;
    error = err instanceof Error ? err.message : 'Unknown error';

    await updateWorkflowStatus({
      workflowId,
      state: currentState,
      timestamp: new Date().toISOString(),
      data: { error },
      ...statusBase,
    });

    log.error('Workflow failed', {
      workflowId,
      error,
      state: currentState,
    });

    await emitCloudEvent({
      eventType: 'workflow.state.failed',
      source: 'self-healing-ci',
      subject: 'self-healing-ci',
      eventData: {
        workflowId,
        state: currentState,
        repository: input.repository,
        workflowRunId: input.workflowRunId,
        error,
        timestamp: new Date().toISOString(),
      },
    });
  }

  const duration = Date.now() - startTime;

  const result: WorkflowResult = {
    success: currentState === WorkflowState.DONE,
    state: currentState,
    rootCause,
    patchApplied,
    testsPassed,
    proofsValidated,
    proofStatus,
    peripheralGatesPassed,
    merged,
    error,
    duration,
    metadata: {
      workflowId,
      repository: input.repository,
      workflowRunId: input.workflowRunId,
      headSha: input.headSha,
      healingHeadSha,
      healingBranch: activeBranch,
      branch: input.branch,
      actor: input.actor,
      installationId: input.installationId,
      diagnosisAttempt,
    },
  };

  log.info('Self-Healing Workflow completed', {
    workflowId,
    result,
  });

  return result;
}
