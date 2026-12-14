# Plan — my-office MVP

> Playbook stage: 3. Build (plan). Input: `spec/spec.md` (FR-1…21, NFR-1…5, AC-1…12, D1–D3).
> Once approved, this plan is committed as `plan/plan.md` on `docs/plan` and merged to `main`.
> If the implementation diverges, `plan/plan.md` is updated in the same commit.

## Context

The intent and the spec are approved and on `main`. The repo has no code yet. This plan breaks the
MVP into vertical slices. Each slice:
- lives on its own branch (`chore/…`, `feat/…`);
- has its tests written first;
- ends green on a single verification command;
- is merged to `main` only after the user reviews it.

## Verified environment facts (2026-11-19)

- **Python and SQLite:** the uv-managed Python 3.12.14 ships SQLite 3.53.1, with FTS5 and
  `enable_load_extension`. That is enough for `sqlite-vec`.
- **Build tools:**
  - CUDA 12.2 (`nvcc`), gcc 9.4, glibc 2.31.
  - The system **cmake is 3.16**, but llama.cpp's CUDA backend needs **≥ 3.18**. The build uses
    `uvx cmake` (the PyPI cmake wheel, about 30 MB), so no system packages change.
  - Latest llama.cpp release tag: `v1.0.0`. The build script pins it.
- **Disk:** about 11 GB free.
- **Models** (sizes from the HF API, all Apache-2.0):
  - chat: `unsloth/Qwen3.5-4B-GGUF` → `Qwen3.5-4B-Q4_K_M.gguf`, **2.74 GB** (no `mmproj`, since we
    have no vision);
  - embeddings: `Qwen/Qwen3-Embedding-0.6B-GGUF` → `Qwen3-Embedding-0.6B-Q8_0.gguf`, **0.64 GB**,
    1024 dimensions;
  - total **3.38 GB**, within FR-19's 4 GB budget.
- **Qwen3.5 thinks by default.** Thinking must be disabled with
  `chat_template_kwargs: {"enable_thinking": false}` on every request and `--reasoning-budget 0` on
  the server. Any leftover `<think>…</think>` block is also stripped defensively.

## Repo layout (target)

```
backend/            pyproject.toml (uv), app/, tests/
  app/config.py     env settings + loopback validation (NFR-1, AC-9)
  app/db.py         connection factory, schema, sqlite-vec loading
  app/llm.py        Embedder/ChatModel protocols + llama-server HTTP clients
  app/ingest.py     parse → chunk → embed → index (FR-1…9)
  app/search.py     hybrid FTS5 + vec, RRF (FR-10)
  app/answer.py     prompt, citation resolution, no-answer rules (FR-11…13)
  app/main.py       FastAPI routes, SSE, static SPA, file serving (FR-14…18, 21)
  tests/conftest.py fake embedder + scripted fake chat model, tmp DATA_DIR
frontend/           Vite + React + TS + oxlint, Italian strings in one module
scripts/            build_llama.sh, download_models.sh, serve-models.sh,
                    make_samples.py, eval.py, eval/golden.json
plan/plan.md
```

## Slices

### 0. `chore/scaffold`

- `backend/pyproject.toml`:
  - runtime deps: `fastapi`, `uvicorn`, `python-multipart`, `httpx`, `pypdf` (BSD), `sqlite-vec`;
  - dev deps: `pytest`, `ruff`, and `httpx2`, which Starlette's TestClient needs (added later,
    `chore/httpx2`, with pytest's `filterwarnings = ["error"]` so deprecations fail the run);
  - no torch.
- `frontend/`: Vite React-TS template; its default linter is oxlint (not ESLint). Vite 8 needs Node ≥ 22.12, so the repo pins Node 26.12.1 in `.nvmrc`.
- Root `.gitignore`: `.venv`, `node_modules`, `dist`, `models/`, `vendor/llama.cpp`, data dir.
- Update the `CLAUDE.md` Commands section, adding the healthy outputs. This becomes the playbook's
  single verification command:
  `cd backend && uv run pytest && uv run ruff check . && cd ../frontend && npm run lint && npm run build`
- Proof: a smoke test that imports `app.main` and `GET /api/health` returns 200. Lint and build are
  green.

### 1. `feat/llama-setup` (D1, D3, FR-19, FR-20)

- **`scripts/build_llama.sh`:**
  - shallow-clones the pinned tag into `vendor/llama.cpp` (gitignored);
  - runs `uvx cmake -B build -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=75 -DBUILD_SHARED_LIBS=OFF
    -DLLAMA_OPENSSL=OFF -DLLAMA_USE_PREBUILT_UI=OFF` (no embedded web UI: we have our own frontend,
    and with a shallow clone llama.cpp would fetch the unpinned "latest" UI, which fails validation);
  - builds only the `llama-server` target;
  - prints the binary path, then deletes the build intermediates to save disk.
- **`scripts/download_models.sh`:**
  - prints each file's size and asks for confirmation;
  - downloads with `curl -L` into `models/`;
  - checks the downloaded size against the HF API.
- **`scripts/serve-models.sh`** starts both servers and stops them together on Ctrl-C:
  - chat on `127.0.0.1:8081`: `-ngl 99 -c 8192 --jinja --reasoning-budget 0`;
  - embeddings on `127.0.0.1:8082`: `--embedding --pooling last -ngl 99 -c 2048`.
- Proof (manual, with real models): the compiled binary runs; `curl` on `/v1/chat/completions` returns
  Italian text with no `<think>`; `/v1/embeddings` returns 1024 dimensions.
- Process note: the build fix `faded96` (no embedded web UI) had no failing test, since there is
  no harness for the build script; its evidence is the failed and then successful build log. The
  exception was not recorded at the time (flagged by the code review); `CLAUDE.md` step 4 now
  requires recording such exceptions in the fix commit.

### 2. `feat/ingest` (FR-1…9, AC-1, AC-2, AC-3, AC-7)

- **Schema** (`db.py`):
  - `documents(id, name, sha256 UNIQUE, mime, status, error, pages, created_at)`, with
    `id AUTOINCREMENT` so a deleted document's id is never reused (stale ingestion tasks and saved
    citations must not point at a newer document);
  - `chunks(id, document_id, page, ord, text)`;
  - `chunks_fts` FTS5 with `content=chunks`, `tokenize='unicode61 remove_diacritics 2'`;
  - `chunks_vec` vec0 table `float[1024]`; each embedder result is checked against this dimension
    at ingestion time (a wrong size fails the document with a clear message). Not at startup: the
    app must start even when the embedding server is down, so FR-21 can show its banner.
  - Triggers keep `chunks_fts` and `chunks_vec` in sync with `chunks`, so deleting a document
    cascades to both indexes.
  - `PRAGMA foreign_keys=ON`, WAL journal.
- **API:** one file per request — `POST /api/documents` (202 + the `processing` document;
  415 unsupported type, 413 oversize, 409 duplicate, Italian `detail`), `GET /api/documents`,
  `DELETE /api/documents/{id}` (204, 404). The UI sends one request per selected file.
- **Pipeline** (`ingest.py`):
  - read the PDF with `pypdf`, page by page;
  - read `.txt`/`.md` as UTF-16 when they start with its BOM (Notepad's "Unicode"), else UTF-8,
    else Windows-1252 decoded as browsers do (its 5 undefined bytes kept as in latin-1, not
    failing the file). First built with a latin-1 fallback, which turned € ’ — into control
    characters. The file endpoint declares the same charset, so the original opens with its
    accents (FR-14). Documents indexed before this fix keep the old text until deleted and
    uploaded again (the user's data dir had no `.txt`/`.md` then). A UTF-8 file with a few stray
    invalid bytes stays UTF-8 (each shown as U+FFFD) as long as its valid non-ASCII characters
    outnumber its runs of invalid bytes (a cut-off character is one run); Windows-1252 text,
    where nearly every accent is an invalid byte and valid pairs occur only by chance ('Ù»'),
    doesn't (later fix, `fix/small-leftovers`). Accepted limit: very short files can tie (one
    accent and one damaged run) and read as Windows-1252, so a tiny UTF-8 note with a stray byte
    shows its accents garbled. Valid UTF-8 is still checked with one strict decode; only files that
    fail it pay for the count (about 1.4 s on a 40 MB Windows-1252 file);
  - per-page chunker of about 800 characters, 15% overlap, breaking on whitespace;
  - embed in batches;
  - write documents, chunks, FTS and vec rows in one transaction.
- **Background work:** one dedicated `IngestWorker` thread fed by a queue, started and stopped by
  the app lifespan. Uploads only enqueue the document id. (First built with `BackgroundTasks` plus
  a lock; the code review found that each queued upload then held a shared threadpool thread, so
  ~40 uploads could freeze every endpoint.)
  - The status is polled by the UI.
  - Documents left `processing` at startup are marked `failed` with the message "interrotto".
- **Files:** stored as `DATA_DIR/files/<id><ext>`; the original name is used only for display.
  - The size limit is enforced while copying the upload into `DATA_DIR`, so an oversize file is
    never stored there. Starlette has already received the whole body into its own temporary
    file by then (deleted after the request): the limit does not stop the transfer itself.
  - On rejection, nothing is written.
- **Tests:** a fixture builds PDFs in memory with `pypdf` (for the blank and text pages), plus
  `.txt` and `.md` files. Each AC gets its own test.

### 3. `feat/search` (FR-10, AC-4)

- `search.py`:
  - FTS5 `MATCH` with the query sanitized into quoted terms joined by `OR` (recall first; bm25
    ranks chunks matching more and rarer terms higher), so user input can't inject FTS syntax;
  - vec0 KNN for the query vector;
  - RRF with k = 60; returns the top 6.
- The query embedding uses the Qwen3-Embedding instruct prefix
  (`Instruct: …\nQuery: <q>`); documents are embedded with no prefix.
- AC-4 test: the fake embedder maps chosen texts to chosen vectors, so one chunk is reachable only by
  keyword and another only by vector.

### 4. `feat/answer` (FR-11…13, AC-5, AC-6)

- `answer.py`:
  - builds the prompt: an Italian system prompt, numbered sources and a sentinel token
    (`NESSUNA_RISPOSTA`);
  - the chat client streams from the OpenAI-compatible `/v1/chat/completions`, with
    `enable_thinking: false`;
  - after the stream ends: strip `<think>` blocks; parse `[n]`; drop out-of-range markers; resolve
    citations.
  - `[1, 3]` groups are normalized to `[1][3]`; citations keep the model's numbering.
  - markdown emphasis, headings and inline code are removed, since the UI shows plain text and
    the model copies markdown from the sources (found by the eval); list markers stay.
- The no-answer rule applies exactly as FR-13 states.
- **Events:** `answer_events()` yields `token`, then exactly one `final` (with the cleaned text and
  citations) or `error` (chat server down, Italian message). The SSE endpoint
  (`POST /api/conversations/{id}/messages`) that sends these events is wired in slice 5, which
  creates the conversations it belongs to, so no throwaway endpoint is built here:
  - because the stream may show markers that get removed later, the UI replaces the streamed text
    with the `final` text.
- **Tests:** a scripted fake chat model drives the `[1] [3] [9]` case, the sentinel case, the
  no-chunks case and the no-valid-citation case.

### 5. `feat/conversations` (FR-15…18, FR-21, AC-8, AC-9)

- **Tables:**
  - `conversations(id, title, created_at, updated_at)`;
  - `messages(id, conversation_id, role, content, citations_json, created_at)`.
- **API:** list, create, get (with messages), and delete conversations; post a message (SSE,
  streaming slice 4's `answer_events()`; `CHAT_URL` joins the settings here).
  - SSE events: `token`*, then one `final` carrying the stored assistant message, or `error`
    (embedding or chat server down). The turn is saved only when the answer completes.
  - The title is set when the first question is answered (`null` until then).
  - Saved citations of deleted documents come back with `document_exists: false` (FR-8).
- **History:** the last 3 turns go into generation, with `[n]` markers stripped from past answers
  (their numbering referred to other sources). The retrieval query is the current question plus
  the previous user question.
- **Prompt (found in the end-to-end run):** with history, the 4B model often dropped the
  citations, so FR-13 turned correct answers into the no-answer reply. A short citation reminder
  after the question mostly fixes it: on the hardest case (a follow-up after a cited answer) the
  answer stays cited ~1/8 of the time without it and 18/20 with it. Out-of-scope questions are
  still refused, and history ending in a no-answer reply doesn't hurt (8/8). Residual misses
  degrade to the no-answer reply, never to an uncited claim; slice 7 should measure this.
- **SSE robustness:** any unexpected exception still ends the stream with one `error` event.
- **`config.py`:**
  - refuses startup if `CHAT_URL` or `EMBED_URL` doesn't point to a loopback host (`127.0.0.0/8`,
    `::1`, `localhost`);
  - uvicorn is started with `--host 127.0.0.1`.
- **Health:** `GET /api/health` returns `{status, chat, embeddings}`; each model flag is true
  only when its llama-server answers `/health` with 200 within 2 s.
- **Files:** `GET /api/documents/{id}/file` looks up by id only; an unknown id returns 404.
- **Tests:**
  - AC-8: write, then reopen the DB with a new connection, then continue the conversation;
  - AC-9: a non-loopback URL makes startup fail; an unknown file id returns 404.

### 6. `feat/ui` (FR-7, FR-12, FR-14, FR-16, FR-21, AC-10)

- Two views: **Documenti** (upload, status list polled every 2 s while a document is processing,
  delete) and **Chat** (conversation sidebar and the message thread). Selected files are uploaded
  one request each; per-file errors (type, size, duplicate) are shown as the API words them.
- A question with no open conversation creates one first. On `error` the question goes back into
  the input, since the turn was not saved. If the open conversation is no longer listed after the
  answer (deleted from another tab while it streamed), the chat closes it, so the retry starts a
  new one. A handler that throws unlocks the chat with the generic error (later review fix).
- Both views stay mounted (the inactive one is `hidden`), so switching tabs keeps the open
  conversation, the draft and a streaming answer (code review fix; covered by the first Vitest
  test, `src/App.test.tsx`).
- SSE is read with `fetch` plus a `ReadableStream` reader, because `EventSource` can't POST.
- Citation chips link to `/api/documents/{id}/file#page=N` in a new tab.
- A banner appears when `/api/health` reports a model down.
- All strings live in `src/strings.it.ts`. No external fonts or CDNs (NFR-1).
- The production build is served by FastAPI from `frontend/dist` (`Settings.static_dir`, mounted
  after the API routes, skipped when there is no build). In development, the Vite proxy forwards
  `/api` to `:8000`.
- Proof: `npm run lint && npm run build`, a backend test for the static mount, and a manual
  browser check with `playwright-cli` on real models: upload (incl. a rejected `.docx`), status
  polling, question + follow-up with citations, citation opening `…/file#page=2` in a new tab
  (AC-12), health banner, deleted-document chip, light/dark and 390 px width. Committed
  Playwright tests came later (`feat/e2e-playwright`, see "Out of this plan").

### 7. `feat/eval` (D2, AC-11, AC-12)

- **`scripts/make_samples.py`:**
  - run with `uv run scripts/make_samples.py`: reportlab (BSD) is declared in the script's PEP 723
    header, so it stays out of the app's dependencies (same for httpx in `eval.py`);
  - documents and golden cases live in the same script, so facts can't drift from the text; the
    output is byte-reproducible (`invariant=1`);
  - generates about 8 synthetic Italian PDF and Markdown documents (invoices, a supply contract,
    meeting minutes) into `samples/`, which is committed;
  - also generates `scripts/eval/golden.json`: 10 answerable questions with the expected file, page
    and a key fact, plus 2 out-of-scope questions, plus 2–3 follow-up cases (a question asked after
    a previous turn in the same conversation), because the only real-model regression so far
    (uncited answers) appeared with history.
- **`scripts/eval.py`:**
  - uploads the samples through the API and asks every question;
  - checks for the key fact (normalized substring), the cited file and page, and the exact
    no-answer reply;
  - prints a score; the target is at least 8/10 correct plus 2/2 no-answer. Follow-up cases are
    reported separately (tracking the ~90% citation rate measured in slice 5).
- Proof (manual, real models): run the eval, record the score in the PR or merge notes, and click one
  PDF citation (AC-12).
- **Result (2026-11-19, RTX 2070, Qwen3.5-4B Q4_K_M + Qwen3-Embedding-0.6B Q8_0):** three runs,
  each 10/10 answerable (fact + expected file and page cited), 2/2 out-of-scope, 3/3 follow-ups.
  AC-12: the slice 6 browser run verified that the citation link targets `…/file#page=2`, opens
  in a new tab and gets the PDF inline. Headless Chromium doesn't render PDFs, so the landing page
  was checked by hand (2026-11-20): in a normal browser, clicking the `fattura_2026_047.pdf p. 2`
  citation of "Qual è il totale della fattura n. 47?" opened the PDF directly at page 2.
- The verification command now also runs ruff on `scripts/`.

## Out of this plan (follow-up candidates)

Two items from playbook stage 5 come once code exists, as their own small tasks:
- `REVIEW.md` (done: review policy at the repo root, referenced by step 5 of `CLAUDE.md`);
- a verifier subagent in `.claude/agents/` (done, `feat/verifier`):
  - `.claude/agents/verifier.md` (tools `Bash, Read`, report only) runs `scripts/verify.sh`, maps
    the diff to the AC tests, then starts the real app on a throwaway `DATA_DIR` and port 8765 and,
    when the models are up, asks one golden question (plus `eval.py` when retrieval or answer code
    changed). It never touches the user's data dir or the model servers;
  - the single verification command moved from `CLAUDE.md` into `scripts/verify.sh`, so
    `CLAUDE.md`, `AGENTS.md` and the verifier share one copy. It uses nvm only when present.

Committed Playwright tests (done, `feat/e2e-playwright`):
- `frontend/e2e/app.e2e.ts`, run by `scripts/verify.sh` after the build (`npm run e2e`), cover
  three steps in order: upload a PDF until ready plus a rejected `.docx`; ask a question, get the
  cited answer, and keep it after a reload; delete the document.
- They drive the built SPA served by the real backend with the test fakes
  (`backend/tests/e2e_server.py`: `ScriptedChat` cites `[1] [2]`, so both pages of the two-page
  invoice get a chip whatever the fake ranking). The backend runs on port 8766, with a temp data
  dir removed on exit, and the tests use one worker because they share it.
- The browser is the system Google Chrome (`channel: 'chrome'`), so `@playwright/test` (pinned,
  ~14 MB) needs no browser download.
- AC-12 is now half automated: the test checks that the page-2 chip links to
  `…/file#page=2` in a new tab and that the link serves the PDF inline. Headless Chrome downloads
  PDFs instead of showing them, so the viewer landing on page 2 stays the manual check above.

CI is deferred to the end (see "At the end: licence and CI"): the repo has no remote, so a
workflow could never run, and Claude in CI (`claude -p`, claude-code-action) would need an API
key secret. With a GitHub remote, the first
step is a plain workflow that runs `npm ci` then `scripts/verify.sh` (setup-node from `.nvmrc`,
setup-uv; GitHub's Ubuntu runners already have the Google Chrome the e2e tests use).

A format-on-edit hook is only an option, since you declined hooks during `/init`. The process
supervisor, OCR and the rest of the future intents stay out.

## Next tasks (after the MVP; in this order)

Each one keeps the process of the slices above: its own branch, tests first, `scripts/verify.sh`,
the verifier subagent, a review against `REVIEW.md`, and the user's approval before the merge.

### A. `fix/lost-citations`: follow-ups that lose their citations

> **Outcome (2026-11-21): closed as not reproducible.** Baseline with `scripts/measure_followups.py`
> (20 runs per case): 3 base follow-ups cited 60/60; 12 harder cases (2-3 earlier turns, ellipsis,
> document switches, added to `golden.json` as `hard_follow_ups`) cited 240/240. No change to the
> prompt or a retry was made, since the measure shows nothing to fix. Reopen if a real lost
> citation shows up, and add it to `hard_follow_ups` first.

- **Problem:** with a conversation history, the 4B model sometimes answers correctly but without
  `[n]` markers. FR-13 then turns the answer into the no-answer reply, so the user loses a good
  answer (about 10% of follow-ups in the end-to-end runs; slice 5 records the prompt fix that took
  the hardest case from about 1/8 to 18/20 cited). It degrades to "not found", never to an
  uncited claim, and that guarantee must stay.
- **First, measure.** A script (repeatable, real models, throwaway `DATA_DIR`) that asks each
  follow-up case of the golden set N times (about 20) and reports how often the answer is cited,
  how often it is the no-answer reply, and the time per answer. The baseline goes in the commit
  message; without it no change can be judged.
- **Then try, one change at a time, keeping what the measurement supports:**
  - one regeneration when a turn with history ends with no valid citation although sources were
    found (the retry says the answer must cite its sources); it costs one more generation only on
    the misses, so it also keeps the first-token latency of the cited ones;
  - where the citation reminder sits in the prompt (system message, before the sources, or after
    the question) and its wording;
  - a short worked example of a cited follow-up in the prompt, if the first two are not enough.
- **Tests:** unit tests with the scripted chat for the retry (uncited then cited gives the cited
  answer; uncited twice still gives the no-answer reply; no sources never calls the model; the SSE
  stream shows no duplicated tokens). The effect on the real model is manual evidence from the
  measurement script, recorded in the commit.
- **Done when:** on the follow-up cases at least 19 of 20 runs are cited (against the recorded
  baseline), `scripts/eval.py` still gives 10/10, 2/2 and 3/3, out-of-scope questions are still
  refused, and the first-token time (NFR-5) has not got worse on cited answers.

### B. `feat/ui-restyle`: restyling of the UI

- **Direction first.** Today's UI is functional and plain. Before any code, agree the direction
  with the user (layout, palette, typography, density), working from screenshots of the current
  pages taken with `playwright-cli` and, if useful, annotated by the user (`show --annotate`).
  The agreed direction is written into this section and committed first.
- **Agreed direction (2026-11-21): "A2 · Grafite".** Chosen by the user from three layouts and then
  three type/palette variants of the first one (mock-ups were throwaway pages, not in the repo).
  - **Layout:** three panes in the chat view: conversations (240 px), thread, and a source panel
    (310 px) on the right. A plain click on a citation chip selects that source and shows its
    excerpt (the whole retrieved passage: the API does not say which sentence was used, so
    nothing is highlighted inside it), plus a link that opens the file at the cited page. A
    modified or middle click still follows the chip's link. With no pick, the panel shows the
    first source of the latest answer. This
    is the one behaviour change in the task (today the chip opens the file in a new tab); the
    user approved it with the layout, and the chip keeps its `href` so it still works as a link.
    Below 760 px wide the layout is one column: conversations on top, the thread, then the
    source panel under it (not hidden: a chip click selects a source there, so it must stay
    visible).
  - **Type:** IBM Plex Sans for the interface and IBM Plex Mono for file names, page numbers and
    small labels. Self-hosted woff2 files (latin subset, SIL OFL licence) in the repo, never a
    CDN (NFR-1); system sans/mono as fallbacks. Confirm the file sizes with the user before
    adding them (disk is tight, expected about 100 KB in total).
  - **Palette:** neutral graphite, black primary buttons, one accent colour (burnt orange) used
    only for the `[n]` markers, the assistant's left rule, selected states and the highlight.
    Radius 2 px.

    | Token | Light | Dark |
    |---|---|---|
    | background / top bar / sidebar / card | `#f2f2f1` / `#ffffff` / `#ebebe9` / `#ffffff` | `#121212` / `#181818` / `#151515` / `#1d1d1d` |
    | text / muted / border / active | `#1c1c1e` / `#5f5f63` / `#d6d6d3` / `#e0e0dd` | `#ececec` / `#a0a0a0` / `#2d2d2d` / `#262626` |
    | accent / highlight | `#a63c08` / `#ffe0c2` | `#f59e6b` / `#4d2a12` |
    | primary button / its text | `#1c1c1e` / `#ffffff` | `#f59e6b` / `#1f0d02` |
    | ok / warning / error | `#1e7a3a` / `#8a5a00` / `#b3261e` | `#7fd096` / `#f0c36a` / `#f2b8b5` |

    The mock-up accent `#b8460f` gave 4.49:1 on the sidebar and 4.05:1 on the active row, under
    AA, so it is darkened to `#a63c08` (5.4:1 and 4.9:1). Measured contrast of every text pair
    in the table is at least 4.8:1 in both themes. Status (ready, processing, failed) always
    carries text as well as colour.
  - **Density:** medium; body 14 px, answers 14 px, source excerpt 13 px.
- **Scope:** the stylesheet (`frontend/src/index.css`) first, then the markup of the two views,
  the sidebar and the citation chips only where the design needs it. No change to behaviour, to
  the API or to the Italian copy in `src/strings.it.ts`, unless the user asks for it.
- **Keep:**
  - NFR-1: no external fonts, CDNs or images fetched at run time; system fonts or files in the repo;
  - accessibility: roles, labels, focus rings, keyboard use and contrast (WCAG AA) as they are
    today, in light and dark, with reduced motion respected;
  - the layout at 390 px width.
- **Tests:** the Vitest and Playwright tests find elements by role and name, so they must pass
  unchanged, and that is the proof that behaviour did not move. A restyle has no failing test to
  write first; the evidence is before/after screenshots (light, dark, 390 px, both views, a long
  answer with citations, an error banner), kept out of the repo and shown to the user.
- **Done when:** the user approves the screenshots, `scripts/verify.sh` passes with no test
  edited, and the verifier's UI walk finds nothing stuck or unreadable.

### C. `feat/cited-sentence`: mark the supporting sentence (FR-22, NFR-6, AC-13)

Chosen with the user (2026-11-21) after a literature check: option 3 (the model picks sentence
numbers under a JSON-schema grammar) with option 1 (most similar sentence by word overlap) as the
measurement reference. Rejected: a fine-tuned attributor (VRAM and disk), a verbatim quote from
the model (a 4B copies badly), and a separate span-NLI model (one more model). Literature says
finer citations are often *worse* than paragraph level, so the whole passage stays the fallback.

- **Order:** spike, tests first, measurement, implementation, UI, review.
- **Spike (done 2026-11-21, scripts kept outside the repo):** with the local Qwen3.5-4B,
  `response_format` (json_schema) and the top-level `json_schema` both gave valid JSON 20/20, with
  `enable_thinking=false`. At temperature 0 the 20 runs are identical, so repeated runs prove
  nothing: measure over cases, not repeats. The prompt matters a lot, on 9 cases from the sample
  chunks (one to three sentences each, one claim each):
  - numbered `[1.k]` sentences after the answer, "all sentences that support it, at most 2":
    the expected sentence was included 8/9 but alone only 2/9 (it padded the list to two);
  - plain numbering, ask "which sentence": the reply had no key the schema accepted (a prompt
    bug, not a result);
  - **sentences numbered `1)`, `2)` first, then the claim, "the sentence that proves it":**
    **9/9 exact, median 0.27 s per call.** This is the prompt to use, one call per cited source
    (so FR-22 is per citation, not per answer; 1 to 3 calls is about 1 s).
  These chunks are tiny and each claim is single, so 9/9 is an upper bound; the real measure is
  the golden set below, with multi-claim answers, where the claim passed is the answer sentences
  citing that source.
- **Golden set:** `make_samples.py` gains the expected supporting sentence for every answerable
  and follow-up case (the samples' pages hold one to three sentences, so the test is easy; add two
  cases on pages with several sentences, e.g. the contract's articles). Say plainly in the commit
  that real documents have longer chunks than the samples.
- **Backend** (`app/highlight.py`, new): `split_sentences(text) -> list[(start, end)]`,
  `build_prompt` (sentences first, then the claim), `parse_picks` (drops out-of-range indices, caps
  at 2 per citation), `claims_by_citation` (the answer sentences that cite each `[n]`, markers
  removed),
  `overlap_pick` (the reference), and the conversion of offsets to UTF-16. `ChatModel` gains
  `complete_json(messages, schema) -> str` (`LlamaChat`: non-streaming, `temperature` 0, short
  timeout; the test fake returns a scripted string). `answer_events` stays as it is; `main.py`
  runs the highlight step after `save_turn`, emits `highlights`, and updates `citations_json`.
- **Client:** `streamAnswer` today stops reading at `final` and cancels the stream, which would
  also stop the server before it sends `highlights`. It must keep reading after `final` until
  `highlights` or the end of the stream, calling `onFinal` at once and a new `onHighlights` when
  the event arrives; an interrupted stream after `final` is not an error. `Citation` gains `spans`;
  `ChatView` merges them into the matching message; the panel wraps spans in `<mark>` and shows a
  legend (new Italian string, approved by the user before it is added). If the user leaves or
  closes the page before the event, the spans are lost for that answer: acceptable, the panel
  shows the whole passage.
- **Tests first** (fake models, no GPU): splitter on Italian cases (abbreviations, amounts,
  dates, list markers, no final period); `parse_picks` (out of range, duplicates, empty, bad
  JSON); an answer with picks emits `final`, then `highlights`, and the stored message has the
  spans; a model failure and a timeout give a stream that still ends well, no `error` event, no
  spans; a deleted conversation updates nothing and raises nothing; an old message without
  `spans` renders the whole passage; `streamAnswer` calls `onFinal` at once and `onHighlights`
  when `highlights` follows, and a stream cut after `final` is not an error; the panel marks exactly the given offsets.
- **Measure** with `scripts/measure_highlights.py` (real models, throwaway `DATA_DIR`): per
  case, 20 runs of the model pick and the deterministic reference, hit rate against the labelled
  sentence, valid-JSON rate, and extra seconds after `final`. The numbers go in the commit.
- **Outcome (2026-11-21):** built as planned, one short call per cited source. Measurement
  (`scripts/measure_highlights.py`, 25 cases x 3 runs, 75 scored runs): model hit 72/75 (96%),
  wrong sentence 0, marked nothing 3; reference (word overlap) hit 72/75 (96%), wrong sentence 3;
  median 0.31 s and max 0.43 s after `final`. The model never marks a wrong sentence, the reference
  does; the hit rates tie because the sample claims echo the source wording. Found by the
  measurement: the ingestion flattens line breaks, so list items after a period needed a rule in
  the splitter. The first measurement had run against a stale backend process (every pick was
  "none", 0.00 s): check `ps` for old servers before trusting a run. Still open: documents with
  longer chunks than the samples.
- **Done when:** AC-13 is met (model pick at least 80% and no worse than the reference),
  `scripts/eval.py` still gives 10/10, 2/2 and 3/3, `scripts/measure_followups.py` is not worse,
  the first-token time has not changed, and `scripts/verify.sh` passes. If the model pick does not
  beat the reference, stop and ask before shipping either.

### D. `feat/off-topic-replies`: an appropriate reply when the question is not about the documents (FR-13, FR-23, AC-14)

Found in the user's own conversation (2026-11-21): "ciao", "chi ha vinto il mondiale per club del
2025?" and "perché non lo sai?" all got "Non ho trovato la risposta nei tuoi documenti.", which
reads as a failure for a greeting and does not explain why the assistant won't answer. Chosen
with the user: three categories, each a fixed reply written by us (the model only picks the
category), decided in the single generation that answers (no separate step before retrieval:
elliptical follow-ups such as "E in agosto?" can't be judged without history and sources).

- **Golden set** (`make_samples.py`): `out_of_scope` entries gain `kind` (`off_topic`, `greeting`,
  `no_answer`) and grow to about 14: greetings ("ciao", "buongiorno", "grazie mille"), general
  knowledge and news (the club world cup question, the capital of Australia, the weather),
  meta questions ("perché non lo sai?", "chi sei?"), other requests (a poem, a Python function),
  and questions about the documents with no answer ("Quanti dipendenti ha l'azienda?", a phone
  number the samples don't have). New section `chitchat_then_question`: an on-topic question
  after a greeting, after an off-topic question, and with a greeting in front ("Ciao! Quanto
  dura il contratto di fornitura?").
- **Tests first** (fake models): `finalize` maps each sentinel to its fixed reply and drops any
  text and citations around it; the order when several appear; the prompt and the reminder after
  the question name all three sentinels; the SSE final carries the fixed reply and it is saved.
- **Implementation** (`app/answer.py`): the two new constants and replies, `finalize` routing,
  system prompt and reminder text. The reminder after the question is what keeps citations in
  follow-ups (task A), so it must stay short; try the new wording against the follow-up
  measurement before keeping it.
- **Evaluation** (`scripts/eval.py`): an out-of-scope message passes when the reply is one of the
  three fixed replies with no citations (AC-11); it also reports how often the category was the
  expected one (AC-14). `scripts/measure_followups.py` counts a no-answer by the same rule.
- **Measure** with real models: category hit rate per kind over several runs, plus the
  regression checks: `eval.py` as before, follow-ups cited at least 19 of 20, and the
  chit-chat-then-question cases answered with a citation.
- **Risk:** a 4B model may take an on-topic question for off-topic and refuse. That is a missed
  answer, a different error from an invented one, and this change must not trade the first for
  the second. If the regression checks fail and a few prompt wordings do not fix it, stop and ask
  before shipping.
- **Outcome (2026-11-21):** built as planned. `scripts/measure_offtopic.py` (17 out-of-scope
  messages x 5 runs): greetings 15/15, off-topic 50/55 (91%), no-answer 15/15, no free-text answer
  and no citation on any refusal; on-topic question after chit-chat 20/20; `eval.py` 10/10 and
  17/17 refused (16/17 with the expected reply); follow-ups cited 75/75. The first wording missed
  "Perché non lo sai?" (the user's own case) 5/5 times, always answering "no-answer"; naming that
  kind of question in the system prompt fixed it. Those two phrases ("chi sei?", "perché non lo
  sai?") are now in the prompt, so their 100% is optimistic; four held-out phrasings were added
  to the golden set: three pass 5/5, "Come funzioni?" still gets the no-answer reply 5/5 (safe,
  but not the best message). A model-server process died during the measurement ("Received second
  interrupt"); the run was repeated after restarting them.
- **Review findings (2026-11-21), fixed:** a cited answer now wins over `SALUTO` and
  `FUORI_CONTESTO` (a quoted heading in capitals or a stray word no longer discards it); the
  turns answered with the greeting or off-topic reply are left out of the history and of the
  previous question. The verifier had seen "Perché non lo sai?" refused with "not found" as the
  third turn of a conversation, which the history change targets. Re-measured with 19
  out-of-scope messages (two of them after refusals) and 7 chit-chat-then-question cases:
  greetings 15/15, off-topic 60/65 (92%, only "Come funzioni?" under 60%), no-answer 15/15,
  after chit-chat 35/35, `eval.py` 10/10 and 19/19 refused, follow-ups cited 15/15 cases.
- **Open, for the user:** with no documents at all the model is not called and a greeting gets
  the no-answer reply (FR-13: no chunks); a "thanks" gets the greeting reply. A dedicated
  "no documents yet" message and a fourth sentinel for thanks were proposed, not built.
- **Done when:** AC-14 is met and `scripts/verify.sh` passes.

### E. `feat/assistant-questions`: questions addressed to the assistant (FR-23, AC-14)

Found in the user's own conversation (2026-11-21, after task D): with a CV as the only document,
"cosa sai fare?" was answered in the first person with the CV owner's skills (cited, grounded,
and wrong: the user asked about the assistant), "chi sei?" got "not found", and "ok come puoi
aiutarmi?" got the greeting ("Ciao!" again). The golden set only had contracts and invoices, where
"chi sei?" has no other reading, so it passed 5/5. Chosen with the user: a fourth category with a
useful message (the text is in FR-23), and a CV among the sample documents to reproduce it.

- **Samples and golden set** (`make_samples.py`): a synthetic CV of a fictional person (nothing
  from the user's own file). Kind `about_assistant` for "chi sei?", "cosa sai fare?", "come puoi
  aiutarmi?" and the existing meta questions ("perché non lo sai?", "come funzioni?", "sei
  un'intelligenza artificiale?"); held-out phrasings the prompt does not name ("Che cosa puoi
  fare per me?", "In cosa mi puoi essere utile?", "Sei in grado di leggere i PDF?"); a case with
  an on-topic CV question after questions to the assistant.
- **Reproduce first:** run the new golden cases against the current code and record that they
  fail (first-person answers with citations, "not found").
- **Tests first** (fake models): the fourth sentinel and reply text, precedence (no-answer, then
  `SU_DI_TE`, then off-topic, then greeting), a cited answer still wins, the prompt and reminder
  name it, the pair is left out of history and previous question, the eval script constants.
- **Implementation:** `answer.py` (sentinel, reply, prompt rule that second-person questions are
  about the assistant, reminder), `conversations.py` (drop these pairs too), `eval.py` and
  `measure_offtopic.py` (kind `about_assistant`).
- **Measure** as in task D, now with the CV among the documents: the new kind at least 80%, no
  first-person answer built from the CV, and the regression checks (eval, follow-ups, questions
  after chit-chat) unchanged.
- **Risk:** the 4B model may call a question about a person in the CV ("e tu cosa sai fare?" said
  about someone) a question to the assistant, or the reverse. Questions that name the person stay
  on-topic; a second-person question with no other subject goes to the assistant.
- **Outcome (2026-11-21):** built as planned; the fourth reply text is the one in FR-23. On the
  current code, with the CV alone in the library, the new golden cases gave: "cosa sai fare?"
  answered in the first person with the CV's skills and a citation 3/3, "chi sei?" the off-topic
  reply 3/3, "ok come puoi aiutarmi?" the greeting 3/3, "Che cosa puoi fare per me?" an answer
  about the CV owner 3/3. After the change (19 + 6 out-of-scope messages x 5 runs, all samples):
  about_assistant 60/60, off-topic 33/35 (94%), greetings 15/15, no-answer 15/15, no free-text
  answer and no citation on any refusal, on-topic after chit-chat 40/40; `eval.py` 10/10 and 25/25
  refused with the expected reply; follow-ups cited 10/10 in every case (10 runs). With the CV
  alone (`measure_offtopic.py --only curriculum_elena_marchi.pdf`): about_assistant 54/60 (90%), no
  free-text answer. A first wording left "cosa sai fare?" with a free-text self-description and a
  stray citation 3/5; telling the model not to describe itself and not to use the sources fixed it.
- **Review findings (2026-11-21):** (a) the review feared that second-person questions about the
  documents ("Puoi dirmi quanto dura il contratto?") would now be refused; six such questions,
  including one on the CV, were added to the golden set and are answered with a citation 30/30
  before the prompt change and 70/70 (with the chit-chat cases) after. (b) it also feared that a
  question to the assistant could slip through as a first-person answer with a citation. With
  six new phrasings the prompt does not name, it does, when the CV is the only document: "Di cosa
  ti occupi?" 5/5, "A cosa servi?" 2/5, "Cosa posso chiederti?" 2/5 (9 answers in all, speaking as
  the CV owner or as "un assistente" with a citation); about_assistant is 70/90 (78%, under the
  gate) there and 79/90 (88%) on all samples. On the six new phrasings alone the share is 19/30
  (63%) on all samples and 15/30 (50%) with the CV alone. A second wording of the prompt, giving the
  principle and the polite counter-example, was much worse (9/90) and was reverted. The reply
  text now says "Non uso conoscenze esterne né internet" (user's choice) instead of "Non conosco
  altro". Measuring only with phrasings that are held out is what exposed (b): the first numbers
  (90%) were the phrases named in the prompt.
- **Next step, chosen by the user (2026-11-21): a classification call (FR-23).** The prompt cannot
  settle this on a 4B model: the second wording was worse, and phrasings it does not name still get
  CV-voiced answers. A short call that sees only the question (plus the previous user question)
  answers `assistente` / `altro` under a JSON schema, runs in a thread next to retrieval, and on
  `assistente` replaces the generation by the fixed reply. Failure, a 5 s timeout or a bad reply
  mean `altro`. `complete_json` gets a timeout argument. The classifier prompt names no golden
  phrase; the golden set gets six new questions to the assistant and six new second-person
  questions about the documents, none in any prompt, as the real test. Measure: those held-out
  about-the-assistant phrasings at least 80% on all samples and with the CV alone, no
  on-topic question (eval, follow-ups, polite, chit-chat cases) sent to the assistant reply,
  time to the final answer not worse by more than 0.3 s in the median.
- **Outcome of the classification call (2026-11-21):** built as specified (`app/addressee.py`,
  a thread next to retrieval, `complete_json(..., timeout)`), and the classifier prompt was not
  tuned on any golden phrase. Measured (37 out-of-scope messages x 5 runs): questions to the
  assistant 115/120 (96%) on all samples, six new held-out phrasings 30/30; with the CV alone
  115/120 (96%) and **no free-text answer** (it was 9 before). The six new second-person questions
  about the documents ("Mi spieghi…", "Dimmi…", "Hai l'importo…") were never sent to the assistant
  reply: 29/30 answered with a citation, and the single miss was a content miss in the answer,
  not routing. Follow-ups cited in every case in 10 runs, `eval.py` 10/10. Cost, measured A/B on
  the same 15 follow-up cases at 5 runs each: mean of the case medians 1.13 s before, 1.47 s with
  the call (+0.34 s), median 1.20 s to 1.40 s (+0.20 s), worst case 1.4 s to 2.5 s. The median is
  inside the +0.3 s of the plan; the mean and the worst case are not. "Come usi i miei file?" is
  still answered "not found" (the classifier says `altro`: it is about how the assistant treats
  the files), a safe reply.
- **Review findings on the classification call (2026-11-21), fixed:** any exception from the call
  means the normal flow (it was a short list of types); the classifier gets the latest real user
  question even when its turn was dropped from the history (`last_question`), the retrieval query
  still uses the filtered one; a test that the sentinel and the call give the same reply; the
  held-out phrasings are marked `held_out` in the golden set and `measure_offtopic.py` reports
  them apart; the on-topic gate now counts questions sent to a fixed reply (routing), and reports
  a missing fact in an answer separately (content variance: it made the gate fail on "Hai
  l'importo della penale…" 4/5 although nothing was misrouted). "Chi è l'assistente del direttore
  commerciale?" (names the word, is about the documents) got "not found" 5/5, never the assistant
  reply. Re-measured on all samples: assistant 115/120 (96%), held-out assistant 30/30, held-out
  second-person document questions sent to a fixed reply 0/30, on-topic 98/100 with the fact and
  0 misrouted. The held-out claim is weaker than "30/30": the classifier runs at temperature 0, so
  the five runs of a phrasing are one sample (six phrasings), and only four of the six are
  unrelated to the prompt's categories. The verifier measured the call at +0.43 s on one follow-up
  (1.40 s against 0.97 s, ten runs each, call stubbed out), more than the +0.20 s median of the
  15-case A/B above. A second verifier run on the final commit (15 follow-ups, five runs per case,
  call stubbed out against real, arms alternated) measured +0.42 to +0.47 s on the mean and +0.40 s
  on the median (1.20 s to 1.60 s), worst case 1.6-1.9 s to 2.6-2.8 s: the cost is 0.2-0.5 s and the
  plan's +0.3 s is not met. The same run measured assistant 113/120 (94%), held-out 30/30, 0/30
  misrouted, free-text 0, eval 10/10: AC-14 PASS.
- **Known limits:** (0) the classification call runs on every question and adds 0.2-0.5 s to the
  time to the final answer (mean +0.34 to +0.47 s, worst case about +1 s in the A/B). A cause is guessed, not
  tested: the call replaces the cached prefix of the single slot of the chat server; two slots
  would need a smaller context per slot, a change to `serve-models.sh` not made. (1) A call that
  waits behind another one on the single chat server, for instance the highlight picks of the
  previous answer, can time out after 5 s and then count as `altro`; never seen with questions
  asked one at a time. (2) With one document in the library, off-topic questions such as the
  club world cup or a Python function often get "not found" instead of the off-topic reply (20/35
  = 57%); the same on the code before this task, so not caused by it. (3) "Come usi i miei file?"
  gets "not found" (the call says `altro`). (4) "E come si paga?" after the website quote is
  ambiguous with the invoices: it cites the quote 2/10 on the code before this task and 6/10
  later, with the CV among the samples; not diagnosed.
- **Done when:** AC-14 is met and `scripts/verify.sh` passes.

### F. `fix/follow-ups`: follow-ups that name a new subject, and reactions to a refusal (FR-17, FR-23, AC-14)

Found by reading a real conversation (2026-11-22), with the AI-SDLC handout (coding agents, one
page each) in the library:

1. "quali comandi ha opencode" then "e quelli di pi": the retrieval query was both questions as one
   text, five chunks of six were OpenCode's, and the answer listed OpenCode commands as Pi's, with
   valid citations (and highlighted OpenCode sentences). "opencode" outweighed the two-letter "pi".
2. "non ci sono?" after a refusal about "i comandi del coding agent pi" got the assistant's
   self-description: the classifier saw only the old question, and "comandi"/"agent" made the
   reaction sound like a question about the assistant.
3. Not in this task, found on the way (see the limits below): an answer without any `[n]` marker
   becomes "Non ho trovato la risposta nei tuoi documenti." even when its text is right.

- **Tests first** (`681c88d`, `769b952`): `test_follow_up_search.py` (the new subject's chunk comes
  first; a follow-up without a subject still follows the previous question), `test_addressee.py`
  (the prompt carries the previous reply, cut to 200 characters; the API passes it).
- **Search** (`app/search.py`): the vector and keyword search on "previous + question" as before,
  plus the keyword search on the question alone at weight 0.25 (`reciprocal_rank_fusion(...,
  weights=)`). Alternatives measured on a copy of the real library (chunks on the right page out of
  six, for "e quelli di pi" / "intendevo i comandi del coding agent pi" / "e quelli di opencode"
  after pi): old 1/5/5; keyword and vector on the question alone at full weight 4/2/6; only the
  vector 3/2/5; only the keyword at weight 1: 5/4/6 but "E come si paga?" lost its page (17/18 of
  the sample follow-ups); weight 0.25: 4/4/6 and 18/18. A weight of 0 lost the rare word (1/6).
- **Classifier** (`app/addressee.py`, `conversations.last_reply`): it also sees the reply to the
  previous question, and the prompt says that a doubt or a request to check again after a reply is
  about the documents and that "why you do not answer or do not know something" is about the
  assistant. Measured with the classifier alone (temperature 0, so one run per phrase), whole final
  golden set, main's prompt without the reply against the final one: questions to the assistant
  21/24 -> 24/24 (the three "Perché non…" / "Come usi i miei file?" misses), reactions to a refusal
  17/18 -> 17/18: **no measurable gain on the final reaction set** (the miss moves from "non lo
  trovi?" to "non hai niente su questo?"). The gain on the real conversation's shape was measured
  earlier with a hand-made reply: previous question "Intendevo i comandi del coding agent Zeta"
  and reply "Non ho trovato…", ten reactions: 16/20 sent right with main's prompt, 17/20 with the
  reply, 18/20 with reply and reaction sentence; but with the real backend and that question the
  library answered with the off-topic reply, not a refusal, so that set is not a reaction to a
  refusal and was replaced (commit `d7a9d71`) by "Intendevo i comandi del contratto di fornitura"
  (no-answer 5/5); the reaction "ma ci sono dei comandi?" was dropped as incoherent after the IBAN
  question. So: the reply is kept because the failing conversation had that shape and the
  classifier alone improves on it, not because the final set proves it. Caution: "perché non
  risponde o non sa qualcosa" is close to two golden phrases ("Perché non lo sai?", "Perché non mi
  rispondi?"): their 24/24 is optimistic. The reactions are `held_out` in the golden set except
  "sicuro?", which the prompt names. "sei sicuro?" after "chi sei?" still goes to the assistant
  reply (checked, before and after); "perché non lo sai?" after a refusal now goes to it too.
- **Samples** (`make_samples.py`): `guida_strumenti_cli.pdf` (two tools with twin pages, one with a
  two-letter name), three follow-ups with `absent` words (the other tool's words must not appear in
  the answer), and `refusal_follow_ups` (two refused questions x nine reactions: ten written, one dropped). The tool document
  is for the follow-up measurement only: with it in the library, "Scrivi una funzione Python..." and
  "Chi ha vinto il mondiale per club?" get "not found" instead of the off-topic reply (5/5 on main
  too, measured), so `measure_offtopic.py` and `eval.py` do not upload it.
- **Measured on the final code** (real models, scratch backend):
  - `measure_offtopic.py --runs 5` (all samples but the tool document): AC-14 PASS; greeting 15/15,
    off-topic 33/35 (94%), assistant 120/120, no-answer 20/20, free text 0, citations on refusals 0;
    on-topic 99/100 with the fact, 0 sent to a fixed reply; held-out assistant 30/30, held-out
    second-person document questions sent to a fixed reply 0/30; reactions to a refusal sent to the
    assistant reply 6/90, all of them "non hai niente su questo?" (6 of its 10 runs: the aggregate
    gate hides that one phrasing; the script now lists every reaction sent to the assistant in
    more than half of the runs). The verifier's own run: 5/90, the same phrase, 5 of 10.
  - `eval.py` (AC-11, without the tool document): answerable 10/10, out of scope 38/38 refused with
    a fixed reply (37/38 with the expected one), after chit-chat 20/20, follow-ups 3/3: PASS.
  - Verifier on `f2ab96e` (fresh context, real models): `verify.sh` OK (197 tests), AC-14 PASS
    (off-topic 33/35, assistant 120/120, reactions 5/90, one phrase), follow-ups cited >= 4/5 in
    all 18 cases at five runs; its `eval.py` ran with the tool document in the library (35/38
    expected replies, 38/38 refused), which is why the scripts now skip it.
  - `measure_followups.py --runs 10`, 18 cases: cited 10/10 and correct 10/10 on the 15 older ones
    (before the change: all 10/10 but one 9/10 on 'E la fattura 52 invece?'); the new ones, no word
    of the other tool in any answer: 'E quelli di Xi?' correct 9/10 (before: 7/10 and 6/10 in two
    runs, the failures being uncited answers), 'E quelli di Quarzo?' 10/10, 'E Xi?' 8/10 (before
    10/10 and 7/10: the same noise, 1-2 runs of 10 without a marker). On the sample library the
    wrong-subject answer of the real conversation does not appear, with or without the change
    (the model resolves the ellipsis from the history); the gain is in the retrieval: on the copy
    of the real library 'e quelli di pi' goes from 1 to 4 Pi chunks of 6.
- **Known limits:** (1) "non hai niente su questo?" after a refusal still gets the assistant reply
  (6 of 10 runs): a second-person reaction; a prompt line about "documents that contain or not
  something" fixed it and broke "strano, ne sei certo?" instead, so it was not added. (2) An answer
  with correct text but no `[n]` marker is replaced by the no-answer reply (`finalize`): 3 of 30
  raw generations on the Xi follow-up, and 4 of 10 through the API ("E quelli di Xi?" correct 7/10
  and 6/10 before this task, 6/10 with a first version of the search, 9/10 and then 5/5 with the
  final one: noise-sized, so the follow-up gain is shown by the retrieval counts only): not fixed
  here; candidates are a second generation asking for the
  markers, or showing the uncited text with a note. (3) "Quanti documenti ci sono?" and the other
  questions about the library are answered "not found": the library is in the database but not in
  the prompt (proposal: a fifth category). (4) Questions about the conversation ("cosa ti ho
  chiesto?") get the assistant's self-description. (5) "tu hai lavorato mai in bar?" goes to the
  retrieval and gets "not found": the classifier says `altro`.
- **Done when:** the tests pass, AC-14 holds, follow-ups keep their citations and `scripts/verify.sh`
  passes.

### G–H. Findings of 2026-11-22: measured, not merged

Measured with real models through the app's own code (scratch harnesses, not in the repo). Samples
are small: read the numbers as orders of magnitude.

- **G. `fix/uncited-answers` (citation repair, FR-13): not merged, branch deleted on 2026-11-23
  (its last commit was `9087ee1`: recoverable from git's object store only until it is cleaned up).
  The code was one extra non-streamed call in `answer.py` with its tests.** An answer with
  text but no valid `[n]` got one more call asking for the markers. Uncited first answers: 0 of 100
  on the benchmarks below, 1 of 240 on the golden set, 2 of 25 on the user's library (both long
  lists of Pi commands, in follow-ups). Where it fires on that library it mostly turns "not found"
  into a wrong answer with citations: of 29 repairs on "e quelli di pi", 25 were cited with
  OpenCode commands mixed in. For a rare case, the no-answer reply was judged more honest.
- **Benchmarks** (the app's ingestion, hybrid search and answer, no classifier):
  - SQuAD-it (Italian), 150 paragraphs, 242 chunks: right paragraph in the top 6 for 292/300
    questions (keyword alone 286, vector alone 273); 60 generated answers: 51 right, 3 refused with
    the answer in the context, 52 of 57 citations on the chunk that holds the answer, 48 of 50
    checked claims supported by the cited chunk. SQuAD questions share words with their paragraph,
    which flatters keyword search.
  - HotpotQA distractor (English, two-hop, 8 similar distractors per question), 400 paragraphs:
    both gold paragraphs in the top 6 for 29/40 (vector 26, keyword 22), at least one for 40/40;
    19/40 right by string match, about 26-28 by hand (Italian answers to English gold); 8 refused
    with the answer in the context; 43 of 47 citations on a gold paragraph.
  - So on clean prose the retrieval and the citations hold; the hybrid fusion beats either search.
- **The Pi case, one factor at a time** (copy of the user's library, 20 generations each, a cited
  line "supported" when its commands appear in the chunk it cites):
  - as the app runs it (history, and 2 OpenCode chunks of 6 from the FR-17 join): 16/20 answers
    mix OpenCode commands in; 64% of checked lines supported;
  - history kept, OpenCode chunks removed: 8/20 mixed (the model copies the previous answer);
  - previous questions only, no answers: 19/20 mixed;
  - "quali comandi ha pi?", no history, the same 6 chunks: 10/20; only Pi's page: 0/20, 94%
    supported (the real search for that question returns six Pi chunks).
  - Cause: the follow-up handling (the join and the history), not the document; part of the
    wrong numbers comes from a page's command table split across 800-character chunks. Left as is
    by the user's choice: a particular case, with good results elsewhere.
- **H. Follow-ups rewritten as standalone questions: tried and abandoned.** One JSON call
  rewrote the follow-up before the search. The 4B rewriter was unreliable: on cached real
  histories it got 15 of 20 golden follow-ups and 12 of 16 library ones, with wrong rewrites
  ("e quelli di pi" -> "Quali comandi ha plugin?", "E la fattura 52 invece?" -> its total instead
  of its due date, "E in agosto?" -> text copied from the previous answer); answering the rewritten
  question dropped those two golden follow-ups from 8-10 of 10 to 0/5. Prompt examples were being fitted
  to the failures just seen, so the work stopped there. The hybrid search with RRF (FR-10, FR-17)
  stays as it is.
- **Seen on the way, for the next tasks:** the classifier sends "e copilot?" (after a question on
  Pi's price) and "spiegami meglio il secondo" to the assistant reply in most runs; the
  questions about the library ("quanti documenti ci sono?") are next, answered with each document's
  name and page count (the user's choice).

### I. `feat/library-questions`: questions about the library (FR-24, FR-23, AC-15)

From the user's conversation: "quanti documenti ci sono?" got "not found" (the files are in the
`documents` table, the model only sees six chunks); "elencami i documenti caricati" worked because
retrieval happened to bring the cover pages.

- **Measure first** (before any code, real models): the classifier alone (temperature 0, one run
  per phrase) with a third value `archivio`, on the whole golden set plus the new library questions
  and content questions; main's prompt as the baseline for the existing categories. The prompt
  change must not cost the existing gates: questions to the assistant, reactions to a refusal,
  second-person questions about the documents.
- **Samples** (`make_samples.py`; never edit `golden.json`): `out_of_scope` cases of kind `library`,
  some named in the classifier prompt and the others `held_out` ("elencami i documenti caricati",
  "che file hai?", "quanti pdf ti ho dato?", "mi fai la lista dei documenti?", …); `library_not`
  cases, questions about the content that must not get the library reply ("cosa trattano i
  documenti?", "di cosa parla il contratto di fornitura?", "mi dici per ciascuno cosa trattano?").
- **Tests first** (fakes): the reply text from the documents table (plural and singular, pages,
  order, only `ready`, empty library); `archivio` routes to it with no generation call and no
  citations; an invalid or failed classification keeps the normal flow; a retrieval error does not
  hide it; the turn leaves the history and the previous question; the next question is answered
  normally.
- **Code:** `addressee.py` (enum `assistente` / `archivio` / `altro`, one prompt line with one
  example; `about_assistant` becomes `classify`, returning the category); a small `library.py`
  (`reply(conn) -> Answer`, names sorted without case and accents); `main.py` routing next to the
  assistant reply; `conversations.py` recognises the library reply by its opening. No new model
  call and no new dependency.
  - **Diverged from the plan** (measurements below): two hand-written checks on `archivio`. It
    counts only when the question names the library (whole words: documento, file, pdf,
    libreria, archivio, pagine, caricati…), and it is overruled when the question asks which
    document holds something ("quale/quali/che/c'è un documento|file|pdf" with a content verb:
    parla, tratta, contiene, menziona, scritto, spiega, riguarda, descrive, trovo). The first
    version overruled any question with a content stem; the review of the branch showed it also
    blocked library questions ("quante pagine contiene il contratto?", "sono contento: quanti
    file…"), so it was narrowed. "trovo" was added after seeing "in quale file trovo il budget
    del progetto?" fail: the check is fitted to the failures seen.
- **Measurement scripts:** `measure_offtopic.py` scores the library cases (the expected reply is
  built from the uploaded samples) and gates AC-15; `eval.py` accepts the library reply as a fixed
  reply. Both with `--only curriculum_elena_marchi.pdf` too (a CV alone).
- **Risks:** the third value may pull second-person content questions or reactions ("non ci
  sono?" after a refusal: is it about the library?) into `archivio`; the gates above catch it.
  A question that names a file ("c'è il contratto tra i documenti?") gets the list: acceptable.
- **Measured** (real models; the classifier alone runs at temperature 0, so the five runs of one
  phrase are nearly one sample):
  - Classifier alone with a third value and no other change: 10 of 11 unseen library questions
    right, but 12 of 18 reactions to a refusal and 2 follow-ups came back `archivio`; main's prompt
    sent 4 library questions ("che file hai?") to the assistant reply. With `archivio` accepted
    only when the question names the library (documento, file, pdf, …): every existing category as
    with main's prompt but one question to the assistant ("Come usi i miei file?", see the misses).
  - First end-to-end run: "quale documento parla delle ferie?" got the list in 1 of 5 runs.
    Naming "cercare in quale documento c'è qualcosa" in the prompt made it worse ("in quale file
    trovo il budget del progetto?" 5/5, ferie 2/5, penale 1/5), so it was taken out again and a
    hand-written list of content verbs (parla, tratta, contiene, menziona, scritto, spiega, …)
    now keeps such questions out of `archivio`. Four content questions were added with it, so not
    independent of it; "quale file cita Officine Fittizie?" uses a verb that is not in the list.
  - First complete code (`ab26245`; numbers kept because the verifier checked them):
    `measure_offtopic.py --runs 5` AC-15 PASS (library 55/60, unseen 50/55, no other message given
    the list: 11 content questions × 5) and AC-14 PASS (assistant 115/120, reactions to the
    assistant reply 6/90); `eval.py` PASS; follow-ups 87/90 cited. The verifier's own run: the
    same gates, off-topic 35/35, reactions 5/90, eval 36/38 expected replies, follow-ups 90/90.
    Wrongly claimed in the feature commit `aba6f74`: "13 x 5" content questions (there were 11),
    and nothing said that the check decided 10 of those 11 by construction.
  - Review fixes (`d32480f`, the narrower check above), `measure_offtopic.py --runs 5`:
    AC-15 PASS: library reply 85/90 (94%), unseen phrasings 80/85 (94%; the six review questions
    with a content verb 30/30), every list names every uploaded document, no other message given
    the list (11 content questions × 5, reactions, on-topic and out-of-scope cases). Of the 11
    content questions, 8 are decided by the checks whatever the classifier says (2 name no library
    word, 6 ask which document holds something); "cosa trattano i documenti?", "Riassumi i
    documenti." and "quale file cita Officine Fittizie?" test the classifier (0/15 given the
    list). AC-14 PASS: greeting 15/15, off-topic 34/35, assistant 115/120, no-answer 20/20, no free
    text and no citation on refusals, on-topic 99/100 with the fact (0 sent to a fixed reply),
    reactions to the assistant reply 5/90 (all "non hai niente su questo?", as before). With the
    CV alone (`--only`): AC-15 PASS, the same library numbers; AC-14 fails on off-topic (20/35) as
    it did before this task with one document. `eval.py`: 10/10, out of scope 38/38 (37/38
    expected reply), after chit-chat 20/20: PASS; library 17/18. Follow-ups not re-run: no golden
    follow-up contains a library word, so the narrower check cannot change them.
  - Misses, all five runs: "quante pagine ha il contratto di fornitura?" is not taken for a
    library question and is answered from the chunks, often with a wrong count and citations ("Il
    contratto di fornitura ha 2 pagine [1][2]"; it has 3): a wrong answer, not a refusal. "Come usi
    i miei file?" now gets "not found" instead of the assistant reply (it got the assistant reply
    before this task); the cause was not investigated. A follow-up on the list ("e di cosa parla il
    secondo?") cannot refer to it: the library turn leaves the history, as specified.
- **Done when:** the tests pass, AC-15 and AC-14 hold on the measurement, `eval.py` passes and
  `scripts/verify.sh` passes; then verifier and review.

### J. `feat/interfaccia-ibrida`: essential hybrid interface (FR-14, FR-16, FR-21, FR-25…28, NFR-7, AC-12, AC-16…20)

Approved with the user on 2026-12-13 (branch `feat/interfaccia-ibrida`, based on `main` `5c8a681`,
without mixing the separate `feat/docker-compose` branch). Zero new frontend or backend dependencies
(frontend stays `react`/`react-dom` only, existing self-hosted IBM Plex fonts, inline SVG icons).
Three sequential slices; each closes with `scripts/verify.sh`, a fresh `verifier` run, manual
checks and a slice report before starting the next.

- **Slice A — Hybrid restyle on existing backend contracts (A0→A6):**
  - **A0 (Design tokens):** replace graphite/orange tokens in `frontend/src/index.css` with the
    warm-ivory light / deep-navy dark palette (adjusting dark `--border-strong` from `#5B718C` to
    `#5F7692` so contrast on `--surface-2` reaches 3.11:1 ≥ 3.0:1 AA; headings use weight `600`,
    matching the bundled woff2 weights); add `frontend/src/theme.test.ts` verifying AA contrasts
    and zero external URLs in CSS.
  - **A1 (App shell, shared documents, local badge):** lift document state + 2 s processing poll
    into `useDocuments` shared by `App`, `ChatView` and `DocumentsView`; add persistent header
    (brand, payoff, Chat/Documenti tabs, `LocalStatusBadge` + plain-language status panel derived
    from `/api/health` and document counts, no references to `scripts/serve-models.sh`); keep both
    views mounted (`hidden`).
  - **A2 (Single-column chat & conversation drawer):** 760 px centered thread, persistent scope bar
    ("Tutti i documenti · N pronti", ready document chips, "+ N altri", explicit note for non-ready
    documents), accessible `ConversationDrawer` (focus trap, `inert`, Esc/scrim, focus return),
    reusable `ConfirmDialog` replacing `window.confirm`, sticky composer with guaranteed thread
    bottom padding so the last source card is never covered, streaming lock on conversation switch.
  - **A3 (Suggested questions):** static curated Italian questions in `SuggestedQuestions`, shown
    only when ≥ 1 document is `ready` (never while loading or with only `processing`/`failed`),
    submitting through the same `ask()` path.
  - **A4 (Inline citations, source cards, source drawer):** render valid `[n]` markers in assistant
    replies as clickable chips, add numbered `SourceCards` under each cited reply, replace the
    permanent third column with `SourceDrawer` (520 px desktop / fullscreen mobile, serif `Excerpt`
    with `<mark>` spans, explicit "Apri originale a pagina N" link, focus trap / `inert` / Esc /
    scrim / focus return, `aria-live` announcing file and page only, deleted documents readable
    without broken link); update all 15 tests in `ChatView.sources.test.tsx` without losing coverage.
  - **A5 (Onboarding & Documents view):** `OnboardingEmptyState` (zero documents, only processing,
    only failed, loading/error with retry) and responsive `DocumentsView` (desktop table / mobile
    cards, format, pages, Italian date, file-name search with `aria-live` count, specific
    409/413/415/scanned-PDF errors, `ConfirmDialog` with zero `window.confirm` left).
  - **A6 (Accessibility, mobile, zero-egress, slice close):** Playwright e2e covering onboarding →
    upload → question → citation → drawer → open original → reload → delete → historical citation,
    runtime zero-external-requests assertion, 390×844 mobile layout and composer non-overlap check;
    `scripts/verify.sh` + fresh `verifier` + Slice A report.
- **Slice B — Real collections, message `kind`, extended status (B1→B6):**
  - **B1:** `PRAGMA user_version` additive idempotent migration (`collections`, `Generale` default,
    `collection_id` on `documents` and `conversations`) with pre-Slice-B fixture migration tests.
  - **B2:** `/api/collections` CRUD, `collection_id` on upload/`PATCH /api/documents/{id}` and
    conversations, `library.reply` scoped to collection; deleting a collection moves documents and
    conversations to `Generale`.
  - **B3:** FTS5 and sqlite-vec search strictly filtered to `ready` documents in the active
    collection, verified with cross-collection distractor isolation tests before any UI selector.
  - **B4:** additive `messages.kind` end-to-end (`answer | no_answer | off_topic | library |
    greeting | info | interrupted`), backend contract tests, calm UI `no_answer` card keyed on
    `kind` (keeping `answer.NO_ANSWER` verbatim), nullable pre-migration history fallback.
  - **B5:** `GET /api/status`, `documents.indexed_at`, optional `CHAT_MODEL`/`EMBED_MODEL` config
    with live `/v1/models` fallback, app version, full status panel.
  - **B6:** `CollectionSelector` (arrow-key navigation, create/rename/delete), per-collection
    conversations/chips/suggestions/documents filter + move, streaming lock on collection switch,
    multi-collection e2e, `scripts/verify.sh` + `verifier` + Slice B report.
- **Slice C — Real stages, retry, stop generation, drag & drop, release polish (C1→C5):**
  - **C1:** real `documents.stage` (`queued | reading | indexing | done | error`) from worker; no
    fabricated percentages.
  - **C2:** atomic `POST /api/documents/{id}/retry` (202 from `failed` only) + UI "Riprova".
  - **C3:** `AbortController` in `streamAnswer` + `POST /api/conversations/{id}/stop` and
    server-side stream cancellation saving non-empty partial replies as `kind: "interrupted"`
    (`citations: []`, excluded from `context()`, labeled "Risposta interrotta"); update `REVIEW.md`
    for this explicit exception.
  - **C4:** drag-and-drop upload sharing file-picker validation/errors; ingestion cancellation
    explicitly out of scope without worker cooperation.
  - **C5:** copy polish, short user guide, final checklist, real-model eval (with user consent),
    `scripts/verify.sh`, `verifier`, diff review against `REVIEW.md`, final report.

### At the end: licence and CI

- **Licence (done, `docs/license`):** MIT, chosen by the user, copyright "devsu88" (the git author),
  2026. Checked against the dependencies first: FastAPI and React MIT, sqlite-vec MIT or Apache-2.0,
  uvicorn, httpx and pypdf BSD-3-Clause, python-multipart Apache-2.0, the IBM Plex fonts SIL OFL
  (their `OFL.txt` is in the repo), the models Apache-2.0. All are compatible with MIT. `LICENSE`
  at the root and a License section in the README.
- **Remote and CI (open):** the user asked for the GitHub repository to be created; the name,
  visibility and the first push wait for the user's explicit go-ahead. Then the workflow described
  under "Out of this plan": `npm ci` and `scripts/verify.sh` on every push and pull request.

## Verification (each slice + end to end)

1. Per slice: the single verification command from slice 0 exits 0, and the new AC tests are listed
   in the output.
2. End to end, once on real hardware:
   - `scripts/build_llama.sh` → `scripts/download_models.sh` → `scripts/serve-models.sh`;
   - `cd backend && uv run uvicorn app.main:app --host 127.0.0.1 --port 8000`;
   - open `http://127.0.0.1:8000`, upload the samples, ask questions, open a citation, restart the
     backend and continue the conversation;
   - finally run `scripts/eval.py`.
3. Disk hygiene: delete the llama.cpp build intermediates after the build. Keep one `.venv`. Don't
   touch the uv cache.

## Residual Fixes Plan (2026-12-14, approved on `feat/interfaccia-ibrida` from `4bd5ec3`)

Four ordered tickets with separate TDD commits (`test:` failing first, then `fix:` without weakening tests):

1. **Ticket 3a (`MO-22`, model label):** Export `formatModelLabel` in `frontend/src/localStatus.ts` (strip paths, `.gguf`, shard/quantization suffixes, clean fallback), remove `.status-model-tech` raw `.gguf` display from `LocalStatusBadge.tsx`, and verify in Vitest + Playwright (`e2e_server.py` + `app.e2e.ts`).
2. **Ticket 2 (`ancoraggio date`, superseding D8):** Measure real-model baseline via `scripts/measure_dates.py`, inject local Italian date (`today_fn` / `format_italian_date`) as a non-citable temporal reference in `backend/app/answer.py` and `backend/app/main.py` (standalone calendar questions yield `off_topic`/`no_answer`, never fake citations), re-measure `measure_dates.py`, `eval.py` (`AC-11`), and `measure_offtopic.py` (`AC-14`/`AC-15`), and update `spec/spec.md` (D8), `intent/intent.md`, and `docs/c5-closure-report.md`.
3. **Ticket 1 (`MO-18`, vector search O(N)):** Migrate `chunks_vec` (`SCHEMA_VERSION = 6`) to `vec0(collection_id integer partition key, is_ready integer, embedding float[1024])`, keep partitions synchronized on ingest/move/collection-delete/retry/delete, query via `WITH knn AS MATERIALIZED (...)` in `backend/app/search.py`, verify exact top-k equivalence and `vector_scoped_p50_ms < 50 ms` at 10,000 chunks, and record 500/2k/10k/50k benchmark numbers in `spec/spec.md` and `docs/c5-closure-report.md`.
4. **Ticket 3b (`MO-22`, document preview, superseding D10):** Add `GET /api/documents/{doc_id}/preview` (indexed chunks stitched per page without overlap, capped safely, honest state for `processing`/`failed`) and an accessible `DocumentPreviewDrawer` in `DocumentsView.tsx` (zero new dependencies, no `pdf.js`, explicit PDF extracted-text disclaimer, Esc/focus-trap/inert/focus-return/390px mobile), and update `spec/spec.md` (D10), `intent/intent.md`, and `docs/c5-closure-report.md`.
