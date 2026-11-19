#!/usr/bin/env bash
# The single verification command (CLAUDE.md): must exit 0 before any task is reported done.
# Shared by CLAUDE.md, AGENTS.md and the verifier subagent so there is one copy. Needs no models.
# Expects installed dependencies (uv syncs the backend itself; frontend: `npm ci` once).

# nvm.sh breaks under `set -u`, so pick the Node version from .nvmrc before strict mode.
# Without nvm (e.g. a CI runner with Node already set up) the `node` on PATH is used.
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
if [[ -s "$HOME/.nvm/nvm.sh" ]]; then
  # shellcheck source=/dev/null
  source "$HOME/.nvm/nvm.sh" && nvm use --silent || exit 1
fi
set -euo pipefail

echo "== CLAUDE.md and AGENTS.md in sync"
diff <(tail -n +4 CLAUDE.md) <(tail -n +4 AGENTS.md)

echo "== backend: tests, lint, format"
(cd backend && uv run pytest -q && uv run ruff check . ../scripts && uv run ruff format --check . ../scripts)

echo "== frontend: lint, tests, build"
(cd frontend && npm run lint && npm test && npm run build)

echo "== verify: OK"
