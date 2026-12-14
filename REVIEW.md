# REVIEW.md

Review policy for every branch before it is merged to `main`. The reviewer reads `CLAUDE.md`,
`spec/spec.md` and `plan/plan.md` first, then reviews the diff against `main`. Findings inform the
decision; they never approve or block a merge on their own. The user approves merges.

## Passes

1. **Bugs and logic** — does the change do what it claims, on every path?
   - Data stays consistent: a document's rows (`documents`, `chunks`, FTS, vectors) are written in
     one transaction and removed together; a conversation turn is saved when complete, or when
     stopped by the user after at least one token with `kind = "interrupted"`, `citations = []`,
     and excluded from subsequent `context()` (FR-28 / D9).
   - Every answer stream ends with exactly one `final`, `error`, or `stopped` (user abort before
     any token) event.
   - Citations resolve to the right document and page; the no-answer rules match FR-13 exactly.
   - Resources are released: SQLite connections closed, temporary upload files deleted.
   - Concurrency: one ingestion worker, one connection per request or task, ids never reused.
2. **Security and privacy** — this is a local-only app holding the user's private documents.
   - NFR-1: no new outbound calls, telemetry, external fonts or CDNs; model URLs stay loopback;
     the backend binds to `127.0.0.1`.
   - NFR-2: files are looked up by document id only; no filesystem path is built from user input;
     upload names are sanitized and used only for display.
   - SQL is parameterized (f-strings only for fixed column lists and `?` placeholders); user text
     never reaches FTS5 as query syntax.
   - Uploads are checked (type, size, duplicate) and nothing is kept when they are rejected.
   - Nothing private or secret is committed: sample documents stay synthetic.
3. **Compliance** — against the written process, not just the code.
   - `spec/spec.md`: the change respects the FR/NFR/AC it touches; name the ID when it doesn't.
   - `plan/plan.md`: any divergence is recorded in the same commit.
   - `CLAUDE.md`: tests ship with the change and run without models; bug fixes have a failing
     test committed first; no torch; UI text lives in `strings.it.ts` (Italian UI, English code
     and commits); `CLAUDE.md` and `AGENTS.md` change together.
   - Claims about real-model behavior (prompt or model changes) come with a measurement.
   - Flag when the change makes `CLAUDE.md`, `AGENTS.md` or the plan outdated.

## What Important means here

**Important** is a finding that would break behavior the user relies on, contradict an acceptance
criterion, lose or leak data (documents, conversations, index rows left behind), or breach one of
the policies above. Everything else is a **Nit**. When unsure, give the concrete failure scenario;
if you can't write one, it is a Nit.

## Cap the nits

Report at most **5 nits** per review, most useful first. No style nits: formatting and lint are
already enforced.

## Do not report

- Anything the single verification command in `CLAUDE.md` enforces (ruff, oxlint, tsc, the
  `CLAUDE.md`/`AGENTS.md` diff, test results). Run it instead and quote failures verbatim.
- Generated or vendored files: `samples/` and `scripts/eval/golden.json` (review
  `scripts/make_samples.py` instead), `backend/uv.lock`, `frontend/package-lock.json`,
  `frontend/dist/`, `vendor/`, `models/`.
- Known gaps already recorded in `plan/plan.md`, unless the change makes them worse.
- Features the intent lists as future work (OCR, desktop window, MCP, other UI languages).

## Output

One finding per item: severity, `file:line`, what goes wrong with a concrete scenario, and the
requirement it breaks (FR/NFR/AC id or `CLAUDE.md` rule). Important findings first. Say explicitly
when there are no Important findings. When the same kind of mistake is flagged twice, propose the
correction to add to `CLAUDE.md` and `AGENTS.md`.
