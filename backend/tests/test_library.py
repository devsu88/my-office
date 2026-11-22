"""Questions about the library get a reply built from the documents table (FR-24)."""

import httpx
import pytest
from fastapi.testclient import TestClient

from app import db, library
from app.main import create_app
from app.search import query_text
from tests.conftest import FakeEmbedder, ScriptedChat
from tests.test_conversations import ask, setup_conversation

LIBRARY = '{"target": "archivio"}'


@pytest.fixture
def conn(tmp_path):
    connection = db.connect(tmp_path / "t.db")
    db.init_schema(connection)
    yield connection
    connection.close()


def add(conn, name, status="ready", pages=1):
    with conn:
        conn.execute(
            "INSERT INTO documents (name, sha256, mime, status, pages) VALUES (?, ?, ?, ?, ?)",
            (name, f"sha-{name}", "application/pdf", status, pages),
        )


# --- the reply ---------------------------------------------------------------------------------


def test_the_ready_documents_with_their_pages_in_name_order(conn):
    add(conn, "verbale.pdf", pages=3)
    add(conn, "Contratto.pdf", pages=2)
    add(conn, "note.md", pages=1)
    result = library.reply(conn)
    assert result.text == (
        "Hai caricato 3 documenti:\n"
        "- Contratto.pdf (2 pagine)\n"
        "- note.md (1 pagina)\n"
        "- verbale.pdf (3 pagine)"
    )
    assert result.citations == []


def test_the_order_ignores_case_and_accents(conn):
    for name in ("zeta.pdf", "Élite.pdf", "alfa.pdf", "Beta.md"):
        add(conn, name)
    names = [line[2:].split(" (")[0] for line in library.reply(conn).text.split("\n")[1:]]
    assert names == ["alfa.pdf", "Beta.md", "Élite.pdf", "zeta.pdf"]


def test_one_document_is_singular(conn):
    add(conn, "fattura.pdf", pages=1)
    assert library.reply(conn).text == "Hai caricato 1 documento:\n- fattura.pdf (1 pagina)"


def test_documents_still_processing_or_failed_are_not_listed(conn):
    add(conn, "pronto.pdf", pages=2)
    add(conn, "in_corso.pdf", status="processing", pages=None)
    add(conn, "scansione.pdf", status="failed", pages=None)
    assert library.reply(conn).text == "Hai caricato 1 documento:\n- pronto.pdf (2 pagine)"


def test_no_ready_document(conn):
    add(conn, "in_corso.pdf", status="processing", pages=None)
    assert library.reply(conn).text == library.NO_DOCUMENTS
    assert library.NO_DOCUMENTS == "Non hai ancora caricato documenti consultabili."


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("Hai caricato 1 documento:\n- a.pdf (1 pagina)", True),
        ("Hai caricato 12 documenti:\n- a.pdf (1 pagina)", True),
        (library.NO_DOCUMENTS, True),
        ("Hai caricato il contratto il 3 marzo [1].", False),
        ("La penale è del 2% [1].", False),
    ],
)
def test_the_reply_is_recognised_by_its_opening(text, expected):
    assert library.is_library_reply(text) is expected


# --- over the API ------------------------------------------------------------------------------


def test_a_question_about_the_library_gets_the_list_and_no_generation(settings, embedder):
    chat = ScriptedChat("x [1].", addressee_replies=(LIBRARY,))
    with TestClient(create_app(settings, embedder, chat)) as client:
        _, conv_id = setup_conversation(client)
        events = ask(client, conv_id, "Quanti documenti ci sono?")
        assert [kind for kind, _ in events] == ["final"]
        assert events[-1][1]["content"] == "Hai caricato 1 documento:\n- contratto.txt (1 pagina)"
        assert events[-1][1]["citations"] == []
        assert chat.calls == []  # the answering model was never called
        stored = client.get(f"/api/conversations/{conv_id}").json()["messages"]
        assert stored[-1]["content"] == events[-1][1]["content"]


def test_archivio_on_a_reaction_keeps_the_normal_flow(settings, embedder):
    chat = ScriptedChat("La penale è del 2% [1].", addressee_replies=(LIBRARY,))
    with TestClient(create_app(settings, embedder, chat)) as client:
        _, conv_id = setup_conversation(client)
        events = ask(client, conv_id, "sicuro?")
        assert events[-1][1]["content"] == "La penale è del 2% [1]."
        assert len(chat.calls) == 1


def test_a_search_error_does_not_hide_the_library_reply(settings):
    class Embedder(FakeEmbedder):
        fail = False

        def embed(self, texts):
            if self.fail:
                raise httpx.ConnectError("refused")
            return super().embed(texts)

    embedder = Embedder()
    chat = ScriptedChat("x [1].", addressee_replies=(LIBRARY,))
    with TestClient(create_app(settings, embedder, chat)) as client:
        _, conv_id = setup_conversation(client)
        embedder.fail = True
        events = ask(client, conv_id, "Quanti documenti ci sono?")
        assert events[-1][0] == "final" and events[-1][1]["content"].startswith("Hai caricato 1")


def test_the_library_turn_leaves_the_history_and_the_next_search(settings, embedder):
    chat = ScriptedChat("Il contratto dura 24 mesi [1].", addressee_replies=(LIBRARY,))
    with TestClient(create_app(settings, embedder, chat)) as client:
        _, conv_id = setup_conversation(client)
        ask(client, conv_id, "Quanti documenti ci sono?")
        ask(client, conv_id, "Quanto dura il contratto?")
    assert [m["role"] for m in chat.calls[-1]] == ["system", "user"]  # no history
    assert embedder.calls[-1] == [query_text("Quanto dura il contratto?")]  # not joined
