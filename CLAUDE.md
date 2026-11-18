# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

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
   then make it pass without editing the test. Run the test/lint commands and confirm they pass
   before reporting a task done; report failures verbatim.
5. **Review** — the agent that wrote the code does not approve it; the user approves merges.

When Claude repeats the same mistake twice, add a correction to this file. Keep this file under a page.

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

None yet — add build/test/lint commands here as soon as code exists.
