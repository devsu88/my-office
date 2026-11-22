# /// script
# requires-python = ">=3.12"
# dependencies = ["httpx>=0.27"]
# ///
"""Measure how often follow-up answers keep their citations (plan, task A).

Needs the models (scripts/serve-models.sh) and a backend on a fresh, throwaway DATA_DIR:
    DATA_DIR=$(mktemp -d) uv run --directory backend uvicorn app.main:app --host 127.0.0.1
    uv run scripts/measure_followups.py --runs 20

Asks every follow-up case of the golden set (`follow_ups` and the harder multi-turn
`hard_follow_ups`) N times, each run in its own conversation, and reports
per case: cited (valid citation), no-answer reply, correct (key fact + expected file and page),
and the median time per answer.
"""

import argparse
import json
import statistics
import sys
import time

import httpx
from eval import GOLDEN, ask, kind_of_reply, new_conversation, score_answer, upload_samples


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--base-url", default="http://127.0.0.1:8000")
    parser.add_argument("--runs", type=int, default=20)
    parser.add_argument("--only", nargs="+", help="measure only questions containing one of these")
    args = parser.parse_args()
    golden = json.loads(GOLDEN.read_text(encoding="utf-8"))
    cases = [  # (label, questions asked before the measured one, case)
        ("F", [c["first"]], c) for c in golden["follow_ups"]
    ] + [("H", c["history"], c) for c in golden["hard_follow_ups"]]

    if args.only:
        cases = [c for c in cases if any(text in c[2]["question"] for text in args.only)]
        if not cases:
            sys.exit(f"No follow-up question contains any of {args.only}")

    with httpx.Client(base_url=args.base_url, timeout=180) as client:
        health = client.get("/api/health").json()
        if not (health["chat"] and health["embeddings"]):
            sys.exit(f"Models not reachable: {health} (start scripts/serve-models.sh)")
        upload_samples(client)

        for i, (label, history, case) in enumerate(cases, start=1):
            cited = refused = correct = 0
            times: list[float] = []
            for _ in range(args.runs):
                conv_id = new_conversation(client)
                for earlier in history:
                    ask(client, conv_id, earlier)
                start = time.monotonic()
                message = ask(client, conv_id, case["question"])
                times.append(time.monotonic() - start)
                refused += kind_of_reply(message["content"]) is not None
                cited += bool(message["citations"])
                fact_ok, cited_ok = score_answer(message, case)
                correct += fact_ok and cited_ok
            print(
                f"{label}{i} ({len(history)} earlier) {case['question']!r}: "
                f"cited {cited}/{args.runs}, "
                f"no-answer {refused}/{args.runs}, correct {correct}/{args.runs}, "
                f"median {statistics.median(times):.1f}s"
            )
    return 0


if __name__ == "__main__":
    sys.exit(main())
