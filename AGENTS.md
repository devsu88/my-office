# AGENTS.md

This file provides guidance to AI coding agents (Codex, Cursor, Gemini CLI, …) working with code in this repository.

## Project

my-office: a local-first document assistant (RAG over the user's PDFs/text with page-level citations),
inspired by [mfranzon/local-office](https://github.com/mfranzon/local-office). Write our own
implementation — do not copy upstream code. Scope lives in `intent/intent.md`.

## Development process — follow the AI-native SDLC playbook

All work follows https://claude.com/resources/articles/the-ai-native-sdlc-playbook. Each stage ends with
a committed artifact that the next stage reads; do not skip ahead.

1. **Intent** — `intent/intent.md`, written with the user, approved before commit.
2. **Design** — `spec.md` derived from the accepted intent, with testable acceptance criteria; flag
   conflicts/open questions instead of guessing.
3. **Plan** — use plan mode on the approved spec; commit `plan.md` only after the user accepts it.
   No implementation before an accepted plan. If implementation diverges, update `plan.md` in the
   same commit.
4. **Build + Test** — every change ships with tests. Bug fixes: write and commit a failing test first,
   then make it pass without editing the test. When no automated test can reproduce the bug (build
   scripts, real-model behavior), say so in the fix commit and record the manual evidence there
   (command output or measurement) — this was missed twice. Run `scripts/verify.sh` and confirm it
   passes before reporting a task done; report failures verbatim. Then run the `verifier` subagent
   (`.claude/agents/verifier.md`) in a fresh context: it runs the checks and the real app and
   reports, it never fixes. The `verifier` type loads only when Claude Code starts in this repo;
   from a parent directory, have a general-purpose agent follow that file. Don't touch the branch
   while it runs: its verdict covers one commit.
5. **Review** — before asking for a merge, review the branch diff against `main` following
   `REVIEW.md` (e.g. `/code-review`). The agent that wrote the code does not approve it; the user
   approves merges.

When Claude repeats the same mistake twice, add a correction to this file. Keep this file under a page.

Claims about model behavior (code comments, spec rationale, commit bodies, plan) say only what a
measurement shows, with its numbers; when the measurement shows a trade-off, the same text states
it. This was overclaimed twice (tasks F and G).

When a hand-written rule (a word list, a regex) decides measured cases, say how many it decides
by construction, and also measure cases on its other side, ones it could wrongly block. Missed
in task I.

`AGENTS.md` mirrors this file for other coding agents: apply every change to both files in the same
commit. Only the first three lines differ (the verification command checks this).

## Git

- One branch per stage/feature: `docs/<topic>`, `feat/<topic>`, `fix/<topic>`.
- Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
- Merge to `main` only after the user approves. Never push without explicit approval.

## Language

Everything in English: code, comments, commit messages, and playbook artifacts (intent/spec/plan).

## Constraints

- Fully local inference via llama.cpp (`llama-server`); no cloud LLM providers.
- Hardware: RTX 2070 (8 GB VRAM), 16 GB RAM, Ubuntu 20.04, CUDA 12.2.
- Disk is tight: confirm GGUF model sizes with the user before any download.
- Python via `uv`; never install torch/CUDA Python wheels in the venv.
- Tests must run without models (fake LLM and fake embedder).

## Commands

Node: the frontend needs Node ≥ 22.12 (Vite 8); the default `node` here is 22.11, so always run
`source ~/.nvm/nvm.sh && nvm use` (reads `.nvmrc`, 26.12.1) before npm commands.

Single verification command — must exit 0 before any task is reported done: `scripts/verify.sh`
(this file and `AGENTS.md` in sync, backend pytest + ruff, frontend oxlint + Vitest + build +
Playwright; no models needed, Google Chrome needed). Healthy output: `N passed`, `All checks
passed!`, `N files already formatted`, oxlint with no errors, Vitest `Tests  N passed`,
`✓ built in …`, Playwright `N passed`, `== verify: OK`.
Frontend tests: `src/*.test.ts(x)` (Vitest, jsdom, Testing Library; `fetch` is stubbed, no backend
needed). End-to-end: `e2e/*.e2e.ts` (`npm run e2e`, which builds first): the system Chrome against
`backend/tests/e2e_server.py`, the real backend with the test fakes on :8766 and a temp data dir.

- Single backend test: `cd backend && uv run pytest -q tests/test_smoke.py::test_health_returns_ok`
- Local models (one-time, needs the user's go-ahead — disk!): `scripts/build_llama.sh` →
  `scripts/download_models.sh` (asks to confirm sizes) → `scripts/serve-models.sh` (chat :8081,
  embeddings :8082, loopback only). `vendor/` and `models/` are gitignored.
- Dev servers: `cd backend && uv run uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload` and
  `cd frontend && npm run dev` (Vite proxies `/api` to :8000).
- Full app: `cd frontend && npm run build`, then run uvicorn as above: it serves the SPA from
  `frontend/dist` at http://127.0.0.1:8000. Browser checks: `playwright-cli` (skill).
- Eval (AC-11, real models): `uv run scripts/make_samples.py` regenerates `samples/` and
  `scripts/eval/golden.json` (edit the cases there, never the JSON); then start a backend with a
  throwaway `DATA_DIR=$(mktemp -d)` and run `uv run scripts/eval.py`. Target: ≥ 8/10 answered, and every out-of-scope message refused
  with one of the four fixed replies (no-answer, off-topic, about-the-assistant, greeting).
  `uv run scripts/measure_followups.py --runs 20` measures how often follow-ups keep their citations.
  `uv run scripts/measure_offtopic.py --runs 5` scores the greeting / off-topic / about-the-assistant / no-answer replies, the reactions to a refusal (AC-14) and the library reply (AC-15; it and `eval.py` skip `guida_strumenti_cli.pdf`, a follow-up-only sample);
  `--only curriculum_elena_marchi.pdf` runs it on a library of one document.
  `cd backend && uv run python ../scripts/measure_highlights.py --runs 3` scores the supporting-sentence
  pick (FR-22) against the golden set's `support` labels (`SUPPORT` in `make_samples.py`).
- Backend env: `DATA_DIR` (default `~/.local/share/my-office`: SQLite DB + uploaded files),
  `EMBED_URL` / `CHAT_URL` (defaults `http://127.0.0.1:8082` / `:8081`; non-loopback URLs
  refuse startup). Tests use `create_app(settings, FakeEmbedder(), ScriptedChat(...))` from
  `tests/conftest.py`, never the real servers.
