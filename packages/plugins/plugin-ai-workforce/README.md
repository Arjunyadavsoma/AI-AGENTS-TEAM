# @paperclipai/plugin-ai-workforce

AI Workforce Platform plugin for Paperclip — provider hub, quota-aware
routing, classification-gated shared memory, research tooling and workforce
collaboration, built **plugin-first** on upstream Paperclip extension points
(approved project baseline).

**Status: Phase 3 — multi-provider AI hub.** The foundation (Phase 2) plus the
provider hub: seven verified provider adapters (Groq, Gemini, OpenRouter,
Cerebras, SambaNova, Mistral, Ollama), the model registry, health tracking
with circuit breakers, fail-closed paid-provider authorization, and the
Provider Hub administration page:

| Phase | Adds | Status |
| --- | --- | --- |
| 2 | Plugin skeleton, config system, db foundation, docs | done |
| 3 | Provider AI Hub (7 adapters, registry, health, paid authorization, Provider Hub UI) | **this release** |
| 4 | Credential registry + routing engine | not started |
| 5 | Shared memory + classification-gated embeddings | not started |
| 6 | Research backend interface + first backend | not started |
| 7 | Workforce org templates + collaboration | not started |
| 8 | Approval policies + autonomy enforcement | not started |
| 9 | Observability + budget analytics | not started |
| 10 | Hosting/deployment (hosting stays undecided until then) | not started |
| 11 | Security hardening + production validation | not started |

## Quick start

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @paperclipai/plugin-ai-workforce run typecheck
corepack pnpm --filter @paperclipai/plugin-ai-workforce exec vitest run
```

Full local CI (install preflight, typecheck, platform tests, baseline suites):

```bash
bash packages/plugins/plugin-ai-workforce/scripts/local-ci.sh
```

## Documentation

- [docs/PROVIDERS.md](docs/PROVIDERS.md) — the provider hub: verified facts
  and free-tier table (2026-11-29), capability matrix, quota scopes,
  per-provider reference, error handling, paid-activation policy.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — extension-point map: what
  goes where, and which upstream mechanism each platform capability rides.
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md) — every `AWP_*` variable, the
  config file format, precedence, and the secrets policy.
- [docs/SETUP.md](docs/SETUP.md) — environment setup, database modes
  (embedded, local Docker, Neon pooled/direct), commands.
- [docs/BRANCHING.md](docs/BRANCHING.md) — remotes, phase branches, weekly
  upstream merges.
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) — common failures and
  fixes.

## What is deliberately NOT here

- No credential registry, routing engine, memory tables or research
  infrastructure — those belong to Phases 4–9 and are added incrementally.
- No second storage path, no second queue, no parallel connection model —
  upstream mechanisms are reused (see ARCHITECTURE.md for the mapping).
- No secrets in configuration — structurally impossible; see CONFIGURATION.md.
- No automated live provider calls in tests — deterministic mocks only; live
  smoke tests require explicitly supplied authorized credentials
  (see PROVIDERS.md).
