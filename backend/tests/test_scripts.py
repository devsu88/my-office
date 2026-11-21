"""The evaluation script keeps its own copy of the fixed replies: it must not drift."""

from pathlib import Path

from app import answer

EVAL = Path(__file__).resolve().parents[2] / "scripts" / "eval.py"


def test_eval_script_knows_the_three_fixed_replies():
    namespace: dict = {}
    source = EVAL.read_text(encoding="utf-8")
    start = source.index("NO_ANSWER = ")
    end = source.index("FIXED_REPLIES = ")
    exec(source[start:end], namespace)  # only the three string constants
    assert namespace["NO_ANSWER"] == answer.NO_ANSWER
    assert namespace["OFF_TOPIC"] == answer.OFF_TOPIC
    assert namespace["GREETING"] == answer.GREETING
