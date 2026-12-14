"""Collection scope & concurrent conversation deletion tests (MO-02, MO-24 item 9)."""

import pytest
from fastapi.testclient import TestClient

from app import conversations, db, library, main, search
from app.main import create_app
from tests.conftest import ScriptedChat
from tests.test_conversations import ask


def _setup_two_collections(client):
    col_a = client.post("/api/collections", json={"name": "Clienti A"}).json()["id"]
    col_b = client.post("/api/collections", json={"name": "Clienti B"}).json()["id"]
    client.post(
        "/api/documents",
        files={"file": ("alpha.txt", b"Contratto Alpha: clausola riservata 123.")},
        data={"collection_id": str(col_a)},
    )
    client.post(
        "/api/documents",
        files={"file": ("beta.txt", b"Contratto Beta: clausola segreta 999.")},
        data={"collection_id": str(col_b)},
    )
    client.app.state.ingest_worker.join()
    return col_a, col_b


def test_deleted_conversation_before_scope_resolution_emits_error_and_zero_tokens(
    settings, embedder, monkeypatch
):
    chat = ScriptedChat("Risposta che non deve mai essere emessa [1].")
    with TestClient(create_app(settings, embedder, chat)) as client:
        col_a, _col_b = _setup_two_collections(client)
        conv_a = client.post("/api/conversations", json={"collection_id": col_a}).json()["id"]

        # Simulate conversation deletion between post_message and _produce() scope lookup.
        original_exists = conversations.exists
        calls = 0

        def exists_then_delete(conn, cid):
            nonlocal calls
            calls += 1
            if calls == 1:
                conversations.delete(conn, cid)
                return True
            return original_exists(conn, cid)

        monkeypatch.setattr(conversations, "exists", exists_then_delete)

        events = ask(client, conv_a, "Qual è la clausola?")
        assert events == [("error", main.CONVERSATION_DELETED_ERROR)]
        assert chat.calls == []
        assert embedder.calls == embedder.calls[:2]  # only the two uploads, zero search embed


def test_deleted_conversation_before_scope_resolution_never_leaks_library_reply(
    settings, embedder, monkeypatch
):
    chat = ScriptedChat("x [1].", addressee_replies=('{"target": "archivio"}',))
    with TestClient(create_app(settings, embedder, chat)) as client:
        col_a, _col_b = _setup_two_collections(client)
        conv_a = client.post("/api/conversations", json={"collection_id": col_a}).json()["id"]

        original_exists = conversations.exists
        calls = 0

        def exists_then_delete(conn, cid):
            nonlocal calls
            calls += 1
            if calls == 1:
                conversations.delete(conn, cid)
                return True
            return original_exists(conn, cid)

        monkeypatch.setattr(conversations, "exists", exists_then_delete)

        events = ask(client, conv_a, "Quanti documenti ci sono?")
        assert events == [("error", main.CONVERSATION_DELETED_ERROR)]
        assert chat.addressee_calls == []


def test_search_and_library_reject_none_collection_scope_and_require_explicit_all(
    settings, embedder
):
    settings.data_dir.mkdir(parents=True)
    conn = db.connect(settings.db_path)
    try:
        db.init_schema(conn)
        with pytest.raises(ValueError, match="collection_id"):
            search.keyword_search(conn, "contratto", collection_id=None)
        with pytest.raises(ValueError, match="collection_id"):
            search.vector_search(conn, embedder, "contratto", collection_id=None)
        with pytest.raises(ValueError, match="collection_id"):
            search.search(conn, embedder, "contratto", collection_id=None)
        with pytest.raises(ValueError, match="collection_id"):
            library.reply(conn, collection_id=None)

        # Explicit global scope works when intentionally requested.
        assert (
            search.search(conn, embedder, "contratto", collection_id=search.ALL_COLLECTIONS) == []
        )
        assert library.reply(conn, collection_id=library.ALL_COLLECTIONS).kind == "library"
    finally:
        conn.close()
