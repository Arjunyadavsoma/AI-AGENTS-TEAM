# Architecture: where the platform lives in Paperclip

This document is the Phase 2 deliverable for "extension architecture": the
map of every platform capability to the upstream mechanism it rides. The
guiding rule (approved baseline): **plugin-first, upstream PRs for generally
useful improvements, core edits only when extension points are genuinely
insufficient — and then only with a written explanation.**

## Package placement

The platform is one first-party plugin package, `@paperclipai/plugin-ai-workforce`,
under `packages/plugins/` — the same location and conventions as upstream's
own plugins (`plugin-llm-wiki`, `plugin-workspace-diff`, the examples, the
sandbox providers):

- `type: module`, `private: true`, source-level `exports` (`"./src/index.ts"`),
  built entrypoints declared in the `paperclipPlugin` block
  (`dist/manifest.js`, `dist/worker.js`).
- Manifest: `src/manifest.ts` default-exports a `PaperclipPluginManifestV1`
  (id `paperclip.ai-workforce`, `apiVersion: 1`).
- Worker: `src/worker.ts` uses `definePlugin()` from `@paperclipai/plugin-sdk`
  and mirrors the reference plugins' lifecycle shape.

The manifest declares **no capabilities yet** — each phase declares exactly
what it implements. The host's plugin loader (`server/src/services/plugin-loader.ts`)
discovers plugins from `~/.paperclip/plugins/` and from `paperclip-plugin-*`
packages in `node_modules`; first-party workspace plugins are wired for
loading in the phase that first registers a capability (Phase 3). Nothing in
Phase 2 requires the host to load the plugin, which keeps the foundation
inert until a phase activates it.

## Extension-point map

| Platform capability | Upstream mechanism (verified in source) | Platform approach | Phase |
| --- | --- | --- | --- |
| AI providers (7 adapters) | Adapter packages per `packages/adapters/AUTHORING.md`; gateway/local routing kinds in `packages/shared/src/ai-provider-routing.ts` | One adapter per provider behind a unified AIProvider surface inside this plugin's services | 3 |
| Embedding providers | Same gateway routing kinds; no upstream embedding pipeline exists | EmbeddingProvider registry in this plugin; classification-gated before any request | 5 |
| Research backends | Agent tools (`PLUGIN_SPEC` §11); `browser-use` route as a primitive | ResearchBackend interface as agent tools with provenance records | 6 |
| Storage backends | Upstream storage service (local-disk / S3 providers, crypto pool) — `server/src/storage` | Reuse directly; platform config only pins `upstream-storage-service`; never a second storage path | all |
| Agent tools | `PLUGIN_SPEC` §11 tools + `manifest.tools` | Register via manifest `tools` as each phase lands them | 3–6 |
| Routing policies | Existing connection pools (`ai-connection-router.ts`: round_robin/usage_aware) | Routing engine as a plugin service OVER the pools; no replacement of the connection model | 4 |
| Observability integrations | pino logging + redaction, run events, usage probes, Sentry hooks | Usage events + analytics pages as plugin app surfaces | 9 |
| UI surfaces | Plugin app definitions (`PLUGIN_SPEC` §15; precedent: `aiConnectionRouterAppDefinition`) | Provider Hub, Memory Explorer, Research Workspace, Approval Center as plugin apps in Paperclip's design language | 8–9 |
| Task execution / queues | Postgres wake queue, leases, heartbeats, checkpoints, watchdogs, restart-chaos tests | Reuse as-is; add admission gates only (per-credential / per-agent concurrency) | 7 |
| Database schema | Drizzle over `packages/db`; numbered migrations with safety checks | Additive `awp_-prefixed` migrations via the same machinery; company-scoped, deletion-hook aware | 5+ |
| Secrets | Upstream secrets store (AES-256-GCM local / AWS SM) + connections | Credentials stay in connections + secrets store; platform code stores references only | 4 |

## No parallel abstractions

Two checks were applied to every module in this package:

1. **Does upstream already do it?** If yes, the platform re-uses it. Examples:
   database connectivity and migration execution (this package only
   *classifies endpoints* and *checks extension availability* — it does not
   open its own connection pool); storage (config pins the upstream
   provider); task lifecycle (untouched until Phase 7 admission gates).
2. **Does the module-boundary check apply?** `pnpm check:module-boundaries`
   scans `server/src` only; this package sits outside that scope, but it
   follows the same spirit: it imports `@paperclipai/plugin-sdk`,
   `@paperclipai/db` (tests) and `zod`, and nothing from `server/`.

## Module inventory (Phase 2)

```
src/
  manifest.ts           plugin manifest (no capabilities yet)
  worker.ts             lifecycle shell (setup + onHealth), registers nothing
  config/
    schema.ts           zod schema: providers, features, budget (zero-cost
                        enforced by literal types), classification matrix,
                        worker, database, storage
    load.ts             loader: defaults -> file -> AWP_* env; secrets
                        rejected; typos fail loudly; result frozen
    index.ts            public exports
  classification/
    tiers.ts            the four data tiers + approved eligibility matrix
                        (rationales kept next to policies)
  db/
    connection.ts       Neon/pooled/direct endpoint classification and
                        resolution (application vs migration connections)
    pgvector.ts         extension availability checks (vector, generic),
                        ensure with actionable errors, postgres.js adapter
  index.ts              re-exports (manifest, worker, config, tiers, db)
```

Everything in Phase 2 is pure library code + a worker shell: no routes, no
tables, no tools, no UI — nothing that could conflict with upstream merges.

## Phase 3 additions: the provider hub

Phase 3 (multi-provider AI hub) grew the plugin along the same rules — no
upstream file was modified, and the host integration uses the sanctioned
bridge mechanisms only:

- **UI**: the Provider Hub is a plugin `page` slot (`routePath provider-hub`,
  a single lowercase segment per the host's install-time manifest rule;
  renders at `/<companyPrefix>/provider-hub`) served from `dist/ui`; it reads
  data via `usePluginData("providers")` and triggers backend logic via
  `usePluginAction(...)` — both proxied by the host to the worker's
  `ctx.data` / `ctx.actions` registrations.
- **Plugin loading**: the host activates workspace plugins only through an
  explicit local-path install (`POST /api/plugins/install` with
  `isLocalPath`, or `paperclipai plugin install <abs path>`) — verified live
  in Phase 3.1; the install validates the manifest, auto-builds when needed,
  and activates the worker.
- **Credentials (runtime constraint found in Phase 3.1)**: the host
  deliberately does NOT pass the server's environment into plugin workers
  (`plugin-worker-manager.ts`: only PATH/NODE_*/TZ cross). The env-based
  credential bridge therefore cannot resolve provider keys inside a hosted
  worker — credentials must reach plugins through the host's secrets
  infrastructure (`ctx.secrets` / connections), which is precisely the Phase 4
  credential-registry work. Until then, no live provider call is possible
  under the host (fail-closed, not silent).
- **Outbound HTTP**: all provider calls go through `ctx.http.fetch` under the
  manifest's `http.outbound` capability (host-enforced, traced).
- **Paid authorization**: automatic paid routing remains unrepresentable in
  configuration (Phase 2 invariant, unchanged); paid EXECUTION requires an
  explicit, HMAC-signed, bounded, revocable authorization record created by
  an operator CLI — a fail-closed mechanism that lives entirely in the
  plugin (see `docs/PROVIDERS.md`).
- **Provider facts**: every endpoint, quota scope, data-use term and model
  snapshot in `src/providers/definitions.ts` carries its verification date
  (2026-11-29) and official source URLs.

### Module inventory (Phase 3 additions)

```
src/
  providers/
    types.ts             unified adapter contract (generation/streaming/tools/
                         structured output/discovery/usage/health)
    errors.ts            ProviderError categories (retry/health semantics)
    http.ts              injectable-fetch client: timeouts, bounded retries,
                         Retry-After, SSE iteration (raw + buffered paths)
    health.ts            per-provider circuit breakers + rate-limit cooldowns
    definitions.ts       verified facts for all 7 providers (2026-11-29)
    registry.ts          model registry: snapshots + discovery + overrides,
                         conservative free-tier classification
    registry-errors.ts   ModelNotFound / CapabilityNotSupported
    credentials.ts       per-call credential resolution (masked, rotation-safe)
    eligibility.ts       six-concept routing state machine + paid guard
    adapters/            openai-compatible base + groq/gemini/openrouter/
                         cerebras/sambanova/mistral/ollama + testing helper
    hub/
      state.ts           audited activation store (file/memory)
      service.ts         ProviderHubService (snapshot/actions/guarded generate)
  paid-authorization/     signed authorization records, store, authorizer, CLI
  ui/index.tsx           ProviderHubPage (page slot component)
  worker.ts              ctx.data/ctx.actions wiring
```

The unified provider interface is new platform surface, not a duplicate: the
Phase 3 investigation confirmed upstream's AI connections model gateway/local
coding-tool connections, not API-provider LLM calls, so the plugin defines
this service surface itself (the extension-point map's "AI providers" row).


## Phase 4 — credentials, quota-aware routing and cost controls

Paperclip-native credential management on the host's connections/secrets
infrastructure. Credentials arrive as `secret_ref` vault bindings in the
operator's host plugin configuration (`ctx.config`, declared in the manifest's
`instanceConfigSchema`) and resolve at call time through `ctx.secrets` under
the `secrets.read-ref` capability — raw values never enter the plugin. The
env-var bridge (GROQ_API_KEY etc.) remains for the CLI and tests only; under
the host it yields nothing by host design (worker env sanitization, Phase 3.1
finding F5).

```
src/routing/
  types.ts             credential records, quota pools/limits, decisions
  registry.ts          CredentialRegistry: host-config + env + local sources,
                       quota pools, masked previews, in-flight admission
  ledger.ts            QuotaLedger: pool-level counters vs PUBLISHED limits
                       (pre-request) + runtime 429 exhaustion marks
  analytics.ts         RoutingDecisionJournal: ring buffer + JSONL persistence
  selection.ts         RoutingEngine: ten strategies, fallback chain,
                       cancellation, free-tier-only automatic candidates
```

Invariants (all test-enforced, see src/routing/*.test.ts and
src/providers/hub/routing.test.ts):

- **Quota pools are the anti-bypass rule**: credentials sharing a poolId
  share counters — multiple keys from one organization/project/account NEVER
  multiply capacity. Separate pools (legitimately separate accounts/projects)
  are separate capacity. Un-pooled host-config credentials collapse into one
  shared pool per provider by default.
- **Published limits only**: the ledger pre-blocks at numbers the official
  docs publish (OpenRouter 20 RPM / 50 RPD without credits; SambaNova 20 RPM
  / 20 RPD / 200K tokens/day per user). Unknown limits (Groq, Gemini per
  project, paid orgs) are never guessed — the ledger tracks but does not
  block, and runtime 429s mark the window exhausted instead.
- **Automatic routing is free-tier only BY CONSTRUCTION**: paid providers
  never enter the candidate set — not even when enabled, credentialed and
  explicitly authorized. The Phase 3 eligibility guards remain as the second
  belt; paid escalation does not exist anywhere in the engine.
- **Pre-request enforcement**: quota admission runs before any network call,
  at pool level; per-credential and per-pool in-flight caps gate dispatch.
- **Every surface is masked**: snapshots, decisions, usage events and the
  journal carry references and masked previews only — a planted probe value
  never appears in any output (tested).
- Routing analytics (decisions + usage rollups + pool quota + in-flight) are
  served to the Provider Hub via the `routing` data key; `routeAndGenerate`
  is the automatic entry used by later phases, with cancellation signals
  honored between candidates.

## Phase 5 — shared memory and embeddings

The classification gate runs before EVERY embedding request — writes and
queries alike. Verified embedding providers (gemini-free, cloudflare-workers-ai,
jina-free, ollama-local; openrouter-free is policy-eligible but has no
embedding endpoint — honest exclusion) resolve through the host vault pattern
Phase 4 established. The store is real SQL (Postgres/Neon):

```
src/memory/
  types.ts        memory records, embedding contracts, gate decisions
  definitions.ts  verified embedding-provider facts (sources + dates)
  gate.ts         classification gate: embed / defer / reject, never silent
  adapters.ts     4 embedding adapters + the embedding credential source
  store.ts        SQL store: dedup, ACLs, TTL, keyword search, vector search
                  (pgvector SQL path when the extension exists — Neon —
                  portable real[]+cosine path otherwise)
  retrieval.ts    hybrid retrieval: keyword + vector fusion (RRF)
  service.ts      remember / recall / edit / delete / sweep / reembed batch
```

Invariants (test-enforced against a real embedded Postgres):

- Gemini Free serves PUBLIC tier only; internal content embeds exclusively
  through Cloudflare Workers AI's verified no-training terms; confidential
  defers keyword-only (LOCAL opt-in configurable, never external); restricted
  is never embedded at all — and every defer/reject is logged, never silent.
- Secret-shaped content is rejected at write time, independent of tier.
- Company isolation and agent ACLs are SQL-enforced on every read and
  delete; cross-company access is structurally impossible.
- Retrieval degrades to keyword-only explicitly (similarity null, keyword
  rank marked); mixed embedding dimensions never mix in vector search.
- Re-embedding batches re-gate every record through current policy.

## Phase 6 — research infrastructure (provider-neutral)

Free backends only (verified terms): the Jina free-tier key (search +
reader) and a self-hosted SearXNG drop-in take precedence when configured.
No paid search API is used by default. Citation integrity is structural:
evidence quotes are verbatim source text with recorded offsets, and the
verification pass re-checks every quote against its source — fabricated
sources are impossible by construction and detected on verification.

```
src/research/
  types.ts        ResearchBackend contract, sources, records, verification
  backends.ts     Jina free backend (search + reader) + parsing
  searxng.ts      SearXNG drop-in (self-hosted; local retrieval + extraction)
  extract.ts      readable-text extraction + salient quotes + quality
  service.ts      parallel subqueries, URL/content dedup, evidence with
                  verbatim citations, verification pass, consolidated
                  report, append-only JSONL persistence with provenance
```

Guarantees (test-enforced): parallel subtask execution with failure
recovery (failed subqueries and sources are recorded, never fabricated);
duplicate detection by normalized URL (scheme/tracking/fragment
equivalence) and content hash; every claim in the consolidated report
carries a source citation; sources carry URLs and retrieval timestamps;
records persist append-only with owner-only permissions.

## Phase 7 — workforce and parallel execution

The approved organization template instantiates per company ON DEMAND: six
departments, twenty-four roles. Every agent profile carries explicit
responsibilities, tools, permissions, budgets, memory access and task
boundaries — nothing is unrestricted. Admission gates guard every external
action, and a durable admission ledger makes actions idempotent across
restarts.

```
src/workforce/
  types.ts       agent profiles, tasks, admission records, approval gates
  template.ts    the 6-department / 24-role org template + role blueprints
  service.ts     instantiation, admission gates, durable ledger, lifecycle
```

Guarantees (test-enforced): per-agent concurrency caps gate fan-out;
per-task budget ceilings block external actions past the cap; per-credential
and per-pool concurrency flow through the Phase 4 routing engine; sensitive
action classes (external communication, public publishing, production
deployment, destructive operations, financial commitments, paid API usage,
production data changes) are blocked fail-closed with an explicit
approval-required error until the Phase 8 approval center; and the admission
ledger refuses duplicate external actions after a restart — the
restart-chaos test reconstructs the service over the same state file and
verifies the replay is refused.

## Phase 8 — approval policies and autonomy enforcement

The policy engine classifies actions: internal work runs autonomously; the
seven sensitive action classes (external communication, public publishing,
production deployment, destructive operations, financial commitments, paid
API usage, production data changes) require human approval. The approval
center persists requests with a hash-chained, sealed audit trail — the same
tamper-evidence the paid authorizations use — and the enforcement hook wires
the workforce admission gates: a gated action is blocked without an
approved, unexpired request, and the Phase 7 fail-closed stub became an
approvable workflow. Approvals expire (default 24h, hard max 7 days) —
stale approvals never gate-pass. Secret-shaped descriptions are rejected
from approval requests. The Provider Hub carries an Approvals panel
(pending list, approve/deny, audit-verified badge).

## Phase 9a — API Key Vault (Settings → AI Providers)

A company settings page (the `companySettingsPage` slot, requiring the
`instance.settings.register` capability) that EXTENDS the host's secret
vault — never a competing vault. Credential values are created directly in
the Paperclip vault (POST /companies/:id/secrets: AES-256-GCM at rest, per-
encryption IVs, `local_encrypted_v1` versioned ciphertext, master key
outside the database) and bound to this plugin as secret_ref entries in its
company-scoped configuration; the plugin stores references and masked
previews only.

- Add: the raw key goes once, from the form, straight to the vault creation
  endpoint (never plugin storage, browser storage, URLs or logs); the plugin
  config receives only the vault reference; the key is never retrievable
  afterwards.
- List: provider, label, masked preview (server-side, `gsk_••••••••9xK2`
  format), status, quota scope/pool, last test, created/updated dates.
- Test connection: resolves + decrypts the credential in memory, calls the
  provider's minimal endpoint with a strict timeout, normalizes the result
  (successful / authentication failed / invalid or revoked / rate limit /
  provider unavailable / timeout) and updates the status — never a false
  positive from key presence alone.
- Delete: confirmation, unbind (the binding row drops immediately — a
  running worker's next resolution fails closed without a restart) and
  optional full vault-secret deletion.
- Rotate: guided add-replacement → test → activate → revoke-old sequence
  with rollback before the old-key revocation.
- Live config application: company-scoped config does NOT reach worker
  setup — the service holder re-reads ctx.config per request (bridged
  companyId) and rebuilds when the credential bindings change.

## Phase 9b — Operations dashboard

A page slot at /<companyPrefix>/operations: one snapshot assembled from REAL
service state only (src/observability/snapshot.ts) — providers (enabled/
healthy/free/paid), credentials (status counts, vault-bound), routing
(decision outcomes, top models, request totals), quota pools (minute/day
usage vs published limits, exhaustion marks), workforce (profiles, tasks by
status, admission ledger), research (recent runs, sources, evidence,
citation verification) and approvals (status counts, tamper-evident audit
chain state). Unavailable surfaces render as explicitly unavailable —
nothing is zero-filled or fabricated. The `operations` data key is
company-scoped; every panel traces to a live service.

## Phase 10 — worker and infrastructure reliability

Provider-neutral durability: a persistent task queue
(src/reliability/queue.ts) with append-only JSONL persistence, retry with
capped exponential backoff, dead-lettering after max attempts, claim leases
so a crashed worker's in-flight tasks expire back to pending, and full
restart recovery (the enqueue log carries kind + payload + retry policy;
replayed claims carry leases). Graceful shutdown (settle) waits for in-flight
processing within the host's shutdown budget. Backup/restore
(src/reliability/backup.ts) archives every durable state file (activation,
paid authorizations, approvals, workforce, research records, task queue)
into a single owner-permissions JSON archive and restores verbatim — with a
pre-restore safety copy so restore is reversible; archives are
plugin-scoped and rejected cross-plugin. Worker actions: queue-enqueue,
queue-drain, queue-dead-letter, backup-create, backup-restore; the
queue-stats data key feeds real depth/in-flight/dead-letter counters to the
operations dashboard.

## Phase 11 — security hardening

The SSRF guard (src/security/ssrf.ts) protects every research retrieval:
non-http(s) schemes, loopback, private (10/8, 172.16/12, 192.168/16, fc00::/7),
link-local (169.254/16 incl. cloud metadata, fe80::/10), CGNAT, IPv4-mapped
IPv6, and internal-suffix hostnames are refused BEFORE any fetch — in the
research service (all backends) and the SearXNG direct-retrieval path.
DNS-rebinding at fetch time remains a host-level residual (documented).
The security suite (src/security/security.test.ts) additionally verifies:
SQL-injection payloads through the memory store stay inert parameterized
content with company isolation intact (real embedded Postgres); the UI
bundle never uses raw-HTML injection; and every externally reachable
surface (provider snapshot, routing, vault, operations) stays redacted
under adversarial probes. Fail-closed behavior on malformed/missing secret
bindings, expired approvals, revoked authorizations, provider downtime,
rate limiting, duplicate tasks after restart, and unauthorized company
access are covered by the per-phase suites (all green in the full run).

## Phase 12 — native agent integration and autonomous workflows

Native integration uses the host's actual extension points (verified against
the installed SDK, nothing invented): six agent tools declared in the
manifest (`agent.tools.register`) and served with host-verified identity —
ToolRunContext (agentId/runId/companyId) is validated by the host and cannot
be altered by tool arguments; two scheduled jobs (`jobs.schedule`) drive the
durable queue drain (every 5 minutes) and memory re-embedding (hourly, over
companies the plugin has actually served). Capability-aware routing
(src/workforce/capability-routing.ts) maps required capabilities and task
descriptions onto the approved org template's departments and roles — routing
never promises a capability a profile lacks. The autonomous development
workflow (src/workflow/dev-workflow.ts) runs the lifecycle over REAL provider
work: capability-routed plan → concurrent role-assigned subtasks through the
workforce's admission gates (tool scope, budgets, idempotency ledger) →
verification through an injectable executor (absent = honestly
"pending-executor", never a fabricated pass) → review generation → reviewable
change set; merge/publish is approval-gated (a request is created; the
workflow itself never merges). Roles are configurable
(workflow.devRoles + runtime.devWorkflowStatePath), defaulting to the ten
required roles. The hub gains routeAndGenerateText: the engine selects and
admits exactly as before, and the generated content is returned for the
tools and workflow.
