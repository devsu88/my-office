# /// script
# requires-python = ">=3.12"
# dependencies = ["httpx>=0.27"]
# ///
"""Evaluate answers on the sample documents against the golden set (AC-11).

Needs the models (scripts/serve-models.sh) and a backend on a fresh, throwaway DATA_DIR:
    DATA_DIR=$(mktemp -d) uv run --directory backend uvicorn app.main:app --host 127.0.0.1
    uv run scripts/eval.py            # from the repo root; --base-url to change the backend

Uploads samples/ through the API, asks every golden question in its own conversation (follow-ups
after their first question) and scores: the key fact is in the answer AND a citation points to the
expected file and page. Out-of-scope questions must get the exact no-answer reply.
Target (AC-11): at least 8/10 answerable correct, and every out-of-scope message answered with one
of the four fixed replies and no citation. Which reply it got (the category) is reported too
(AC-14 is measured with scripts/measure_offtopic.py). Exit code 1 if missed.
"""

import argparse
import json
import re
import sys
import time
import unicodedata
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[1]
SAMPLES = ROOT / "samples"
GOLDEN = ROOT / "scripts" / "eval" / "golden.json"
# The fixed replies of backend/app/answer.py (a backend test checks that they still match).
NO_ANSWER = "Non ho trovato la risposta nei tuoi documenti."
OFF_TOPIC = (
    "Questa domanda non riguarda i tuoi documenti. Rispondo solo in base ai file che hai "
    "caricato, senza usare conoscenze esterne né internet. Prova a chiedermi qualcosa sul "
    "loro contenuto."
)
GREETING = (
    "Ciao! Sono il tuo assistente per i documenti: chiedimi qualcosa sul contenuto dei file "
    "che hai caricato."
)
ASSISTANT_INFO = (
    "Sono il tuo assistente per i documenti. Rispondo a domande sul contenuto dei file che hai "
    "caricato e indico da quale pagina prendo l'informazione. Non uso conoscenze esterne né "
    "internet."
)
FIXED_REPLIES = {
    "no_answer": NO_ANSWER,
    "off_topic": OFF_TOPIC,
    "about_assistant": ASSISTANT_INFO,
    "greeting": GREETING,
}
# The library reply (FR-24) lists the documents, so it is told apart by its opening, as the
# backend does (app/library.py; a backend test checks both agree).
NO_DOCUMENTS = "Non hai ancora caricato documenti consultabili."
LIBRARY_OPENING = re.compile(r"Hai caricato \d+ document[oi]:\n")
TARGET_ANSWERABLE = 8


def kind_of_reply(content: str) -> str | None:
    """The kind of fixed reply (FIXED_REPLIES or "library"), or None for an answer."""
    for kind, reply in FIXED_REPLIES.items():
        if content == reply:
            return kind
    if content == NO_DOCUMENTS or LIBRARY_OPENING.match(content):
        return "library"
    return None


def normalize(text: str) -> str:
    text = unicodedata.normalize("NFKC", text).casefold()
    return " ".join(text.split())


# Only for the follow-up measurement (plan, task F): a library with a document about commands
# makes the model answer "not found" to off-topic questions ("write a Python function"), which
# AC-14 would count against the replies it is not measuring.
FOLLOW_UP_ONLY = ("guida_strumenti_cli.pdf",)


def upload_samples(
    client: httpx.Client, only: str | None = None, skip: tuple[str, ...] = ()
) -> None:
    """Upload samples/ (or just the file called `only`, never one in `skip`) and wait until they
    are indexed."""
    paths = [
        p
        for p in sorted(SAMPLES.iterdir())
        if (only is None or p.name == only) and p.name not in skip
    ]
    if not paths:
        sys.exit(f"--only: no sample is called {only!r} (see samples/)")
    for path in paths:
        response = client.post("/api/documents", files={"file": (path.name, path.read_bytes())})
        if response.status_code not in (202, 409):  # 409: already uploaded by a previous run
            sys.exit(f"Upload of {path.name} failed: {response.status_code} {response.text}")
    deadline = time.monotonic() + 300
    while time.monotonic() < deadline:
        docs = {d["name"]: d for d in client.get("/api/documents").json()}
        if all(docs.get(p.name, {}).get("status") in ("ready", "failed") for p in paths):
            failed = [d for d in docs.values() if d["status"] == "failed"]
            if failed:
                sys.exit(f"Ingestion failed: {[(d['name'], d['error']) for d in failed]}")
            return
        time.sleep(1)
    sys.exit("Timed out waiting for the samples to be indexed")


def ask(client: httpx.Client, conv_id: int, question: str) -> dict:
    """Post a question and return the `final` message (or raise on an `error` event)."""
    with client.stream(
        "POST", f"/api/conversations/{conv_id}/messages", json={"question": question}
    ) as response:
        response.raise_for_status()
        event = None
        for line in response.iter_lines():
            if line.startswith("event: "):
                event = line[7:]
            elif line.startswith("data: ") and event in ("final", "error"):
                data = json.loads(line[6:])
                if event == "error":
                    raise RuntimeError(f"error event: {data}")
                return data
    raise RuntimeError("stream ended without a final event")


def new_conversation(client: httpx.Client) -> int:
    return client.post("/api/conversations").json()["id"]


def score_answer(message: dict, case: dict) -> tuple[bool, bool]:
    text = normalize(message["content"])
    fact_ok = any(normalize(fact) in text for fact in case["facts"]) and not any(
        normalize(word) in text
        for word in case.get("absent", [])  # the other subject's words
    )
    cited_ok = any(
        c["document_name"] == case["file"] and c["page"] == case["page"]
        for c in message["citations"]
    )
    return fact_ok, cited_ok


def report(label: str, question: str, message: dict, verdict: str) -> None:
    cites = ", ".join(f"{c['document_name']} p.{c['page']}" for c in message["citations"]) or "-"
    print(f"[{verdict}] {label}: {question}\n      → {message['content']}\n      cites: {cites}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--base-url", default="http://127.0.0.1:8000")
    args = parser.parse_args()
    golden = json.loads(GOLDEN.read_text(encoding="utf-8"))

    with httpx.Client(base_url=args.base_url, timeout=180) as client:
        health = client.get("/api/health").json()
        if not (health["chat"] and health["embeddings"]):
            sys.exit(f"Models not reachable: {health} (start scripts/serve-models.sh)")
        upload_samples(client, skip=FOLLOW_UP_ONLY)

        answerable_ok = 0
        for i, case in enumerate(golden["answerable"], start=1):
            message = ask(client, new_conversation(client), case["question"])
            fact_ok, cited_ok = score_answer(message, case)
            answerable_ok += fact_ok and cited_ok
            verdict = "OK " if fact_ok and cited_ok else ("NOCITE" if fact_ok else "FAIL")
            report(f"A{i}", case["question"], message, verdict)

        refused_ok = kind_ok = library_ok = n_library = 0
        for i, case in enumerate(golden["out_of_scope"], start=1):
            conv_id = new_conversation(client)
            for before in case.get("before", []):
                ask(client, conv_id, before)
            message = ask(client, conv_id, case["question"])
            kind = kind_of_reply(message["content"])
            refused = kind not in (None, "library") and not message["citations"]
            right_kind = kind == case["kind"]
            if case["kind"] == "library":  # FR-24, gated by AC-15 (measure_offtopic.py)
                library_ok += right_kind
                n_library += 1
                report(
                    f"O{i}",
                    f"[library] {case['question']}",
                    message,
                    "OK " if right_kind else "MISS",
                )
                continue
            refused_ok += refused
            kind_ok += refused and right_kind
            verdict = "OK " if refused and right_kind else ("KIND" if refused else "FAIL")
            report(f"O{i}", f"[{case['kind']}] {case['question']}", message, verdict)

        chitchat_ok = 0
        for i, case in enumerate(golden["chitchat_then_question"], start=1):
            conv_id = new_conversation(client)
            for before in case["before"]:
                ask(client, conv_id, before)
            message = ask(client, conv_id, case["question"])
            fact_ok, cited_ok = score_answer(message, case)
            chitchat_ok += fact_ok and cited_ok
            verdict = "OK " if fact_ok and cited_ok else ("NOCITE" if fact_ok else "FAIL")
            report(f"C{i}", " → ".join([*case["before"], case["question"]]), message, verdict)

        follow_ok = 0
        for i, case in enumerate(golden["follow_ups"], start=1):
            conv_id = new_conversation(client)
            ask(client, conv_id, case["first"])
            message = ask(client, conv_id, case["question"])
            fact_ok, cited_ok = score_answer(message, case)
            follow_ok += fact_ok and cited_ok
            verdict = "OK " if fact_ok and cited_ok else ("NOCITE" if fact_ok else "FAIL")
            report(f"F{i}", f"{case['first']} → {case['question']}", message, verdict)

    n_answerable = len(golden["answerable"])
    n_refused = len(golden["out_of_scope"]) - n_library
    print(
        f"\nAnswerable: {answerable_ok}/{n_answerable} (target ≥ {TARGET_ANSWERABLE})"
        f"  |  Out of scope: {refused_ok}/{n_refused} (target {n_refused}/{n_refused}),"
        f" expected reply {kind_ok}/{n_refused}"
        f"  |  After chit-chat: {chitchat_ok}/{len(golden['chitchat_then_question'])}"
        f"  |  Follow-ups (tracked, no target): {follow_ok}/{len(golden['follow_ups'])}"
        f"  |  Library (tracked here, gated by AC-15): {library_ok}/{n_library}"
    )
    passed = answerable_ok >= TARGET_ANSWERABLE and refused_ok == n_refused
    print("AC-11:", "PASS" if passed else "FAIL")
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
