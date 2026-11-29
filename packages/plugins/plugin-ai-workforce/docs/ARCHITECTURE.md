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

