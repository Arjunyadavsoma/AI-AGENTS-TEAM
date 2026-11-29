# Troubleshooting

## `pnpm: not found`

The repo pins pnpm through corepack. Either prefix every command with
`corepack` (`corepack pnpm install`), or put a one-line shim on your PATH:

```bash
mkdir -p ~/bin && printf '#!/usr/bin/env bash\nexec corepack pnpm "$@"\n' > ~/bin/pnpm \
  && chmod +x ~/bin/pnpm && export PATH="$HOME/bin:$PATH"
```

Package scripts that call `pnpm` internally (like this package's
`typecheck`) need `pnpm` itself on PATH — this is the same setup upstream CI
assumes.

## Workspace link preflight fails after checkout or install

`pnpm run preflight:workspace-links` (run automatically before
build/typecheck) relinks workspace dependencies. If it reports stale links
(e.g. for the excluded example plugins), re-run `corepack pnpm install`
and then the preflight again; it fixes the links itself — the message is
informational.

## Embedded Postgres tests fail or time out

- The integration test starts a real cluster on a temp dir, default port
  54329 (`packages/db/src/test-embedded-postgres.ts`). A leftover process
  holding that port makes startup retry and eventually fail — kill stale
  `postgres` test processes.
- `getEmbeddedPostgresTestSupport()` reports whether the environment can run
  the embedded cluster at all; when it cannot, the suite **skips** with the
  reason instead of failing — check the support reason in the skip output.
- The vanilla embedded build ships no contrib extensions and no pgvector:
  the pgvector integration test asserts exactly that (and uses `plpgsql`,
  which is always installed, as its positive control). This is honest
  environment reporting, not a defect; Neon provides pgvector on every plan.

## Neon: "prepared statement" errors behind the pooled endpoint

Symptom: `ERROR: prepared statement "..." does not exist` or similar
PgBouncer incompatibilities. Cause: protocol-level prepared statements on a
transaction-mode pooler. Fix: let `resolveApplicationConnection` choose
(`preparedStatements: "auto"` disables them on pooled endpoints), or set
`AWP_DATABASE_PREPARED_STATEMENTS=disabled` / upstream's
`DATABASE_PREPARED_STATEMENTS=false` for the server itself.

## Neon: migrations fail on the pooled URL

`resolveMigrationConnection` intentionally refuses pooled endpoints for
migrations/DDL. Set `AWP_DATABASE_DIRECT_URL` (Neon direct endpoint, port
5432) and keep the pooled URL for application traffic. The error message
repeats this guidance.

## Type error: "Module ... has already exported a member named X"

The package root (`src/index.ts`) re-exports several modules; a name
exported by two of them collides. Keep each canonical name in exactly one
module (the Phase 2 example: `ExternalProcessingPolicy` lives only in
`classification/tiers.ts`).

## Root `pnpm test` does not run this package

The root `vitest.config.ts` lists projects explicitly. A new package must
be added to that list (Phase 2 added
`packages/plugins/plugin-ai-workforce`); running the package alone works
regardless via
`corepack pnpm --filter @paperclipai/plugin-ai-workforce exec vitest run`.

## Unknown `AWP_*` variable error at load time

The loader's allowlist rejected the variable. Check
`KNOWN_AWP_ENV_VARS` in `src/config/load.ts` (documented in
[CONFIGURATION.md](CONFIGURATION.md)) — the error names the offending
variable and lists everything known, so a typo is fixed in seconds.
