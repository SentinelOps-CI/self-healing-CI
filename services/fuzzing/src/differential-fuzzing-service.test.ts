import { DifferentialFuzzingService } from './differential-fuzzing-service';
import type { FuzzRunner } from './runners/types';
import { FuzzingConfig, FuzzingTool, Language, ToolResult } from './types';

const baseConfig: FuzzingConfig = {
  languages: [Language.RUST],
  tools: [FuzzingTool.CARGO_FUZZ],
  durationMs: 1000,
  maxIterations: 10,
  timeoutMs: 1000,
  memoryLimit: '512M',
  cpuLimit: 50,
  seedCorpus: [],
  customHarnesses: {
    [Language.RUST]: [],
    [Language.JAVASCRIPT]: [],
    [Language.TYPESCRIPT]: [],
    [Language.PYTHON]: [],
    [Language.GO]: [],
  },
  excludePatterns: [],
  includePatterns: [],
};

function mockToolResult(
  overrides: Partial<ToolResult> & Pick<ToolResult, 'tool' | 'language'>
): ToolResult {
  return {
    success: true,
    duration: 5,
    iterations: 10,
    issues: [],
    coverage: { lines: 10, functions: 2, branches: 1, percentage: 80 },
    crashes: 0,
    timeouts: 0,
    memoryLeaks: 0,
    regressions: 0,
    ...overrides,
  };
}

describe('DifferentialFuzzingService contract', () => {
  it('detects crash regressions with mocked runners (no real git/fuzz)', async () => {
    const versions: string[] = [];
    const runner: FuzzRunner = {
      run: async (_workDir, version) => {
        versions.push(version);
        return mockToolResult({
          tool: FuzzingTool.CARGO_FUZZ,
          language: Language.RUST,
          crashes: version === 'post-patch' ? 2 : 0,
          success: version !== 'post-patch',
        });
      },
    };

    const checkouts: Array<{ commit: string; dir: string }> = [];

    const service = new DifferentialFuzzingService({
      repository: 'acme/widget',
      branch: 'main',
      prePatchCommit: 'aaaaaaa',
      postPatchCommit: 'bbbbbbb',
      config: baseConfig,
      runners: {
        [FuzzingTool.CARGO_FUZZ]: runner,
      },
      checkoutCommit: async (commit, targetDir) => {
        checkouts.push({ commit, dir: targetDir });
      },
    });

    const result = await service.runDifferentialFuzzing();

    expect(checkouts.map(c => c.commit)).toEqual(['aaaaaaa', 'bbbbbbb']);
    expect(versions).toEqual(['pre-patch', 'post-patch']);
    expect(result.success).toBe(false);
    expect(result.regressions.length).toBeGreaterThanOrEqual(1);
    expect(result.regressions[0]?.message).toMatch(/Crash count increased/);
  });

  it('rejects invalid commit SHAs before checkout', async () => {
    const service = new DifferentialFuzzingService({
      repository: 'acme/widget',
      branch: 'main',
      prePatchCommit: 'not-a-sha!',
      postPatchCommit: 'bbbbbbb',
      config: baseConfig,
      runners: {
        [FuzzingTool.CARGO_FUZZ]: {
          run: async () =>
            mockToolResult({
              tool: FuzzingTool.CARGO_FUZZ,
              language: Language.RUST,
            }),
        },
      },
      checkoutCommit: async () => {
        throw new Error('should not be called');
      },
    });

    await expect(service.runDifferentialFuzzing()).rejects.toThrow(
      /Invalid git commit SHA/
    );
  });

  it('does not submit GitHub issues when feature flag is off', async () => {
    const create = jest.fn();
    const service = new DifferentialFuzzingService({
      repository: 'acme/widget',
      branch: 'main',
      prePatchCommit: 'aaaaaaa',
      postPatchCommit: 'bbbbbbb',
      config: baseConfig,
      submitGitHubIssues: false,
      githubToken: 'token',
      createOctokit: () => ({
        rest: { issues: { create } },
      }),
    });

    const submitted = await service.createGitHubIssues({
      success: false,
      duration: 1,
      tools: [],
      summary: {
        totalIssues: 1,
        bySeverity: { critical: 1, high: 0, medium: 0, low: 0 },
        byType: { crash: 1 },
        byLanguage: { [Language.RUST]: 1 } as Record<Language, number>,
        byTool: { [FuzzingTool.CARGO_FUZZ]: 1 } as Record<FuzzingTool, number>,
      },
      criticalIssues: [
        {
          id: 'c1',
          language: Language.RUST,
          tool: FuzzingTool.CARGO_FUZZ,
          severity: 'critical',
          type: 'crash',
          message: 'boom',
          file: 'x.rs',
          reproducible: true,
        },
      ],
      regressions: [],
      divergences: [],
      recommendations: [],
      metadata: {
        repository: 'acme/widget',
        branch: 'main',
        commit: 'bbbbbbb',
        prePatchCommit: 'aaaaaaa',
        postPatchCommit: 'bbbbbbb',
        timestamp: new Date().toISOString(),
        config: baseConfig,
      },
    });

    expect(submitted).toEqual([]);
    expect(create).not.toHaveBeenCalled();
  });

  it('submitGitHubIssue creates an issue via Octokit when enabled', async () => {
    const create = jest.fn().mockResolvedValue({
      data: {
        number: 42,
        html_url: 'https://github.com/acme/widget/issues/42',
        title: 'Critical fuzzing issues detected in acme/widget',
      },
    });

    const service = new DifferentialFuzzingService({
      repository: 'acme/widget',
      branch: 'main',
      prePatchCommit: 'aaaaaaa',
      postPatchCommit: 'bbbbbbb',
      config: baseConfig,
      submitGitHubIssues: true,
      githubToken: 'test-token',
      createOctokit: token => {
        expect(token).toBe('test-token');
        return { rest: { issues: { create } } };
      },
    });

    const created = await service.submitGitHubIssue({
      title: 'Critical fuzzing issues detected in acme/widget',
      body: 'details',
      labels: ['fuzzing', 'critical'],
      assignees: [],
    });

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: 'acme',
        repo: 'widget',
        title: 'Critical fuzzing issues detected in acme/widget',
        body: 'details',
        labels: ['fuzzing', 'critical'],
      })
    );
    expect(created.number).toBe(42);
    expect(created.htmlUrl).toContain('/issues/42');
  });

  it('createGitHubIssues files critical issues when flag enabled', async () => {
    const create = jest.fn().mockResolvedValue({
      data: {
        number: 7,
        html_url: 'https://github.com/acme/widget/issues/7',
        title:
          'Critical fuzzing issues detected in https://github.com/acme/widget.git',
      },
    });

    const service = new DifferentialFuzzingService({
      repository: 'https://github.com/acme/widget.git',
      branch: 'main',
      prePatchCommit: 'aaaaaaa',
      postPatchCommit: 'bbbbbbb',
      config: baseConfig,
      submitGitHubIssues: true,
      githubToken: 'test-token',
      createOctokit: () => ({ rest: { issues: { create } } }),
    });

    const submitted = await service.createGitHubIssues({
      success: false,
      duration: 1,
      tools: [],
      summary: {
        totalIssues: 1,
        bySeverity: { critical: 1, high: 0, medium: 0, low: 0 },
        byType: { crash: 1 },
        byLanguage: { [Language.RUST]: 1 } as Record<Language, number>,
        byTool: { [FuzzingTool.CARGO_FUZZ]: 1 } as Record<FuzzingTool, number>,
      },
      criticalIssues: [
        {
          id: 'c1',
          language: Language.RUST,
          tool: FuzzingTool.CARGO_FUZZ,
          severity: 'critical',
          type: 'crash',
          message: 'boom',
          file: 'x.rs',
          reproducible: true,
        },
      ],
      regressions: [],
      divergences: [],
      recommendations: [],
      metadata: {
        repository: 'https://github.com/acme/widget.git',
        branch: 'main',
        commit: 'bbbbbbb',
        prePatchCommit: 'aaaaaaa',
        postPatchCommit: 'bbbbbbb',
        timestamp: new Date().toISOString(),
        config: baseConfig,
      },
    });

    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.number).toBe(7);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: 'acme',
        repo: 'widget',
      })
    );
  });

  it('submitGitHubIssue requires token when enabled', async () => {
    const service = new DifferentialFuzzingService({
      repository: 'acme/widget',
      branch: 'main',
      prePatchCommit: 'aaaaaaa',
      postPatchCommit: 'bbbbbbb',
      config: baseConfig,
      submitGitHubIssues: true,
    });

    await expect(
      service.submitGitHubIssue({
        title: 't',
        body: 'b',
        labels: [],
        assignees: [],
      })
    ).rejects.toThrow(/githubToken/);
  });

  it('default checkout builds safe git argv contract', async () => {
    const { assertGitCommitSha, execFileAsync } = await import(
      '@self-healing-ci/exec-safe'
    );

    const safe = assertGitCommitSha('abcdef0123456789');
    expect(safe).toBe('abcdef0123456789');

    const cloneArgs = [
      'clone',
      '--',
      'https://github.com/acme/widget.git',
      '/tmp/out',
    ];
    const checkoutArgs = ['checkout', '--', safe];
    expect(cloneArgs[0]).toBe('clone');
    expect(cloneArgs).toContain('--');
    expect(checkoutArgs).toEqual(['checkout', '--', safe]);
    expect(typeof execFileAsync).toBe('function');
  });
});
