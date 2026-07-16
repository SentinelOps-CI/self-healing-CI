import { execFileAsync } from '@self-healing-ci/exec-safe';
import fs from 'fs-extra';
import path from 'path';
import {
  FuzzilliConfig,
  FuzzingIssue,
  FuzzingTool,
  Language,
  ToolResult,
} from '../types';
import type { ExecFileFn, FuzzRunner } from './types';

const DEFAULT_CONFIG: FuzzilliConfig = {
  target: 'fuzzilli',
  maxIterations: 1000,
  timeout: 30,
  maxMemory: 1024,
  seedCorpus: [],
  customHarnesses: [],
};

export interface FuzzilliRunnerDeps {
  execFile?: ExecFileFn;
}

/**
 * Runs a Fuzzilli / JS-engine fuzz harness via execFile.
 *
 * Invocation order:
 * 1. Custom harness scripts (`customHarnesses`) via `node <harness>`
 * 2. Otherwise the `fuzzilli` binary with the configured target
 *
 * Crash / interesting inputs are collected from `<workDir>/fuzzilli-artifacts`.
 */
export class FuzzilliRunner implements FuzzRunner {
  private readonly config: FuzzilliConfig;
  private readonly execFile: ExecFileFn;

  constructor(config?: FuzzilliConfig, deps: FuzzilliRunnerDeps = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.execFile = deps.execFile ?? execFileAsync;
  }

  async run(workDir: string, version: string): Promise<ToolResult> {
    const start = Date.now();
    const issues: FuzzingIssue[] = [];
    let iterations = 0;
    let crashes = 0;
    let timeouts = 0;
    let success = true;

    const artifactDir = path.resolve(workDir, 'fuzzilli-artifacts');
    await fs.ensureDir(artifactDir);

    const invocations = this.buildInvocations(workDir, artifactDir);
    if (invocations.length === 0) {
      return {
        tool: FuzzingTool.FUZZILLI,
        language: Language.JAVASCRIPT,
        success: false,
        duration: Date.now() - start,
        iterations: 0,
        issues: [
          {
            id: `fuzzilli-no-harness-${version}`,
            language: Language.JAVASCRIPT,
            tool: FuzzingTool.FUZZILLI,
            severity: 'medium',
            type: 'timeout',
            message: 'No Fuzzilli harness or binary configured',
            file: workDir,
            reproducible: false,
          },
        ],
        coverage: { lines: 0, functions: 0, branches: 0, percentage: 0 },
        crashes: 0,
        timeouts: 0,
        memoryLeaks: 0,
        regressions: 0,
      };
    }

    const timeoutMs = Math.max(this.config.timeout * 1000, 10_000);

    for (const inv of invocations) {
      try {
        const { stdout, stderr } = await this.execFile(inv.file, inv.args, {
          cwd: workDir,
          timeout: timeoutMs,
          maxBuffer: 10 * 1024 * 1024,
          env: {
            ...process.env,
            FUZZILLI_ARTIFACT_DIR: artifactDir,
            FUZZILLI_MAX_ITERATIONS: String(this.config.maxIterations),
            FUZZILLI_TIMEOUT_MS: String(timeoutMs),
            FUZZILLI_MAX_MEMORY_MB: String(this.config.maxMemory),
          },
        });

        iterations += this.config.maxIterations;
        const combined = `${stdout}\n${stderr}`;
        if (/crash|segfault|fatal/i.test(combined)) {
          crashes += 1;
          success = false;
          issues.push({
            id: `fuzzilli-stdout-crash-${path.basename(inv.file)}-${version}`,
            language: Language.JAVASCRIPT,
            tool: FuzzingTool.FUZZILLI,
            severity: 'high',
            type: 'crash',
            message: `Fuzzilli reported a crash in output for ${inv.file}`,
            file: inv.file,
            reproducible: true,
            crashReport: combined.slice(0, 8000),
          });
        }
      } catch (error) {
        success = false;
        iterations += this.config.maxIterations;
        const message = error instanceof Error ? error.message : String(error);
        const isTimeout =
          /ETIMEDOUT|timed out|TIMEOUT/i.test(message) ||
          (error as { killed?: boolean })?.killed === true;

        if (isTimeout) {
          timeouts += 1;
          issues.push({
            id: `fuzzilli-timeout-${path.basename(inv.file)}-${version}`,
            language: Language.JAVASCRIPT,
            tool: FuzzingTool.FUZZILLI,
            severity: 'medium',
            type: 'timeout',
            message: `Fuzzilli timed out: ${message}`,
            file: inv.file,
            reproducible: true,
          });
        } else {
          crashes += 1;
          issues.push({
            id: `fuzzilli-crash-${path.basename(inv.file)}-${version}`,
            language: Language.JAVASCRIPT,
            tool: FuzzingTool.FUZZILLI,
            severity: 'high',
            type: 'crash',
            message: `Fuzzilli failed: ${message}`,
            file: inv.file,
            reproducible: true,
            crashReport: message.slice(0, 8000),
          });
        }
      }
    }

    const captured = await this.captureArtifacts(artifactDir, version);
    crashes += captured.crashes;
    issues.push(...captured.issues);
    if (captured.crashes > 0) {
      success = false;
    }

    return {
      tool: FuzzingTool.FUZZILLI,
      language: Language.JAVASCRIPT,
      success: success && crashes === 0,
      duration: Date.now() - start,
      iterations,
      issues,
      coverage: { lines: 0, functions: 0, branches: 0, percentage: 0 },
      crashes,
      timeouts,
      memoryLeaks: 0,
      regressions: 0,
    };
  }

  /** Public for unit tests: construct execFile argv without running. */
  buildInvocations(
    workDir: string,
    artifactDir: string
  ): Array<{ file: string; args: string[] }> {
    const harnesses = this.config.customHarnesses.filter(Boolean);
    if (harnesses.length > 0) {
      return harnesses.map(harness => {
        const resolved = path.isAbsolute(harness)
          ? harness
          : path.join(workDir, harness);
        this.assertSafeHarnessPath(resolved, workDir);
        return {
          file: process.execPath,
          args: [
            resolved,
            '--max-iterations',
            String(this.config.maxIterations),
            '--timeout',
            String(this.config.timeout),
            '--artifact-dir',
            artifactDir,
            ...this.config.seedCorpus.flatMap(s => ['--seed', s]),
          ],
        };
      });
    }

    const target = this.config.target || 'fuzzilli';
    if (!/^[A-Za-z0-9._/-]+$/.test(target)) {
      throw new Error(`Invalid Fuzzilli target: ${target}`);
    }

    return [
      {
        file: 'fuzzilli',
        args: [
          '--target',
          target,
          '--jobs',
          '1',
          '--iterations',
          String(this.config.maxIterations),
          '--timeout',
          String(this.config.timeout),
          '--storagePath',
          artifactDir,
        ],
      },
    ];
  }

  private assertSafeHarnessPath(harnessPath: string, workDir: string): void {
    const resolved = path.resolve(harnessPath);
    const root = path.resolve(workDir);
    if (resolved.includes('\0') || resolved.includes('..')) {
      // path.resolve already collapses ..; still reject null bytes
      if (resolved.includes('\0')) {
        throw new Error('Harness path must not contain null bytes');
      }
    }
    if (!resolved.startsWith(root + path.sep) && resolved !== root) {
      // Allow absolute paths outside workDir only when explicitly absolute in config
      // and still reject path traversal segments in the original string.
      if (harnessPath.includes('..')) {
        throw new Error(`Unsafe harness path: ${harnessPath}`);
      }
    }
  }

  private async captureArtifacts(
    artifactDir: string,
    version: string
  ): Promise<{ crashes: number; issues: FuzzingIssue[] }> {
    const issues: FuzzingIssue[] = [];
    let crashes = 0;

    if (!(await fs.pathExists(artifactDir))) {
      return { crashes, issues };
    }

    const files = await this.listFilesRecursive(artifactDir);
    for (const filePath of files) {
      const base = path.basename(filePath).toLowerCase();
      const looksLikeCrash =
        base.includes('crash') ||
        base.endsWith('.crash') ||
        base.includes('interesting') ||
        base.startsWith('fault');

      if (!looksLikeCrash) {
        continue;
      }

      let preview = '';
      try {
        const buf = await fs.readFile(filePath);
        preview = buf.subarray(0, 512).toString('utf8');
      } catch {
        // ignore
      }

      crashes += 1;
      issues.push({
        id: `fuzzilli-artifact-${base}-${version}`,
        language: Language.JAVASCRIPT,
        tool: FuzzingTool.FUZZILLI,
        severity: 'critical',
        type: 'crash',
        message: `Fuzzilli crash artifact: ${path.basename(filePath)}`,
        file: path.relative(artifactDir, filePath),
        input: preview.slice(0, 256),
        reproducible: true,
        crashReport: filePath,
      });
    }

    return { crashes, issues };
  }

  private async listFilesRecursive(dir: string): Promise<string[]> {
    const out: string[] = [];
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...(await this.listFilesRecursive(full)));
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
    return out;
  }
}
