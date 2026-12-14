# my-office

Private AI for your paperwork: documents and cited answers, all running locally with llama.cpp.

You upload PDFs, `.txt` and `.md` files, ask questions in Italian, and get answers grounded **only**
in your documents, each with a citation (file and page) that opens the original. The only network
access is the one-time model download.

> **Early stage.** A personal prototype, tested on one machine: Ubuntu 20.04, RTX 2070 (8 GB VRAM),
> 16 GB RAM. Small local models make mistakes: every answer cites its source so you can check it.

Inspired by [mfranzon/local-office](https://github.com/mfranzon/local-office); this is an
independent implementation. The UI is in Italian only.

![A cited answer in the single-column chat, with numbered citations and source cards](docs/screenshots/chat.png)

![The documents page: collections, upload, indexing state and document actions](docs/screenshots/documents.png)

![The in-app document preview: extracted text, clearly labelled as not the rendered PDF page](docs/screenshots/preview.png)

## What it does

- **Collections.** Organize documents and conversations into separate collections (starting from the default **Generale** collection): search, citations, suggested questions, and conversation history stay strictly scoped to the active collection. Deleting a collection moves its documents and conversations safely to **Generale**.
- **Documents.** Drag and drop or pick digital PDFs (scans are not supported yet), `.txt` and `.md` files, up to 50 MB each. Text files may be UTF-8, UTF-16 with a BOM, or Windows-1252. Indexing shows real stages (**In coda → Lettura del documento → Indicizzazione → Pronto / Errore**) with no fabricated percentages, and failed documents can be retried with **Riprova**.
- **Ask.** Single-column chat with streams token by token, numbered inline citations `[n]`, numbered source cards, and a calm **Informazione non trovata nei documenti** card when the documents do not hold the answer. You can stop generation at any time with **Interrompi** (saving non-empty partial text as **Risposta interrotta**, excluded from subsequent conversation context).
- **Source drawer.** Clicking a citation chip or source card opens the accessible source drawer showing the cited passage (with supporting sentences marked as a hint) and an explicit **Apri originale a pagina N** link. Citations of deleted documents remain readable as historical excerpts without a broken link.
- **Document preview.** From **Documenti**, **Anteprima** opens the extracted text already in the local index (capped at 50,000 characters), clearly labelled as extracted text rather than the rendered PDF page, with **Apri originale** for the real file.
- **Dates.** The current local date is given to the model, so questions about deadlines and terms can tell past from future. A relative term with no start date in the documents can still be extrapolated by the small model: check the citation.
- **Local status.** A persistent **100% locale** header badge and status panel (`/api/status`) report real backend/model reachability, document counts, last completed indexing timestamp, and app version in plain Italian, with friendly model names (no `.gguf` filenames).
- **Chit-chat and the library.** Greetings, off-topic questions, and questions to the assistant get fixed replies, and "how many documents are there?" lists the ready documents of the active collection with their page counts.

## Models

| Role | Model | Size on disk |
|---|---|---|
| Answers, chat, classifying the question | Qwen3.5-4B (Q4_K_M) | 2.7 GB |
| Search index (embeddings) | Qwen3-Embedding-0.6B (Q8_0) | 0.6 GB |

Both are Apache-2.0 and are downloaded once into `models/` (about 3.4 GB). `vendor/` and `models/`
are not committed.

GPU memory, measured with `nvidia-smi` on the RTX 2070 (chat servers started with
`scripts/serve-models.sh`: context 8192 for chat, 2048 for embeddings):

| State | VRAM used |
|---|---|
| Both servers idle | 4.4 GB (chat 3.3 GB, embeddings 1.1 GB) |
| Peak while `scripts/eval.py` ran (it uploads nine documents and asks its whole question set) | 4.6 GB |

That leaves about 3.5 GB of the card's 8 GB free. One run, one machine, a reading every
half second: read it as an order of magnitude. The 16 GB RAM is not measured here.

## How it works

- **Backend:** Python, FastAPI, SQLite with FTS5 and sqlite-vec (one file).
- **Frontend:** React and Vite, served by the backend from `frontend/dist`.
- **Inference:** two `llama-server` processes from llama.cpp, one for chat and one for embeddings,
  bound to the local machine only.
- **Ingestion:** pages are split into chunks of about 800 characters, never across two pages, and
  each chunk is embedded and indexed for keywords.
- **Search:** keyword and vector search are fused with Reciprocal Rank Fusion; the top 6 chunks go
  to the model as numbered sources. The vector index is partitioned by collection, so a scoped
  search only scans its own collection (measured p50 22.4 ms with 10,000 chunks in the searched
  collection, no cross-collection leakage).
- **Citations:** the model cites sources as `[n]`; the backend turns them into file and page links.

## Requirements

- An NVIDIA GPU with the CUDA toolkit (`nvcc`) to build llama.cpp.
- About 3.4 GB of disk for the two models, plus a few hundred MB for the llama.cpp build.
- [uv](https://docs.astral.sh/uv/) and Python 3.12 or newer.
- Node 22.12 or newer. The repo pins Node 26.12.1 in `.nvmrc`; with [nvm](https://github.com/nvm-sh/nvm)
  run `nvm install && nvm use` in the repo root.
- Google Chrome, only for the end-to-end tests.

Only the setup above has been tested. There is no installer, and macOS, Windows and CPU-only
machines have not been tried.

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
become **Pronto**, then ask on the **Chat** page.

### User guide

- **First launch & uploads:** on **Documenti**, drag and drop files or use **Carica documenti**. If a file fails (e.g. an unreachable model or an error), use **Riprova** on that row once the issue is resolved.
- **Collections:** create and rename collections (for example *Contratti* or *Fatture*) from **Documenti** or the chat bar, move documents between collections on **Documenti**, and switch collections to keep conversations and answers isolated.
- **Verifying sources:** click any `[n]` badge or source card under an answer to inspect the exact passage in the source drawer, then click **Apri originale a pagina N** to open the original file.
- **Stopping an answer:** click **Interrompi** while an answer is streaming to stop the local model. Any partial text already generated is marked **Risposta interrotta** and ignored by follow-up questions.
- **Document preview:** click **Anteprima** on a ready document to read its extracted text without leaving the app; use **Apri originale** for the real file (PDFs open at the cited page from a citation).
- **Local status:** click the **100% locale** badge in the top bar to check whether the local chat and search services are active, which models are loaded, and when indexing last completed.

Your data (the SQLite database and the uploaded files) lives in `~/.local/share/my-office`.

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `DATA_DIR` | `~/.local/share/my-office` | Where the database and uploaded files are kept |
| `EMBED_URL` | `http://127.0.0.1:8082` | The embedding llama-server |
| `CHAT_URL` | `http://127.0.0.1:8081` | The chat llama-server |
| `CHAT_MODEL` | *(optional, live `/v1/models` fallback)* | Explicit chat model name shown in `/api/status` |
| `EMBED_MODEL` | *(optional, live `/v1/models` fallback)* | Explicit embedding model name shown in `/api/status` |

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
  message refused with a fixed reply. Latest recorded run (2026-12-14, see
  `docs/c5-closure-report.md`): 10/10 answerable, 38/38 out-of-scope refused, follow-ups 3/3;
  `scripts/verify.sh` green with 409 backend tests, 139 frontend tests and 12 end-to-end tests. `samples/` holds the Italian sample documents;
  `uv run scripts/make_samples.py` regenerates them. The other measurements (`measure_offtopic.py`,
  `measure_followups.py`, `measure_highlights.py`) are described in `CLAUDE.md`.

### Layout

| Path | Contents |
|---|---|
| `backend/` | FastAPI app (`app/`) and its tests (`tests/`) |
| `frontend/` | React and Vite single-page app, Vitest tests, Playwright tests (`e2e/`) |
| `scripts/` | llama.cpp build, model download and serving, `verify.sh`, the evaluations |
| `samples/` | The Italian sample documents (the golden questions are in `scripts/eval/`) |
| `intent/`, `spec/`, `plan/` | The intent, specification and plan the project was built from |

### How it was built

The project follows the [AI-native SDLC playbook](https://claude.com/resources/articles/the-ai-native-sdlc-playbook)
with Claude Code: intent, then spec, plan, build with tests, and review. `CLAUDE.md` and
`AGENTS.md` (kept identical) tell coding agents how to work in the repo, `REVIEW.md` is the review
policy, and `.claude/agents/verifier.md` is a subagent that runs the checks and the real app on a
branch before it is merged.

## Known limitations

- Small models make mistakes. Measured on the sample documents, not on yours: see `plan/plan.md`
  for the numbers and for the cases that still fail (for example, follow-ups that mix up two
  similar documents, and a wrong page count when asked about one document's pages).
- Digital PDFs only: scanned pages give no text.
- Italian only, for the UI and for the replies.
- One user, one machine. No installer yet: setup is the manual steps above, and Docker Compose is
  not yet verified end to end.

## Not supported yet

OCR for scanned PDFs and photos, cancelling an in-progress document indexing job, Word, Excel and PowerPoint files, folder sync, several users, and UI languages other than Italian.

## License

[MIT](LICENSE). The dependencies keep their own licences, all permissive: FastAPI, React and
sqlite-vec (MIT, also Apache-2.0), uvicorn, httpx and pypdf (BSD-3-Clause), python-multipart
(Apache-2.0). The IBM Plex fonts in `frontend/src/fonts` are under the SIL Open Font License
(`OFL.txt` next to them). The models are Apache-2.0 (see Models above) and are downloaded, not
shipped in this repository.
