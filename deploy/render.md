# Deploying to Render (Phase 13)

Provider-neutral app, Render-specific wiring. This file contains no
credentials — every secret is entered in Render's dashboard or the running
app's UI, never in the repository.

## What this deployment is

- **One web service** (`paperclip-ai-workforce`): the upstream Dockerfile
  image, which builds the UI, server, plugin SDK and (since Phase 13) the AI
  Workforce plugin into the image. The server process embeds everything —
  plugin workers, the durable task queue, scheduled jobs and the agent
  runtime — so no separate background-worker service is required.
- **One managed PostgreSQL** (`paperclip-db`): Render's managed database via
  `DATABASE_URL`. The upstream server refuses to run authenticated+public
  mode without an external PostgreSQL (verified: `authenticated public
  deployments require DATABASE_URL`), so embedded Postgres is not an option
  here — and not needed.
- **Health check**: `GET /api/health` (upstream endpoint).
- **Graceful shutdown**: upstream runs the app under `tini` with signal
  forwarding; Render stop signals drain cleanly.
- **Persistence**: `/paperclip` (`PAPERCLIP_HOME`) holds instance config,
  onboarding state and the AI Workforce plugin's file-backed stores (provider
  state, approvals, workforce, research records, task queue, dev workflows).
  Attach a disk for persistence (free web plans cannot; see render.yaml).

## Deploy steps (staging first)

1. Push the branch with `render.yaml` to GitHub (see publication note — a
   rotated GitHub credential is required; the previously exposed token must
   not be used).
2. In Render: **New → Blueprint**, select the repository and the
   `phase/13-render-deploy` branch. Render reads `render.yaml` and creates
   the web service + `paperclip-db`. The free plans cost nothing; any plan
   upgrade is a separate explicit action.
3. First build takes a while (upstream multi-stage image: runner vendor pack
   ~2.5 GB). Watch the build log; the image's ENTRYPOINT is upstream's
   `tini` + `docker-entrypoint.sh` (no `dockerCommand` override needed).
4. After the first deploy, verify the URL matches
   `PAPERCLIP_PUBLIC_URL` (https://paperclip-ai-workforce.onrender.com).
   If Render suffixed the service name, set `PAPERCLIP_PUBLIC_URL` to the
   real URL in the dashboard and redeploy (config change, not code).
5. Complete onboarding in the browser (creates the board user; Better Auth
   login). The database is the Render-managed instance — migrations apply at
   boot via `PAPERCLIP_MIGRATION_AUTO_APPLY=true` (additive, fail-closed
   gates active; no destructive operations).
6. Install the AI Workforce plugin (one-time, no redeploy): in the app, open
   the plugin management UI and install from the local path
   `/app/packages/plugins/plugin-ai-workforce` (the image bakes the built
   plugin; the path is inside the container). Or with an authenticated
   session: `POST /api/plugins/install` with
   `{"packageName":"/app/packages/plugins/plugin-ai-workforce","isLocalPath":true}`.
7. Run the Phase F verification checklist below.

## AI providers (Groq) — later, at runtime

Add the Groq key through **Settings → AI Providers → API Key Vault** in the
running app: encrypted storage in the host vault, masked listing, connection
testing, provider/model selection, quota monitoring, usage recording,
rotation and deletion with audit history (verified live in Phases 9a/12,
including database-level deletion semantics). **No redeploy and no rebuild
is needed to add, rotate or remove a key** — provider credentials resolve
through the host vault at request time. Until a key is added, the Provider
Hub shows clear not-configured states, the Vault shows no credentials, and
nothing makes a provider request (Phase D verification; no paid provider can
be activated without a signed paid authorization, and no automatic paid
fallback exists in the codebase).

## Migration safety

- `PAPERCLIP_MIGRATION_AUTO_APPLY=true` is appropriate for staging/disposable
  databases only. Upstream gates refuse to start against a stale schema
  otherwise, and destructive operations are not automated.
- For production: remove the auto-apply env and run `pnpm db:migrate` as a
  reviewed release step against the Render database.

## Backup and restore

- PostgreSQL: enable Render's managed backups (dashboard) or `pg_dump` on a
  schedule; restore with `pg_restore` into a fresh Render database and
  update `DATABASE_URL`.
- Plugin state (`/paperclip/.paperclip/awp/`): the plugin's `backup-create`
  action archives every durable state file; `backup-restore` restores
  verbatim after preserving a pre-restore safety copy. With a disk attached,
  also snapshot the volume or copy the archive out.

## Rollback

- Render → service → **Events** → deploy history → **Rollback** to any prior
  deploy. The image is pinned by its git commit (upstream stamps
  `PAPERCLIP_BUILD_COMMIT`), so a rollback returns to that exact build.
- Database rollbacks: migrations are additive; a rollback deploy runs the
  same schema (no down-migrations are automated upstream). For data-level
  recovery use the backup above.
- After any rollback, verify: `/api/health`, login, plugin status (Vault
  bindings persist in the database, not in the image).

## Phase F verification checklist (run after every deploy)

1. URL responds (200) — `curl -I https://<service-url>`
2. `/api/health` returns healthy JSON
3. Login page loads; onboarding completes on a fresh database
4. Provider Hub page loads — every provider shows a clear not-configured
   state; no credential errors, no crash
5. API Key Vault page loads — empty list, add/test/delete flows work
6. Operations dashboard loads — plugin ready, queue counters visible
7. Plugin shows ready; its six agent tools + two scheduled jobs are in the
   manifest (`GET /api/plugins/paperclip.ai-workforce`)
8. Queue persistence: enqueue a task, restart the web service, confirm the
   task survived and drains on schedule
9. Worker restart recovery: restart the service, confirm the plugin reloads
   and the queue replays
10. Logs contain no credentials (Render log viewer; search for `key`,
    `token`, `postgres://`)
11. Restart the web service — persistent data (instance config, plugin state)
    survives **only with a disk attached**; on the free plan this is
    ephemeral by platform limitation (documented in render.yaml)
12. AI-dependent functionality (generation, live agent runs, live research)
    is BLOCKED until a Groq key is added via the Vault — expected and honest

## Never

- No credentials, tokens or connection strings in this repository.
- No paid plan upgrade, no production migration, no destructive database
  operation without explicit authorization.
- The Cloudflare token shared in chat must be revoked (it was pasted into an
  insecure channel); create future credentials directly in the target
  system's secret store.
