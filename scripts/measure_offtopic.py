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
no `other`, no citation, and no on-topic question (the chit-chat-then-question cases) sent to a
fixed reply; a missing fact in an answer is reported, not gated.
"""

import argparse
import collections
import json
import sys

import httpx
from eval import (
    FIXED_REPLIES,
    FOLLOW_UP_ONLY,
    GOLDEN,
    ask,
    new_conversation,
    score_answer,
    upload_samples,
)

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
    held = collections.Counter()
    routed_wrong = content_missed = 0
    weak: list[str] = []
    with httpx.Client(base_url=args.base_url, timeout=180) as client:
        health = client.get("/api/health").json()
        if not (health["chat"] and health["embeddings"]):
            sys.exit(f"Models not reachable: {health} (start scripts/serve-models.sh)")
        upload_samples(client, args.only, skip=FOLLOW_UP_ONLY)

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
            if case.get("held_out"):
                held["assistant_hits"] += got[case["kind"]]
                held["assistant_runs"] += args.runs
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
            ok = wrong = 0
            for _ in range(args.runs):
                conv_id = new_conversation(client)
                for before in case["before"]:
                    ask(client, conv_id, before)
                message = ask(client, conv_id, case["question"])
                fact_ok, cited_ok = score_answer(message, case)
                ok += fact_ok and cited_ok
                wrong += message["content"] in FIXED_REPLIES.values()  # routed to a fixed reply
            after_ok += ok
            after_total += args.runs
            routed_wrong += wrong
            content_missed += args.runs - ok - wrong
            if case.get("held_out"):
                held["ontopic_runs"] += args.runs
                held["ontopic_routed_wrong"] += wrong
            print(
                f"after chit-chat {case['before']} + {case['question']!r}: {ok}/{args.runs}"
                + (f" ({wrong} sent to a fixed reply)" if wrong else "")
            )

        print()
        reacted_wrong = reacted_total = 0
        weak_reactions: list[str] = []
        for case in golden["refusal_follow_ups"]:
            got = collections.Counter()
            for _ in range(args.runs):
                conv_id = new_conversation(client)
                for before in case["before"]:
                    ask(client, conv_id, before)
                message = ask(client, conv_id, case["question"])
                got[KIND_OF_REPLY.get(message["content"], "answer")] += 1
            reacted_total += args.runs
            reacted_wrong += got["about_assistant"]
            if got["about_assistant"] > 0.5 * args.runs:
                weak_reactions.append(case["question"])
            print(f"after a refusal {case['question']!r}: {dict(got)}")

    print()
    passed = (
        others == 0 and cited == 0 and routed_wrong == 0 and reacted_wrong <= 0.1 * reacted_total
    )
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
    print(
        f"on-topic questions: {after_ok}/{after_total} answered with the fact and a citation; "
        f"{routed_wrong} sent to a fixed reply (the gate), {content_missed} answered without the "
        "fact (content variance, not routing)"
    )
    print(
        f"reactions to a refusal sent to the assistant reply: {reacted_wrong}/{reacted_total} "
        "(the gate, at most 10%: they are about the documents; only 'sicuro?' is in the prompt)"
    )
    print(
        "reactions sent to the assistant reply in more than half of the runs: "
        f"{weak_reactions or 'none'}"
    )
    if held["assistant_runs"]:
        print(
            f"held-out questions to the assistant: {held['assistant_hits']}/"
            f"{held['assistant_runs']} runs; held-out second-person questions about the documents "
            f"sent to a fixed reply: {held['ontopic_routed_wrong']}/{held['ontopic_runs']} runs. "
            "The classifier runs at temperature 0, so the runs of one phrasing are nearly the same "
            "sample: read these as "
            "one sample per phrasing."
        )
    print("AC-14:", "PASS" if passed else "FAIL")
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
