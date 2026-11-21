"""Measure the supporting-sentence pick (FR-22, AC-13) against the golden set.

Needs the models (scripts/serve-models.sh) and a backend on a fresh, throwaway DATA_DIR. The
script finds the backend package itself (for the reference pick) and needs httpx, which the
backend's environment has:
    DATA_DIR=$(mktemp -d) uv run uvicorn app.main:app --host 127.0.0.1      # one terminal
    cd backend && uv run python ../scripts/measure_highlights.py --runs 3  # another

Every golden case carries `support`, a substring of the sentence that supports the answer. Per
case and run the script asks the question (follow-ups after their earlier turns), finds the
citation of the expected file and page, and scores two picks on the sentences of its excerpt:
  model      the `highlights` event the server sends after `final` (what ships);
  reference  the sentence sharing most words with the answer (app.highlight.overlap_pick).
Only chunks with at least two sentences count: with one there is nothing to mark. A model pick is
a HIT when a marked sentence contains `support`, a MISS when it marks others, WHOLE when the
server marked nothing. AC-13: model HIT rate >= 80% and no lower than the reference.
"""

import argparse
import json
import statistics
import sys
import time
from pathlib import Path

import httpx

SCRIPTS = Path(__file__).resolve().parent
sys.path[:0] = [str(SCRIPTS), str(SCRIPTS.parent / "backend")]  # eval.py and the app package

from eval import GOLDEN, new_conversation, normalize, upload_samples  # noqa: E402

from app import highlight  # noqa: E402


def ask_timed(client: httpx.Client, conv_id: int, question: str):
    """Returns (final message, highlights payload or None, seconds from final to end of stream)."""
    final = highlights = None
    final_at = time.monotonic()
    event = None
    with client.stream(
        "POST", f"/api/conversations/{conv_id}/messages", json={"question": question}
    ) as response:
        response.raise_for_status()
        for line in response.iter_lines():
            if line.startswith("event: "):
                event = line[7:]
            elif line.startswith("data: "):
                data = json.loads(line[6:])
                if event == "error":
                    raise RuntimeError(f"error event: {data}")
                if event == "final":
                    final, final_at = data, time.monotonic()
                elif event == "highlights":
                    highlights = data
    return final, highlights, time.monotonic() - final_at


def cases(golden: dict):
    for case in golden["answerable"]:
        yield "A", [], case
    for case in golden["follow_ups"]:
        yield "F", [case["first"]], case
    for case in golden["hard_follow_ups"]:
        yield "H", case["history"], case


def score(picked: list[int], sentences: list[str], support: str) -> str:
    if not picked:
        return "none"
    return (
        "hit" if any(normalize(support) in normalize(sentences[i - 1]) for i in picked) else "miss"
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--base-url", default="http://127.0.0.1:8000")
    parser.add_argument("--runs", type=int, default=3)
    args = parser.parse_args()
    golden = json.loads(GOLDEN.read_text(encoding="utf-8"))

    tally = {
        "model": {"hit": 0, "miss": 0, "none": 0},
        "reference": {"hit": 0, "miss": 0, "none": 0},
    }
    skipped = {"wrong source": 0, "single sentence": 0, "support not in one sentence": 0}
    extra_seconds: list[float] = []
    with httpx.Client(base_url=args.base_url, timeout=180) as client:
        health = client.get("/api/health").json()
        if not (health["chat"] and health["embeddings"]):
            sys.exit(f"Models not reachable: {health} (start scripts/serve-models.sh)")
        upload_samples(client)
        for label, history, case in cases(golden):
            row = {"model": [], "reference": []}
            for _ in range(args.runs):
                conv_id = new_conversation(client)
                for earlier in history:
                    ask_timed(client, conv_id, earlier)
                final, highlights, extra = ask_timed(client, conv_id, case["question"])
                extra_seconds.append(extra)
                cited = next(
                    (c for c in final["citations"]
                     if c["document_name"] == case["file"] and c["page"] == case["page"]),
                    None,
                )  # fmt: skip
                if cited is None:
                    skipped["wrong source"] += 1
                    continue
                spans = highlight.split_sentences(cited["excerpt"])
                texts = [cited["excerpt"][s:e] for s, e in spans]
                if len(texts) < 2:
                    skipped["single sentence"] += 1
                    continue
                if not any(normalize(case["support"]) in normalize(t) for t in texts):
                    skipped["support not in one sentence"] += 1
                    continue
                marked = (highlights or {}).get("spans", {}).get(str(cited["n"]), [])
                units = highlight.utf16_spans(cited["excerpt"], spans)
                model_pick = [i + 1 for i, u in enumerate(units) if list(u) in marked]
                claim = highlight.claims_by_citation(final["content"]).get(cited["n"], "")
                for name, picked in (
                    ("model", model_pick),
                    ("reference", highlight.overlap_pick(claim, texts)),
                ):
                    verdict = score(picked, texts, case["support"])
                    tally[name][verdict] += 1
                    row[name].append(verdict)
            print(
                f"{label} {case['question']!r}: model {row['model']} | reference {row['reference']}"
            )

    print()
    for name, counts in tally.items():
        total = sum(counts.values())
        rate = 100 * counts["hit"] / total if total else 0
        print(f"{name:9}: hit {counts['hit']}/{total} ({rate:.0f}%), miss {counts['miss']}, "
              f"whole/none {counts['none']}")  # fmt: skip
    print(f"skipped runs: {skipped}")
    if extra_seconds:
        print(f"seconds after final: median {statistics.median(extra_seconds):.2f}, "
              f"max {max(extra_seconds):.2f}")  # fmt: skip
    return 0


if __name__ == "__main__":
    sys.exit(main())
