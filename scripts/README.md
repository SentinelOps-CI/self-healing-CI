# Verification harnesses

Local scripts that exercise Phase 4 soak and cost exit criteria without a full Temporal cluster.

## Soak harness

Synthetic failure storm against an in-memory budget counter. Asserts the daily ceiling is respected and Redis-down denies new runs (fail-closed).

```bash
node scripts/soak-harness.js
node scripts/soak-harness.js --storm=500 --budget=20
```

Exit `0` only when:

- Exactly `budget` consumptions are allowed
- Remaining storm requests are denied
- A null store (Redis-down) returns deny

## Worker-restart soak

Durable-resume simulation: crash after PATCH checkpoint, resume on a new "worker", assert `runTests` still receives the patched tip SHA, and the budget ceiling still holds across the storm.

```bash
node scripts/soak-worker-restart.js
node scripts/soak-worker-restart.js --storm=100 --budget=15
node scripts/soak-worker-restart.js --temporal   # optional probe of TEMPORAL_ADDRESS
```

**Honesty note:** the default path is a durable-state simulation (not Temporal history replay). Full Temporal WorkflowEnvironment coverage lives in `apps/temporal-worker/src/workflows/self-healing-workflow.temporal.test.ts` (`@temporalio/testing` + `createLocal`). Set `SELF_HEALING_REQUIRE_TEMPORAL_SOAK=true` to fail when a live Temporal probe is requested but unreachable.

## Temporal CLI (WorkflowEnvironment / local)

Prefer GitHub Releases over `temporal.download` (corp TLS / MITM often breaks the latter):

```bash
node scripts/install-temporal-cli.js --version=1.7.2
export PATH="$HOME/.temporalio/bin:$PATH"
export TEMPORAL_CLI_PATH="$HOME/.temporalio/bin/temporal"
export SELF_HEALING_RUN_TEMPORAL_TESTS=true
pnpm --filter @self-healing-ci/temporal-worker test
```

```powershell
node scripts/install-temporal-cli.js --version=1.7.2
$env:PATH = "$env:USERPROFILE\.temporalio\bin;$env:PATH"
$env:TEMPORAL_CLI_PATH = "$env:USERPROFILE\.temporalio\bin\temporal.exe"
$env:SELF_HEALING_RUN_TEMPORAL_TESTS = 'true'
pnpm --filter @self-healing-ci/temporal-worker test
```

CI installs the same way (never `NODE_TLS_REJECT_UNAUTHORIZED=0`).

## Cost harness

Fake Claude client. Asserts dry-run records **zero** LLM API calls, and that token / API call budgets fail closed.

```bash
node scripts/cost-harness.js
node scripts/cost-harness.js --maxTokens=1000 --maxApiCalls=3
```

## Related unit / contract tests

| Area                               | Location                                                                                                                                                                                                          |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Path policy / security negatives   | `apps/temporal-worker/src/services/patch-path-policy.test.ts`                                                                                                                                                     |
| Metrics 401                        | `apps/temporal-worker/src/metrics-server.auth.test.ts`                                                                                                                                                            |
| Redis-down budget deny             | `apps/github-app/src/utils/security.test.ts`                                                                                                                                                                      |
| Merge gate / patched SHA flow      | `apps/temporal-worker/src/workflows/merge-decision.test.ts`, `.../workflow-orchestration.test.ts`                                                                                                                 |
| Temporal WorkflowEnvironment       | `apps/temporal-worker/src/workflows/self-healing-workflow.temporal.test.ts` (opt-in: `SELF_HEALING_RUN_TEMPORAL_TESTS=true`; CI installs Temporal CLI via `scripts/install-temporal-cli.js` from GitHub Releases) |
| Morph `{ branch, headSha }`        | `apps/temporal-worker/src/activities/apply-patch.morph.test.ts`                                                                                                                                                   |
| Freestyle Docker (daemon required) | `services/freestyle/src/freestyle-client.docker.test.ts` (`SELF_HEALING_REQUIRE_DOCKER=true` or `SELF_HEALING_RUN_DOCKER_TESTS=true`; otherwise honest `describe.skip`)                                           |
| Capability matrix                  | `apps/temporal-worker/src/services/capability-matrix.test.ts`                                                                                                                                                     |
| Claude contract (nock)             | `services/claude/src/claude-client.test.ts`                                                                                                                                                                       |

## Lockfile / TLS notes

Prefer fixing the Node/OS trust store over disabling TLS verification.

1. **Preferred:** export the corporate/MITM root CA and point Node at it:

```bash
# POSIX
export NODE_EXTRA_CA_CERTS=/path/to/corp-root-ca.pem
pnpm install --frozen-lockfile
```

```powershell
# Windows PowerShell
$env:NODE_EXTRA_CA_CERTS='C:\path\to\corp-root-ca.pem'
pnpm install --frozen-lockfile
```

2. **Last resort (local recovery only):** temporarily disable TLS verification for a single shell session — never in CI, never committed to workflow files:

```powershell
$env:NODE_TLS_REJECT_UNAUTHORIZED='0'
$env:npm_config_strict_ssl='false'
pnpm install --no-frozen-lockfile
```

Do **not** set `NODE_TLS_REJECT_UNAUTHORIZED=0` in CI. The lockfile under `importers` must stay aligned with each `package.json`; a past breakage nested `packages:` under `importers` (fixed by un-indenting the top-level `packages:` key). After dependency edits, confirm:

```bash
pnpm install --frozen-lockfile
```
