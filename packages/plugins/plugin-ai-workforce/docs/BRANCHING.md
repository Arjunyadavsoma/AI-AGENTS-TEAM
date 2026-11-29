# Branching strategy

Approved baseline: **upstream tracking + weekly merges + phase branches**,
with the upstream default branch identified in Phase 1 (`master`) as the
merge source.

## Remotes

| Remote | URL | Purpose |
| --- | --- | --- |
| `origin` | `https://github.com/paperclipai/paperclip.git` | Upstream Paperclip (verified at commit `629281b1e8a4bae014d682a99aa6cd790508414d`, branch `master`, clean tree). |
| `project` | *to be added by the owner* | The project's own repository for pushes/PRs. One-time setup: `git remote add project <url> && git push project phase/2-foundation`. |

Phase 1 deliberately created no remotes beyond `origin`, no branches and no
commits (read-only investigation boundary). Phase 2 creates the first phase
branch; the `project` remote is the only outstanding repository decision and
does not block any phase work — the branch history is complete locally.

## Phase branches

Branches are cut from the approved baseline and named after the phase, in
line with the phase plan:

```
phase/2-foundation      <- current (cut from master @ 629281b)
phase/3-provider-hub
phase/4-routing-credentials
phase/5-memory
phase/6-research
phase/7-workforce
phase/8-approvals
phase/9-observability
phase/10-deployment
phase/11-hardening
```

Rules (from the approved master rules):

- One phase per branch; phases are never merged together to move faster.
- Each phase ends with a phase report and **waits for explicit approval**
  before the next phase branch is cut.
- No force-push, no history rewrites on shared branches.
- Reviewable commits: conventional-commit style (`feat(platform): ...`,
  `docs(platform): ...`), each passing typecheck and the relevant tests
  before being committed.
- Release notes and migration history are maintained per phase (the phase
  completion reports).

## Weekly upstream merge

Upstream is very active (the baseline commit itself is PR #23160), so the
fork delta must stay small and plugin-shaped:

```bash
git fetch origin
git checkout phase/<n>-<name>
git merge origin/master          # resolve conflicts in OUR files only,
                                 # by construction: upstream files are untouched
# gates before pushing/continuing:
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @paperclipai/plugin-ai-workforce run typecheck
corepack pnpm --filter @paperclipai/plugin-ai-workforce exec vitest run
# plus the baseline suites (see scripts/local-ci.sh)
```

Because the platform lives in its own package and never edits upstream files
(except additive, reviewed changes like the root `vitest.config.ts` project
entry and `.env.example` section), merge conflicts are expected only in
those two additive spots.

## Upstream PR candidates

Generally useful improvements go upstream as PRs instead of living in the
fork (approved policy). Known candidates from the phase plan: the provider
enum extension (`packages/shared/src/ai-connections.ts`) and pool-profile
provider enum (`ai-connection-router.ts`), each filed only after the
plugin-first fallback proves insufficient in practice.
