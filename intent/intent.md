# Intent — my-office MVP

> Playbook stage: 1. Plan. Next artifact: `spec.md`.

## Why

I want a document assistant for office paperwork that runs **only on my computer**. Contracts,
invoices and notes must never go through cloud services. This is also the project I use to learn
Claude Code by following the AI-native SDLC playbook (intent → spec → plan → build → test → review).

Inspiration: [mfranzon/local-office](https://github.com/mfranzon/local-office). This is our own
implementation; no upstream code is copied.

## Who

Me, as the first user: a single person with a folder of documents on Linux.

## Outcomes

1. I upload digital PDFs, `.txt` and `.md` files, and the app indexes them.
2. I ask a question in Italian and get an answer, in Italian, grounded **only** in my documents.
3. Every answer cites its source (**file and page**), and I can open the citation.
4. When the documents don't contain the answer, the app says so instead of making one up.
5. Conversations are saved: I can see the list of past conversations, reopen one and continue it.
6. Everything runs locally: llama.cpp (`llama-server`) on the GPU, with no network calls except the
   initial model download.

## Addendum (2026-11-21): which sentence supports the answer

Outcome 3 asks for file and page. The source panel now shows the whole cited passage, and I also
want the sentence that supports the answer marked inside it. It must be honest about being a hint,
work with the small local model, never invent text, and fall back to the whole passage when it
cannot decide. Specified in FR-22, planned as task C in `plan.md`.

## Interface

A web page served on `localhost`; no desktop window. The UI is in Italian only.

## Out of scope (future intents)

OCR for scans and photos; Word, Excel and PowerPoint files; folder sync; entity wiki; the Desk
editor; skills; MCP connectors; a native desktop app; installers; multiple users; UI languages
other than Italian.

## Constraints

- Hardware: RTX 2070 (8 GB VRAM), 16 GB RAM, Ubuntu 20.04.
- Disk: about 11 GB free. Use small GGUF models (an LLM of about 4B parameters, quantized, plus a
  small embedder), with sizes confirmed before downloading.
- Python with `uv`, without torch. Tests run **without models** (fake LLM and fake embedder).
- Proposed stack: FastAPI, SQLite (sqlite-vec + FTS5) and React/Vite. The spec makes the final
  decision.

## How I know it works

- On a set of 5–10 sample documents, at least 8 out of 10 questions get a correct answer citing the
  right page.
- For questions the documents don't answer, the app says it can't find the answer.
- After a restart, past conversations are still there and can be continued.
- `uv run pytest` passes with no models downloaded.

## Addendum (2026-12-14): hybrid interface, collections, operational controls, and recorded decisions

Following the hybrid-interface expansion (Slices A/B/C) and QA hardening (`MO-01`–`MO-25`), the
shipped scope includes:

- **Hybrid UI:** Single-column chat, right-side source drawer with supporting-sentence highlights
  and «Apri originale» inline tab opening, left-side conversation drawer, and a plain-language
  local-status badge/panel (`GET /api/health`, `GET /api/status`).
- **Document collections:** Single collection per document and conversation (`Generale` non-deletable
  default) with strict retrieval/prompt isolation, per-scope composer drafts, and collection
  management from both Chat and Documenti.
- **Ingestion & generation lifecycle:** Ordered real indexing stages (`queued → reading → indexing →
  done`/`error`), atomic retry without duplicate chunks, drag-and-drop upload, mid-stream stop
  persisting partial output as `kind: "interrupted"` (excluded from future prompt context), and
  loopback-only API origin/host enforcement.
- **Recorded product decisions:**
  - *Lightweight extracted-text document preview (`MO-22` / `D10`, updated 2026-12-14):*
    Documents view includes «Anteprima» (an accessible drawer showing indexed extracted text by
    page without `pdf.js`, declaring for PDFs that it is extracted text rather than rendered pages)
    alongside «Apri originale», which opens the file inline in a browser tab with
    `X-Content-Type-Options: nosniff` (plus `Content-Security-Policy: default-src 'none'; sandbox`
    on `.txt`/`.md`).
  - *Local Italian current-date anchor (`D8`, updated 2026-12-14):* `SYSTEM_PROMPT` injects the
    local Italian date as a non-citable temporal reference so deadlines and durations in documents
    are evaluated against today (`7/18` → `17/18` in `scripts/measure_dates.py`, `AC-11`/`AC-14`/
    `AC-15` `PASS`), while standalone calendar queries (`"Che giorno è oggi?"`) stay `off_topic` /
    `no_answer` with `citations: []` (see `docs/c5-closure-report.md`).
  - *Residual operational dispositions (`MO-25` #1–#7):* Declared conversation merge to `Generale`
    on collection delete, `409` concurrent-generation lock, startup recovery + retry for orphaned
    uploads, `nosniff`/CSP headers, streaming 1 MB / 50 MB upload cap, concurrent health/status
    probes with defensive `data[0]` check, and `trust_env=False` on local `llama-server` clients.
