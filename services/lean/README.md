# `@self-healing-ci/lean`

Lean 4 proof validation and discovery. Used when the worker runs proofs in **local** mode (`LEAN_PROOFS_EXECUTION_MODE=local` or `auto` without HTTP credentials).

## Behavior

- `sorry` / `admit` never count as validated success unless `LEAN_ALLOW_SORRY=true` (dev only).
- Machine checks use `execFile` via `@self-healing-ci/exec-safe` (`lean`, `lake build`) — no shell string interpolation.
- `discoverProofFiles` resolves proofs from diagnosis metadata, `.self-healing/proofs.json`, or a `Proofs/**/*.lean` lake layout.
- Heuristic `generateProofSteps` is **experimental**; generated proofs must pass a machine check before success.

## Build / test

```bash
pnpm --filter @self-healing-ci/lean run build
pnpm --filter @self-healing-ci/lean test
```

## Configuration

See root `.env.example`: `LEAN_PROOFS_EXECUTION_MODE`, `LEAN_LOCAL_WORKSPACE`, `LEAN_LOCAL_TIMEOUT_MS`, `LEAN_API_URL`, `LEAN_API_KEY`, `LEAN_ALLOW_SORRY`.
