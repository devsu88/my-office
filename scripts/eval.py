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
Target (AC-11): at least 8/10 answerable correct and 2/2 out-of-scope. Exit code 1 if missed.
"""

import argparse
import json
import sys
import time
import unicodedata
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[1]
SAMPLES = ROOT / "samples"
GOLDEN = ROOT / "scripts" / "eval" / "golden.json"
NO_ANSWER = "Non ho trovato la risposta nei tuoi documenti."
TARGET_ANSWERABLE = 8


def normalize(text: str) -> str:
    text = unicodedata.normalize("NFKC", text).casefold()
    return " ".join(text.split())


def upload_samples(client: httpx.Client) -> None:
    for path in sorted(SAMPLES.iterdir()):
        response = client.post("/api/documents", files={"file": (path.name, path.read_bytes())})
        if response.status_code not in (202, 409):  # 409: already uploaded by a previous run
            sys.exit(f"Upload of {path.name} failed: {response.status_code} {response.text}")
    deadline = time.monotonic() + 300
    while time.monotonic() < deadline:
        docs = {d["name"]: d for d in client.get("/api/documents").json()}
        if all(
            docs.get(p.name, {}).get("status") in ("ready", "failed") for p in SAMPLES.iterdir()
        ):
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
    fact_ok = any(normalize(fact) in text for fact in case["facts"])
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
        upload_samples(client)

        answerable_ok = 0
        for i, case in enumerate(golden["answerable"], start=1):
            message = ask(client, new_conversation(client), case["question"])
            fact_ok, cited_ok = score_answer(message, case)
            answerable_ok += fact_ok and cited_ok
            verdict = "OK " if fact_ok and cited_ok else ("NOCITE" if fact_ok else "FAIL")
            report(f"A{i}", case["question"], message, verdict)

        refused_ok = 0
        for i, case in enumerate(golden["out_of_scope"], start=1):
            message = ask(client, new_conversation(client), case["question"])
            ok = message["content"] == NO_ANSWER and not message["citations"]
            refused_ok += ok
            report(f"O{i}", case["question"], message, "OK " if ok else "FAIL")

        follow_ok = 0
        for i, case in enumerate(golden["follow_ups"], start=1):
            conv_id = new_conversation(client)
            ask(client, conv_id, case["first"])
            message = ask(client, conv_id, case["question"])
            fact_ok, cited_ok = score_answer(message, case)
            follow_ok += fact_ok and cited_ok
            verdict = "OK " if fact_ok and cited_ok else ("NOCITE" if fact_ok else "FAIL")
            report(f"F{i}", f"{case['first']} → {case['question']}", message, verdict)

    n_answerable, n_refused = len(golden["answerable"]), len(golden["out_of_scope"])
    print(
        f"\nAnswerable: {answerable_ok}/{n_answerable} (target ≥ {TARGET_ANSWERABLE})"
        f"  |  Out of scope: {refused_ok}/{n_refused} (target {n_refused}/{n_refused})"
        f"  |  Follow-ups (tracked, no target): {follow_ok}/{len(golden['follow_ups'])}"
    )
    passed = answerable_ok >= TARGET_ANSWERABLE and refused_ok == n_refused
    print("AC-11:", "PASS" if passed else "FAIL")
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
