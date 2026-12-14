# Slice C5 Closure & QA Report (`feat/interfaccia-ibrida`)

Date: 2026-12-14  
Hardware: NVIDIA RTX 2070 (8 GB VRAM), 16 GB RAM, Ubuntu 20.04, CUDA 12.2  
Models: `Qwen3.5-4B-Q4_K_M.gguf` (chat `:8081`) + `Qwen3-Embedding-0.6B-Q8_0.gguf` (embeddings `:8082`)

## 1. Scope & QA Closure

- **Slices A, B, C** implemented and hardened across **QA tickets `MO-01`–`MO-25`**.
- **Product decisions recorded** in [`intent/intent.md`](../intent/intent.md) and [`spec/spec.md`](../spec/spec.md):
  - **MO-19 / D8:** `SYSTEM_PROMPT` stays strictly document-grounded without system-clock injection (trade-off documented below).
  - **MO-22 (document preview):** «Apri originale» serves files inline in a browser tab (no in-app preview modal, consistent with D5).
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

### 2.5 Date-Anchoring Baseline (`MO-19` / `D8`, 2026-12-14)

Without current-date injection in `SYSTEM_PROMPT`:
- **Q1** (`"La fattura n. 47 è già scaduta o scade in futuro?"`, issued 12/03/2026, due +30 days): replied `"La fattura n. 47 è scaduta in futuro... il che implica una scadenza futura rispetto all'attuale data di riferimento del documento."` (hallucinated future relative tense).
- **Q2** (`"Il contratto di fornitura di cancelleria è già scaduto o è ancora valido oggi?"`): quoted the 24-month duration from 1 April 2026 without judging past vs future.
- **Q3** (`"Qual è la scadenza della fattura n. 47 e siamo oltre quella data?"`): computed 12 April 2026 and explicitly answered `"Non è possibile determinare dalla fonte se siamo oltre quella data, poiché il documento non indica la data corrente [2]."`

**Decision:** Keep `SYSTEM_PROMPT` unchanged to protect `AC-11`/`AC-14`/`AC-15` and record this limitation explicitly in `spec/spec.md` (**D8**) and `intent/intent.md`.

### 2.6 Vector Search Scaling Benchmark (`MO-18`)

Measured via `scripts/benchmark_search.py` (5 collections, 10 queries/scale, `EMBED_DIM=1024`):
- **500 chunks:** scoped `vector_search` p50/p95 = `4.49 / 4.92 ms`, all-collections = `19.29 / 21.02 ms`, scoped hybrid `search` = `5.64 / 5.98 ms`, `0` cross-collection leaks, RSS `49.4 MB`.
- **2,000 chunks:** scoped `vector_search` p50/p95 = `153.47 / 163.76 ms`, all-collections = `774.02 / 823.88 ms`, scoped hybrid `search` = `159.40 / 192.15 ms`, `0` leaks, RSS `109.6 MB`.
- **10,000 chunks:** scoped `vector_search` p50/p95 = `766.85 / 784.60 ms`, all-collections = `3848.33 / 3937.00 ms`, scoped hybrid `search` = `783.50 / 798.36 ms`, `0` leaks, RSS `429.6 MB`.

## 3. Remaining Unverified Environments

- Real assistive technology / screen reader walkthrough (`NVDA` / `Orca` / `VoiceOver`).
- Containerized / Docker deployment and GPU runtime outside local Ubuntu host.
- Real user document corpora exceeding the synthetic 10,000-chunk benchmark.
