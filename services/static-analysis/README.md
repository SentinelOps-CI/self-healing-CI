# `@self-healing-ci/static-analysis`

Runs ESLint, Clippy, Ruff, and Semgrep via `execFile` argv arrays (`@self-healing-ci/exec-safe`),
normalizes findings, and applies a severity threshold for merge blocking.

```bash
pnpm --filter @self-healing-ci/exec-safe run build
pnpm --filter @self-healing-ci/static-analysis install
pnpm --filter @self-healing-ci/static-analysis run build
pnpm --filter @self-healing-ci/static-analysis test
```

External CLIs (`eslint`/`npx`, `cargo clippy`, `ruff`, `semgrep`) must be on `PATH` for live runs;
unit tests mock exec and do not require them.
