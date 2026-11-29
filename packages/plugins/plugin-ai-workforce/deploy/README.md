# AI Workforce plugin — staging deployment and rollback (Phase 12)

Hosting stays provider-neutral. The plugin ships INSIDE the Paperclip host
(the root `Dockerfile` + `docs/deploy/` cover the host stack); this guide
covers the plugin layer only. No credentials, URLs or private endpoints in
this repository — real values live in the host's secret manager.

## Staging deployment workflow (reproducible, no production credentials)

1. Build the host image from the phase branch (the host Dockerfile):
   `docker build -t paperclip-staging:<git-sha> .` — the git SHA makes the
   image reproducible; never use `latest` for staging verification.
2. Prepare staging configuration:
   - Copy `deploy/env.example` to the orchestrator's secret store and fill
     ONLY placeholder-free values there (never in git).
   - Plugin config (credentials, routing, memory, approvals) is set through
     the API Key Vault and Settings pages after boot — not baked into images.
3. Run staging with persistent volumes for the plugin's file-backed state
   (`~/.paperclip/awp/`: provider state, paid authorizations, approvals,
   workforce, research records, task queue, dev workflows):
   mount a dedicated volume so restarts and rollbacks keep durable state.
4. Resource limits and worker concurrency (docker run/compose `deploy.resources`):
   - The host server: memory limit sized for the embedded runtime (start at
     2 GiB; the UI build and embedded Postgres are the peaks).
   - Plugin concurrency knobs: `routing.maxConcurrentPerCredential` /
     `maxConcurrentPerPool` (plugin config) cap concurrent provider calls;
     queue drains run at most 25 tasks per tick (`queue-drain` job, every 5
     minutes); dev-workflow subtask concurrency defaults to 3.
5. Health and readiness: the host's `/api/health`; the plugin's health
   surfaces through the host's plugin health dashboard (`onHealth`). The
   queue exposes real depth/in-flight/dead-letter counters via the
   `queue-stats` data key and the Operations dashboard.
6. Verify staging (all in the running staging instance):
   - Plugin installs and reports ready.
   - API Key Vault: add → masked list → test connection → delete.
   - Workforce: delegate a task through a workforce tool call.
   - Operations dashboard renders real state.

## Migration safety

Database migrations belong to the HOST (`PAPERCLIP_MIGRATION_AUTO_APPLY`).
For staging: keep auto-apply ON only in disposable staging databases; for
production the host's migration safety gates apply (see `docs/deploy/database.md`).
The plugin's pgvector schema (`awp_memory_*`) is created idempotently at
first use through the direct connection — no destructive operations.

## Backup and restore

- `backup-create` (plugin action): archives every durable state file into a
  single owner-permissions JSON file under `~/.paperclip/awp/backups/`.
- `backup-restore` (plugin action): restores verbatim AFTER preserving the
  current state as a pre-restore safety copy (restore is reversible;
  cross-plugin archives are rejected). Schedule `backup-create` from the
  orchestrator's cron against the running staging instance.
- Host database backups follow `docs/deploy/` (the plugin's memory records
  live in the host's PostgreSQL — include it in host backup policy).

## Rollback procedures

1. Image rollback: run the previous git-SHA image (`paperclip-staging:<prev-sha>`).
   Durable state survives (file stores are forward/backward compatible within
   a major version; the queue log replays on boot).
2. Plugin version rollback: reinstall the previous plugin build (the manifest
   version is bumped per phase — v0.6.0 is Phase 12). Company plugin config
   persists per plugin id; verify the vault bindings after rollback.
3. State-level rollback: `backup-restore` from the last archive (the
   pre-restore safety copy makes this reversible).
4. Verify after every rollback: plugin ready → vault masked list → queue
   stats → workforce task status.

## Never

- No production deployments, production databases or production migrations
  from this repository's automation.
- No real credentials, connection strings or tokens in any committed file.
- No paid provider enabled without the signed paid authorization (the
  codebase contains no automatic paid escalation).
