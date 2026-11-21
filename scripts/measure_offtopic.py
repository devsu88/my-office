# /// script
# requires-python = ">=3.12"
# dependencies = ["httpx>=0.27"]
# ///
"""Measure the off-topic and greeting replies (FR-23, AC-14) with the real models.

Needs the models (scripts/serve-models.sh) and a backend on a fresh, throwaway DATA_DIR:
    DATA_DIR=$(mktemp -d) uv run --directory backend uvicorn app.main:app --host 127.0.0.1
    uv run scripts/measure_offtopic.py --runs 5
    uv run scripts/measure_offtopic.py --runs 5 --only curriculum_elena_marchi.pdf   # a CV alone

Per out-of-scope message of the golden set, N runs, each in its own conversation: which of the
fixed replies came back (no_answer, off_topic, about_assistant, greeting), or `other` for
anything else (a free-text answer: never allowed), and whether a citation came with it. Then the
on-topic cases that must not get worse: an on-topic question after a greeting, after an off-topic
question and with a greeting in front of it must still be answered with a citation.
AC-14: expected reply in at least 80% of the runs (greetings 90%, questions to the assistant 80%),
no `other`, no citation, and the
chit-chat-then-question cases answered every time.
"""

import argparse
import collections
import json
import sys

import httpx
from eval import FIXED_REPLIES, GOLDEN, ask, new_conversation, score_answer, upload_samples

KIND_OF_REPLY = {reply: kind for kind, reply in FIXED_REPLIES.items()}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--base-url", default="http://127.0.0.1:8000")
    parser.add_argument("--runs", type=int, default=5)
    parser.add_argument(
        "--only",
        help="upload only this sample (e.g. curriculum_elena_marchi.pdf), as on a library that "
        "holds one document; the cases about other documents are skipped",
    )
    args = parser.parse_args()
    golden = json.loads(GOLDEN.read_text(encoding="utf-8"))

    hits = collections.Counter()
    totals = collections.Counter()
    others = cited = skipped = 0
    weak: list[str] = []
    with httpx.Client(base_url=args.base_url, timeout=180) as client:
        health = client.get("/api/health").json()
        if not (health["chat"] and health["embeddings"]):
            sys.exit(f"Models not reachable: {health} (start scripts/serve-models.sh)")
        upload_samples(client, args.only)

        for case in golden["out_of_scope"]:
            if args.only and case["kind"] == "no_answer":
                skipped += args.runs
                continue  # "not in the documents" depends on which documents there are
            got = collections.Counter()
            for _ in range(args.runs):
                conv_id = new_conversation(client)
                for before in case.get("before", []):
                    ask(client, conv_id, before)
                message = ask(client, conv_id, case["question"])
                kind = KIND_OF_REPLY.get(message["content"], "other")
                got[kind] += 1
                others += kind == "other"
                cited += bool(message["citations"])
            hits[case["kind"]] += got[case["kind"]]
            totals[case["kind"]] += args.runs
            if got[case["kind"]] < 0.6 * args.runs:
                weak.append(case["question"])
            earlier = f" (after {len(case['before'])})" if case.get("before") else ""
            print(f"[{case['kind']:9}] {case['question']!r}{earlier}: {dict(got)}")

        print()
        after_ok = after_total = 0
        for case in golden["chitchat_then_question"]:
            if args.only and case["file"] != args.only:
                skipped += args.runs
                continue
            ok = 0
            for _ in range(args.runs):
                conv_id = new_conversation(client)
                for before in case["before"]:
                    ask(client, conv_id, before)
                message = ask(client, conv_id, case["question"])
                fact_ok, cited_ok = score_answer(message, case)
                ok += fact_ok and cited_ok
            after_ok += ok
            after_total += args.runs
            print(f"after chit-chat {case['before']} + {case['question']!r}: {ok}/{args.runs}")

    print()
    passed = others == 0 and cited == 0 and after_ok == after_total
    for kind in ("greeting", "off_topic", "about_assistant", "no_answer"):
        rate = 100 * hits[kind] / totals[kind] if totals[kind] else 0
        need = {"greeting": 90, "off_topic": 80, "about_assistant": 80, "no_answer": 0}[kind]
        print(f"{kind:9}: expected reply {hits[kind]}/{totals[kind]} ({rate:.0f}%, need {need}%)")
        passed = passed and rate >= need
    if args.only:
        print(
            f"--only {args.only}: {skipped} runs skipped (cases about other documents). With one "
            "document, off-topic questions often get the no-answer reply, as before FR-23: the "
            "off-topic gate is expected to fail here; read the assistant and chit-chat lines."
        )
    print(f"free-text answers: {others}, citations on refusals: {cited}")
    print(f"messages under 60% (the average hides them, not a gate): {weak or 'none'}")
    print(f"on-topic after chit-chat: {after_ok}/{after_total}")
    print("AC-14:", "PASS" if passed else "FAIL")
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
