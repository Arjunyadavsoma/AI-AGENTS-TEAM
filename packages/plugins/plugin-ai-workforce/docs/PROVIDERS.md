# Provider hub: verified facts, capabilities, and policy (Phase 3)

Everything in this document was verified against the listed official
documentation on **2026-11-29** (verification date carried in every provider
definition in `src/providers/definitions.ts`). Two corrections to the Phase 1
assumptions came out of that verification, both from official docs:

- **SambaNova has a genuine free tier** (no payment method required).
- **Cerebras requires a verified payment method for ANY API access** — its
  "free credit" is gated behind a payment method, so it stays paid opt-in.
  **Mistral's API keys require billing activation** — no free API tier exists.

Never assume a provider has a permanent free tier. Free-tier status is stored
per model, re-derived at discovery time, and `unknown` means "not eligible"
under the zero-cost policy.

## Phase 3.1 re-verification and live-test status (2026-11-29)

All source URLs were re-opened during independent verification. Confirmations
and corrections:

- **Cerebras, OpenRouter, Mistral, Ollama**: confirmed exactly (payment-method
  gate, 20 RPM / 50 RPD vs 1000 RPD free-model limits, billing activation
  requirement, local no-auth endpoint).
- **Groq**: refined — the rate-limits page now shows a single table (30 RPM /
  1K RPD / 8K TPM / 200K TPD for gpt-oss models) labeled "base limits for the
  Developer plan", and no longer shows the conflicting 250K TPM variant; the
  page never explicitly states the numbers apply to the free tier, so exact
  free-tier limits remain UNKNOWN and 429s are handled at runtime.
- **SambaNova**: confirmed; the 25-API-key cap is per user and its actual
  source is the API-keys page (https://docs.sambanova.ai/docs/en/get-started/api-keys-urls.md
  — "Each user can generate and use up to 25 API keys"), not the rate-limits
  page. Keys never multiply quota.
- **Gemini**: transport caveat — the official function-calling page now
  documents the new Interactions API (typed inputs, no `contents`/`role`
  shape) and no longer shows a generateContent function-calling round-trip.
  The adapter's basic generation/streaming/models calls use the still-
  documented generateContent endpoints, but its multi-turn tool-result wire
  shape is UNVERIFIED against current official examples; verify against the
  live API or migrate to the Interactions API before production tool use.

### Live-test status (Phase 3.1)

| Provider | Live smoke | Reason |
| --- | --- | --- |
| Groq | **BLOCKED** | no credential supplied in the environment |
| SambaNova | **BLOCKED** | no credential supplied |
| Gemini | **BLOCKED** | no credential supplied |
| OpenRouter | **BLOCKED** | no credential supplied |
| Ollama | **BLOCKED** | no local endpoint (127.0.0.1:11434 refused) |
| Cerebras, Mistral | not attempted (by design) | paid-disabled: no accounts, no payment methods, no paid requests — ever |

No live provider request was made or fabricated. All adapter behavior is
covered by deterministic mock tests (189 platform tests); the paid-authorization
CLI was smoke-tested against a real temp store (grant → verify → audit →
tamper detection, exit codes checked). When real keys are installed, the
Provider Hub's Test connection / Refresh models actions exercise the identical
code paths.

### Phase 3.1 hardening (from the independent review)

- The guarded `generate()` entry now checks paid authorization **with the
  model id** — a model-scoped grant can no longer be escaped by selecting a
  different model on the same paid provider.
- Authorization-store writes are serialized (in-process + cross-process lock
  file with stale-lock recovery); concurrent grants/revokes from CLI and
  worker can never lose updates.
- The audit trail is a signed hash chain plus a signed file seal: entry
  modification/insertion breaks the chain at the first affected index, and
  tail truncation (deleting the last events) breaks the seal. `cli.js audit`
  exits 1 on any tamper.
- **Runtime finding (host integration)**: the page-slot `routePath` must be a
  single lowercase segment (host manifest rule, validated at install) — fixed
  from the two-segment route that install rejected. And the host does not
  pass the server environment into plugin workers, so the env-based
  credential bridge cannot resolve provider keys under the host: credentials
  must flow through the host's secrets infrastructure (Phase 4 credential
  registry — required, not optional, for any live provider call).

## Architecture

```
ProviderHubService                (hub/service.ts — assembles everything)
 ├─ ProviderHubPage (UI)          plugin page slot, reads `providers` data,
 │                                actions: test-connection / set-provider-enabled /
 │                                refresh-models (real backend logic, no dead buttons)
 ├─ adapters (7)                 AIProviderAdapter implementations
 │    ├─ OpenAICompatibleAdapter  base: Groq, OpenRouter, Cerebras, SambaNova,
 │    │                           Mistral, Ollama (verified compatible APIs)
 │    └─ GeminiAdapter            native generateContent API (full fidelity)
 ├─ ModelRegistry                 verified snapshots + discovery + overrides;
 │                                conservative free-tier classification
 ├─ ProviderHealthTracker         circuit breakers + rate-limit cooldowns
 ├─ EnvCredentialResolver         per-call credential resolution, masked previews
 ├─ PaidAuthorizer                fail-closed signed authorizations (paid only)
 └─ activation store              audited runtime enable/disable
```

Generation flows through the guarded entry `ProviderHubService.generate()`:
model existence → routing eligibility (six separate concepts, below) → paid
execution guard → model capability check → circuit gate → adapter call →
health recording.

## Capability matrix (provider level)

| Provider | Generation | Streaming | Tool calling | Structured output | Discovery | Health | Class |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Groq | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | free |
| Gemini | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | free |
| OpenRouter | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | free (model-level `:free` rule) |
| Cerebras | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | paid |
| SambaNova | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | free |
| Mistral | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | paid |
| Ollama (local) | ✓ | ✓ | ✓ | ✓ | ✓ (native `/api/tags`) | ✓ (native `/api/version`) | free-local |

Embeddings are deliberately **not** in Phase 3: they ride the separate
approved embedding architecture behind the data-classification gate (Phase 5).

## Free-tier verification table (2026-11-29)

| Provider | Free tier | Free limits (published) | Quota scope | Payment required | Data use (free tier) |
| --- | --- | --- | --- | --- | --- |
| Groq | yes | exact numbers UNKNOWN — page lists 30 RPM / 1K RPD / 8K TPM / 200K TPD as "Developer plan base limits" but never states they apply to the free tier (re-verified 2026-11-29); detect 429s at runtime | **organization** — keys share the org quota | no (upgrade requires payment) | no training (Services Agreement §4.2) |
| Gemini | yes | exact free RPM/TPM/RPD not published (per-project, viewable in AI Studio); resets midnight Pacific | **project** | no | **trains on content** + human reviewers → classification gate: public tier only |
| OpenRouter | yes (`:free` models) | 20 RPM / 50 RPD (no credits) or 1000 RPD (≥10 credits purchased) | **account** — extra keys do NOT raise limits | no | no training by default (opt-in) |
| Cerebras | **no** | payment-gated $5 one-time credit (expires 30 days); trial-tier limits only while credit lasts | **organization** | **yes** (any API access) | no training |
| SambaNova | yes | gpt-oss-120b / gemma-4-31B-it: 20 RPM / 20 RPD / 200K tokens/day; MiniMax / GLM limits unpublished → `unknown` | **account** (per user: up to 25 keys share one budget) | no | no training (Customer Content) |
| Mistral | **no** | — | **account** | **yes** (billing activation for API keys) | training possible unless opted out |
| Ollama | local, unlimited | local requests never leave the machine | local | no (cloud is pay-per-token, not used) | n/a (local) |

## Per-provider reference

Each entry: implementation status · test status · free-tier status · quota
scope · required credentials · known restrictions · official documentation ·
verification date.

### Groq — `openai/gpt-oss-120b`, `openai/gpt-oss-20b` (131,072 ctx)
- Implementation: **complete** (OpenAI-compatible base; `api.groq.com/openai/v1`)
- Tests: 13 adapter/hub tests (serialization, parsing, errors, streaming,
  tool calls, discovery, health, credential handling)
- Free tier: yes (exact rate limits unknown — see table)
- Quota: organization-level — multiple keys share one quota, never treated as
  independent pools
- Credential: `GROQ_API_KEY` (bearer)
- Restrictions: `logprobs`/`top_logprobs`/`logit_bias`/messages `name`
  rejected (dropped by the adapter); org-level quotas
- Docs: https://console.groq.com/docs/overview (also /docs/models,
  /docs/rate-limits, /docs/openai, /docs/billing-faqs, /docs/legal/services-agreement)
- Verified: 2026-11-29

### Gemini (Google Generative Language API) — gemini-4-hydrogen, gemini-3.8/3.6-flash, 3.5/3.1-flash-lite (free); gemini-4-carbon/argon/neon (paid)
- Implementation: **complete** (native `generateContent` /
  `streamGenerateContent?alt=sse` / `models`; `x-goog-api-key` auth)
- Tests: 9 adapter tests (native serialization incl. function calls/results
  and responseSchema sanitization, streaming, discovery with free-tier
  classification, Google error normalization, health)
- Free tier: yes, per project — **free-tier terms use submitted content to
  improve products**; the Phase 1 classification matrix restricts Gemini Free
  to public-tier content
- Credential: `GEMINI_API_KEY` (`x-goog-api-key`)
- Restrictions: JSON-Schema subset for structured outputs (unsupported
  keywords dropped); 3.x context windows not published (discovered dynamically)
- Docs: https://aistudio.google.com/docs (also /docs/models, /docs/pricing,
  /docs/rate-limits, /docs/terms, /docs/function-calling, /docs/structured-output)
- Verified: 2026-11-29

### OpenRouter — `:free`-suffixed models only are free-tier eligible
- Implementation: **complete** (OpenAI-compatible base; discovery-driven, no
  frozen catalog — 476 live entries on 2026-11-29)
- Tests: 3 adapter tests + registry/model-level rule tests
- Free tier: yes, **model-level** (`:free` suffix; eligibility re-derived at
  discovery, never hardcoded); account-level quota
- Credential: `OPENROUTER_API_KEY` (bearer)
- Restrictions: free models are rate-limited per account (50/day without
  credits); a free model today may not be free tomorrow
- Docs: https://openrouter.ai/docs/api-reference/overview (also /docs/limits,
  /docs/faq, /docs/guides/overview/models)
- Verified: 2026-11-29

### Cerebras — `gpt-oss-120b` (65k trial ctx), `qwen-3.8-27b`
- Implementation: **complete** (OpenAI-compatible base; `api.cerebras.ai/v1`)
- Tests: 3 adapter tests + paid-path guard tests (hub level)
- Free tier: **no** — verified payment method required for any API access
- Quota: organization-level
- Credential: `CEREBRAS_API_KEY` (bearer)
- Restrictions: gpt-oss-120b rejects `tools` + `response_format` together
  (enforced before any network call); paid class — **excluded from automatic
  routing; explicit signed authorization required**
- Docs: https://inference-docs.cerebras.ai/ (also /support/rate-limits.md,
  /resources/openai.md, /capabilities/tool-use.md; terms:
  https://www.cerebras.ai/terms-of-service)
- Verified: 2026-11-29

### SambaNova — `gpt-oss-120b`, `gemma-4-31B-it` (free, 128k ctx), `MiniMax-M3.1-Flash`, `GLM-5.3` (limits unknown → not free-tier eligible)
- Implementation: **complete** (OpenAI-compatible base; `api.sambanova.ai/v1`)
- Tests: 2 adapter tests + definition integrity checks
- Free tier: **yes — verified** (20 RPM / 20 RPD / 200K tokens/day per account
  on the two documented models; no payment method)
- Credential: `SAMBANOVA_API_KEY` (bearer)
- Restrictions: API surface restrictions (n 1–8, penalties 0, no tools with
  n>1) are moot for this adapter's request shape
- Docs: https://docs.sambanova.ai/docs/en/get-started/quickstart.md (also
  /docs/en/models/rate-limits.md, /docs/en/models/sambacloud-models.md;
  license: https://sambanova.ai/cloud-end-user-license-agreement)
- Verified: 2026-11-29

### Mistral — `mistral-large-4-0` (1M ctx), `mistral-small-4-0-26-03`, `ministral-3-14b-25-12` (256k)
- Implementation: **complete** (OpenAI-compatible base; `api.mistral.ai/v1`)
- Tests: 3 adapter tests + paid-path guard tests (hub level)
- Free tier: **no** — API keys require billing activation (free mode covers
  only Vibe/Studio)
- Credential: `MISTRAL_API_KEY` (bearer)
- Restrictions: paid class — **never automatically selected, never a
  fallback; explicit signed authorization required**
- Docs: https://docs.mistral.ai/ (also /admin/billing-usage/usage-limits,
  /api/endpoint/chat, /inference/pricing)
- Verified: 2026-11-29

### Ollama (self-hosted) — local models via discovery (`/api/tags`); chat over `/v1/chat/completions`
- Implementation: **complete** (OpenAI-compatible chat + native discovery and
  health endpoints; default `http://127.0.0.1:11434`)
- Tests: 3 adapter tests (native tags parse, `/api/version` health, dropped
  unsupported params)
- Free tier: free-local (unlimited local usage; cloud is paid and NOT used)
- Credential: none (local requests need no key)
- Restrictions: `tool_choice`/`logit_bias`/`user`/`n` unsupported on the
  OpenAI-compatible endpoint (dropped by the adapter); a local endpoint is
  never assumed available — health checks gate usage; context windows are
  model-file dependent
- Docs: https://github.com/ollama/ollama/blob/main/docs/api.md (also
  https://docs.ollama.com/api/openai-compatibility.md, /api/introduction.md)
- Verified: 2026-11-29

## Credential configuration

Provider credentials are instance-level secrets, read per call (rotation
compatible), never stored in platform configuration, never logged, and shown
only as masked previews in the Provider Hub:

| Provider | Environment variable |
| --- | --- |
| Groq | `GROQ_API_KEY` |
| Gemini | `GEMINI_API_KEY` |
| OpenRouter | `OPENROUTER_API_KEY` |
| Cerebras | `CEREBRAS_API_KEY` |
| SambaNova | `SAMBANOVA_API_KEY` |
| Mistral | `MISTRAL_API_KEY` |
| Ollama | none |

Phase 3 resolves credentials through `EnvCredentialResolver` (the same
instance-env pattern upstream uses for its own secrets). Phase 4 layers the
full multi-key registry on Paperclip's connections/secrets infrastructure on
top of the same `CredentialResolver` interface — no adapter changes.

## Error handling

Every adapter failure normalizes to a `ProviderError` with a category that
drives behavior:

| Category | Example | Retried | Effect |
| --- | --- | --- | --- |
| `auth` | 401 | never | credential marked invalid; operator action needed |
| `permission` | 403 | never | surfaced to caller |
| `quota` | 402 (credits) | never | stops work under the budget policy |
| `rate_limit` | 429 | once (Retry-After ≤30s or backoff) | cooldown via health tracker |
| `server` | 5xx | up to 2 (exponential backoff) | counts toward circuit breaker |
| `network` | fetch failure | up to 2 | counts toward circuit breaker |
| `timeout` | deadline | **never** (may have executed; no double-spend) | surfaced |
| `invalid_request` / `not_found` | 400/422/404 | never | surfaced with the provider's message |

Circuit breaker: 5 consecutive failures open the circuit for 60s, then a
single half-open probe decides. Rate-limit cooldowns honor Retry-After.
Permanent failures (auth/permission/quota/invalid-request) are never retried
and never count as transient.

## Security and paid-activation policy

Six deliberately separate concepts (never a single `enabled` boolean):

1. **Provider availability** — adapter implemented + activation enabled
   (config default or audited runtime override)
2. **Credential validity** — configured and accepted
3. **Free-tier eligibility** — verified free/free-local, model-level
4. **Paid capability** — `credentialClass: "paid"` (Cerebras, Mistral)
5. **Human authorization** — a valid signed record (below)
6. **Automatic routing eligibility** — free-tier only; **paid providers are
   never automatically eligible, not even when enabled+credentialed+healthy
   and authorized**

Paid execution additionally requires an **explicit** provider/model selection
and a valid authorization record — there is no configuration or env path to
paid usage, and no fallback ever reaches a paid provider.

### Granting a paid authorization

```bash
pnpm --filter @paperclipai/plugin-ai-workforce run build
export AWP_PAID_AUTH_SIGNING_SECRET="<instance secret>"   # or use --secret-stdin
node packages/plugins/plugin-ai-workforce/dist/paid-authorization/cli.js grant \
  --provider cerebras --principal "owner@example" \
  --purpose "approved evaluation window" [--models gpt-oss-120b] [--ttl-seconds 604800]
```

Records are HMAC-SHA256 signed (signature covers status and revocation
data — tampering invalidates), bounded (default 7 days, hard max 30), scoped
(optionally to specific models), revocable immediately, and every
grant/revoke lands in an append-only audit trail. Without the signing
secret, paid execution is unavailable — that is fail-closed by design.

## Local testing

All provider tests run against deterministic mocks (injectable fetch) — no
keys, no network, no cost:

```bash
corepack pnpm --filter @paperclipai/plugin-ai-workforce exec vitest run
```

Live smoke tests are deliberately **not** automated: running against real
providers requires explicitly supplied, authorized credentials and conscious
quota usage. When the owner supplies keys, the same adapters can be exercised
through the Provider Hub's Test connection / Refresh models actions, which
run the identical code paths.

### Phase 4 structured quota limits

The provider definitions now carry a machine-readable `quotaLimits` field
with PUBLISHED numbers only — the quota ledger pre-blocks at these per pool:
OpenRouter 20 requests/min and 50 free-model requests/day (without purchased
credits — the 1000/day tier requires credits, a paid state never entered
automatically) and SambaNova 20 RPM / 20 requests/day / 200K tokens/day (per
user). Groq (exact free-tier numbers unpublished as free-tier-specific),
Gemini (per project, viewable in AI Studio), Cerebras and Mistral
(organization-level, payment-gated) deliberately have NO structured limits:
unknown is enforced at runtime through 429 handling — never guessed.
