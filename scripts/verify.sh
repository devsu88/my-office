#!/usr/bin/env bash
# The single verification command (CLAUDE.md): must exit 0 before any task is reported done.
# Shared by CLAUDE.md, AGENTS.md and the verifier subagent so there is one copy. Needs no models.
# Expects installed dependencies (uv syncs the backend itself; frontend: `npm ci` once).

# nvm.sh breaks under `set -u`, so pick the Node version from .nvmrc before strict mode.
# Without nvm (e.g. a CI runner with Node already set up) the `node` on PATH is used.
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
want="v$(cat .nvmrc)"
if [[ -s "$HOME/.nvm/nvm.sh" ]]; then
  # shellcheck source=/dev/null
  source "$HOME/.nvm/nvm.sh"
  nvm use --silent >/dev/null 2>&1 || { echo "nvm use failed: run 'nvm install' ($want)" >&2; exit 1; }
fi
set -euo pipefail
have="$(node --version 2>/dev/null || echo none)"
[[ "$have" == "$want" ]] || { echo "Node $want required (.nvmrc), found $have" >&2; exit 1; }

echo "== CLAUDE.md and AGENTS.md in sync"
diff <(tail -n +4 CLAUDE.md) <(tail -n +4 AGENTS.md)

echo "== backend: tests, lint, format"
(cd backend && uv run pytest -q && uv run ruff check . ../scripts && uv run ruff format --check . ../scripts)

echo "== frontend: lint, tests, build, end-to-end (needs Google Chrome)"
(cd frontend && npm run lint && npm test && npm run e2e)  # e2e builds first

echo "== verify: OK"
