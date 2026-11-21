"""The evaluation script keeps its own copy of the fixed replies: it must not drift."""

import importlib.util
from pathlib import Path

from app import answer

EVAL = Path(__file__).resolve().parents[2] / "scripts" / "eval.py"


def test_eval_script_maps_each_kind_to_the_reply_the_backend_sends():
    spec = importlib.util.spec_from_file_location("eval_script", EVAL)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)  # a plain module: main() only runs under __main__
    assert module.FIXED_REPLIES == {
        "no_answer": answer.NO_ANSWER,
        "off_topic": answer.OFF_TOPIC,
        "about_assistant": answer.ASSISTANT_INFO,
        "greeting": answer.GREETING,
    }
