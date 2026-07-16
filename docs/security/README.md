# Security documentation

This document summarizes security-related behavior implemented in this repository and how to operate it safely.

## Overview

Self-Healing CI includes defensive layers for webhook authenticity, input handling, rate limiting, cost budgets, patch path policy, and control-plane auth. It does **not** replace organizational security programs or production hardening for your environment.

## Implemented features

### Control-plane authentication

- Worker metrics/alert routes require `Authorization: Bearer ${METRICS_AUTH_TOKEN}`.
- Default bind is `127.0.0.1`; set `METRICS_BIND_PUBLIC=true` only when intentionally exposing metrics.
- Health/readiness may stay open for probes.

### Webhook validation

GitHub webhooks are verified via Probot’s raw-body HMAC using `GITHUB_WEBHOOK_SECRET`. Do not re-introduce duplicate HMAC-over-`JSON.stringify(body)` paths.

### Input validation and sanitization

`SecurityUtils` in the GitHub App (`apps/github-app/src/utils/security.ts`) provides sanitization helpers and Redis-backed rate limiting. Register the middleware on the Probot/Fastify server in production.

### Fail-closed budgets and rate limits

- Daily healing budget (`SELF_HEALING_MAX_RUNS_PER_DAY`) and deduplication require Redis.
- If Redis is unavailable and `SELF_HEALING_ALLOW_DEGRADED !== 'true'`, **deny** new healing runs.
- Never enable degraded mode in production.

### Patch path policy

Healing diffs reject path traversal, absolute paths, `.git/`, workflow files, secrets, `.env*`, and credential globs by default. Extra deny/allow globs: `SELF_HEALING_PATCH_DENY_GLOBS`, `SELF_HEALING_PATCH_ALLOW_GLOBS` (JSON arrays). Violations fail closed.

### Shell safety

Untrusted or path-like inputs use `execFile` / argv arrays only (`@self-healing-ci/exec-safe`). Applies to git checkout (fuzzing), cosign (attestation), local test commands, and Lean checks. Prefer container isolation for production test execution.

### Cost abuse controls

Hard caps (fail-closed when exceeded):

| Variable                               | Default  | Purpose                                |
| -------------------------------------- | -------- | -------------------------------------- |
| `SELF_HEALING_MAX_LOG_CHARS`           | `100000` | Truncate collected CI logs             |
| `SELF_HEALING_MAX_FAILED_JOB_LOGS`     | `5`      | Cap failed-job zip downloads           |
| `SELF_HEALING_MAX_CLAUDE_TOKENS`       | `8192`   | Cap per Claude call                    |
| `SELF_HEALING_MAX_COST_TOKENS_PER_RUN` | `50000`  | Cap tokens per workflow diagnosis path |

Optional cheaper triage: `SELF_HEALING_TRIAGE_FIRST` + `SELF_HEALING_TRIAGE_MODEL`.

### Attestation and supply chain

When `SELF_HEALING_ATTESTATION=true`, the worker generates SLSA provenance, cosign-signs via `execFile`, verifies, and stores with explicit `ATTESTATION_STORE=local|oci|opa` (no silent “OPA registry” disk fallback). Missing cosign configuration blocks merge (fail closed).

### Lean proofs

`sorry` / `admit` do not count as success unless `LEAN_ALLOW_SORRY=true` (dev only). Empty proof sets are `skipped`, never vacuous pass. Auto-merge requires proofs `passed`, or `skipped` only when `SELF_HEALING_REQUIRE_PROOFS=false`.

### Environment and secrets

- Use `.env` locally (never commit it). Start from [.env.example](../../.env.example).
- Accept PKCS#8 / modern PEM formats for `GITHUB_PRIVATE_KEY`.
- Run `pnpm security:audit` from the repository root; CI blocks on high/critical `pnpm audit` findings (allowlist only via documented `.pnpm-audit-ignore`).
- Residual allowlisted CVEs are documented in `.pnpm-audit-ignore` (primarily dev/tooling). Runtime Temporal gRPC/protobuf and Fastify 5 GHSAs were cleared via SDK/Fastify bumps + overrides. Prefer `NODE_EXTRA_CA_CERTS` over disabling TLS when the audit gate cannot reach the npm registry.

## Configuration

Example security-related JSON: [`config/security.example.json`](../../config/security.example.json). Verify keys against `apps/github-app` before assuming effect.

### Environment variables (security-relevant)

See [.env.example](../../.env.example). Minimum for GitHub integration:

```bash
GITHUB_APP_ID=
GITHUB_PRIVATE_KEY=
GITHUB_WEBHOOK_SECRET=
REDIS_URL=redis://:password@127.0.0.1:6379
METRICS_AUTH_TOKEN=
SELF_HEALING_ALLOW_DEGRADED=false
SELF_HEALING_AUTO_MERGE=false
```

## Security audit (repository scripts)

```bash
pnpm security:audit
pnpm audit
pnpm security:check
```

## Best practices

1. Never commit secrets; rotate GitHub App keys and webhook secrets if exposed.
2. Run `pnpm audit` regularly; treat high/critical as merge blockers.
3. Restrict network access to the GitHub App and worker (firewall, private Temporal, Redis auth).
4. Use least privilege for GitHub App permissions and installation scope.
5. Keep peripheral gates off until tooling and keys are configured; they fail closed when enabled.

## Threat model (short)

| Concern                        | Mitigation in repo                       |
| ------------------------------ | ---------------------------------------- |
| Forged webhooks                | Probot HMAC with `GITHUB_WEBHOOK_SECRET` |
| Unauthenticated metrics mutate | Bearer `METRICS_AUTH_TOKEN`              |
| Shell injection via paths      | `execFile` / argv allowlists             |
| Malicious patch paths          | Path policy deny-lists                   |
| Cost blow-up / Redis outage    | Fail-closed budget + log/token caps      |
| Vacuous proof success          | Tri-state proofs; no-sorry Lean          |
| Dependency vulnerabilities     | Blocking `pnpm audit` in CI              |

## Incident response

For **reporting vulnerabilities in this open-source project**, follow [SECURITY.md](../../SECURITY.md). For production incidents, use your own runbooks.

## Compliance language

References to SOC 2, GDPR, or other frameworks are **aspirational** unless your deployment independently attests to them.

## References

- [OWASP Top 10](https://owasp.org/www-project-top-ten/)
- [GitHub: Securing webhooks](https://docs.github.com/en/webhooks/using-webhooks/securing-your-webhooks)
- [SLSA](https://slsa.dev/)

Last reviewed: July 2026.
