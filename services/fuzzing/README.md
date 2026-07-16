# `@self-healing-ci/fuzzing`

Differential fuzzing for pre/post-patch comparison using cargo-fuzz and Fuzzilli-style JS harnesses.

## Build and test

```bash
pnpm --filter @self-healing-ci/fuzzing run build
pnpm --filter @self-healing-ci/fuzzing test
```

## Usage

```ts
import {
  DifferentialFuzzingService,
  FuzzingTool,
  Language,
} from '@self-healing-ci/fuzzing';

const service = new DifferentialFuzzingService({
  repository: 'https://github.com/org/repo.git',
  branch: 'main',
  prePatchCommit: 'abc1234',
  postPatchCommit: 'def5678',
  config: {
    languages: [Language.RUST, Language.JAVASCRIPT],
    tools: [FuzzingTool.CARGO_FUZZ, FuzzingTool.FUZZILLI],
    durationMs: 60_000,
    maxIterations: 1000,
    timeoutMs: 10_000,
    memoryLimit: '1G',
    cpuLimit: 100,
    seedCorpus: [],
    customHarnesses: {} as Record<Language, string[]>,
    excludePatterns: [],
    includePatterns: [],
  },
  cargoFuzzConfig: {
    targets: ['parse'],
    maxLen: 4096,
    timeout: 10,
    runs: 500,
    corpusDir: 'fuzz/corpus',
    artifactDir: 'fuzz/artifacts',
    seedCorpus: [],
  },
  // Feature-flagged GitHub issue filing (off by default)
  submitGitHubIssues: false,
  githubToken: process.env.GITHUB_TOKEN,
});

const result = await service.runDifferentialFuzzing();
```

Runners use `@self-healing-ci/exec-safe` (`execFile` argv arrays only). Git checkout validates commit SHAs and clones via `git clone --`.
