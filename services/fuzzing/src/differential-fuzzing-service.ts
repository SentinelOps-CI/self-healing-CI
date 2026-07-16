import { assertGitCommitSha, execFileAsync } from '@self-healing-ci/exec-safe';
import { Octokit } from '@octokit/rest';
import chalk from 'chalk';
import fs from 'fs-extra';
import ora from 'ora';
import path from 'path';
import { CargoFuzzRunner } from './runners/cargo-fuzz-runner';
import { FuzzilliRunner } from './runners/fuzzilli-runner';
import type { FuzzRunner } from './runners/types';
import {
  DifferentialFuzzingOptions,
  FuzzingIssue,
  FuzzingResult,
  FuzzingTool,
  GitHubIssue,
  GitHubIssueSubmitResult,
  Language,
  ToolResult,
} from './types';
import { parseGitHubRepository } from './utils/parse-github-repository';

export class DifferentialFuzzingService {
  private options: DifferentialFuzzingOptions;
  private runners: Map<FuzzingTool, FuzzRunner> = new Map();

  constructor(options: DifferentialFuzzingOptions) {
    this.options = options;
    this.initializeRunners();
  }

  /**
   * Initializes all enabled fuzzing runners
   */
  private initializeRunners(): void {
    const { config, cargoFuzzConfig, fuzzilliConfig, runners } = this.options;

    if (config.tools.includes(FuzzingTool.CARGO_FUZZ)) {
      const injected = runners?.[FuzzingTool.CARGO_FUZZ];
      this.runners.set(
        FuzzingTool.CARGO_FUZZ,
        injected ?? new CargoFuzzRunner(cargoFuzzConfig)
      );
    }

    if (config.tools.includes(FuzzingTool.FUZZILLI)) {
      const injected = runners?.[FuzzingTool.FUZZILLI];
      this.runners.set(
        FuzzingTool.FUZZILLI,
        injected ?? new FuzzilliRunner(fuzzilliConfig)
      );
    }
  }

  /**
   * Runs differential fuzzing to compare pre- and post-patch behavior
   */
  async runDifferentialFuzzing(): Promise<FuzzingResult> {
    const startTime = Date.now();
    const spinner = ora('Running differential fuzzing...').start();
    let tempDir: string | undefined;

    try {
      tempDir = await fs.mkdtemp(path.join(process.cwd(), 'fuzz-'));
      const prePatchDir = path.join(tempDir, 'pre-patch');
      const postPatchDir = path.join(tempDir, 'post-patch');

      spinner.text = 'Setting up pre-patch environment...';
      await this.checkoutCommit(this.options.prePatchCommit, prePatchDir);

      spinner.text = 'Setting up post-patch environment...';
      await this.checkoutCommit(this.options.postPatchCommit, postPatchDir);

      spinner.text = 'Running fuzzing on pre-patch version...';
      const prePatchResults = await this.runFuzzing(prePatchDir, 'pre-patch');

      spinner.text = 'Running fuzzing on post-patch version...';
      const postPatchResults = await this.runFuzzing(
        postPatchDir,
        'post-patch'
      );

      spinner.text = 'Analyzing differential results...';
      const differentialResults = this.analyzeDifferentialResults(
        prePatchResults,
        postPatchResults
      );

      const summary = this.generateSummary(differentialResults);
      const criticalIssues = this.getCriticalIssues(differentialResults);
      const regressions = this.getRegressions(differentialResults);
      const divergences = this.getDivergences(differentialResults);
      const recommendations = this.generateRecommendations(
        differentialResults,
        summary
      );

      const duration = Date.now() - startTime;
      const success = criticalIssues.length === 0 && regressions.length === 0;

      spinner.succeed(`Differential fuzzing completed in ${duration}ms`);

      return {
        success,
        duration,
        tools: differentialResults,
        summary,
        criticalIssues,
        regressions,
        divergences,
        recommendations,
        metadata: {
          repository: this.options.repository,
          branch: this.options.branch,
          commit: this.options.postPatchCommit,
          prePatchCommit: this.options.prePatchCommit,
          postPatchCommit: this.options.postPatchCommit,
          timestamp: new Date().toISOString(),
          config: this.options.config,
        },
      };
    } catch (error) {
      spinner.fail('Differential fuzzing failed');
      throw error;
    } finally {
      if (tempDir) {
        await fs.remove(tempDir).catch(() => undefined);
      }
    }
  }

  /**
   * Checks out a specific commit to a directory via execFile (no shell).
   */
  private async checkoutCommit(
    commit: string,
    targetDir: string
  ): Promise<void> {
    if (this.options.checkoutCommit) {
      const safeCommit = assertGitCommitSha(commit);
      await this.options.checkoutCommit(safeCommit, targetDir);
      return;
    }

    const safeCommit = assertGitCommitSha(commit);
    const repo = this.options.repository;
    if (!repo || typeof repo !== 'string') {
      throw new Error('Repository URL is required');
    }

    try {
      await execFileAsync('git', ['clone', '--', repo, targetDir], {
        cwd: process.cwd(),
        timeout: 120_000,
        maxBuffer: 10 * 1024 * 1024,
      });

      await execFileAsync('git', ['checkout', '--', safeCommit], {
        cwd: targetDir,
        timeout: 60_000,
      });
    } catch (error) {
      throw new Error(`Failed to checkout commit ${safeCommit}: ${error}`);
    }
  }

  /**
   * Runs fuzzing on a specific version
   */
  private async runFuzzing(
    workDir: string,
    version: string
  ): Promise<ToolResult[]> {
    const results: ToolResult[] = [];

    const toolPromises = this.options.config.tools.map(async tool => {
      const runner = this.runners.get(tool);
      if (!runner) {
        throw new Error(`Runner not found for tool: ${tool}`);
      }

      const startTime = Date.now();
      const result = await runner.run(workDir, version);
      const duration = Date.now() - startTime;

      return {
        ...result,
        duration,
      };
    });

    const toolResults = await Promise.allSettled(toolPromises);

    for (let i = 0; i < toolResults.length; i++) {
      const result = toolResults[i];
      const tool = this.options.config.tools[i];

      if (result?.status === 'fulfilled') {
        results.push(result.value);
      } else {
        console.error(`Failed to run ${tool}:`, result?.reason);
        results.push({
          tool: tool ?? FuzzingTool.CARGO_FUZZ,
          language: Language.RUST,
          success: false,
          duration: 0,
          iterations: 0,
          issues: [],
          coverage: {
            lines: 0,
            functions: 0,
            branches: 0,
            percentage: 0,
          },
          crashes: 0,
          timeouts: 0,
          memoryLeaks: 0,
          regressions: 0,
        });
      }
    }

    return results;
  }

  /**
   * Analyzes differential results to detect regressions and divergences
   */
  private analyzeDifferentialResults(
    preResults: ToolResult[],
    postResults: ToolResult[]
  ): ToolResult[] {
    const differentialResults: ToolResult[] = [];

    for (const postResult of postResults) {
      const preResult = preResults.find(r => r.tool === postResult.tool);

      if (!preResult) {
        differentialResults.push(postResult);
        continue;
      }

      const issues: FuzzingIssue[] = [];

      if (postResult.crashes > preResult.crashes) {
        issues.push({
          id: `regression-crash-${postResult.tool}`,
          language: postResult.language,
          tool: postResult.tool,
          severity: 'high',
          type: 'regression',
          message: `Crash count increased from ${preResult.crashes} to ${postResult.crashes}`,
          file: 'unknown',
          reproducible: true,
        });
      }

      if (postResult.timeouts > preResult.timeouts) {
        issues.push({
          id: `regression-timeout-${postResult.tool}`,
          language: postResult.language,
          tool: postResult.tool,
          severity: 'medium',
          type: 'regression',
          message: `Timeout count increased from ${preResult.timeouts} to ${postResult.timeouts}`,
          file: 'unknown',
          reproducible: true,
        });
      }

      if (postResult.memoryLeaks > preResult.memoryLeaks) {
        issues.push({
          id: `regression-memory-${postResult.tool}`,
          language: postResult.language,
          tool: postResult.tool,
          severity: 'high',
          type: 'memory_leak',
          message: `Memory leak count increased from ${preResult.memoryLeaks} to ${postResult.memoryLeaks}`,
          file: 'unknown',
          reproducible: true,
        });
      }

      if (postResult.coverage.percentage < preResult.coverage.percentage) {
        issues.push({
          id: `regression-coverage-${postResult.tool}`,
          language: postResult.language,
          tool: postResult.tool,
          severity: 'medium',
          type: 'regression',
          message: `Coverage decreased from ${preResult.coverage.percentage}% to ${postResult.coverage.percentage}%`,
          file: 'unknown',
          reproducible: true,
        });
      }

      differentialResults.push({
        ...postResult,
        issues: [...postResult.issues, ...issues],
        regressions: issues.filter(i => i.type === 'regression').length,
      });
    }

    return differentialResults;
  }

  private generateSummary(results: ToolResult[]): FuzzingResult['summary'] {
    const bySeverity: Record<string, number> = {
      low: 0,
      medium: 0,
      high: 0,
      critical: 0,
    };

    const byType: Record<string, number> = {
      crash: 0,
      timeout: 0,
      memory_leak: 0,
      regression: 0,
      divergence: 0,
    };

    const byLanguage: Record<Language, number> = {} as Record<Language, number>;
    const byTool: Record<FuzzingTool, number> = {} as Record<
      FuzzingTool,
      number
    >;

    let totalIssues = 0;

    for (const result of results) {
      for (const issue of result.issues) {
        totalIssues++;
        bySeverity[issue.severity] = (bySeverity[issue.severity] ?? 0) + 1;
        byType[issue.type] = (byType[issue.type] ?? 0) + 1;
        byLanguage[issue.language] = (byLanguage[issue.language] || 0) + 1;
        byTool[issue.tool] = (byTool[issue.tool] || 0) + 1;
      }
    }

    return {
      totalIssues,
      bySeverity,
      byType,
      byLanguage,
      byTool,
    };
  }

  private getCriticalIssues(results: ToolResult[]): FuzzingIssue[] {
    const criticalIssues: FuzzingIssue[] = [];
    for (const result of results) {
      for (const issue of result.issues) {
        if (issue.severity === 'critical') {
          criticalIssues.push(issue);
        }
      }
    }
    return criticalIssues;
  }

  private getRegressions(results: ToolResult[]): FuzzingIssue[] {
    const regressions: FuzzingIssue[] = [];
    for (const result of results) {
      for (const issue of result.issues) {
        if (issue.type === 'regression') {
          regressions.push(issue);
        }
      }
    }
    return regressions;
  }

  private getDivergences(results: ToolResult[]): FuzzingIssue[] {
    const divergences: FuzzingIssue[] = [];
    for (const result of results) {
      for (const issue of result.issues) {
        if (issue.type === 'divergence') {
          divergences.push(issue);
        }
      }
    }
    return divergences;
  }

  private generateRecommendations(
    results: ToolResult[],
    summary: FuzzingResult['summary']
  ): string[] {
    const recommendations: string[] = [];

    if ((summary.bySeverity['critical'] ?? 0) > 0) {
      recommendations.push(
        'Critical fuzzing issues found - immediate attention required'
      );
    }

    if ((summary.byType['regression'] ?? 0) > 0) {
      recommendations.push(
        'Regressions detected - patch may have introduced new issues'
      );
    }

    const lowCoverageTools = results.filter(r => r.coverage.percentage < 50);
    if (lowCoverageTools.length > 0) {
      recommendations.push(
        'Low fuzzing coverage detected - consider adding more test cases'
      );
    }

    const problematicTools = results.filter(r => r.issues.length > 0);
    if (problematicTools.length > 0) {
      recommendations.push(
        `Tools with issues: ${problematicTools.map(r => r.tool).join(', ')}`
      );
    }

    if ((summary.byType['memory_leak'] ?? 0) > 0) {
      recommendations.push(
        'Memory leaks detected - investigate resource management'
      );
    }

    return recommendations;
  }

  /**
   * Creates GitHub issues for detected problems (feature-flagged).
   */
  async createGitHubIssues(
    result: FuzzingResult
  ): Promise<GitHubIssueSubmitResult[]> {
    if (!this.options.submitGitHubIssues) {
      return [];
    }

    const assignees = this.options.githubAssignees ?? [];
    const issues: GitHubIssue[] = [];

    if (result.criticalIssues.length > 0) {
      issues.push({
        title: `Critical fuzzing issues detected in ${this.options.repository}`,
        body: this.formatCriticalIssuesBody(result.criticalIssues),
        labels: ['fuzzing', 'critical', 'security'],
        assignees,
      });
    }

    if (result.regressions.length > 0) {
      issues.push({
        title: `Fuzzing regressions detected in ${this.options.repository}`,
        body: this.formatRegressionsBody(result.regressions),
        labels: ['fuzzing', 'regression', 'bug'],
        assignees,
      });
    }

    if (result.divergences.length > 0) {
      issues.push({
        title: `Behavioral divergences detected in ${this.options.repository}`,
        body: this.formatDivergencesBody(result.divergences),
        labels: ['fuzzing', 'divergence', 'behavior'],
        assignees,
      });
    }

    const submitted: GitHubIssueSubmitResult[] = [];
    for (const issue of issues) {
      submitted.push(await this.submitGitHubIssue(issue));
    }
    return submitted;
  }

  private formatCriticalIssuesBody(issues: FuzzingIssue[]): string {
    let body = `## Critical Fuzzing Issues Detected\n\n`;
    body += `**Repository:** ${this.options.repository}\n`;
    body += `**Pre-patch commit:** ${this.options.prePatchCommit}\n`;
    body += `**Post-patch commit:** ${this.options.postPatchCommit}\n\n`;

    body += `### Issues:\n\n`;
    for (const issue of issues) {
      body += `#### ${issue.tool} - ${issue.language}\n`;
      body += `- **Type:** ${issue.type}\n`;
      body += `- **Severity:** ${issue.severity}\n`;
      body += `- **Message:** ${issue.message}\n`;
      if (issue.stackTrace) {
        body += `- **Stack Trace:** \`\`\`\n${issue.stackTrace}\n\`\`\`\n`;
      }
      body += `\n`;
    }

    return body;
  }

  private formatRegressionsBody(issues: FuzzingIssue[]): string {
    let body = `## Fuzzing Regressions Detected\n\n`;
    body += `**Repository:** ${this.options.repository}\n`;
    body += `**Pre-patch commit:** ${this.options.prePatchCommit}\n`;
    body += `**Post-patch commit:** ${this.options.postPatchCommit}\n\n`;

    body += `### Regressions:\n\n`;
    for (const issue of issues) {
      body += `#### ${issue.tool} - ${issue.language}\n`;
      body += `- **Type:** ${issue.type}\n`;
      body += `- **Severity:** ${issue.severity}\n`;
      body += `- **Message:** ${issue.message}\n`;
      if (issue.diff) {
        body += `- **Diff:** \`\`\`\n${issue.diff}\n\`\`\`\n`;
      }
      body += `\n`;
    }

    return body;
  }

  private formatDivergencesBody(issues: FuzzingIssue[]): string {
    let body = `## Behavioral Divergences Detected\n\n`;
    body += `**Repository:** ${this.options.repository}\n`;
    body += `**Pre-patch commit:** ${this.options.prePatchCommit}\n`;
    body += `**Post-patch commit:** ${this.options.postPatchCommit}\n\n`;

    body += `### Divergences:\n\n`;
    for (const issue of issues) {
      body += `#### ${issue.tool} - ${issue.language}\n`;
      body += `- **Type:** ${issue.type}\n`;
      body += `- **Severity:** ${issue.severity}\n`;
      body += `- **Message:** ${issue.message}\n`;
      if (issue.prePatchOutput && issue.postPatchOutput) {
        body += `- **Pre-patch output:** \`\`\`\n${issue.prePatchOutput}\n\`\`\`\n`;
        body += `- **Post-patch output:** \`\`\`\n${issue.postPatchOutput}\n\`\`\`\n`;
      }
      body += `\n`;
    }

    return body;
  }

  /**
   * Submits a GitHub issue via Octokit (token from options).
   * Gated by `submitGitHubIssues` in createGitHubIssues.
   */
  async submitGitHubIssue(
    issue: GitHubIssue
  ): Promise<GitHubIssueSubmitResult> {
    if (!this.options.submitGitHubIssues) {
      throw new Error(
        'GitHub issue submission is disabled (set submitGitHubIssues: true)'
      );
    }

    const token = this.options.githubToken;
    if (!token) {
      throw new Error(
        'githubToken is required when submitGitHubIssues is enabled'
      );
    }

    const { owner, repo } = parseGitHubRepository(this.options.repository);
    const octokit = this.options.createOctokit
      ? this.options.createOctokit(token)
      : new Octokit({ auth: token });

    const response = await octokit.rest.issues.create({
      owner,
      repo,
      title: issue.title,
      body: issue.body,
      labels: issue.labels,
      ...(issue.assignees.length > 0 ? { assignees: issue.assignees } : {}),
      ...(issue.milestone !== undefined ? { milestone: issue.milestone } : {}),
    });

    return {
      number: response.data.number,
      htmlUrl: response.data.html_url,
      title: response.data.title,
    };
  }

  /**
   * Formats fuzzing results for console output
   */
  formatResults(result: FuzzingResult): string {
    const output: string[] = [];

    output.push(chalk.bold.blue('\nDifferential Fuzzing Results'));
    output.push(chalk.gray(`Repository: ${result.metadata.repository}`));
    output.push(chalk.gray(`Pre-patch: ${result.metadata.prePatchCommit}`));
    output.push(chalk.gray(`Post-patch: ${result.metadata.postPatchCommit}`));
    output.push(chalk.gray(`Duration: ${result.duration}ms`));
    output.push('');

    output.push(chalk.bold('Summary:'));
    output.push(`  Total Issues: ${result.summary.totalIssues}`);
    output.push(
      `  Critical: ${chalk.red(result.summary.bySeverity['critical'] ?? 0)}`
    );
    output.push(
      `  High: ${chalk.yellow(result.summary.bySeverity['high'] ?? 0)}`
    );
    output.push(
      `  Medium: ${chalk.blue(result.summary.bySeverity['medium'] ?? 0)}`
    );
    output.push(`  Low: ${chalk.gray(result.summary.bySeverity['low'] ?? 0)}`);
    output.push('');

    output.push(chalk.bold('Tool Results:'));
    for (const toolResult of result.tools) {
      const status = toolResult.success
        ? chalk.green('pass')
        : chalk.red('fail');
      const issues = toolResult.issues.length;
      const duration = toolResult.duration;

      output.push(
        `  ${status} ${toolResult.tool}: ${issues} issues (${duration}ms)`
      );
    }
    output.push('');

    if (result.criticalIssues.length > 0) {
      output.push(chalk.bold.red('Critical Issues:'));
      for (const issue of result.criticalIssues.slice(0, 5)) {
        output.push(`  ${issue.tool} - ${issue.language}: ${issue.message}`);
      }
      output.push('');
    }

    if (result.regressions.length > 0) {
      output.push(chalk.bold.yellow('Regressions:'));
      for (const issue of result.regressions.slice(0, 5)) {
        output.push(`  ${issue.tool} - ${issue.language}: ${issue.message}`);
      }
      output.push('');
    }

    if (result.recommendations.length > 0) {
      output.push(chalk.bold.yellow('Recommendations:'));
      for (const recommendation of result.recommendations) {
        output.push(`  - ${recommendation}`);
      }
      output.push('');
    }

    const status = result.success
      ? chalk.green('Fuzzing passed')
      : chalk.red('Fuzzing failed');
    output.push(status);

    return output.join('\n');
  }
}
