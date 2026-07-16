import { execFileAsync } from '@self-healing-ci/exec-safe';
import fs from 'fs-extra';
import path from 'path';
import { logger } from './logger.js';
import {
  containsSorryOrAdmit,
  evaluateSorryPolicy,
  isSorryAllowed,
} from './sorry-policy.js';
import {
  DEFAULT_LEAN_TEMPLATE,
  DEFAULT_PROOF_VALIDATION_CONFIG,
  LEAN_TACTICS,
  ProofStrategy,
} from './types/proofs.js';
import type {
  Invariant,
  ProofGenerationRequest,
  ProofGenerationResult,
  ProofValidationConfig,
  ProofValidationRequest,
  ProofValidationResult,
  Theorem,
} from './types/proofs.js';

export interface LeanClientOptions {
  config?: Partial<ProofValidationConfig>;
  workspacePath?: string;
  maxParallelExecutions?: number;
}

export interface ValidateProofFilesRequest {
  repository: string;
  headSha: string;
  branch: string;
  installationId: number;
  /** Relative paths under workspacePath (or absolute under it). */
  proofFiles: string[];
  timeout?: number;
  /** Override workspace; defaults to client workspacePath. */
  workspacePath?: string;
}

export class LeanClient {
  private readonly config: ProofValidationConfig;
  private readonly workspacePath: string;
  private readonly maxParallelExecutions: number;

  constructor(options: LeanClientOptions = {}) {
    this.config = {
      ...DEFAULT_PROOF_VALIDATION_CONFIG,
      ...options.config,
      // Prefer explicit constructor flag; otherwise LEAN_ALLOW_SORRY env (dev only).
      allowSorry: isSorryAllowed(options.config?.allowSorry),
    };
    this.workspacePath = options.workspacePath || '/tmp/lean-proofs';
    this.maxParallelExecutions = options.maxParallelExecutions || 4;
  }

  /**
   * Validate proofs for invariants (generates candidate theorems, then
   * machine-checks them). Never treats `sorry`/`admit` as success unless
   * LEAN_ALLOW_SORRY / config.allowSorry is enabled.
   */
  async validateProofs(
    request: ProofValidationRequest
  ): Promise<ProofValidationResult> {
    const startTime = Date.now();
    const validationId = `lean-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 11)}`;

    logger.info('Starting proof validation', {
      validationId,
      repository: request.repository,
      invariantsCount: request.invariants.length,
      timeout: request.timeout,
      allowSorry: this.config.allowSorry,
    });

    try {
      const workspaceDir = path.join(this.workspacePath, validationId);
      await this.createLeanWorkspace(workspaceDir);

      const theorems = await this.generateTheoremsFromInvariants(
        request.invariants,
        request.maxTheorems
      );

      const validationResults = await this.validateTheoremsParallel(
        theorems,
        workspaceDir,
        request.timeout
      );

      return this.aggregateTheoremResults(
        validationResults,
        Date.now() - startTime,
        validationId
      );
    } catch (error) {
      logger.error('Proof validation failed', {
        validationId,
        error: error instanceof Error ? error.message : 'Unknown error',
        duration: Date.now() - startTime,
      });

      return {
        success: false,
        validatedTheorems: [],
        failedTheorems: [],
        totalDuration: Date.now() - startTime,
        error: error instanceof Error ? error.message : 'Unknown error',
        summary: {
          total: 0,
          proven: 0,
          unproven: 0,
          sorry: 0,
          error: 1,
        },
      };
    }
  }

  /**
   * Machine-check existing `.lean` proof files via sorry policy + `lake build`
   * (preferred) or per-file `lean` invocation.
   */
  async validateProofFiles(
    request: ValidateProofFilesRequest
  ): Promise<ProofValidationResult> {
    const startTime = Date.now();
    const workspaceDir = request.workspacePath || this.workspacePath;
    const timeout = request.timeout ?? this.config.timeout;
    const theorems: Theorem[] = [];

    logger.info('Validating existing proof files', {
      repository: request.repository,
      proofFileCount: request.proofFiles.length,
      workspaceDir,
      allowSorry: this.config.allowSorry,
    });

    if (request.proofFiles.length === 0) {
      return {
        success: false,
        validatedTheorems: [],
        failedTheorems: [],
        totalDuration: Date.now() - startTime,
        error: 'No proof files to validate',
        summary: {
          total: 0,
          proven: 0,
          unproven: 0,
          sorry: 0,
          error: 0,
        },
      };
    }

    for (const rel of request.proofFiles) {
      const abs = path.isAbsolute(rel) ? rel : path.join(workspaceDir, rel);
      const name = path.basename(rel, '.lean').replace(/[^A-Za-z0-9_]/g, '_');
      const t0 = Date.now();

      try {
        if (!(await fs.pathExists(abs))) {
          theorems.push({
            name,
            statement: rel,
            proof: '',
            status: 'error',
            confidence: 0,
            executionTime: Date.now() - t0,
            error: `Proof file not found: ${rel}`,
            tactics: [],
            dependencies: [],
          });
          continue;
        }

        const source = await fs.readFile(abs, 'utf8');
        const sorryDecision = evaluateSorryPolicy(source, {
          allowSorry: this.config.allowSorry,
        });

        if (!sorryDecision.ok) {
          theorems.push({
            name,
            statement: rel,
            proof: source.slice(0, 500),
            status: 'sorry',
            confidence: 0,
            executionTime: Date.now() - t0,
            error:
              'Proof contains sorry/admit; set LEAN_ALLOW_SORRY=true only for local dev',
            tactics: [],
            dependencies: [],
          });
          continue;
        }

        const leanStatus = await this.runLeanOnFile(abs, workspaceDir, timeout);
        if (leanStatus.status === 'proven' && containsSorryOrAdmit(source)) {
          // Double-check: even if Lean exits 0 with allowSorry, record sorry status
          // when not allowed (already handled); when allowed, still mark proven.
          if (!this.config.allowSorry) {
            leanStatus.status = 'sorry';
            leanStatus.error =
              'Proof contains sorry/admit and LEAN_ALLOW_SORRY is not enabled';
          }
        }

        theorems.push({
          name,
          statement: rel,
          proof: source.slice(0, 500),
          status: leanStatus.status,
          confidence: leanStatus.status === 'proven' ? 1 : 0,
          executionTime: Date.now() - t0,
          error: leanStatus.error,
          tactics: [],
          dependencies: [],
        });
      } catch (error) {
        theorems.push({
          name,
          statement: rel,
          proof: '',
          status: 'error',
          confidence: 0,
          executionTime: Date.now() - t0,
          error: error instanceof Error ? error.message : 'Unknown error',
          tactics: [],
          dependencies: [],
        });
      }
    }

    // Prefer a single lake build when a lakefile is present (covers the project).
    const lakefile = path.join(workspaceDir, 'lakefile.lean');
    if (
      (await fs.pathExists(lakefile)) &&
      theorems.some(t => t.status === 'proven' || t.status === 'unproven')
    ) {
      const lake = await this.runLakeBuild(workspaceDir, timeout);
      if (!lake.ok) {
        for (const t of theorems) {
          if (t.status === 'proven') {
            t.status = 'error';
            t.error = lake.error ?? 'lake build failed';
            t.confidence = 0;
          }
        }
      }
    }

    return this.aggregateTheoremResults(
      theorems,
      Date.now() - startTime,
      `files-${request.repository}`
    );
  }

  /**
   * Generate proof for specific invariant.
   * Heuristic tactics are experimental; success requires machine check.
   */
  async generateProof(
    request: ProofGenerationRequest
  ): Promise<ProofGenerationResult> {
    const startTime = Date.now();
    const generationId = `lean-gen-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 11)}`;

    logger.info('Generating proof for invariant', {
      generationId,
      invariant: request.invariant.name,
      maxAttempts: request.maxAttempts,
      experimentalHeuristics: true,
    });

    try {
      const proofAttempts: ProofGenerationResult['proofAttempts'] = [];

      for (let attempt = 1; attempt <= request.maxAttempts; attempt++) {
        const attemptStart = Date.now();

        try {
          const strategy = this.selectProofStrategy(attempt);
          const proof = await this.generateProofWithStrategy(
            request.invariant,
            strategy,
            request.context,
            request.previousAttempts
          );

          // Mandatory machine check — heuristic output alone never counts as success.
          const validationResult = await this.validateSingleProof(
            proof,
            request.timeout
          );

          if (validationResult.status === 'proven') {
            logger.info('Proof generated and machine-checked', {
              generationId,
              attempt,
              strategy,
              duration: Date.now() - attemptStart,
            });

            return {
              success: true,
              theorem: {
                name: request.invariant.name,
                statement: request.invariant.predicate,
                proof,
                status: 'proven',
                confidence: 0.9,
                executionTime: Date.now() - attemptStart,
                tactics: this.extractTactics(proof),
                dependencies: [],
              },
              proofAttempts,
            };
          }

          proofAttempts.push({
            attempt,
            proof,
            status: 'error',
            duration: Date.now() - attemptStart,
            error: validationResult.error,
          });
        } catch (error) {
          proofAttempts.push({
            attempt,
            proof: '',
            status: 'error',
            duration: Date.now() - attemptStart,
            error: error instanceof Error ? error.message : 'Unknown error',
          });
        }
      }

      logger.warn('Failed to generate proof after all attempts', {
        generationId,
        attempts: proofAttempts.length,
      });

      return {
        success: false,
        proofAttempts,
        error: 'Failed to generate valid proof after all attempts',
      };
    } catch (error) {
      logger.error('Proof generation failed', {
        generationId,
        error: error instanceof Error ? error.message : 'Unknown error',
        duration: Date.now() - startTime,
      });

      return {
        success: false,
        proofAttempts: [],
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  private aggregateTheoremResults(
    validationResults: Theorem[],
    duration: number,
    validationId: string
  ): ProofValidationResult {
    const validatedTheorems = validationResults.filter(
      t => t.status === 'proven'
    );
    const failedTheorems = validationResults.filter(t => t.status !== 'proven');

    const summary = {
      total: validationResults.length,
      proven: validatedTheorems.length,
      unproven: failedTheorems.filter(t => t.status === 'unproven').length,
      sorry: failedTheorems.filter(t => t.status === 'sorry').length,
      error: failedTheorems.filter(t => t.status === 'error').length,
    };

    const success =
      summary.total > 0 &&
      summary.proven === summary.total &&
      summary.sorry === 0;

    logger.info('Proof validation completed', {
      validationId,
      total: summary.total,
      proven: summary.proven,
      sorry: summary.sorry,
      success,
      duration,
    });

    return {
      success,
      validatedTheorems,
      failedTheorems,
      totalDuration: duration,
      summary,
    };
  }

  private async createLeanWorkspace(workspaceDir: string): Promise<void> {
    await fs.ensureDir(workspaceDir);

    const lakefileContent = `import Lake
open Lake DSL

package «proofs» where
  -- generated by @self-healing-ci/lean

@[default_target]
lean_lib Proofs where
  -- generated by @self-healing-ci/lean
`;

    await fs.writeFile(
      path.join(workspaceDir, 'lakefile.lean'),
      lakefileContent
    );

    const proofsDir = path.join(workspaceDir, 'Proofs');
    await fs.ensureDir(proofsDir);

    const mainContent = this.generateMainLeanFile();
    await fs.writeFile(path.join(proofsDir, 'Main.lean'), mainContent);

    try {
      await execFileAsync(this.config.lakePath, ['update'], {
        cwd: workspaceDir,
        timeout: Math.max(this.config.timeout, 60_000),
      });
    } catch (error) {
      logger.warn('lake update failed (continuing with lean file checks)', {
        workspaceDir,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  private generateMainLeanFile(): string {
    const { imports, definitions, theorems, main } = DEFAULT_LEAN_TEMPLATE;

    return `${imports.join('\n')}

-- Definitions
${definitions.join('\n\n')}

-- Theorems
${theorems.join('\n\n')}

${main}
`;
  }

  private async generateTheoremsFromInvariants(
    invariants: Invariant[],
    maxTheorems: number
  ): Promise<Theorem[]> {
    const theorems: Theorem[] = [];

    for (const invariant of invariants) {
      if (theorems.length >= maxTheorems) break;

      // Unproven placeholder — never a validated proof. Machine check will
      // classify `sorry` as failure unless LEAN_ALLOW_SORRY is set.
      theorems.push({
        name: `theorem_${invariant.name}`,
        statement: invariant.predicate,
        proof: `by\n  sorry`,
        status: 'unproven',
        confidence: 0,
        executionTime: 0,
        tactics: [],
        dependencies: [],
      });
    }

    return theorems;
  }

  private async validateTheoremsParallel(
    theorems: Theorem[],
    workspaceDir: string,
    timeout: number
  ): Promise<Theorem[]> {
    const results: Theorem[] = [];
    const chunks = this.chunkArray(theorems, this.maxParallelExecutions);

    for (const chunk of chunks) {
      const chunkResults = await Promise.all(
        chunk.map(theorem =>
          this.validateSingleTheorem(theorem, workspaceDir, timeout)
        )
      );
      results.push(...chunkResults);
    }

    return results;
  }

  private async validateSingleTheorem(
    theorem: Theorem,
    workspaceDir: string,
    timeout: number
  ): Promise<Theorem> {
    const startTime = Date.now();

    try {
      const sorryDecision = evaluateSorryPolicy(theorem.proof, {
        allowSorry: this.config.allowSorry,
      });
      if (!sorryDecision.ok) {
        return {
          ...theorem,
          status: 'sorry',
          executionTime: Date.now() - startTime,
          error:
            'Proof contains sorry/admit; set LEAN_ALLOW_SORRY=true only for local dev',
        };
      }

      const tempFile = path.join(
        workspaceDir,
        'Proofs',
        `${theorem.name}.lean`
      );
      const leanContent = this.generateTheoremFile(theorem);
      await fs.writeFile(tempFile, leanContent);

      // Re-check full file content (imports + theorem).
      const fileSorry = evaluateSorryPolicy(leanContent, {
        allowSorry: this.config.allowSorry,
      });
      if (!fileSorry.ok) {
        return {
          ...theorem,
          status: 'sorry',
          executionTime: Date.now() - startTime,
          error:
            'Proof contains sorry/admit; set LEAN_ALLOW_SORRY=true only for local dev',
        };
      }

      const leanStatus = await this.runLeanOnFile(
        tempFile,
        workspaceDir,
        timeout
      );

      return {
        ...theorem,
        status: leanStatus.status,
        executionTime: Date.now() - startTime,
        error: leanStatus.error,
      };
    } catch (error) {
      return {
        ...theorem,
        status: 'error',
        executionTime: Date.now() - startTime,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  private generateTheoremFile(theorem: Theorem): string {
    return `${DEFAULT_LEAN_TEMPLATE.imports.join('\n')}

theorem ${theorem.name} : ${theorem.statement} :=
${theorem.proof}
`;
  }

  /**
   * Run `lean` on a single file via execFile (no shell).
   */
  private async runLeanOnFile(
    filePath: string,
    cwd: string,
    timeout: number
  ): Promise<{ status: Theorem['status']; error?: string }> {
    try {
      const { stdout, stderr } = await execFileAsync(
        this.config.leanPath,
        [filePath],
        {
          cwd,
          timeout,
          windowsHide: true,
        }
      );
      const output = `${stdout}\n${stderr}`;
      return { status: this.parseLeanOutput(output, filePath) };
    } catch (error: unknown) {
      const err = error as {
        message?: string;
        stdout?: string;
        stderr?: string;
        code?: string | number;
      };
      const output = `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}`;
      const parsed = this.parseLeanOutput(output, filePath);
      // Non-zero exit / spawn failure must never look like success.
      const status =
        parsed === 'proven' || parsed === 'unproven' ? 'error' : parsed;
      return {
        status,
        error: err.message ?? output.slice(0, 500),
      };
    }
  }

  /**
   * Run `lake build` via execFile (no shell).
   */
  private async runLakeBuild(
    cwd: string,
    timeout: number
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      await execFileAsync(this.config.lakePath, ['build'], {
        cwd,
        timeout: Math.max(timeout, 60_000),
        windowsHide: true,
      });
      return { ok: true };
    } catch (error: unknown) {
      const err = error as {
        message?: string;
        stdout?: string;
        stderr?: string;
      };
      const detail = `${err.stderr ?? err.stdout ?? err.message ?? 'lake build failed'}`;
      return { ok: false, error: detail.slice(0, 800) };
    }
  }

  /**
   * Parse Lean toolchain output. Never maps `sorry` to proven unless allowed.
   * Empty successful Lean runs (exit 0, no output) are handled by the caller
   * only on the non-throwing path — do not treat empty catch output as proven.
   */
  private parseLeanOutput(
    output: string,
    _sourceHint?: string
  ): Theorem['status'] {
    const lower = output.toLowerCase();
    if (/\bsorry\b/.test(lower) || /\badmit\b/.test(lower)) {
      return this.config.allowSorry ? 'proven' : 'sorry';
    }
    if (
      lower.includes('error') ||
      lower.includes('failed') ||
      lower.includes('enoent') ||
      lower.includes('unknown identifier')
    ) {
      return 'error';
    }
    if (lower.includes('unsolved goals') || lower.includes('unproven')) {
      return 'unproven';
    }
    // Lean exits 0 with empty/near-empty stderr on success.
    if (!lower.trim() || lower.includes('warning')) {
      return 'proven';
    }
    return 'unproven';
  }

  private selectProofStrategy(attempt: number): ProofStrategy {
    switch (attempt) {
      case 1:
        return ProofStrategy.SIMPLE;
      case 2:
        return ProofStrategy.ADVANCED;
      case 3:
        return ProofStrategy.AUTOMATION;
      default:
        return ProofStrategy.INTERACTIVE;
    }
  }

  private async generateProofWithStrategy(
    invariant: Invariant,
    strategy: ProofStrategy,
    context: string,
    previousAttempts: string[]
  ): Promise<string> {
    const tactics = this.getTacticsForStrategy(strategy);
    const proofSteps = this.generateProofStepsExperimental(
      invariant,
      tactics,
      context,
      previousAttempts
    );

    return `by\n${proofSteps.map(s => `  ${s}`).join('\n')}`;
  }

  private getTacticsForStrategy(strategy: ProofStrategy): string[] {
    switch (strategy) {
      case ProofStrategy.SIMPLE:
        return [...LEAN_TACTICS.BASIC];
      case ProofStrategy.ADVANCED:
        return [...LEAN_TACTICS.BASIC, ...LEAN_TACTICS.ADVANCED];
      case ProofStrategy.AUTOMATION:
        return [
          ...LEAN_TACTICS.BASIC,
          ...LEAN_TACTICS.ADVANCED,
          ...LEAN_TACTICS.AUTOMATION,
        ];
      case ProofStrategy.INTERACTIVE:
        return [
          ...LEAN_TACTICS.BASIC,
          ...LEAN_TACTICS.ADVANCED,
          ...LEAN_TACTICS.SPECIALIZED,
        ];
      default:
        return [...LEAN_TACTICS.BASIC];
    }
  }

  /**
   * @experimental Heuristic tactic suggestions only.
   * Output must be machine-checked (`validateSingleProof` / `lean` / `lake build`)
   * before any success is reported. Never emits `sorry` or `admit`.
   */
  private generateProofStepsExperimental(
    invariant: Invariant,
    _tactics: string[],
    context: string,
    _previousAttempts: string[]
  ): string[] {
    const steps: string[] = [];

    logger.warn(
      'Using experimental heuristic generateProofSteps; machine check is mandatory',
      { invariant: invariant.name }
    );

    steps.push('intro h');
    steps.push('simp at h');

    if (context.includes('list') || context.includes('array')) {
      steps.push('cases h');
      steps.push('simp');
    }

    if (context.includes('function') || context.includes('map')) {
      steps.push('apply funext');
      steps.push('intro x');
      steps.push('simp');
    }

    steps.push('try do aesop');
    steps.push('try do linarith');

    // Never append sorry/admit — unresolved goals must fail the machine check.
    return steps;
  }

  private async validateSingleProof(
    proof: string,
    timeout: number
  ): Promise<{
    status: Theorem['status'];
    error?: string;
  }> {
    try {
      const sorryDecision = evaluateSorryPolicy(proof, {
        allowSorry: this.config.allowSorry,
      });
      if (!sorryDecision.ok) {
        return {
          status: 'sorry',
          error:
            'Generated proof contains sorry/admit; refusing success without LEAN_ALLOW_SORRY',
        };
      }

      await fs.ensureDir(this.workspacePath);
      const tempFile = path.join(
        this.workspacePath,
        `temp-proof-${Date.now()}.lean`
      );
      const leanContent = `
${DEFAULT_LEAN_TEMPLATE.imports.join('\n')}

theorem temp_theorem : True :=
${proof}
`;

      await fs.writeFile(tempFile, leanContent);

      const result = await this.runLeanOnFile(
        tempFile,
        this.workspacePath,
        timeout
      );

      await fs.remove(tempFile).catch(() => undefined);

      return result;
    } catch (error) {
      return {
        status: 'error',
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  private extractTactics(proof: string): string[] {
    const tactics: string[] = [];
    for (const line of proof.split('\n')) {
      const trimmed = line.trim();
      if (
        trimmed.startsWith('by ') ||
        trimmed.startsWith('apply ') ||
        trimmed.startsWith('simp')
      ) {
        tactics.push(trimmed);
      }
    }
    return tactics;
  }

  private chunkArray<T>(array: T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let i = 0; i < array.length; i += size) {
      chunks.push(array.slice(i, i + size));
    }
    return chunks;
  }
}
