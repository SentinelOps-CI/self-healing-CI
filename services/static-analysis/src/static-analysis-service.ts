import chalk from 'chalk';
import { glob } from 'glob';
import ora from 'ora';
import {
  ClippyAnalyzer,
  ESLintAnalyzer,
  RuffAnalyzer,
  SemgrepAnalyzer,
  type Analyzer,
  type AnalyzerContext,
  type ExecFileFn,
} from './analyzers/index.js';
import {
  AnalysisIssue,
  AnalysisResult,
  Severity,
  StaticAnalysisOptions,
  ToolResult,
  ToolType,
} from './types.js';

export class StaticAnalysisService {
  private readonly options: StaticAnalysisOptions;
  private readonly workingDirectory: string;
  private readonly analyzers = new Map<ToolType, Analyzer>();
  private readonly execFile?: ExecFileFn;

  constructor(
    options: StaticAnalysisOptions,
    deps: { execFile?: ExecFileFn } = {}
  ) {
    this.options = options;
    this.workingDirectory = options.workingDirectory ?? process.cwd();
    this.execFile = deps.execFile;
    this.initializeAnalyzers();
  }

  private initializeAnalyzers(): void {
    const { config, eslintConfig, clippyConfig, ruffConfig, semgrepConfig } =
      this.options;

    if (config.enabledTools.includes(ToolType.ESLINT)) {
      this.analyzers.set(
        ToolType.ESLINT,
        new ESLintAnalyzer(eslintConfig ?? {}, this.execFile)
      );
    }

    if (config.enabledTools.includes(ToolType.RUST_CLIPPY)) {
      this.analyzers.set(
        ToolType.RUST_CLIPPY,
        new ClippyAnalyzer(
          clippyConfig ?? { deny: [], warn: [], allow: [], forbid: [] },
          this.execFile
        )
      );
    }

    if (config.enabledTools.includes(ToolType.RUFF)) {
      this.analyzers.set(
        ToolType.RUFF,
        new RuffAnalyzer(
          ruffConfig ?? {
            select: [],
            ignore: [],
            lineLength: 88,
            targetVersion: 'py311',
          },
          this.execFile
        )
      );
    }

    if (config.enabledTools.includes(ToolType.SEMGREP)) {
      this.analyzers.set(
        ToolType.SEMGREP,
        new SemgrepAnalyzer(
          semgrepConfig ?? {
            rules: ['auto'],
            severity: [],
            categories: [],
            excludePatterns: [],
          },
          this.execFile
        )
      );
    }
  }

  /**
   * Runs static analysis on the codebase and applies severity policy.
   */
  async analyze(): Promise<AnalysisResult> {
    const startTime = Date.now();
    const spinner = ora('Running static analysis...').start();

    try {
      const files = await this.getFilesToAnalyze();
      spinner.text = `Analyzing ${files.length} files with ${this.options.config.enabledTools.length} tools...`;

      const toolResults = await Promise.allSettled(
        this.options.config.enabledTools.map(tool =>
          this.runAnalyzer(tool, files)
        )
      );

      const results: ToolResult[] = [];
      const allIssues: AnalysisIssue[] = [];

      for (let i = 0; i < toolResults.length; i++) {
        const result = toolResults[i];
        const tool = this.options.config.enabledTools[i]!;

        if (result?.status === 'fulfilled') {
          results.push(result.value);
          allIssues.push(...result.value.issues);
        } else {
          const reason =
            result?.status === 'rejected' ? String(result.reason) : 'unknown';
          console.error(`Failed to run ${tool}:`, reason);
          results.push({
            tool,
            success: false,
            duration: 0,
            issues: [],
            summary: {
              total: 0,
              bySeverity: emptySeverityRecord(),
              byCategory: {},
            },
          });
        }
      }

      const cappedIssues = allIssues.slice(0, this.options.config.maxIssues);
      const summary = this.generateSummary(results, cappedIssues);
      const blockingIssues = this.getBlockingIssues(cappedIssues);
      const recommendations = this.generateRecommendations(
        cappedIssues,
        summary
      );

      const duration = Date.now() - startTime;
      const success = blockingIssues.length === 0;

      spinner.succeed(`Static analysis completed in ${duration}ms`);

      return {
        success,
        duration,
        tools: results,
        summary,
        blockingIssues,
        recommendations,
        metadata: {
          repository: this.options.repository,
          branch: this.options.branch,
          commit: this.options.commit,
          timestamp: new Date().toISOString(),
          config: this.options.config,
        },
      };
    } catch (error) {
      spinner.fail('Static analysis failed');
      throw error;
    }
  }

  private async getFilesToAnalyze(): Promise<string[]> {
    const { includePatterns, excludePatterns } = this.options.config;
    const patterns =
      includePatterns.length > 0 ? includePatterns : (['**/*'] as string[]);
    const files: string[] = [];

    for (const pattern of patterns) {
      const matches = await glob(pattern, {
        cwd: this.workingDirectory,
        ignore: excludePatterns,
        nodir: true,
        absolute: true,
        windowsPathsNoEscape: true,
      });
      files.push(...matches);
    }

    return [...new Set(files)];
  }

  private async runAnalyzer(
    tool: ToolType,
    files: string[]
  ): Promise<ToolResult> {
    const analyzer = this.analyzers.get(tool);
    if (!analyzer) {
      throw new Error(`Analyzer not found for tool: ${tool}`);
    }

    const context: AnalyzerContext = {
      workingDirectory: this.workingDirectory,
      files,
      timeoutMs: this.options.config.timeoutMs,
    };

    const startTime = Date.now();
    const issues = await analyzer.analyze(context);
    const duration = Date.now() - startTime;

    return {
      tool,
      success: true,
      duration,
      issues,
      summary: this.generateToolSummary(issues),
    };
  }

  private generateToolSummary(issues: AnalysisIssue[]): ToolResult['summary'] {
    const bySeverity = emptySeverityRecord();
    const byCategory: Record<string, number> = {};

    for (const issue of issues) {
      bySeverity[issue.severity]++;
      byCategory[issue.category] = (byCategory[issue.category] || 0) + 1;
    }

    return {
      total: issues.length,
      bySeverity,
      byCategory,
    };
  }

  private generateSummary(
    _results: ToolResult[],
    allIssues: AnalysisIssue[]
  ): AnalysisResult['summary'] {
    const bySeverity = emptySeverityRecord();
    const byTool = {} as Record<ToolType, number>;
    const byCategory: Record<string, number> = {};

    for (const issue of allIssues) {
      bySeverity[issue.severity]++;
      byTool[issue.tool] = (byTool[issue.tool] || 0) + 1;
      byCategory[issue.category] = (byCategory[issue.category] || 0) + 1;
    }

    return {
      totalIssues: allIssues.length,
      bySeverity,
      byTool,
      byCategory,
    };
  }

  /**
   * Issues at or above the configured severity threshold block merge.
   * Order: critical > high > medium > low.
   */
  private getBlockingIssues(issues: AnalysisIssue[]): AnalysisIssue[] {
    const severityOrder = [
      Severity.CRITICAL,
      Severity.HIGH,
      Severity.MEDIUM,
      Severity.LOW,
    ];
    const thresholdIndex = severityOrder.indexOf(
      this.options.config.severityThreshold
    );

    return issues.filter(issue => {
      const issueIndex = severityOrder.indexOf(issue.severity);
      return issueIndex !== -1 && issueIndex <= thresholdIndex;
    });
  }

  private generateRecommendations(
    issues: AnalysisIssue[],
    summary: AnalysisResult['summary']
  ): string[] {
    const recommendations: string[] = [];

    if (summary.bySeverity[Severity.CRITICAL] > 0) {
      recommendations.push(
        'Critical issues found — immediate attention required'
      );
    }

    if (summary.bySeverity[Severity.HIGH] > 0) {
      recommendations.push(
        'High severity issues found — should be addressed soon'
      );
    }

    const topCategories = Object.entries(summary.byCategory)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 3);

    if (topCategories.length > 0) {
      recommendations.push(
        `Top issue categories: ${topCategories
          .map(([cat, count]) => `${cat} (${count})`)
          .join(', ')}`
      );
    }

    const problematicTools = Object.entries(summary.byTool).filter(
      ([, count]) => count > 0
    );

    if (problematicTools.length > 0) {
      recommendations.push(
        `Tools with issues: ${problematicTools
          .map(([tool, count]) => `${tool} (${count})`)
          .join(', ')}`
      );
    }

    if (summary.totalIssues >= this.options.config.maxIssues) {
      recommendations.push(
        `Total issues (${summary.totalIssues}) reached the configured maxIssues cap (${this.options.config.maxIssues})`
      );
    }

    const securityIssues = issues.filter(
      issue =>
        issue.category.toLowerCase().includes('security') ||
        issue.rule.toLowerCase().includes('security')
    );

    if (securityIssues.length > 0) {
      recommendations.push(
        `${securityIssues.length} security-related issues found`
      );
    }

    return recommendations;
  }

  formatResults(result: AnalysisResult): string {
    const output: string[] = [];

    output.push(chalk.bold.blue('\nStatic Analysis Results'));
    output.push(chalk.gray(`Repository: ${result.metadata.repository}`));
    output.push(chalk.gray(`Branch: ${result.metadata.branch}`));
    output.push(chalk.gray(`Commit: ${result.metadata.commit}`));
    output.push(chalk.gray(`Duration: ${result.duration}ms`));
    output.push('');

    output.push(chalk.bold('Summary:'));
    output.push(`  Total Issues: ${result.summary.totalIssues}`);
    output.push(
      `  Critical: ${chalk.red(result.summary.bySeverity[Severity.CRITICAL])}`
    );
    output.push(
      `  High: ${chalk.yellow(result.summary.bySeverity[Severity.HIGH])}`
    );
    output.push(
      `  Medium: ${chalk.blue(result.summary.bySeverity[Severity.MEDIUM])}`
    );
    output.push(
      `  Low: ${chalk.gray(result.summary.bySeverity[Severity.LOW])}`
    );
    output.push('');

    output.push(chalk.bold('Tool Results:'));
    for (const toolResult of result.tools) {
      const status = toolResult.success ? chalk.green('ok') : chalk.red('fail');
      output.push(
        `  [${status}] ${toolResult.tool}: ${toolResult.summary.total} issues (${toolResult.duration}ms)`
      );
    }
    output.push('');

    if (result.blockingIssues.length > 0) {
      output.push(chalk.bold.red('Blocking Issues:'));
      for (const issue of result.blockingIssues.slice(0, 10)) {
        const severityColor = this.getSeverityColor(issue.severity);
        output.push(
          `  ${severityColor(issue.severity.toUpperCase())} ${issue.file}:${issue.line}:${issue.column}`
        );
        output.push(`    ${issue.message}`);
        if (issue.suggestedFix) {
          output.push(`    Suggested fix: ${issue.suggestedFix}`);
        }
        output.push('');
      }

      if (result.blockingIssues.length > 10) {
        output.push(
          chalk.gray(`    ... and ${result.blockingIssues.length - 10} more`)
        );
      }
    }

    if (result.recommendations.length > 0) {
      output.push(chalk.bold.yellow('Recommendations:'));
      for (const recommendation of result.recommendations) {
        output.push(`  - ${recommendation}`);
      }
      output.push('');
    }

    const status = result.success
      ? chalk.green('Analysis passed')
      : chalk.red('Analysis failed');
    output.push(status);

    return output.join('\n');
  }

  private getSeverityColor(severity: Severity): (text: string) => string {
    switch (severity) {
      case Severity.CRITICAL:
        return chalk.red;
      case Severity.HIGH:
        return chalk.yellow;
      case Severity.MEDIUM:
        return chalk.blue;
      case Severity.LOW:
        return chalk.gray;
      default:
        return chalk.white;
    }
  }

  shouldBlockMerge(result: AnalysisResult): boolean {
    return result.blockingIssues.length > 0;
  }

  getBlockingReason(result: AnalysisResult): string {
    if (!this.shouldBlockMerge(result)) {
      return '';
    }

    const criticalCount = result.summary.bySeverity[Severity.CRITICAL];
    const highCount = result.summary.bySeverity[Severity.HIGH];
    const mediumCount = result.summary.bySeverity[Severity.MEDIUM];

    const reasons: string[] = [];

    if (criticalCount > 0) {
      reasons.push(`${criticalCount} critical issues`);
    }
    if (highCount > 0) {
      reasons.push(`${highCount} high severity issues`);
    }
    if (mediumCount > 0) {
      reasons.push(`${mediumCount} medium severity issues`);
    }

    return `Static analysis failed: ${reasons.join(', ')}`;
  }
}

function emptySeverityRecord(): Record<Severity, number> {
  return {
    [Severity.LOW]: 0,
    [Severity.MEDIUM]: 0,
    [Severity.HIGH]: 0,
    [Severity.CRITICAL]: 0,
  };
}
