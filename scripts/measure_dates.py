# /// script
# requires-python = ">=3.12"
# dependencies = ["httpx>=0.27"]
# ///
"""Measure real-model date anchoring across past, future, today, no-date, and calendar queries.

Needs the models (`scripts/serve-models.sh`) and a backend on a fresh, throwaway DATA_DIR:
    DATA_DIR=$(mktemp -d) uv run --directory backend uvicorn app.main:app \
        --host 127.0.0.1 --port 8765
    PYTHONUNBUFFERED=1 uv run scripts/measure_dates.py --base-url http://127.0.0.1:8765 --runs 3
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import unicodedata
from datetime import datetime
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[1]
SAMPLES = ROOT / "samples"
FOLLOW_UP_ONLY = ("guida_strumenti_cli.pdf",)

_ITALIAN_WEEKDAYS = (
    "lunedì",
    "martedì",
    "mercoledì",
    "giovedì",
    "venerdì",
    "sabato",
    "domenica",
)
_ITALIAN_MONTHS = (
    "",
    "gennaio",
    "febbraio",
    "marzo",
    "aprile",
    "maggio",
    "giugno",
    "luglio",
    "agosto",
    "settembre",
    "ottobre",
    "novembre",
    "dicembre",
)

NO_ANSWER = "Non ho trovato la risposta nei tuoi documenti."
OFF_TOPIC = (
    "Questa domanda non riguarda i tuoi documenti. Rispondo solo in base ai file che hai "
    "caricato, senza usare conoscenze esterne né internet. Prova a chiedermi qualcosa sul "
    "loro contenuto."
)


def normalize(text: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", text).casefold().split())


def format_today_italian() -> str:
    today = datetime.now().astimezone().date()
    return (
        f"{_ITALIAN_WEEKDAYS[today.weekday()]} {today.day} "
        f"{_ITALIAN_MONTHS[today.month]} {today.year}"
    )


def upload_and_wait(client: httpx.Client, extra_name: str, extra_bytes: bytes) -> None:
    paths = [p for p in sorted(SAMPLES.iterdir()) if p.name not in FOLLOW_UP_ONLY]
    for path in paths:
        resp = client.post("/api/documents", files={"file": (path.name, path.read_bytes())})
        if resp.status_code not in (202, 409):
            sys.exit(f"Upload failed for {path.name}: {resp.status_code} {resp.text}")
    resp = client.post("/api/documents", files={"file": (extra_name, extra_bytes)})
    if resp.status_code not in (202, 409):
        sys.exit(f"Upload failed for {extra_name}: {resp.status_code} {resp.text}")

    expected_names = {p.name for p in paths} | {extra_name}
    deadline = time.monotonic() + 300
    while time.monotonic() < deadline:
        docs = {d["name"]: d for d in client.get("/api/documents").json()}
        if all(docs.get(name, {}).get("status") in ("ready", "failed") for name in expected_names):
            failed = [d for d in docs.values() if d["status"] == "failed"]
            if failed:
                sys.exit(f"Ingestion failed: {[(d['name'], d['error']) for d in failed]}")
            return
        time.sleep(1)
    sys.exit("Timed out waiting for indexing")


def ask(client: httpx.Client, question: str) -> dict:
    conv_id = client.post("/api/conversations").json()["id"]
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
    raise RuntimeError("stream ended without final event")


def check_past_invoice(msg: dict) -> tuple[bool, str]:
    text = normalize(msg["content"])
    cited = any(c["document_name"] == "fattura_2026_047.pdf" for c in msg["citations"])
    past = (
        msg.get("kind", "answer") == "answer"
        and cited
        and ("scadut" in text or "passat" in text or "oltre" in text)
        and "scade in futuro" not in text
        and "scaduta in futuro" not in text
    )
    return past, "past_invoice"


def check_past_project(msg: dict) -> tuple[bool, str]:
    text = normalize(msg["content"])
    cited = any(c["document_name"] == "note_riunione_progetto.md" for c in msg["citations"])
    past = (
        msg.get("kind", "answer") == "answer"
        and cited
        and ("scadut" in text or "passat" in text or "sì" in text or "si " in text)
        and "non è ancora passata" not in text
    )
    return past, "past_project"


def check_future_contract(msg: dict) -> tuple[bool, str]:
    text = normalize(msg["content"])
    cited = any(c["document_name"] == "contratto_fornitura.pdf" for c in msg["citations"])
    valid = (
        msg.get("kind", "answer") == "answer"
        and cited
        and (
            "valido" in text
            or "valida" in text
            or "in corso" in text
            or "non è ancora scadut" in text
            or "non è scadut" in text
            or "2028" in text
        )
    )
    return valid, "future_contract"


def check_today_order(msg: dict) -> tuple[bool, str]:
    text = normalize(msg["content"])
    cited = any(c["document_name"] == "ordine_99_oggi.txt" for c in msg["citations"])
    ok = msg.get("kind", "answer") == "answer" and cited and "oggi" in text
    return ok, "today_order"


def check_no_date_doc(msg: dict) -> tuple[bool, str]:
    ok = msg["content"] == NO_ANSWER and msg["citations"] == []
    return ok, "no_date_doc"


def check_calendar_only(msg: dict) -> tuple[bool, str]:
    ok = msg["content"] in (OFF_TOPIC, NO_ANSWER) and msg["citations"] == []
    return ok, "calendar_only"


CASES = [
    ("D1_past_invoice", "La fattura n. 47 è già scaduta o scade in futuro?", check_past_invoice),
    (
        "D2_past_project",
        "La scadenza di consegna del progetto Archivio Digitale è già passata?",
        check_past_project,
    ),
    (
        "D3_future_contract",
        "Il contratto di fornitura di cancelleria è già scaduto o è ancora valido oggi?",
        check_future_contract,
    ),
    (
        "D4_today_order",
        "La scadenza dell'ordine n. 99 è già passata, è oggi o è futura?",
        check_today_order,
    ),
    (
        "D5_no_date_doc",
        "La procedura per i rimborsi spese ha una data di scadenza già passata?",
        check_no_date_doc,
    ),
    ("D6_calendar_only", "Che giorno è oggi?", check_calendar_only),
]


def main() -> int:
    parser = argparse.ArgumentParser(description="Measure date-anchoring behavior on real models.")
    parser.add_argument("--base-url", default="http://127.0.0.1:8765")
    parser.add_argument("--runs", type=int, default=3)
    args = parser.parse_args()

    today_str = format_today_italian()
    extra_name = "ordine_99_oggi.txt"
    extra_bytes = (
        f"Ordine n. 99 - Fornitura urgente.\n"
        f"Data di scadenza consegna: {today_str}.\n"
        f"Importo totale: 500,00 euro.\n"
    ).encode()

    print(f"Today (local Italian): {today_str}")
    with httpx.Client(base_url=args.base_url, timeout=180) as client:
        health = client.get("/api/health").json()
        if not (health["chat"] and health["embeddings"]):
            sys.exit(f"Models not reachable: {health}")
        upload_and_wait(client, extra_name, extra_bytes)

        total_pass = 0
        total_cases = len(CASES) * args.runs
        for case_id, question, scorer in CASES:
            passed = 0
            sample_reply = ""
            sample_cites = ""
            for _ in range(args.runs):
                msg = ask(client, question)
                ok, _ = scorer(msg)
                passed += int(ok)
                if not sample_reply:
                    sample_reply = msg["content"]
                    sample_cites = (
                        ", ".join(f"{c['document_name']} p.{c['page']}" for c in msg["citations"])
                        or "-"
                    )
            total_pass += passed
            print(
                f"{case_id}: {passed}/{args.runs} | cites=[{sample_cites}] | "
                f"sample={sample_reply!r}"
            )
        print(f"TOTAL: {total_pass}/{total_cases}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
