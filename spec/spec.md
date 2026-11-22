# Spec — my-office MVP

> Playbook stage: 2. Design. Input: `intent/intent.md`. Next artifact: `plan.md`.
> Status: **ready for approval**. Decisions are recorded in §8.

## 1. Overview

A single-user web app on `localhost` for Italian-language Q&A over the user's own documents.
All processing (parsing, embeddings, generation) runs on the local machine.

```
Browser (React SPA, Italian UI)
   │  HTTP + SSE, same origin
   ▼
FastAPI backend ── 127.0.0.1:8000, serves API and the built SPA
   ├─ SQLite (one file): documents, chunks, FTS5 index, sqlite-vec index, conversations
   ├─ data dir: original uploaded files
   └─ llama-server ×2 on loopback: chat model (GPU), embedding model
```

Stack: Python 3.12 + `uv`, FastAPI, SQLite ≥ 3.45 with FTS5 and the `sqlite-vec` extension
(verified: the uv-managed Python 3.12 ships SQLite 3.53 with FTS5 and extension loading),
React + Vite + TypeScript, llama.cpp `llama-server` built with CUDA.

## 2. Documents (ingestion)

- **FR-1** The user uploads one or more files from the Documents page. Accepted: `.pdf`, `.txt`, `.md`.
- **FR-2** Each upload is stored under the data dir by document id. Its SHA-256 is recorded, and
  re-uploading identical content is rejected as a duplicate.
- **FR-3** Text extraction:
  - PDFs use their text layer, one record per page. Use a permissively licensed parser (`pypdf` or
    `pypdfium2`). Avoid PyMuPDF because it is AGPL.
  - `.txt` and `.md` files are a single "page 1".
- **FR-4** A PDF page with no extractable text is skipped. If a whole PDF has no text, the document
  is marked `failed` with the Italian message "Nessun testo trovato (le scansioni non sono ancora
  supportate)".
- **FR-5** Chunking is per page, roughly 800 characters with about 15% overlap, and **a chunk never
  spans two pages**, so every chunk maps to exactly one (document, page).
- **FR-6** Each chunk is embedded (sqlite-vec) and indexed for keywords (FTS5, with diacritics
  removed so "perché" matches "perche").
- **FR-7** Ingestion runs in the background. Document status goes `processing` → `ready` | `failed`,
  and the UI shows it without a manual page reload.
- **FR-8** Deleting a document removes its file, its chunks, and its vector and FTS rows. Answers
  already saved in conversations keep their citation text, but the link shows "documento eliminato".
- **FR-9** Limits: 50 MB per file. Unsupported types and oversize files get a clear Italian error,
  and nothing is stored.

## 3. Retrieval and answers

- **FR-10** Hybrid search: the top 20 results from vector search and the top 20 from FTS5 are fused
  with Reciprocal Rank Fusion (k = 60). The top 6 chunks become the answer context.
- **FR-11** The prompt gives the model the numbered sources `[1]…[n]` (file name, page, text) and
  instructs it to:
  - answer in Italian;
  - use only those sources;
  - cite them inline as `[n]`;
  - output a fixed sentinel instead of an answer when it cannot or should not answer: one for
    "the question is about the documents but the sources don't contain the answer", one for
    "the question has nothing to do with the documents", one for "the question is addressed to the
    assistant itself", one for a plain greeting (FR-13, FR-23).
- **FR-12** The answer streams token by token to the UI (SSE). At the end, the server sends the
  citation list. Each `[n]` the model actually used is resolved to (document id, file name, page,
  excerpt). Out-of-range `[n]` markers are removed.
- **FR-13** No-answer handling: if retrieval returns no chunks, or the model emits the no-answer
  sentinel (`NESSUNA_RISPOSTA`), or the answer has no valid citation, the reply is exactly "Non
  ho trovato la risposta nei tuoi documenti." and has no citations.
- **FR-14** A plain click on a citation shows its source in a side panel: file name, page, and the
  cited passage, which is the whole chunk that was given to the model as source `[n]` (no single
  sentence is picked, because the model does not say which one it used). The panel also offers
  a link that opens the original file: PDFs open in a new tab at the cited page (`#page=N`),
  `.txt`/`.md` files open as plain text. A modified click (Ctrl, Cmd, Shift, Alt) or a middle
  click on the chip follows the chip's own link to the same file. With no source picked, the
  panel shows the first source of the latest answer; a new answer or another conversation drops
  the pick.

- **FR-23** Off-topic messages, questions about the assistant, and greetings. Retrieval always runs
  and the model decides the category in the same generation that answers questions (a follow-up
  such as "E in agosto?" cannot be judged without the history and the sources). One category is
  also decided before the answer is generated: a question addressed to the assistant. A model that
  sees a CV next to "Di cosa ti occupi?" answers as the CV's owner, so a short classification call
  sees only the question (with the previous user question and the reply it got, as context: "non ci
  sono?" after a refusal is about the documents) and answers `assistente`, `archivio` (a question
  about the library itself, FR-24) or `altro` under a JSON schema. It runs in parallel with retrieval and adds about 0.2-0.5 s to the answer (plan task E). When it
  says `assistente` the reply below is sent and no answer is generated; on `altro`, a failure, a
  timeout (5 s) or an invalid reply, the normal flow goes on and the model may still end with
  `SU_DI_TE`. Retrieval errors do not hide this reply. It signals the category with a
  sentinel and never writes the reply itself; the server replaces the whole answer with a fixed
  Italian message and no citations:
  - `FUORI_CONTESTO` (general knowledge, news, requests for something else): "Questa domanda non
    riguarda i tuoi documenti. Rispondo solo in base ai file che hai caricato, senza usare
    conoscenze esterne né internet. Prova a chiedermi qualcosa sul loro contenuto.";
  - `SU_DI_TE` (a question addressed to the assistant: who it is, what it can do, how it works, why
    it does not answer): "Sono il tuo assistente per i documenti. Rispondo a domande sul contenuto
    dei file che hai caricato e indico da quale pagina prendo l'informazione. Non uso conoscenze
    esterne né internet." A second-person question ("chi sei?", "cosa sai fare?", "come puoi
    aiutarmi?") is always about the assistant, never about a person who appears in a document, even
    when the only document is a CV: the answer must not speak in the first person with that
    person's skills.
  - `SALUTO` (only a greeting or thanks): "Ciao! Sono il tuo assistente per i documenti: chiedimi
    qualcosa sul contenuto dei file che hai caricato.".
  - If a reply holds more than one sentinel, the order of FR-13 first, then `SU_DI_TE`, then
    `FUORI_CONTESTO`, then `SALUTO` decides. A message that greets and also asks about the documents ("Ciao! Quanto dura
    il contratto?") is answered normally.
  - A reply with a valid `[n]` citation is an answer, whatever other words it holds: a source
    heading in capitals ("SALUTO FINALE") quoted in a cited answer, or a stray sentinel after a real
    answer, does not turn it into the greeting, off-topic or assistant reply. `NESSUNA_RISPOSTA` keeps its
    precedence (FR-13).
  - These replies are saved in the conversation like any other, but a turn answered with the
    greeting, off-topic or assistant reply is left out of the history and of the previous question
    that FR-17 uses (shown back as plain prose it would teach the model to copy it, and its
    question would pollute the next retrieval). Turns answered with the no-answer reply stay.
    An on-topic question after chit-chat is answered normally (AC-14).
- **FR-22** Supporting sentences. Once an answer is final, the server picks, inside each cited
  chunk, the sentence or sentences that support the claims citing it, and the source panel marks
  them inside the passage (FR-14). The pick is a *support hint*, not proof: the model chooses it
  after the fact and the UI never presents it as the sentence the model "used".
  - The chunk text is split into sentences with offsets (an Italian-aware splitter: abbreviations
    such as "S.r.l.", "S.p.A.", "n.", "art."; amounts such as "1.830,00"; dates such as
    "12/03/2026"; list markers).
  - One short extra model call per cited source (usually one to three per answer, run one after
    the other). The prompt has the chunk's sentences numbered `1)`, `2)`… first, then the claim to
    support: the answer sentences that cite that source, with the `[n]` markers removed. The reply
    is constrained by a JSON schema (llama-server grammar) to at most 2 sentence numbers. The
    server drops any number out of range. The model never copies text, so it cannot return a
    sentence that is not in the chunk.
  - If the call fails, times out, or gives no valid index for a citation, that citation has no
    marked sentence and the panel shows the whole passage as before. Nothing is guessed in its
    place. A lexical-overlap pick (most similar sentence) exists only as a measurement reference
    (AC-13), never as a fallback.
  - Delivery: `final` is sent as soon as the answer is saved, so first-token time and the time to
    the final text do not change. Then one `highlights` event follows, and the stored message is
    updated. A failure here never becomes an `error` event: it is logged and the stream ends.
  - API: each citation gains `spans`, a list of `[start, end]` offsets into `excerpt`, in UTF-16
    code units to match the browser. Absent or empty means "whole passage". Messages saved before
    this feature have none. No schema migration (citations are stored as JSON).
- **FR-24** Questions about the library. "Quanti documenti ci sono?", "elencami i documenti
  caricati" ask about the library, not about what the documents say: retrieval would hand the model
  six chunks and no list of files, so the answer was "not found" or a guess from cover pages.
  - The classification call of FR-23 answers `archivio` for a question about which or how many
    documents are loaded, their names or their pages. A question about their content ("di cosa
    parla il contratto?", "cosa trattano i documenti?") stays `altro`. Two hand-written checks
    bound the call: `archivio` counts only when the question names the library (documento, file,
    pdf, libreria, archivio, pagine, caricati), and not when it asks which document holds
    something ("quale/che documento" with a content verb such as parla, contiene, menziona); in
    both cases the normal flow answers.
  - On `archivio` the reply is built from the documents table, with no model call and no
    citations: the `ready` documents, by name (case-insensitive order), each with its page count
    (`.txt` and `.md` count as one page, FR-3):
    "Hai caricato 2 documenti:\n- contratto.pdf (3 pagine)\n- note.md (1 pagina)" (singular "1
    documento"; "pagina" for one page). With no `ready` document: "Non hai ancora caricato
    documenti consultabili." Documents still processing or failed are not listed: they cannot be
    searched.
  - As with the FR-23 replies, retrieval errors do not hide it, and the turn is left out of the
    history and of the previous question of FR-17. The reply is recognised by its fixed opening
    ("Hai caricato " followed by a count, or the no-documents sentence), since its list changes.

## 4. Conversations

- **FR-15** Every question/answer pair is persisted (with citations) in a conversation. A
  conversation's title is the first question, truncated to 60 characters.
- **FR-16** The sidebar lists conversations, most recently updated first. The user can open one,
  continue it, start a new one or delete one.
- **FR-17** Follow-up questions:
  - Generation gets the last 3 turns of history.
  - The retrieval query is the current question, concatenated with the previous user question when
    the conversation has one; the keyword search also runs on the current question alone, at a
    quarter of the weight, so that a follow-up naming another subject ("E quelli di Pi?" after a
    question about OpenCode) keeps its own rare word instead of being buried by the old one.
- **FR-18** Conversations survive backend restarts.

## 5. Models

- **FR-19** Disk budget for all GGUF files together: **≤ 4 GB**.
  - Chat: an instruction-tuned model of about 3–4B parameters, quantized at about Q4, that fits in
    8 GB VRAM with an 8k context.
  - Embeddings: a multilingual model of 1 GB or less that handles Italian.

  The plan picks the exact files, and the user confirms the sizes before anything is downloaded.
- **FR-20** The binary and model paths come from environment variables (`LLAMA_SERVER`,
  `MODELS_DIR`). The data dir defaults to `~/.local/share/my-office` (`DATA_DIR`).
- **FR-21** `GET /api/health` reports whether the backend, the chat model and the embedding model
  are reachable. When a model is down, the UI shows an Italian banner instead of failing silently.

## 6. Non-functional

- **NFR-1 Local only.** Every network endpoint the backend binds to or calls is restricted to
  loopback:
  - the backend binds only to `127.0.0.1`;
  - configured llama-server URLs must point to loopback hosts, and startup is refused otherwise;
  - no telemetry and no external fonts or CDNs in the SPA.
- **NFR-2 File safety.** Files are served only by document id, never by a user-supplied path.
  Uploaded file names are sanitized and used only for display.
- **NFR-3 Testability.** The LLM and the embedder sit behind small interfaces with fake
  implementations. `uv run pytest` passes with no models, no GPU and no network.
- **NFR-4 Dependencies.** No torch or CUDA Python wheels. Linting uses ruff (Python) and oxlint
  (TypeScript, the Vite template default), and both pass in CI-equivalent local commands.
- **NFR-5 Responsiveness (soft target, measured manually).** On the RTX 2070, the first answer
  token appears within 5 s for a 6-chunk context.
- **NFR-6 Cost of highlights (soft target, measured manually).** The extra call of FR-22 adds
  at most 2 s after the final text on the RTX 2070 for an answer with up to 3 citations.

## 7. Acceptance criteria

Each item is checked by an automated test (T) using fakes, or manually with real models (M).

| ID | Criterion | How |
|----|-----------|-----|
| AC-1 | Uploading a 3-page PDF, a `.txt` and a `.md` file yields `ready` documents, with chunks mapped to the correct pages | T |
| AC-2 | A text-less PDF ends `failed` with the scan message. Oversize and unsupported files are rejected and nothing is stored | T |
| AC-3 | A duplicate upload is rejected | T |
| AC-4 | Hybrid search returns a chunk that only FTS finds and a chunk that only vector search finds | T |
| AC-5 | The fake LLM's `[1]`, `[3]` and `[9]` (with 6 sources) yield exactly two citations, with the correct doc and page | T |
| AC-6 | No retrieved chunks, the no-answer sentinel, or no valid citation each produce the exact no-answer reply; `FUORI_CONTESTO`, `SU_DI_TE` and `SALUTO` each produce their exact fixed reply, with no citations (FR-23) | T |
| AC-7 | Deleting a document removes its file, chunks, FTS rows and vector rows | T |
| AC-8 | Conversations persist across an app restart (new DB connection) and can be continued | T |
| AC-9 | Startup is refused when a llama-server URL is not loopback. The file endpoint rejects unknown ids | T |
| AC-10 | `uv run pytest`, `ruff check`, and `npm run lint && npm run build` all pass with no models present | T |
| AC-11 | On 5–10 sample Italian documents, at least 8 of 10 golden questions are answered correctly with the right page, and every out-of-scope question gets one of the fixed replies (no-answer, off-topic, assistant, greeting) with no citations (questions about the library are measured by AC-15) | M (eval script) |
| AC-12 | A plain click on a citation shows the cited passage in the side panel without opening a tab; the panel link opens the original PDF at the cited page | T (Playwright: click shows the panel and opens no tab, link to `#page=N`, PDF served inline) + M (the viewer opens at that page) |
| AC-13 | On the golden set, with the expected supporting sentence labelled for each case, the model pick (FR-22) marks the expected sentence in at least 80% of cases and no less often than the lexical reference | M (measurement script, real models; the result goes in the commit) + T (splitter, parsing, event order and persistence with fake models) |
| AC-14 | On the golden set's out-of-scope messages, the model picks the expected category in at least 80% of the runs, greetings in at least 90%, and questions to the assistant in at least 80% also with a CV among the documents, counting only phrasings that no prompt names, with no on-topic question (including second-person ones such as "Puoi dirmi…") sent to the assistant reply and at most 10% of the short reactions to a refusal ("non ci sono?", "sicuro?") sent to it (the measurement also lists any single reaction sent there in more than half of its runs), and no run gives a free-text answer or a citation; on-topic questions do not get worse than before the change: `scripts/eval.py` still 10/10 answered and every out-of-scope message refused with a fixed reply, follow-ups cited at least 19 of 20, and an on-topic question asked after a greeting, after an off-topic question, or with a greeting in front is answered with a citation | M (eval and measurement scripts, real models; the numbers go in the commit) + T (routing of each sentinel with fake models) |
| AC-15 | On the golden set's questions about the library, the library reply (FR-24) comes back in at least 80% of the runs, counting phrasings that the classifier prompt does not name separately (reported, same threshold), also with a CV among the documents; no question about the documents' content (including "cosa trattano i documenti?") and no other out-of-scope message gets it; AC-14 still holds | M (measurement script, real models; the numbers go in the commit) + T (reply text from the documents table, routing, history, retrieval error) |

## 8. Decisions (resolved with the user)

- **D1 — llama-server lifecycle.** A committed script, `scripts/serve-models.sh`, starts both
  llama-server processes on loopback. The backend only connects to them and never spawns processes.
  A built-in process supervisor is a future intent.
- **D2 — Evaluation documents.** A committed script generates synthetic Italian invoices, contracts
  and meeting notes, plus the golden question set used for AC-11. The user may add real documents
  locally, outside git.
- **D3 — llama.cpp build.** A committed script builds `llama-server` from source with CUDA 12.2
  (`nvcc` is present). Prebuilt release binaries are not used, because they may not run on
  Ubuntu 20.04's glibc.
- **D4 — Library reply.** The reply to a question about the library lists each document's name and
  page count (2026-11-22).
