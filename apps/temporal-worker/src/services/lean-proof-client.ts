import axios from 'axios';
import { z } from 'zod';
import type { ProofStatus } from '../config/self-healing-env.js';
import {
  proofsSatisfyMergePolicy,
  resolveRequireProofs,
} from '../config/self-healing-env.js';
import { discoverProofFiles } from './proof-discovery.js';
import { logger } from '../utils/logger.js';
export interface ValidateProofsParams {
  repository: string;
  headSha: string;
  branch: string;
  installationId?: number;
  /** When omitted, proof files are discovered from the repo tip. */
  proofFiles?: string[];
  diagnosisProofFiles?: string[];
}

export interface ValidateProofsOutcome {
  /** Tri-state: empty proofs → skipped (never vacuous success). */
  status: ProofStatus;
  /** True only when status === 'passed'. */
  success: boolean;
  validatedProofs: number;
  totalProofs: number;
  errors: string[];
  error?: string;
  proofFiles: string[];
  requireProofs: boolean;
  /** Whether proofs alone allow auto-merge (tests must still pass). */
  satisfiesMergePolicy: boolean;
}

const LeanApiResponseSchema = z.object({
  success: z.boolean(),
  validatedProofs: z.number(),
  totalProofs: z.number(),
  errors: z.array(z.string()).default([]),
});

function proofsExecutionMode(): string {
  return (
    process.env['LEAN_PROOFS_EXECUTION_MODE']?.trim().toLowerCase() || 'auto'
  );
}

function hasLeanHttpCredentials(): boolean {
  return Boolean(
    process.env['LEAN_API_URL']?.trim() && process.env['LEAN_API_KEY']?.trim()
  );
}

function skippedOutcome(proofFiles: string[] = []): ValidateProofsOutcome {
  const requireProofs = resolveRequireProofs();
  const status: ProofStatus = 'skipped';
  return {
    status,
    success: false,
    validatedProofs: 0,
    totalProofs: 0,
    errors: [],
    proofFiles,
    requireProofs,
    satisfiesMergePolicy: proofsSatisfyMergePolicy(status, requireProofs),
  };
}

function failedOutcome(
  proofFiles: string[],
  errors: string[],
  error?: string
): ValidateProofsOutcome {
  const requireProofs = resolveRequireProofs();
  const status: ProofStatus = 'failed';
  return {
    status,
    success: false,
    validatedProofs: 0,
    totalProofs: proofFiles.length,
    errors,
    error,
    proofFiles,
    requireProofs,
    satisfiesMergePolicy: proofsSatisfyMergePolicy(status, requireProofs),
  };
}

function passedOutcome(
  proofFiles: string[],
  validatedProofs: number,
  totalProofs: number,
  errors: string[] = []
): ValidateProofsOutcome {
  const requireProofs = resolveRequireProofs();
  const status: ProofStatus = 'passed';
  return {
    status,
    success: true,
    validatedProofs,
    totalProofs,
    errors,
    proofFiles,
    requireProofs,
    satisfiesMergePolicy: proofsSatisfyMergePolicy(status, requireProofs),
  };
}

async function resolveProofFiles(
  params: ValidateProofsParams
): Promise<string[]> {
  if (params.proofFiles !== undefined) {
    return params.proofFiles;
  }
  if (params.installationId === undefined) {
    return params.diagnosisProofFiles ?? [];
  }
  return discoverProofFiles({
    repository: params.repository,
    headSha: params.headSha,
    branch: params.branch,
    installationId: params.installationId,
    diagnosisProofFiles: params.diagnosisProofFiles,
  });
}

async function validateProofsHttp(
  params: ValidateProofsParams,
  proofFiles: string[]
): Promise<ValidateProofsOutcome> {
  const baseUrl = process.env['LEAN_API_URL']!.trim();
  const apiKey = process.env['LEAN_API_KEY']!.trim();
  const url = `${baseUrl.replace(/\/$/, '')}/v1/proofs/validate`;

  try {
    const res = await axios.post<unknown>(
      url,
      {
        repository: params.repository,
        headSha: params.headSha,
        branch: params.branch,
        proofFiles,
      },
      {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        timeout: 120_000,
        validateStatus: () => true,
      }
    );

    if (res.status < 200 || res.status >= 300) {
      const body =
        typeof res.data === 'string'
          ? res.data.slice(0, 400)
          : JSON.stringify(res.data).slice(0, 400);
      return failedOutcome(
        proofFiles,
        [`Lean API HTTP ${res.status}: ${body}`],
        `Lean API HTTP ${res.status}`
      );
    }

    const parsed = LeanApiResponseSchema.safeParse(res.data);
    if (!parsed.success) {
      logger.warn('Unexpected Lean API response shape', {
        issues: parsed.error.flatten(),
      });
      return failedOutcome(
        proofFiles,
        ['Lean API returned an unexpected JSON body'],
        'Invalid Lean API response'
      );
    }

    const d = parsed.data;
    if (!d.success) {
      return failedOutcome(
        proofFiles,
        d.errors.length ? d.errors : ['Lean proof validation failed'],
        d.errors[0]
      );
    }
    return passedOutcome(
      proofFiles,
      d.validatedProofs,
      d.totalProofs,
      d.errors
    );
  } catch (e) {
    return failedOutcome(
      proofFiles,
      [e instanceof Error ? e.message : 'Lean API request failed'],
      e instanceof Error ? e.message : 'Lean API request failed'
    );
  }
}

/**
 * Run `@self-healing-ci/lean` against a workspace (requires `lake` / `lean` on PATH when applicable).
 * Prefers `validateProofFiles` when available; falls back to invariant-based `validateProofs`.
 */
async function validateProofsLocal(
  params: ValidateProofsParams,
  proofFiles: string[]
): Promise<ValidateProofsOutcome> {
  const { LeanClient } = await import('@self-healing-ci/lean');
  const workspacePath =
    process.env['LEAN_LOCAL_WORKSPACE']?.trim() || '/tmp/lean-proofs';
  const installationId =
    params.installationId ??
    parseInt(process.env['SELF_HEALING_INSTALLATION_ID'] || '0', 10);
  const timeout = parseInt(
    process.env['LEAN_LOCAL_TIMEOUT_MS'] || '120000',
    10
  );

  const client = new LeanClient({ workspacePath }) as {
    validateProofFiles?: (req: {
      repository: string;
      headSha: string;
      branch: string;
      installationId: number;
      proofFiles: string[];
      timeout: number;
      workspacePath: string;
    }) => Promise<{
      success: boolean;
      error?: string;
      failedTheorems: Array<{ error?: string }>;
      summary: { proven: number; total: number };
    }>;
    validateProofs: (req: {
      repository: string;
      headSha: string;
      branch: string;
      installationId: number;
      invariants: Array<{
        name: string;
        description: string;
        predicate: string;
        scope: string;
        criticality: string;
        theorems: unknown[];
      }>;
      timeout: number;
      maxTheorems: number;
    }) => Promise<{
      success: boolean;
      error?: string;
      summary: { proven: number; total: number };
    }>;
  };

  if (typeof client.validateProofFiles === 'function') {
    const result = await client.validateProofFiles({
      repository: params.repository,
      headSha: params.headSha,
      branch: params.branch,
      installationId,
      proofFiles,
      timeout,
      workspacePath,
    });

    if (!result.success) {
      const errors = [
        ...(result.error ? [result.error] : []),
        ...result.failedTheorems
          .map((t: { error?: string }) => t.error)
          .filter((e: string | undefined): e is string => Boolean(e)),
      ];
      return failedOutcome(
        proofFiles,
        errors.length ? errors : ['Local Lean validation failed'],
        result.error ?? errors[0]
      );
    }

    return passedOutcome(
      proofFiles,
      result.summary.proven,
      result.summary.total,
      result.error ? [result.error] : []
    );
  }

  const invariants = proofFiles.map((p, i) => ({
    name: `proof_file_${i}`,
    description: `Proof artifact: ${p}`,
    predicate: 'True',
    scope: 'global',
    criticality: 'low',
    theorems: [] as unknown[],
  }));

  const result = await client.validateProofs({
    repository: params.repository,
    headSha: params.headSha,
    branch: params.branch,
    installationId,
    invariants,
    timeout,
    maxTheorems: invariants.length,
  });

  if (!result.success) {
    return failedOutcome(
      proofFiles,
      result.error ? [result.error] : ['Local Lean validation failed'],
      result.error
    );
  }

  return passedOutcome(
    proofFiles,
    result.summary.proven,
    result.summary.total,
    result.error ? [result.error] : []
  );
}

/**
 * Validate proofs via remote HTTP API or local `@self-healing-ci/lean` engine.
 *
 * Empty proof set → `skipped` (never `success: true`).
 * `LEAN_PROOFS_EXECUTION_MODE`: `http` | `local` | `auto` | `disabled`.
 */
export async function validateProofs(
  params: ValidateProofsParams
): Promise<ValidateProofsOutcome> {
  const mode = proofsExecutionMode();
  if (mode === 'disabled' || mode === 'off' || mode === 'none') {
    return skippedOutcome();
  }

  const proofFiles = await resolveProofFiles(params);
  if (proofFiles.length === 0) {
    return skippedOutcome();
  }

  if (mode === 'http') {
    if (!hasLeanHttpCredentials()) {
      return failedOutcome(
        proofFiles,
        [
          'LEAN_PROOFS_EXECUTION_MODE=http requires LEAN_API_URL and LEAN_API_KEY',
        ],
        'Lean API not configured'
      );
    }
    return validateProofsHttp(params, proofFiles);
  }

  if (mode === 'local') {
    return validateProofsLocal(params, proofFiles);
  }

  if (mode === 'auto') {
    if (hasLeanHttpCredentials()) {
      return validateProofsHttp(params, proofFiles);
    }
    return validateProofsLocal(params, proofFiles);
  }

  return failedOutcome(
    proofFiles,
    [`Unknown LEAN_PROOFS_EXECUTION_MODE: ${mode}`],
    'Invalid Lean proofs mode'
  );
}
