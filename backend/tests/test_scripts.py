"""The evaluation script keeps its own copy of the fixed replies: it must not drift."""

import importlib.util
from pathlib import Path

import pytest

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


def test_a_misspelled_only_file_name_stops_the_run_instead_of_measuring_nothing():
    spec = importlib.util.spec_from_file_location("eval_script", EVAL)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    with pytest.raises(SystemExit, match="no sample is called"):
        module.upload_samples(None, only="curriculum.pdf")  # no request is made: it stops first


def test_eval_script_recognises_every_fixed_reply_and_the_library_list():
    spec = importlib.util.spec_from_file_location("eval_script", EVAL)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    for kind, text in module.FIXED_REPLIES.items():
        assert module.kind_of_reply(text) == kind
    from app import library

    assert module.kind_of_reply("Hai caricato 2 documenti:\n- a.pdf (1 pagina)") == "library"
    assert module.kind_of_reply(library.NO_DOCUMENTS) == "library"
    assert module.kind_of_reply("La penale è del 2% [1].") is None


def test_eval_script_recognises_the_library_reply_the_backend_builds(tmp_path):
    from app import db, library

    spec = importlib.util.spec_from_file_location("eval_script", EVAL)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    conn = db.connect(tmp_path / "t.db")
    db.init_schema(conn)
    assert module.kind_of_reply(library.reply(conn).text) == "library"  # no documents
    for n in (1, 2):
        conn.execute(
            "INSERT INTO documents (name, sha256, mime, status, pages) "
            "VALUES (?, ?, 'application/pdf', 'ready', ?)",
            (f"doc{n}.pdf", f"sha{n}", n),
        )
        assert module.kind_of_reply(library.reply(conn).text) == "library"  # singular, plural
    conn.close()
