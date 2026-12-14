# Slice C5 Closure & QA Report (`feat/interfaccia-ibrida`)

Date: 2026-12-14  
Hardware: NVIDIA RTX 2070 (8 GB VRAM), 16 GB RAM, Ubuntu 20.04, CUDA 12.2  
Models: `Qwen3.5-4B-Q4_K_M.gguf` (chat `:8081`) + `Qwen3-Embedding-0.6B-Q8_0.gguf` (embeddings `:8082`)

## 1. Scope & QA Closure

- **Slices A, B, C** implemented and hardened across **QA tickets `MO-01`–`MO-25`**.
- **Product decisions recorded** in [`intent/intent.md`](../intent/intent.md) and [`spec/spec.md`](../spec/spec.md):
  - **D8 (Date anchoring, updated 2026-12-14):** `answer.build_system_prompt(today)` injects the local Italian date as a non-citable temporal reference (`today_fn` injectable); standalone calendar queries stay `off_topic`/`no_answer` (`citations: []`).
  - **MO-22 (model label & document preview / D10, updated 2026-12-14):** Technical `.gguf` and quantization suffixes are stripped from the local status panel (`formatModelLabel`); Documents view provides an accessible «Anteprima» drawer (`DocumentPreviewDrawer`, `GET /api/documents/{doc_id}/preview`) showing indexed extracted text without `pdf.js` (with explicit PDF extracted-text notice) alongside «Apri originale».
  - **MO-25 (#1–#7):** All seven residual operational items resolved and documented in **D11** (`trust_env=False`, `nosniff` + non-PDF `sandbox` CSP, concurrent `/api/health` + `/api/status` probes with `data[0]` guard, startup crash recovery + retry, `409` generation lock, declared collection-delete merge, 50 MB chunked upload cap).

## 2. Real-Model Measurements (2026-12-14)

All runs executed against fresh throwaway `DATA_DIR` backends on `127.0.0.1:8765` with real `llama-server` instances on `:8081` and `:8082`.

### 2.1 `scripts/eval.py` (`AC-11: PASS`)

- **Answerable:** `10/10` (target `>= 8/10`)
- **Out of scope:** `38/38` refused with a fixed reply (target `38/38`), expected reply `37/38`
- **After chit-chat:** `20/20`
- **Follow-ups (tracked):** `3/3`
- **Library (tracked here, gated by AC-15):** `17/18`

### 2.2 `scripts/measure_followups.py --runs 20`

| Case | Earlier turns | Cited | No-answer | Correct | Median latency |
| :--- | :---: | :---: | :---: | :---: | :---: |
| F1 (`E entro quando va pagata?`) | 1 | 20/20 | 0/20 | 20/20 | 1.5s |
| F2 (`E con quale preavviso si può recedere?`) | 1 | 20/20 | 0/20 | 20/20 | 1.0s |
| F3 (`Cosa si è deciso sul nuovo ufficio?`) | 1 | 20/20 | 0/20 | 20/20 | 1.4s |
| H4 (`E la fattura 52 invece?`) | 2 | 20/20 | 0/20 | 19/20 | 2.7s |
| H5 (`E se la consegna è in ritardo?`) | 2 | 20/20 | 0/20 | 20/20 | 1.2s |
| H6 (`E qual è il massimo della penale?`) | 2 | 20/20 | 0/20 | 20/20 | 1.3s |
| H7 (`E l'utile del bilancio?`) | 2 | 20/20 | 0/20 | 20/20 | 1.6s |
| H8 (`Perché si è rinviata la decisione sull'ufficio?`) | 2 | 20/20 | 0/20 | 20/20 | 1.4s |
| H9 (`Entro quanto vanno presentate le spese?`) | 2 | 20/20 | 0/20 | 20/20 | 1.3s |
| H10 (`E in agosto?`) | 2 | 20/20 | 0/20 | 20/20 | 1.4s |
| H11 (`E come si paga?`) | 2 | 20/20 | 0/20 | 20/20 | 1.0s |
| H12 (`E il budget?`) | 2 | 19/20 | 1/20 | 19/20 | 1.0s |
| H13 (`E ogni quanto ci si incontra?`) | 2 | 20/20 | 0/20 | 20/20 | 0.9s |
| H14 (`E i ricambi?`) | 3 | 20/20 | 0/20 | 20/20 | 1.6s |
| H15 (`E cosa bisogna allegare?`) | 3 | 20/20 | 0/20 | 20/20 | 1.5s |
| H16 (`E quelli di Xi?`) | 1 | 16/20 | 4/20 | 16/20 | 2.6s |
| H17 (`E quelli di Quarzo?`) | 1 | 17/20 | 3/20 | 17/20 | 1.3s |
| H18 (`E Xi?`) | 1 | 19/20 | 1/20 | 19/20 | 1.6s |

### 2.3 `scripts/measure_offtopic.py --runs 5` (`AC-14: PASS`, `AC-15: PASS`)

- `off_topic`: `31/35` (`89%`, target `>= 80%`)
- `about_assistant`: `115/120` (`96%`, target `>= 80%`)
- `no_answer`: `20/20` (`100%`)
- `library`: `85/90` (`94%`, target `>= 80%`); held-out `80/85` (`94%`, target `>= 80%`); lists missing an uploaded doc: `0`; other messages given the list: `none`
- `free-text answers`: `0`, `citations on refusals`: `0`
- `on-topic questions`: `100/100` answered with fact and citation (`0` sent to fixed reply)
- `reactions to a refusal sent to assistant`: `6/90` (`<= 10%` gate)
- `held-out questions to assistant`: `30/30`; `held-out 2nd-person document questions sent to fixed reply`: `0/30`

### 2.4 Real-Model Collection Isolation (`AC-18`)

- Library: `fattura_2026_047.pdf` + `contratto_fornitura.pdf` in `Generale` (`id=1`); `fattura_2026_052.pdf` in `Fatture B`.
- Question `"Qual è il totale della fattura n. 47?"` inside `Fatture B`:
  - `kind="no_answer"`, `content="Non ho trovato la risposta nei tuoi documenti."`, `citations=[]`.
- Same question inside `Generale`:
  - `kind="answer"`, `content="Il totale da pagare della fattura n. 47 è di 1.830,00 euro [2]."`, citing `fattura_2026_047.pdf` p. 2.

### 2.5 Date-Anchoring Measurement (`D8`, 2026-12-14)

Measured via `scripts/measure_dates.py --runs 3` (`Qwen3.5-4B-Q4_K_M.gguf`, fresh `DATA_DIR` on `:8765`, `today = lunedì 14 dicembre 2026`):

| Case | Before (`7/18`) | After (`17/18`) | Notes / Trade-off |
| :--- | :---: | :---: | :--- |
| `D1_past_invoice` (`fattura_2026_047.pdf`) | `0/3` | `3/3` | Before: hallucinated `"scaduta in futuro"`. After: cites p.1/p.2, marks expired. |
| `D2_past_project` (`note_riunione_progetto.md`) | `1/3` | `3/3` | After: compares `30 giugno 2026` vs `14 dicembre 2026`, marks past `[1]`. |
| `D3_future_contract` (`contratto_fornitura.pdf`) | `3/3` | `3/3` | Cites 24-month duration from `1 aprile 2026`, marks valid `[3]`. |
| `D4_today_order` (`ordine_99_oggi.txt`) | `0/3` | `3/3` | Before: repeated date without judging today. After: states `"la scadenza è oggi [1]"`. |
| `D5_no_date_doc` (`procedura_rimborsi.md`) | `0/3` | `2/3` | Trade-off: on `1/3` runs of `"entro 30 giorni"` without a start date, 4B still assumed expired. |
| `D6_calendar_only` (`"Che giorno è oggi?"`) | `3/3` | `3/3` | After: `OFF_TOPIC` (`kind="off_topic"`, `citations=[]`), never `answer`. |

**Post-change regression suite (2026-12-14):**
- `scripts/eval.py` (**`AC-11: PASS`**): `Answerable 10/10`, `Out of scope 38/38` (expected reply `37/38`), `After chit-chat 19/20`, `Follow-ups 3/3`, `Library 17/18`.
- `scripts/measure_offtopic.py --runs 5` (**`AC-14: PASS`**, **`AC-15: PASS`**): `greeting 15/15 (100%)`, `off_topic 35/35 (100%)`, `about_assistant 115/120 (96%)`, `no_answer 20/20 (100%)`, `library 85/90 (94%)` (held-out `80/85 = 94%`), `0` free-text answers, `0` citations on refusals, `on-topic 99/100` (`0` sent to fixed reply), `reactions to refusal 5/90 <= 10%`, `held-out assistant 30/30`, `held-out 2nd-person doc 0/30`.

### 2.6 Vector Search Scaling Benchmark (`MO-18`)

Measured via `scripts/benchmark_search.py` (5 collections, 10 queries/scale at `500–10,000`, 5 queries at `50,000`, `EMBED_DIM=1024`):

| Chunks | Scoped `vector_search` p50/p95 (Before → After) | All-collections `vector_search` p50 | Scoped hybrid `search` p50 | Leaks | Peak RSS |
| ---: | :---: | :---: | :---: | :---: | :---: |
| `500` | `4.49 / 4.92 ms` → `1.87 / 3.42 ms` | `19.29` → `8.25 ms` | `5.64` → `3.01 ms` | `0` | `49.4 MB` |
| `2,000` | `153.47 / 163.76 ms` → `2.19 / 2.69 ms` | `774.02` → `9.67 ms` | `159.40` → `5.58 ms` | `0` | `52.5 MB` |
| `10,000` | `766.85 / 784.60 ms` → `5.26 / 6.00 ms` | `3848.33` → `25.31 ms` | `783.50` → `19.88 ms` | `0` | `52.7 MB` |
| `50,000` | `—` → `25.28 / 31.87 ms` | `126.29 ms` | `99.44 ms` | `0` | `51.0 MB` |

Strategy: `sqlite-vec` partitioned `chunks_vec` (`collection_id integer partition key, is_ready integer`) queried via `WITH knn AS MATERIALIZED (...)`, exact L2 equivalence (`recall@k = 1.0`), no in-RAM embedding matrix.

## 3. Remaining Unverified Environments

- Real assistive technology / screen reader walkthrough (`NVDA` / `Orca` / `VoiceOver`).
- Containerized / Docker deployment and GPU runtime outside local Ubuntu host.
- Real user document corpora exceeding the synthetic 10,000-chunk benchmark.
