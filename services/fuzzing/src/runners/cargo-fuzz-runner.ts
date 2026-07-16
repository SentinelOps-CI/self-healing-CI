import { execFileAsync } from '@self-healing-ci/exec-safe';
import fs from 'fs-extra';
import path from 'path';
import {
  CargoFuzzConfig,
  FuzzingIssue,
  FuzzingTool,
  Language,
  ToolResult,
} from '../types';
import type { ExecFileFn, FuzzRunner } from './types';

const DEFAULT_CONFIG: CargoFuzzConfig = {
  targets: [],
  maxLen: 4096,
  timeout: 10,
  runs: 1000,
  corpusDir: 'fuzz/corpus',
  artifactDir: 'fuzz/artifacts',
  seedCorpus: [],
};

export interface CargoFuzzRunnerDeps {
  execFile?: ExecFileFn;
}

/**
 * Runs `cargo fuzz` targets via execFile (no shell).
 * Captures crash artifacts under the configured artifact directory.
 */
export class CargoFuzzRunner implements FuzzRunner {
  private readonly config: CargoFuzzConfig;
  private readonly execFile: ExecFileFn;

  constructor(config?: CargoFuzzConfig, deps: CargoFuzzRunnerDeps = {}) {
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

    const targets = await this.resolveTargets(workDir);
    if (targets.length === 0) {
      return this.emptyResult(start, false, [
        {
          id: `cargo-fuzz-no-targets-${version}`,
          language: Language.RUST,
          tool: FuzzingTool.CARGO_FUZZ,
          severity: 'medium',
          type: 'timeout',
          message:
            'No cargo-fuzz targets found (fuzz/ or config.targets empty)',
          file: 'fuzz/',
          reproducible: false,
        },
      ]);
    }

    const artifactRoot = path.resolve(workDir, this.config.artifactDir);
    await fs.ensureDir(artifactRoot);

    for (const target of targets) {
      const targetArtifactDir = path.join(artifactRoot, target);
      await fs.ensureDir(targetArtifactDir);

      const args = this.buildArgs(target, targetArtifactDir);
      const timeoutMs = Math.max(
        this.config.timeout *
          1000 *
          Math.max(1, Math.min(this.config.runs, 100)),
        30_000
      );

      try {
        const { stdout, stderr } = await this.execFile('cargo', args, {
          cwd: workDir,
          timeout: timeoutMs,
          maxBuffer: 10 * 1024 * 1024,
          env: {
            ...process.env,
            RUST_BACKTRACE: '1',
          },
        });

        iterations += this.config.runs;
        const combined = `${stdout}\n${stderr}`;
        if (/TIMEOUT|Alarm clock|timed out/i.test(combined)) {
          timeouts += 1;
        }
      } catch (error) {
        success = false;
        iterations += this.config.runs;
        const message = error instanceof Error ? error.message : String(error);
        const isTimeout =
          /ETIMEDOUT|timed out|TIMEOUT/i.test(message) ||
          (error as { killed?: boolean })?.killed === true;

        if (isTimeout) {
          timeouts += 1;
          issues.push({
            id: `cargo-fuzz-timeout-${target}-${version}`,
            language: Language.RUST,
            tool: FuzzingTool.CARGO_FUZZ,
            severity: 'medium',
            type: 'timeout',
            message: `cargo fuzz timed out for target ${target}: ${message}`,
            file: target,
            reproducible: true,
          });
        } else {
          // Non-zero exit often means a crash was found; still capture artifacts below.
          crashes += 1;
          issues.push({
            id: `cargo-fuzz-crash-${target}-${version}`,
            language: Language.RUST,
            tool: FuzzingTool.CARGO_FUZZ,
            severity: 'high',
            type: 'crash',
            message: `cargo fuzz failed for target ${target}: ${message}`,
            file: target,
            reproducible: true,
            crashReport: message.slice(0, 8000),
          });
        }
      }

      const captured = await this.captureArtifacts(
        target,
        targetArtifactDir,
        version
      );
      crashes += captured.crashes;
      issues.push(...captured.issues);
      if (captured.crashes > 0) {
        success = false;
      }
    }

    return {
      tool: FuzzingTool.CARGO_FUZZ,
      language: Language.RUST,
      success: success && crashes === 0,
      duration: Date.now() - start,
      iterations,
      issues,
      coverage: {
        lines: 0,
        functions: 0,
        branches: 0,
        percentage: 0,
      },
      crashes,
      timeouts,
      memoryLeaks: 0,
      regressions: 0,
    };
  }

  /** Build argv for `cargo fuzz run <target> -- ...` */
  buildArgs(target: string, artifactDir: string): string[] {
    if (!/^[A-Za-z0-9_-]+$/.test(target)) {
      throw new Error(`Invalid cargo-fuzz target name: ${target}`);
    }

    return [
      'fuzz',
      'run',
      target,
      '--',
      `-max_len=${this.config.maxLen}`,
      `-timeout=${this.config.timeout}`,
      `-runs=${this.config.runs}`,
      `-artifact_prefix=${artifactDir}${path.sep}`,
    ];
  }

  private async resolveTargets(workDir: string): Promise<string[]> {
    if (this.config.targets.length > 0) {
      return this.config.targets.filter(t => /^[A-Za-z0-9_-]+$/.test(t));
    }

    const fuzzTargetsDir = path.join(workDir, 'fuzz', 'fuzz_targets');
    if (!(await fs.pathExists(fuzzTargetsDir))) {
      return [];
    }

    const entries = await fs.readdir(fuzzTargetsDir);
    return entries
      .filter(name => name.endsWith('.rs'))
      .map(name => name.replace(/\.rs$/, ''))
      .filter(name => /^[A-Za-z0-9_-]+$/.test(name));
  }

  private async captureArtifacts(
    target: string,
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
      const base = path.basename(filePath);
      // libFuzzer artifact names: crash-*, leak-*, timeout-*, oom-*
      if (!/^(crash|leak|timeout|oom)-/i.test(base)) {
        continue;
      }

      const kind = base.split('-')[0]!.toLowerCase();
      let inputHex = '';
      try {
        const buf = await fs.readFile(filePath);
        inputHex = buf.subarray(0, 256).toString('hex');
      } catch {
        // ignore unreadable artifact
      }

      if (kind === 'timeout') {
        issues.push({
          id: `cargo-fuzz-artifact-timeout-${target}-${base}-${version}`,
          language: Language.RUST,
          tool: FuzzingTool.CARGO_FUZZ,
          severity: 'medium',
          type: 'timeout',
          message: `Timeout artifact for target ${target}: ${base}`,
          file: path.relative(artifactDir, filePath),
          input: inputHex,
          reproducible: true,
          crashReport: filePath,
        });
        continue;
      }

      if (kind === 'leak') {
        issues.push({
          id: `cargo-fuzz-artifact-leak-${target}-${base}-${version}`,
          language: Language.RUST,
          tool: FuzzingTool.CARGO_FUZZ,
          severity: 'high',
          type: 'memory_leak',
          message: `Leak artifact for target ${target}: ${base}`,
          file: path.relative(artifactDir, filePath),
          input: inputHex,
          reproducible: true,
          crashReport: filePath,
        });
        continue;
      }

      crashes += 1;
      issues.push({
        id: `cargo-fuzz-artifact-crash-${target}-${base}-${version}`,
        language: Language.RUST,
        tool: FuzzingTool.CARGO_FUZZ,
        severity: 'critical',
        type: 'crash',
        message: `Crash artifact for target ${target}: ${base}`,
        file: path.relative(artifactDir, filePath),
        input: inputHex,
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

  private emptyResult(
    start: number,
    success: boolean,
    issues: FuzzingIssue[]
  ): ToolResult {
    return {
      tool: FuzzingTool.CARGO_FUZZ,
      language: Language.RUST,
      success,
      duration: Date.now() - start,
      iterations: 0,
      issues,
      coverage: { lines: 0, functions: 0, branches: 0, percentage: 0 },
      crashes: 0,
      timeouts: 0,
      memoryLeaks: 0,
      regressions: 0,
    };
  }
}
