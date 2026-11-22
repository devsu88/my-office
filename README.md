# my-office

A local-first document assistant. You upload PDFs, `.txt` and `.md` files, ask questions in Italian,
and get answers grounded **only** in your documents, each with a citation (file and page) that
opens the original. Everything runs on your machine: the language model and the embedding model
are served by [llama.cpp](https://github.com/ggml-org/llama.cpp), and the only network access is
the one-time model download.

Inspired by [mfranzon/local-office](https://github.com/mfranzon/local-office); this is an
independent implementation. The UI is in Italian only.

## What it does

- Indexes digital PDFs (scans are not supported yet), `.txt` and `.md` files, up to 50 MB each.
  Text files may be UTF-8, UTF-16 with a BOM, or Windows-1252.
- Hybrid search (SQLite FTS5 plus vector search with sqlite-vec) over page-sized chunks.
- Streams the answer, with numbered citations such as `[1] fattura.pdf, p. 2`. Clicking a citation
  opens the PDF at that page. When the documents don't hold the answer, it says so.
- Saves conversations: reopen one and continue it, with follow-up questions.

## Requirements

Developed and tested on Ubuntu 20.04 with an RTX 2070 (8 GB VRAM), 16 GB RAM and CUDA 12.2.

- An NVIDIA GPU with the CUDA toolkit (`nvcc`) to build llama.cpp.
- About 3.4 GB of disk for the two models, plus a few hundred MB for the llama.cpp build.
- [uv](https://docs.astral.sh/uv/) and Python 3.12 or newer.
- Node 22.12 or newer. The repo pins Node 26.12.1 in `.nvmrc`; with [nvm](https://github.com/nvm-sh/nvm)
  run `nvm install && nvm use` in the repo root.
- Google Chrome, only for the end-to-end tests.

## Setup

```bash
# 1. Build llama-server with CUDA into vendor/bin (deletes the build intermediates afterwards).
scripts/build_llama.sh

# 2. Download the models into models/ (about 3.4 GB). It shows the sizes and asks to confirm.
scripts/download_models.sh

# 3. Install the backend and build the frontend.
(cd backend && uv sync)
(cd frontend && nvm use && npm ci && npm run build)
```

The models are Qwen3.5-4B (Q4_K_M, 2.7 GB) for chat and Qwen3-Embedding-0.6B (Q8_0, 0.6 GB) for
embeddings, both Apache-2.0. `vendor/` and `models/` are not committed.

## Run

Start the model servers in one terminal (chat on `127.0.0.1:8081`, embeddings on `127.0.0.1:8082`;
Ctrl-C stops both):

```bash
scripts/serve-models.sh
```

Start the app in another:

```bash
cd backend && uv run uvicorn app.main:app --host 127.0.0.1 --port 8000
```

Open <http://127.0.0.1:8000>, upload your documents on the **Documenti** page, wait for them to
become **Pronto**, then ask on the **Chat** page. The backend serves the built frontend from
`frontend/dist`.

Your data (the SQLite database and the uploaded files) lives in `~/.local/share/my-office`.

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `DATA_DIR` | `~/.local/share/my-office` | Where the database and uploaded files are kept |
| `EMBED_URL` | `http://127.0.0.1:8082` | The embedding llama-server |
| `CHAT_URL` | `http://127.0.0.1:8081` | The chat llama-server |

The two URLs must point to the local machine: the backend refuses to start with anything else, so
documents can't be sent to another host by mistake. `scripts/serve-models.sh` also reads
`LLAMA_SERVER`, `MODELS_DIR`, `CHAT_PORT` and `EMBED_PORT`.

## Development

- Dev servers: `cd backend && uv run uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload`
  and `cd frontend && npm run dev` (Vite proxies `/api` to port 8000).
- **One command checks everything**: `scripts/verify.sh`. It checks that `CLAUDE.md` and `AGENTS.md`
  agree, runs the backend tests and ruff, then the frontend lint, Vitest, build and the Playwright
  end-to-end tests. It needs no models: the tests use a fake chat model and a fake embedder.
- **Quality check with the real models** (needs `scripts/serve-models.sh` running): start a backend
  on a throwaway data directory and run the evaluation, which asks 10 questions over the sample
  documents plus out-of-scope messages (greetings, off-topic, questions to the assistant, not in the
  documents), follow-ups and questions after chit-chat.

  ```bash
  DATA_DIR=$(mktemp -d) uv run --project backend uvicorn --app-dir backend app.main:app --port 8765 &
  uv run scripts/eval.py --base-url http://127.0.0.1:8765
  kill %1   # stop the throwaway backend
  ```

  The target is at least 8 of 10 correct answers with the right page, and every out-of-scope
  message refused with a fixed reply (a greeting gets the greeting, an unrelated question the
  off-topic reply, a question to the assistant its own reply, a question the documents cannot
  answer "not found"). `samples/` holds the Italian sample documents;
  `uv run scripts/make_samples.py` regenerates them.

## Layout

| Path | Contents |
|---|---|
| `backend/` | FastAPI app (`app/`) and its tests (`tests/`) |
| `frontend/` | React and Vite single-page app, Vitest tests, Playwright tests (`e2e/`) |
| `scripts/` | llama.cpp build, model download and serving, `verify.sh`, the evaluation |
| `samples/` | The Italian sample documents (the evaluation's golden questions are in `scripts/eval/`) |
| `intent/`, `spec/`, `plan/` | The intent, specification and plan the project was built from |

## How it was built

The project follows the [AI-native SDLC playbook](https://claude.com/resources/articles/the-ai-native-sdlc-playbook)
with Claude Code: intent, then spec, plan, build with tests, and review. `CLAUDE.md` and
`AGENTS.md` (kept identical) tell coding agents how to work in the repo, `REVIEW.md` is the review
policy, and `.claude/agents/verifier.md` is a subagent that runs the checks and the real app on a
branch before it is merged.

## Not supported yet

OCR for scanned PDFs and photos, Word, Excel and PowerPoint files, folder sync, several users, and
UI languages other than Italian.
