# System architecture

This document describes how Self-Healing CI is structured in this repository, how data flows through it, and which parts are **implemented** versus **optional gates**.

## High-level view

```mermaid
flowchart LR
  subgraph github [GitHub]
    WR[Failed workflow run]
  end
  subgraph app [apps/github-app]
    WH[Webhooks / Probot]
    TC[Temporal client]
  end
  subgraph temporal [Temporal]
    W[SelfHealingWorkflow]
    A[Activities]
  end
  subgraph libs [Workspace packages]
    CL[services/claude]
    FS[services/freestyle]
    LN[services/lean]
    MO[services/morph]
    SA[services/static-analysis]
    FZ[services/fuzzing]
    AT[services/attestation]
  end
  subgraph data [Optional infrastructure]
    R[(Redis)]
  end

  WR --> WH
  WH --> TC
  TC --> W
  W --> A
  A --> CL
  A --> FS
  A --> LN
  A --> MO
  A --> SA
  A --> FZ
  A --> AT
  WH --> R
  A --> R
```

The GitHub App reacts to failed workflow runs (subject to feature flags and allowlists), starts a Temporal workflow, and the worker runs activities that call GitHub APIs, Claude (`@self-healing-ci/claude`), optional Morph patching, test execution, optional peripheral gates, proof validation, merge, and CloudEvents.

## Components

### GitHub App (`apps/github-app`)

- Receives GitHub webhooks (workflow runs and related events).
- Validates payloads and signatures using app secrets (Probot raw-body HMAC).
- Applies **self-healing** gating: global enable flag, workflow name allowlist (`SELF_HEALING_WORKFLOW_ALLOWLIST`), Redis deduplication, and daily budgets (**fail-closed** when Redis is unavailable unless `SELF_HEALING_ALLOW_DEGRADED=true`).
- Starts `SelfHealingWorkflow` via `@temporalio/client`.

### Temporal worker (`apps/temporal-worker`)

- Hosts **workflows** (`SelfHealingWorkflow`) and **activities**: collect failure context, diagnose with Claude, apply patches (GitHub branch/PR or Morph via `MorphClient` when `PATCH_BACKEND=morph`), run tests against the **healing tip SHA**, optional static analysis / fuzz / attestation gates, validate proofs (tri-state), merge, update status, emit CloudEvents.
- Persists auxiliary state in **Redis** when `REDIS_URL` is set (deduplication, patch locks, budgets).
- Exposes a **metrics HTTP server** (`METRICS_PORT`): `/health`, `/ready`, `/metrics`, alert routes, and `GET /slo/:repository` (computed from Prometheus counters/gauges). Mutating and metrics routes require `Authorization: Bearer ${METRICS_AUTH_TOKEN}`; default bind is `127.0.0.1`.
- Activities are wrapped with OpenTelemetry `withTracing` (Jaeger when `JAEGER_ENDPOINT` is reachable).

### Workspace services (libraries)

| Package                            | Role                                                  | Workflow wiring                                     |
| ---------------------------------- | ----------------------------------------------------- | --------------------------------------------------- |
| `@self-healing-ci/claude`          | Claude client, failure report building, diagnosis     | Always (unless dry-run)                             |
| `@self-healing-ci/morph`           | Unified `MorphClient` (validate + apply)              | When `PATCH_BACKEND=morph`                          |
| `@self-healing-ci/freestyle`       | Docker / HTTP test runs                               | When test mode is `docker` / `http` / `auto`        |
| `@self-healing-ci/lean`            | Lean proof check (`lake`/`lean`, no-sorry by default) | When Lean mode configured; empty proofs → `skipped` |
| `@self-healing-ci/static-analysis` | ESLint / Clippy / Ruff / Semgrep                      | Optional: `SELF_HEALING_STATIC_ANALYSIS=true`       |
| `@self-healing-ci/fuzzing`         | Differential cargo-fuzz / Fuzzilli                    | Optional: `SELF_HEALING_FUZZ=true`                  |
| `@self-healing-ci/attestation`     | SLSA + cosign (`execFile`), store `local\|oci\|opa`   | Optional: `SELF_HEALING_ATTESTATION=true`           |

These packages are **not** separate network microservices in the default layout: they are imported by the worker (and/or invoked via HTTP where documented).

## Data flows

### 1. Failure to diagnosis

```mermaid
sequenceDiagram
  participant GH as GitHub API
  participant GA as GitHub App
  participant TW as Temporal worker
  participant CL as Claude service

  GA->>TW: Start workflow (installation, repo, run id, …)
  TW->>GH: Collect logs (capped chars / job zips)
  TW->>CL: diagnoseFailure (optional triage model, then full)
  CL-->>TW: Root cause, patch suggestion, confidence + token cost metrics
```

### 2. Patch application

- **Default (`PATCH_BACKEND=github` or unset):** apply unified diff on a healing branch and open/update a PR; returns `{ branch, headSha }` of the tip.
- **Morph (`PATCH_BACKEND=morph` with `MORPH_API_KEY`):** worker uses `@self-healing-ci/morph` `MorphClient`; success also returns `{ branch, headSha }`.
- Path policy rejects `..`, secrets, workflows, etc. (fail-closed).

### 3. Tests (`run-tests` activity)

Tests run against the **patched** `headSha` / healing branch (not the original failing SHA).

| Mode       | Behavior                                                      |
| ---------- | ------------------------------------------------------------- |
| `http`     | `POST` to `{FREESTYLE_API_URL}/v1/test-runs` with bearer auth |
| `docker`   | `@self-healing-ci/freestyle` with Docker bind-mount           |
| `local`    | Allowlisted argv command in `SELF_HEALING_TEST_WORKDIR`       |
| `auto`     | Prefer HTTP; else Docker when configured; else local          |
| `disabled` | Skips meaningful execution                                    |

### 4. Optional peripheral gates (default **off**)

After tests pass, before/around prove:

| Gate            | Env                                 | Blocks merge when                                                                                                             |
| --------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Static analysis | `SELF_HEALING_STATIC_ANALYSIS=true` | High or critical findings                                                                                                     |
| Fuzz smoke      | `SELF_HEALING_FUZZ=true`            | Crash, regression, or divergence                                                                                              |
| Attestation     | `SELF_HEALING_ATTESTATION=true`     | Cosign/SLSA/policy verify fails                                                                                               |
| Lean prove      | `LEAN_PROOFS_EXECUTION_MODE`        | Failed proofs; skipped proofs block auto-merge when `SELF_HEALING_REQUIRE_PROOFS` is true (default when Lean mode is enabled) |

Defaults: peripherals off; `SELF_HEALING_AUTO_MERGE=false`; proofs are non-vacuous (empty → `skipped`, never treated as passed).

### 5. Observability

- **Structured logging** via Winston.
- **Prometheus** metrics including MTTR, diagnosis/patch/proof rates, CloudEvents delivered / logged-only / drops, and workflow cost tokens/API calls.
- **SLO endpoint** `GET /slo/:repository` returns computed values from metrics (`dataAvailable: false` when no samples yet)—not a placeholder.
- **CloudEvents:** POST to `CLOUDEVENTS_INGEST_URL` when set (`delivered`); otherwise `logged-only`. Failed ingest increments drop counters.
- **Jaeger / OpenTelemetry:** activity spans via `withTracing`.

### 6. Cost controls

- Hard caps: `SELF_HEALING_MAX_LOG_CHARS`, `SELF_HEALING_MAX_CLAUDE_TOKENS`, `SELF_HEALING_MAX_FAILED_JOB_LOGS`, `SELF_HEALING_MAX_COST_TOKENS_PER_RUN` (fail-closed).
- Optional cheaper first-pass: `SELF_HEALING_TRIAGE_FIRST=true` + `SELF_HEALING_TRIAGE_MODEL`.
- Global/per-repo daily run budget enforced in the GitHub App (Redis fail-closed).

## Local development dependencies

- **Redis:** `docker compose up -d redis` (password from `REDIS_PASSWORD`; bind `127.0.0.1:6379`).
- **Temporal:** not included in compose; use the Temporal CLI dev server or a hosted namespace. Install CLI via `node scripts/install-temporal-cli.js` (GitHub Releases; prefer `NODE_EXTRA_CA_CERTS` under corp TLS — never disable TLS in CI).
- **Workflow tests:** `@temporalio/testing` `TestWorkflowEnvironment.createLocal()` — opt-in via `SELF_HEALING_RUN_TEMPORAL_TESTS=true` (CI installs Temporal CLI from GitHub Releases and sets this). Honest `describe.skip` when unset.
- **Freestyle Docker:** CI job `freestyle-docker` runs real alpine assertions with `SELF_HEALING_REQUIRE_DOCKER=true` (no `continue-on-error`; job gated by `vars.SELF_HEALING_SKIP_DOCKER`). Locally: same env (or `SELF_HEALING_RUN_DOCKER_TESTS=true`) plus a reachable Docker daemon; otherwise the suite skips honestly.

## Security (summary)

See [docs/security/README.md](../security/README.md). Production expects Redis auth, metrics bearer tokens, execFile-only shell usage, patch path policy, and fail-closed budgets.

## Verification

Phase 4 exit gaps closed locally via: Temporal WorkflowEnvironment tests, worker-restart soak harness, Freestyle Docker integration, Morph tip-SHA contract tests, and documented trust-store install path (no TLS disable in CI).

Refer to root `README.md` and `.env.example` for configuration.
