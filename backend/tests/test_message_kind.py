"""Contract tests for Message.kind end-to-end (B4, FR-27, AC-19)."""

import pytest
from fastapi.testclient import TestClient

from app import answer, conversations, db
from app.main import create_app
from tests.conftest import ScriptedChat, upload_and_wait
from tests.test_conversations import ask, setup_conversation


@pytest.mark.parametrize(
    ("tokens", "addressee_replies", "expected_kind", "expect_citations"),
    [
        (("La penale è del 2% [1].",), (), "answer", True),
        ((answer.SENTINEL,), (), "no_answer", False),
        (("Risposta senza citazioni.",), (), "no_answer", False),
        ((answer.OFF_TOPIC_SENTINEL,), (), "off_topic", False),
        ((answer.GREETING_SENTINEL,), (), "greeting", False),
        ((answer.ASSISTANT_SENTINEL,), (), "info", False),
        (("x [1].",), ('{"target": "assistente"}',), "info", False),
        (("x [1].",), ('{"target": "archivio"}',), "library", False),
    ],
)
def test_ac19_every_backend_reply_carries_its_expected_kind(
    settings, embedder, tokens, addressee_replies, expected_kind, expect_citations
):
    chat = ScriptedChat(*tokens, addressee_replies=addressee_replies)
    with TestClient(create_app(settings, embedder, chat)) as client:
        _, conv_id = setup_conversation(client)
        question = "Quanti documenti ci sono?" if expected_kind == "library" else "Domanda test?"
        events = ask(client, conv_id, question)

        final_kind, final_msg = events[-1]
        assert final_kind == "final"
        assert final_msg["kind"] == expected_kind
        assert bool(final_msg["citations"]) is expect_citations

        stored = client.get(f"/api/conversations/{conv_id}").json()["messages"]
        assert stored[0]["kind"] is None  # user message
        assert stored[1]["kind"] == expected_kind


def test_no_retrieved_chunks_returns_no_answer_kind(settings, embedder):
    chat = ScriptedChat("non chiamato [1]")
    with TestClient(create_app(settings, embedder, chat)) as client:
        conv_id = client.post("/api/conversations").json()["id"]
        events = ask(client, conv_id, "Quanto costa?")
        assert events[-1][0] == "final"
        assert events[-1][1]["kind"] == "no_answer"
        assert events[-1][1]["content"] == answer.NO_ANSWER
        assert events[-1][1]["citations"] == []


def test_historical_messages_without_kind_stay_readable_and_filter_chit_chat(settings, embedder):
    chat = ScriptedChat("Risposta attuale [1].")
    with TestClient(create_app(settings, embedder, chat)) as client:
        upload_and_wait(client, "doc.txt", b"Penale del 2%.")
        conv_id = client.post("/api/conversations").json()["id"]

        # Simulate pre-Slice-B messages with kind = NULL directly in SQLite.
        conn = db.connect(settings.db_path)
        try:
            with conn:
                conn.execute(
                    "INSERT INTO messages (conversation_id, role, kind, content) "
                    "VALUES (?, 'user', NULL, 'Ciao')",
                    (conv_id,),
                )
                conn.execute(
                    "INSERT INTO messages (conversation_id, role, kind, content) "
                    "VALUES (?, 'assistant', NULL, ?)",
                    (conv_id, answer.GREETING),
                )
                conn.execute(
                    "INSERT INTO messages (conversation_id, role, kind, content) "
                    "VALUES (?, 'user', NULL, 'Quanto è la penale?')",
                    (conv_id,),
                )
                conn.execute(
                    "INSERT INTO messages (conversation_id, role, kind, content) "
                    "VALUES (?, 'assistant', NULL, 'Penale del 2% [1].')",
                    (conv_id,),
                )
            history, prev = conversations.context(conn, conv_id)
            assert prev == "Quanto è la penale?"
            assert [m["content"] for m in history] == ["Quanto è la penale?", "Penale del 2%."]
        finally:
            conn.close()

        stored = client.get(f"/api/conversations/{conv_id}").json()["messages"]
        assert all(m["kind"] is None for m in stored)


def test_interrupted_kind_is_persisted_and_returned(settings, embedder):
    import threading
    import time

    started = threading.Event()
    release = threading.Event()

    class _InterruptChat(ScriptedChat):
        def stream(self, messages, *, cancel=None):
            yield "Risposta parziale "
            started.set()
            while not release.is_set() and not (cancel and cancel.cancelled):
                time.sleep(0.01)

    chat = _InterruptChat()
    with TestClient(create_app(settings, embedder, chat)) as client:
        setup_conversation(client)
        conv_id = client.post("/api/conversations").json()["id"]

        def _stop() -> None:
            assert started.wait(timeout=2.0)
            client.post(f"/api/conversations/{conv_id}/stop")
            release.set()

        t = threading.Thread(target=_stop)
        t.start()
        with client.stream(
            "POST", f"/api/conversations/{conv_id}/messages", json={"question": "Penale?"}
        ) as resp:
            assert resp.status_code == 200
            _ = resp.read()
        t.join(timeout=2.0)

        stored = client.get(f"/api/conversations/{conv_id}").json()["messages"]
        assert stored[-1]["kind"] == "interrupted"
