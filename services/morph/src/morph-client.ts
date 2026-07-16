import { execa } from 'execa';
import { simpleGit, type SimpleGit } from 'simple-git';
import {
  morphApplyPatchHttp,
  morphHttpOptionsFromEnv,
} from './http-adapter.js';
import { logger } from './logger.js';
import { DEFAULT_VALIDATION_RULES, PatchSafetyLevel } from './types/patch.js';
import type {
  CompilationResult,
  CompilationValidator,
  PatchRequest,
  PatchResult,
} from './types/patch.js';
import { JavaScriptValidator } from './validators/javascript-validator.js';
import { RustValidator } from './validators/rust-validator.js';
import { TypeScriptValidator } from './validators/typescript-validator.js';

export interface MorphClientOptions {
  apiKey: string;
  apiUrl: string;
  timeoutMs?: number;
  maxRetries?: number;
  validationRules?: typeof DEFAULT_VALIDATION_RULES;
  /**
   * When true (default for worker remote apply), skip local clone+compile.
   * Format/safety validation still runs.
   */
  skipLocalCompilation?: boolean;
  /** Morph HTTP apply path; default `/apply`. */
  applyPath?: string;
}

export class MorphClient {
  private readonly apiKey: string;
  private readonly apiUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly validationRules: typeof DEFAULT_VALIDATION_RULES;
  private readonly validators: Map<string, CompilationValidator>;
  private readonly skipLocalCompilation: boolean;
  private readonly applyPath: string;

  constructor(options: MorphClientOptions) {
    this.apiKey = options.apiKey;
    this.apiUrl = options.apiUrl.replace(/\/$/, '');
    this.timeoutMs = options.timeoutMs || 30000;
    this.maxRetries = options.maxRetries || 2;
    this.validationRules = options.validationRules || DEFAULT_VALIDATION_RULES;
    this.skipLocalCompilation = options.skipLocalCompilation ?? false;
    this.applyPath = options.applyPath?.trim() || '/apply';

    this.validators = new Map<string, CompilationValidator>([
      ['typescript', new TypeScriptValidator()],
      ['rust', new RustValidator()],
      ['javascript', new JavaScriptValidator()],
    ]);
  }

  /** Construct from MORPH_* env vars. Returns null when MORPH_API_KEY is unset. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env): MorphClient | null {
    const opts = morphHttpOptionsFromEnv(env);
    if (!opts) return null;
    return new MorphClient({
      apiKey: opts.apiKey,
      apiUrl: opts.apiUrl,
      timeoutMs: opts.timeoutMs,
      applyPath: opts.applyPath,
      // Worker remote path: validate format locally, apply via HTTP only.
      skipLocalCompilation: true,
    });
  }

  /**
   * Apply patch with format validation and Morph HTTP apply.
   * Optionally runs local compilation validation when skipLocalCompilation is false.
   */
  async applyPatch(request: PatchRequest): Promise<PatchResult> {
    const startTime = Date.now();
    const patchId = `morph-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 11)}`;

    logger.info('Applying patch with Morph', {
      patchId,
      repository: request.repository,
      headSha: request.headSha,
      rootCause: request.rootCause,
      maxRetries: request.maxRetries,
      skipLocalCompilation: this.skipLocalCompilation,
    });

    try {
      const validationResult = await this.validatePatch(request);
      if (!validationResult.success) {
        return {
          success: false,
          filesChanged: [],
          compilationErrors: [],
          validationErrors: validationResult.errors,
          duration: Date.now() - startTime,
          retryCount: 0,
        };
      }

      const morphResult = await this.applyPatchWithMorph(request, patchId);
      if (!morphResult.success) {
        return {
          success: false,
          filesChanged: [],
          compilationErrors: [],
          validationErrors: [],
          error: morphResult.error,
          duration: Date.now() - startTime,
          retryCount: 0,
        };
      }

      if (!this.skipLocalCompilation) {
        const compilationResult = await this.validateCompilation(request);
        if (!compilationResult.success) {
          return await this.handleCompilationFailure(
            request,
            compilationResult,
            startTime
          );
        }
      }

      logger.info('Patch applied successfully', {
        patchId,
        filesChanged: morphResult.changes.length,
        duration: Date.now() - startTime,
      });

      const tipSha = morphResult.headSha ?? morphResult.patchId;
      return {
        success: true,
        patchSha: tipSha,
        headSha: tipSha,
        branch: morphResult.branch,
        filesChanged: morphResult.changes.map(c => c.file),
        compilationErrors: [],
        validationErrors: [],
        duration: Date.now() - startTime,
        retryCount: 0,
      };
    } catch (error) {
      logger.error('Patch application failed', {
        patchId,
        error: error instanceof Error ? error.message : 'Unknown error',
        duration: Date.now() - startTime,
      });

      return {
        success: false,
        filesChanged: [],
        compilationErrors: [],
        validationErrors: [],
        error: error instanceof Error ? error.message : 'Unknown error',
        duration: Date.now() - startTime,
        retryCount: 0,
      };
    }
  }

  private async applyPatchWithMorph(
    request: PatchRequest,
    patchId: string
  ): Promise<{
    success: boolean;
    patchId?: string;
    headSha?: string;
    branch?: string;
    changes: Array<{ file: string; content: string; operation: string }>;
    error?: string;
  }> {
    const http = await morphApplyPatchHttp({
      apiKey: this.apiKey,
      apiUrl: this.apiUrl,
      applyPath: this.applyPath,
      patchId,
      repository: request.repository,
      headSha: request.headSha,
      branch: request.branch,
      patch: request.patch,
      rootCause: request.rootCause,
      installationId: request.installationId,
      ...(request.healingBranch
        ? { healingBranch: request.healingBranch }
        : {}),
      timeoutMs: this.timeoutMs,
    });

    if (!http.success) {
      return {
        success: false,
        ...(http.error ? { error: http.error } : {}),
        changes: [],
      };
    }

    const changes =
      http.changes ??
      (http.filesChanged ?? []).map(file => ({
        file,
        content: '',
        operation: 'update',
      }));

    return {
      success: true,
      patchId: http.headSha ?? http.patchSha ?? patchId,
      ...(http.branch ? { branch: http.branch } : {}),
      ...(http.headSha || http.patchSha
        ? { headSha: http.headSha ?? http.patchSha }
        : {}),
      changes,
    };
  }

  private async validatePatch(request: PatchRequest): Promise<{
    success: boolean;
    errors: string[];
  }> {
    const errors: string[] = [];

    if (!this.isValidPatchFormat(request.patch)) {
      errors.push('Invalid patch format');
    }

    const fileChanges = this.parsePatchFiles(request.patch);
    if (fileChanges.length > this.validationRules.maxFileChanges) {
      errors.push(
        `Too many files changed: ${fileChanges.length} > ${this.validationRules.maxFileChanges}`
      );
    }

    const linesChanged = this.countLinesChanged(request.patch);
    if (linesChanged > this.validationRules.maxLinesChanged) {
      errors.push(
        `Too many lines changed: ${linesChanged} > ${this.validationRules.maxLinesChanged}`
      );
    }

    for (const file of fileChanges) {
      const fileExt = this.getFileExtension(file);
      if (!this.validationRules.allowedFileTypes.includes(fileExt)) {
        errors.push(`File type not allowed: ${fileExt}`);
      }
    }

    for (const pattern of this.validationRules.forbiddenPatterns) {
      if (pattern.test(request.patch)) {
        errors.push(`Forbidden pattern found in patch: ${pattern.source}`);
      }
    }

    const safetyLevel = this.assessPatchSafety(request);
    if (safetyLevel === PatchSafetyLevel.DANGEROUS) {
      errors.push('Patch safety level is DANGEROUS - manual review required');
    }

    return {
      success: errors.length === 0,
      errors,
    };
  }

  private async validateCompilation(
    request: PatchRequest
  ): Promise<CompilationResult> {
    const workspacePath = `/tmp/morph-workspace-${Date.now()}`;

    try {
      await this.cloneRepository(
        request.repository,
        request.headSha,
        workspacePath
      );
      await this.applyPatchToWorkspace(request.patch, workspacePath);

      const primaryLanguage = await this.detectPrimaryLanguage(workspacePath);
      const validator = this.validators.get(primaryLanguage);

      if (!validator) {
        return {
          success: true,
          errors: [],
          warnings: [`No validator available for language: ${primaryLanguage}`],
          duration: 0,
          language: 'unknown',
        };
      }

      return await validator.validate(workspacePath);
    } catch (error) {
      return {
        success: false,
        errors: [
          error instanceof Error ? error.message : 'Unknown compilation error',
        ],
        warnings: [],
        duration: 0,
        language: 'unknown',
      };
    } finally {
      await this.cleanupWorkspace(workspacePath);
    }
  }

  private async handleCompilationFailure(
    request: PatchRequest,
    compilationResult: CompilationResult,
    startTime: number
  ): Promise<PatchResult> {
    logger.warn('Compilation failed after patch', {
      repository: request.repository,
      errors: compilationResult.errors,
      language: compilationResult.language,
    });

    const previousAttempts =
      (request as { previousAttempts?: number }).previousAttempts ?? 0;
    const hint =
      'Compilation failed after applying the patch. Re-run diagnosis with the compilationErrors field so the model can propose a corrected diff. Automatic Morph-side retries require orchestration (Claude loop), not a silent re-apply of the same patch.';

    logger.info('Compilation failure recorded for orchestrator', {
      repository: request.repository,
      remainingMorphRetries: request.maxRetries,
      previousAttempts,
      compilationErrors: compilationResult.errors,
    });

    return {
      success: false,
      filesChanged: [],
      compilationErrors: compilationResult.errors,
      validationErrors: [],
      duration: Date.now() - startTime,
      retryCount: previousAttempts,
      orchestratorHint: hint,
      error: compilationResult.errors[0] ?? 'Compilation failed after patch',
    };
  }

  private assessPatchSafety(request: PatchRequest): PatchSafetyLevel {
    let riskScore = 0;

    if (request.rootCause === 'API_CHANGE') riskScore += 0.3;
    if (request.rootCause === 'DEP_UPGRADE') riskScore += 0.2;
    if (request.rootCause === 'CONFIG_ERROR') riskScore += 0.1;

    const linesChanged = this.countLinesChanged(request.patch);
    if (linesChanged > 100) riskScore += 0.2;
    if (linesChanged > 500) riskScore += 0.3;

    const fileChanges = this.parsePatchFiles(request.patch);
    if (fileChanges.length > 5) riskScore += 0.2;
    if (
      fileChanges.some(
        f => f.includes('package.json') || f.includes('Cargo.toml')
      )
    )
      riskScore += 0.3;

    if (
      riskScore <= this.validationRules.safetyThresholds[PatchSafetyLevel.SAFE]
    ) {
      return PatchSafetyLevel.SAFE;
    } else if (
      riskScore <=
      this.validationRules.safetyThresholds[PatchSafetyLevel.MEDIUM]
    ) {
      return PatchSafetyLevel.MEDIUM;
    } else if (
      riskScore <= this.validationRules.safetyThresholds[PatchSafetyLevel.HIGH]
    ) {
      return PatchSafetyLevel.HIGH;
    }
    return PatchSafetyLevel.DANGEROUS;
  }

  private isValidPatchFormat(patch: string): boolean {
    const lines = patch.split('\n');
    return lines.some(
      line =>
        line.startsWith('diff --git') ||
        line.startsWith('---') ||
        line.startsWith('+++')
    );
  }

  private parsePatchFiles(patch: string): string[] {
    const files: string[] = [];
    for (const line of patch.split('\n')) {
      if (line.startsWith('diff --git')) {
        const match = line.match(/diff --git a\/(.+) b\/(.+)/);
        if (match?.[1]) {
          files.push(match[1]);
        }
      }
    }
    return [...new Set(files)];
  }

  private countLinesChanged(patch: string): number {
    let linesChanged = 0;
    for (const line of patch.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) linesChanged++;
      if (line.startsWith('-') && !line.startsWith('---')) linesChanged++;
    }
    return linesChanged;
  }

  private getFileExtension(filename: string): string {
    const lastDot = filename.lastIndexOf('.');
    return lastDot > 0 ? filename.substring(lastDot) : '';
  }

  private async cloneRepository(
    repository: string,
    sha: string,
    workspacePath: string
  ): Promise<void> {
    const git: SimpleGit = simpleGit();
    await git.clone(repository, workspacePath);
    await git.cwd(workspacePath);
    await git.checkout(sha);
  }

  private async applyPatchToWorkspace(
    patch: string,
    workspacePath: string
  ): Promise<void> {
    const { stderr } = await execa('git', ['apply'], {
      cwd: workspacePath,
      input: patch,
    });

    if (stderr) {
      throw new Error(`Failed to apply patch: ${stderr}`);
    }
  }

  private async detectPrimaryLanguage(workspacePath: string): Promise<string> {
    const { stdout } = await execa(
      'find',
      [
        workspacePath,
        '-name',
        '*.ts',
        '-o',
        '-name',
        '*.js',
        '-o',
        '-name',
        '*.rs',
        '-o',
        '-name',
        '*.py',
      ],
      {
        cwd: workspacePath,
      }
    );

    const files = stdout.split('\n').filter(Boolean);
    const extensions = files.map(f => this.getFileExtension(f));

    if (extensions.some(ext => ext === '.ts' || ext === '.tsx'))
      return 'typescript';
    if (extensions.some(ext => ext === '.rs')) return 'rust';
    if (extensions.some(ext => ext === '.js' || ext === '.jsx'))
      return 'javascript';
    if (extensions.some(ext => ext === '.py')) return 'python';

    return 'unknown';
  }

  private async cleanupWorkspace(workspacePath: string): Promise<void> {
    try {
      await execa('rm', ['-rf', workspacePath]);
    } catch (error) {
      logger.warn('Failed to cleanup workspace', { workspacePath, error });
    }
  }
}
