# `@self-healing-ci/morph`

Canonical Morph client for automated patch apply with format validation.

- **HTTP adapter** (`morphApplyPatchHttp`): single remote apply entrypoint
- **MorphClient**: validation + HTTP apply; optional local compilation checks
- **Worker**: `PATCH_BACKEND=morph` uses `MorphClient.fromEnv()` (no ad-hoc axios)

## Build / test

```bash
pnpm --filter @self-healing-ci/morph run build
pnpm --filter @self-healing-ci/morph test
```

## Configuration

See root `.env.example`: `MORPH_API_KEY`, `MORPH_API_URL`, `MORPH_APPLY_PATH`, `MORPH_TIMEOUT_MS`, `PATCH_BACKEND`.
