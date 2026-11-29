#!/usr/bin/env bash
# Local mirror of the platform CI lane: everything Phase 2 asks CI to run for
# this package plus the baseline suites, executed locally. Run from any
# directory inside the repository:
#
#   bash packages/plugins/plugin-ai-workforce/scripts/local-ci.sh
#
# Requires pnpm on PATH (see docs/TROUBLESHOOTING.md if only corepack is
# available).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

echo "==> workspace link preflight"
pnpm run preflight:workspace-links

echo "==> install (frozen lockfile)"
pnpm install --frozen-lockfile

echo "==> typecheck (platform package)"
pnpm --filter @paperclipai/plugin-ai-workforce run typecheck

echo "==> platform package tests"
pnpm --filter @paperclipai/plugin-ai-workforce exec vitest run

echo "==> baseline suite: @paperclipai/shared"
pnpm --filter @paperclipai/shared exec vitest run

echo "==> baseline suite: server url-utils"
pnpm --filter @paperclipai/server exec vitest run src/url-utils.test.ts

echo "local CI: all steps passed"
