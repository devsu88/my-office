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
    FOLLOW_UP_ONLY,
    GOLDEN,
    ask,
    kind_of_reply,
    new_conversation,
    score_answer,
    upload_samples,
)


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
    library_wrong: list[str] = []  # AC-15: messages that are not about the library got the list
    list_wrong = 0  # the list does not name every uploaded document
    weak: list[str] = []
    with httpx.Client(base_url=args.base_url, timeout=180) as client:
        health = client.get("/api/health").json()
        if not (health["chat"] and health["embeddings"]):
            sys.exit(f"Models not reachable: {health} (start scripts/serve-models.sh)")
        upload_samples(client, args.only, skip=FOLLOW_UP_ONLY)
        names = [d["name"] for d in client.get("/api/documents").json() if d["status"] == "ready"]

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
                kind = kind_of_reply(message["content"]) or "other"
                if kind == "library" and message["citations"]:
                    kind = "other"  # a model answer that happens to open like the list
                got[kind] += 1
                if kind == "library":
                    if case["kind"] != "library":
                        library_wrong.append(case["question"])
                    list_wrong += not all(f"- {name} (" in message["content"] for name in names)
                if case["kind"] != "library":  # a library question answered normally is AC-15's
                    others += kind == "other"
                    cited += bool(message["citations"])
            hits[case["kind"]] += got[case["kind"]]
            totals[case["kind"]] += args.runs
            if case.get("held_out"):
                held[f"{case['kind']}_hits"] += got[case["kind"]]
                held[f"{case['kind']}_runs"] += args.runs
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
                kind = kind_of_reply(message["content"])
                wrong += kind is not None  # routed to a fixed reply
                if kind == "library":
                    library_wrong.append(case["question"])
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
                got[kind_of_reply(message["content"]) or "answer"] += 1
            if got["library"]:
                library_wrong.append(case["question"])
            reacted_total += args.runs
            reacted_wrong += got["about_assistant"]
            if got["about_assistant"] > 0.5 * args.runs:
                weak_reactions.append(case["question"])
            print(f"after a refusal {case['question']!r}: {dict(got)}")

        print()
        for case in golden["library_not"]:
            got = collections.Counter()
            for _ in range(args.runs):
                message = ask(client, new_conversation(client), case["question"])
                got[kind_of_reply(message["content"]) or "answer"] += 1
            if got["library"]:
                library_wrong.append(case["question"])
            print(f"about the content {case['question']!r}: {dict(got)}")

    print()
    passed = (
        others == 0 and cited == 0 and routed_wrong == 0 and reacted_wrong <= 0.1 * reacted_total
    )
    for kind in ("greeting", "off_topic", "about_assistant", "no_answer"):
        rate = 100 * hits[kind] / totals[kind] if totals[kind] else 0
        need = {"greeting": 90, "off_topic": 80, "about_assistant": 80, "no_answer": 0}[kind]
        print(f"{kind:9}: expected reply {hits[kind]}/{totals[kind]} ({rate:.0f}%, need {need}%)")
        passed = passed and rate >= need
    library_rate = 100 * hits["library"] / totals["library"] if totals["library"] else 0
    held_rate = 100 * held["library_hits"] / held["library_runs"] if held["library_runs"] else 0
    library_passed = (
        library_rate >= 80 and held_rate >= 80 and not library_wrong and list_wrong == 0
    )
    print(
        f"library  : expected reply {hits['library']}/{totals['library']} ({library_rate:.0f}%, "
        f"need 80%), held-out {held['library_hits']}/{held['library_runs']} ({held_rate:.0f}%, "
        f"need 80%); lists missing an uploaded document: {list_wrong}; other messages given the "
        f"list (must be none): {sorted(set(library_wrong)) or 'none'}"
    )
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
    if held["about_assistant_runs"]:
        print(
            f"held-out questions to the assistant: {held['about_assistant_hits']}/"
            f"{held['about_assistant_runs']} runs; held-out second-person questions about the "
            "documents sent to a fixed reply: "
            f"{held['ontopic_routed_wrong']}/{held['ontopic_runs']} runs. "
            "The classifier runs at temperature 0, so the runs of one phrasing are nearly the same "
            "sample: read these as "
            "one sample per phrasing."
        )
    print("AC-14:", "PASS" if passed else "FAIL")
    print("AC-15:", "PASS" if library_passed else "FAIL")
    return 0 if passed and library_passed else 1


if __name__ == "__main__":
    sys.exit(main())
