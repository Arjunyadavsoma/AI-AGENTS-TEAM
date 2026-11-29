# Configuration reference

The platform is configured by three layers, in precedence order (later wins):

1. **Built-in defaults** — the approved Phase 1 Rev 2 decisions, compiled into
   `src/config/schema.ts`. They can be relied on with no configuration at
   all.
2. **Configuration file** — a JSON document passed to `loadPlatformConfig()`
   by the host integration (conventionally `awp.config.json`). Non-secret
   values only; see the secrets policy below.
3. **Environment variables** — a fixed `AWP_*` allowlist, listed below.

The result is validated with zod (strict objects: unknown keys fail loudly,
including typos and secret-looking fields) and returned deeply frozen.

## Zero-cost and classification are enforced by the schema itself

These are policy decisions, not configuration options:

- `budget.zeroCostDefault` is the literal `true` and
  `budget.paidRoutingEnabled` is the literal `false`. There is **no
  representable configuration state in which paid routing is enabled**;
  `onFreeExhaustion` accepts only `queue` or `fail` — an `escalate-paid` value
  does not parse. Enabling paid usage can only happen through a deliberate
  schema change with owner approval, never a config flip.
- A provider with `credentialClass: "paid"` (Cerebras, Mistral by default)
  **cannot be enabled through configuration at all** — the schema rejects it.
  Paid activation goes through the explicit owner-approval workflow built in
  later phases.
- Unknown content defaults to the `restricted` classification tier (the most
  restrictive); the four canonical tiers (`public`, `internal`,
  `confidential`, `restricted`) are always present — partial tier maps are
  merged with the approved matrix, and a config that removes one does not
  parse. A `never`/`deferred` tier with eligible providers does not parse.

## Environment variables (complete allowlist)

| Variable | Effect |
| --- | --- |
| `AWP_PROVIDER_GROQ_ENABLED` / `_GEMINI_` / `_OPENROUTER_` / `_CEREBRAS_` / `_SAMBANOVA_` / `_MISTRAL_` / `_OLLAMA_` | Enable a provider in configuration. All default to `false`. Values `true`/`1`/`false`/`0`. Enabling a **paid**-class provider this way is rejected by the schema. |
| `AWP_FEATURE_MEMORY` / `_RESEARCH` / `_WORKFORCE` / `_APPROVALS` / `_OBSERVABILITY` | Feature flags; all default `false` until their phase ships. |
| `AWP_DATABASE_POOLED_URL` | Pooled connection string for application traffic (Neon `-pooler` endpoint, port 6543). |
| `AWP_DATABASE_DIRECT_URL` | Direct connection string for migrations/DDL (Neon direct endpoint, port 5432). |
| `AWP_DATABASE_PREPARED_STATEMENTS` | `auto` (default) / `enabled` / `disabled`. `auto` disables protocol-level prepared statements on pooled endpoints (transaction-mode poolers don't support them). |
| `AWP_DATABASE_SSL` | `auto` (default) / `require` / `disable`. `auto` requires TLS for remote endpoints. |
| `AWP_CLASSIFICATION_DEFAULT_TIER` | One of `public`, `internal`, `confidential`, `restricted`. Defaults to `restricted`. |
| `AWP_WORKER_HOSTING` | `undecided` (default) / `self-hosted` / `home-server` / `free-tier-cloud` / `managed`. Stays `undecided` until the Phase 10 hosting decision. |
| `AWP_BUDGET_ON_FREE_EXHAUSTION` | `queue` (default) / `fail`. There is no paid-escalation value by design. |
| `AWP_PROVIDER_STATE_PATH` | File path of the audited runtime provider-activation store. Default: `~/.paperclip/awp/provider-state.json`. |
| `AWP_PAID_AUTHORIZATION_STORE_PATH` | File path of the paid-authorization store. Default: `~/.paperclip/awp/paid-authorizations.json`. |
| `AWP_PAID_AUTH_SIGNING_SECRET` | Instance secret for signing paid authorizations. Allowlisted but **never mapped into configuration** — read directly by the authorization CLI/authorizer only; without it, paid execution is unavailable (fail closed). |

Any other `AWP_*` variable in the environment throws an `UnknownEnvVarError`
listing the allowlist, so typos never pass silently.

Provider credentials (`GROQ_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`,
`CEREBRAS_API_KEY`, `SAMBANOVA_API_KEY`, `MISTRAL_API_KEY`) are **not**
`AWP_*` variables and never part of this configuration: they are instance
secrets resolved per call — see `docs/PROVIDERS.md`.

### Model overrides

The `models` section pins or corrects model facts without a code change
(applied over verified snapshots and discovery; unknown models get
conservative entries with capabilities defaulting to unsupported):

```json
{
  "models": {
    "groq": [{ "modelId": "openai/gpt-oss-120b", "contextWindow": 131072 }]
  }
}
```

## Configuration file format

The file is a JSON document mirroring the schema. Example (partial — every
section defaults, so an empty file is valid):

```json
{
  "providers": {
    "groq": { "enabled": false, "note": "verify free tier before enabling" }
  },
  "features": { "memory": false },
  "classification": {
    "defaultTier": "restricted",
    "tiers": {
      "public": { "externalProcessing": "allowed", "eligibleEmbeddingProviders": ["gemini-free"] }
    }
  },
  "worker": { "hosting": "undecided" },
  "database": { "preparedStatements": "auto", "ssl": "auto" }
}
```

`providers` and `classification.tiers` are merged over the approved defaults
(a partial file never drops the other providers or the other three tiers).

## Secrets policy

Secrets never enter this configuration — the rule is enforced three ways:

1. **Structurally**: there is no field for a provider credential, token or
   key anywhere in the schema. Provider credentials live only in Paperclip's
   encrypted secrets store via connections (see `docs/SETUP.md`).
2. **Key scan**: `loadPlatformConfig()` walks the whole file and throws
   `SecretInConfigError` for any key matching
   `(secret|password|passphrase|api[-_]?key|token|credential|private[-_]?key)`
   at any depth — before schema parsing.
3. **Strict objects**: any unrecognized key (including secret-looking ones)
   fails validation instead of being silently stripped.

Database URLs may contain inline credentials (`postgres://user:pass@...`) —
that is the standard Postgres URL convention and matches how upstream
handles `DATABASE_URL`; treat the file/env holding them accordingly.

## Defaults table (approved Phase 1 Rev 2 decisions)

| Area | Default |
| --- | --- |
| Providers | all seven disabled; Cerebras + Mistral `paid`; Ollama `free-local` |
| Features | all off |
| Budget | zero-cost, paid routing disabled, exhaustion → queue |
| Classification | default tier `restricted`; public → Gemini Free / Cloudflare / OpenRouter-free / Jina; internal → Cloudflare only; confidential → deferred (keyword-only); restricted → never external |
| Worker | hosting undecided, outbound-only, 2 per credential / 1 per agent |
| Database | prepared statements auto, ssl auto |
| Storage | upstream storage service |

## Phase 4 — credentials and routing

Credential bindings and the routing section come from the HOST plugin
configuration (the plugin's settings in the Paperclip UI, declared in the
manifest's `instanceConfigSchema`), never from the configuration file: the
loader's secret-key guard rejects credential-shaped keys in files by design,
and no AWP_* environment variable can express them. Shape:

```json
{
  "credentials": [
    {
      "id": "work",
      "providerId": "groq",
      "label": "Groq — work account",
      "poolId": "groq:org-work",
      "secretRef": { "type": "secret_ref", "secretId": "…" },
      "enabled": true
    }
  ],
  "routing": {
    "strategy": "free-first",
    "weights": { "groq": 10 },
    "priorities": { "gemini": 1 },
    "maxConcurrentPerCredential": 2,
    "maxConcurrentPerPool": 4,
    "maxCandidates": 3
  }
}
```

Pool rule: credentials from the SAME organization/project/account MUST share a
`poolId` (shared limits — keys never multiply capacity). Separate accounts use
separate pool ids and are separate, legitimate capacity. Strategies:
free-first (default), local-first, round-robin, weighted, priority,
capability, latency, least-used, most-quota, explicit. `runtime.routingLogPath`
(default `~/.paperclip/awp/routing-decisions.jsonl`) persists routing
decisions and usage events append-only.

## Phase 5 — shared memory

`features.memory` ships enabled (Phase 5); memory actions stay unavailable
with explicit guidance until a database URL is configured
(AWP_DATABASE_POOLED_URL for traffic, AWP_DATABASE_DIRECT_URL for
migrations — Neon is the verified pgvector host; without pgvector the store
uses the portable real[] + in-process cosine path). Settings:

- `memory.localEmbeddingOptIn` (default false): confidential-tier content may
  use LOCAL (Ollama) embeddings — never an external provider. Restricted-tier
  content is never embedded, opt-in or not.
- `memory.defaultTtlDays` (default 180): record lifetime; records past their
  expiry are swept by the memory-sweep action.
- `memory.recallK` (default 8): default recall result size.

Worker actions: memory-remember / memory-recall / memory-edit /
memory-delete / memory-reembed / memory-sweep, plus the memory-stats data
key. Records returned through the bridge never carry vectors.

## Phase 6 — research infrastructure

`features.research` ships enabled (Phase 6). Backends (in order):
`research.searxngUrl` (a self-hosted SearXNG base URL — takes precedence)
and the Jina free tier (JINA_API_KEY, the same key as Jina embeddings).
Fail-closed with clear guidance when neither is configured. Settings:
`research.maxSources` (default 12), `research.maxSubqueries` (default 4);
`runtime.researchRecordPath` (default ~/.paperclip/awp/research-records.jsonl)
persists records append-only. Worker actions: research-run (query +
optional subqueries), research-list; research-stats data key.

## Phase 7 — workforce

`features.workforce` ships enabled (Phase 7). The org template (6
departments, 24 roles) instantiates per company on demand via the
workforce-instantiate action; profiles carry explicit tools, budgets
(request ceilings), memory access and task boundaries. Worker actions:
workforce-instantiate, workforce-profiles, workforce-create-task,
workforce-execute-task (admission-gated free-tier generation with an
idempotent step key — replays never duplicate the external action) and
workforce-status, plus the workforce-stats data key.
`runtime.workforceStatePath` (default ~/.paperclip/awp/workforce-state.json)
persists profiles, tasks and the durable admission ledger (atomic writes,
owner-only permissions).

## Phase 8 — approvals

`features.approvals` ships enabled (Phase 8). The policy engine allows
internal work autonomously and gates the seven sensitive action classes;
the workforce admission path enforces the gate server-side. Worker actions:
approval-request, approval-decide, approval-check; approvals data key
serves the approval center panel (requests + tamper-evident audit status).
`runtime.approvalStorePath` (default ~/.paperclip/awp/approvals.json)
persists requests and the chained, sealed audit trail (atomic writes,
owner-only permissions).

## Phase 9a — API Key Vault

Settings → AI Providers → API Key Vault (company settings page). The vault
page manages provider credentials end-to-end: create (values go only to the
host vault — AES-256-GCM at rest), masked listing with lifecycle metadata,
real test connections, deletion (unbind + optional secret removal) and
guided rotation. The plugin's company-scoped config carries secret_ref
bindings only; the worker re-reads config per request so credential changes
apply without restarts. The approval signing secret binds the same way
(approvals.signingSecretRef, format secret-ref).

## Phase 9b — Operations dashboard

features.observability stays config-gated; the Operations page ships at
/<companyPrefix>/operations via the `operations` data key (real service
state: providers, credentials, routing, quota pools, workforce, research,
approvals — unavailable surfaces marked honestly).

## Phase 10 — reliability

Durable task queue (runtime.taskQueuePath, default
~/.paperclip/awp/task-queue.jsonl): retries with capped backoff, dead-letters
after max attempts (default 3), crashed-worker claims expire by lease,
restart recovery replays the full log. Backup/restore: backup-create writes
an archive of every durable state file to ~/.paperclip/awp/backups/;
backup-restore writes it back after preserving the current state as a
pre-restore safety copy (restore is reversible; cross-plugin archives are
rejected).

## Phase 12 — native integration and workflow configuration

workflow.devRoles (plugin config): per-role department overrides for the ten
default dev-workflow roles + maxConcurrentSubtasks (default 3). The
verification stage needs an executor injected by the host agent environment;
without one workflows report verification-pending. Scheduled jobs
(queue-drain */5, memory-reembed hourly) require the jobs.schedule
capability. Deploy: packages/plugins/plugin-ai-workforce/deploy/ (env
template + staging/rollback guide; the host root Dockerfile and docs/deploy/
cover the host stack).
