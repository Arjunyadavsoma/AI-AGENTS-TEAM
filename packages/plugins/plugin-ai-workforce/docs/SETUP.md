# Setup and daily commands

## Prerequisites

- **Node.js >= 24.11.0** (repo `engines` requirement; the baseline was
  verified on Node 24.22.3).
- **pnpm 9.15.4 via corepack** (the repo pins `packageManager: "pnpm@9.15.4"`).

```bash
# If `pnpm` is not on PATH, prefix commands with corepack, or add a shim:
corepack pnpm -v
```

## First checkout

```bash
corepack pnpm install --frozen-lockfile
```

Verify the environment matches the repo's checks:

```bash
corepack pnpm run check:node-version
corepack pnpm run preflight:workspace-links
```

## Commands for this package

```bash
# Type check (also builds plugin-sdk/shared build deps first)
corepack pnpm --filter @paperclipai/plugin-ai-workforce run typecheck

# Run the platform tests (includes the embedded-Postgres integration test)
corepack pnpm --filter @paperclipai/plugin-ai-workforce exec vitest run

# Build (produces dist/manifest.js + dist/worker.js for the paperclipPlugin block)
corepack pnpm --filter @paperclipai/plugin-ai-workforce run build

# Everything CI runs, locally:
bash packages/plugins/plugin-ai-workforce/scripts/local-ci.sh
```

The root `vitest.config.ts` projects list includes this package, so
`pnpm test` at the repo root runs it too.

## Database modes

Upstream supports three database modes (see upstream `docs/deploy/database.md`);
the platform's Neon work is compatible with all of them:

1. **Embedded Postgres** (default, no `DATABASE_URL`) — the server runs an
   embedded cluster under `~/.paperclip/instances/default/db/` and migrates
   automatically. Tests use the same machinery
   (`startEmbeddedPostgresTestDatabase` from `@paperclipai/db`).
2. **Local Docker Postgres** — set `DATABASE_URL` to `localhost:5432` and run
   `corepack pnpm run db:migrate`.
3. **Hosted Postgres (Neon)** — the approved production target:
   - use the **pooled** connection (`-pooler` host / port 6543) for
     application traffic, and the **direct** connection (port 5432) for
     migrations and DDL;
   - behind the pooled endpoint, protocol-level prepared statements are
     disabled automatically (`resolveApplicationConnection`); upstream's
     `DATABASE_PREPARED_STATEMENTS=false` guidance covers the same for the
     server itself;
   - `resolveMigrationConnection` throws with actionable guidance if only a
     pooled URL is provided — run migrations on the direct URL;
   - Neon supports pgvector on every plan; `ensurePgVector` runs
     `CREATE EXTENSION IF NOT EXISTS vector` on the target database (enabled
     per database, not per project). Phase 5 verifies availability at
     provisioning before the memory migration runs; keyword search remains
     the fallback wherever vectors are unavailable.

The `awp` env surface for database settings is listed in
[CONFIGURATION.md](CONFIGURATION.md) (`AWP_DATABASE_POOLED_URL`,
`AWP_DATABASE_DIRECT_URL`, `AWP_DATABASE_PREPARED_STATEMENTS`,
`AWP_DATABASE_SSL`).

## What Phase 2 does not need

- No Neon account or credentials to run the test suite — the pgvector checks
  are verified against the real embedded Postgres (which honestly reports
  `vector` unavailable) and against stateful catalog fakes; the Neon run
  happens when Phase 5 provisions the database.
- No provider API keys of any kind — Phase 2 enables nothing and calls no
  external service.
- No running Paperclip server — the package is inert library code plus a
  worker shell until Phase 3 wires capabilities.
