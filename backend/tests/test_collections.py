"""Collections CRUD, document/conversation assignments and deletion semantics (B2, FR-26)."""

from fastapi.testclient import TestClient

from app.main import create_app
from tests.conftest import ScriptedChat, upload_and_wait
from tests.test_conversations import ask


def test_collections_crud_validation_and_duplicate_errors(client):
    assert client.get("/api/collections").json() == [
        {
            "id": 1,
            "name": "Generale",
            "is_default": True,
            "documents_total": 0,
            "documents_ready": 0,
        }
    ]

    # Create
    created = client.post("/api/collections", json={"name": "  Contratti  "})
    assert created.status_code == 201
    col = created.json()
    assert col["name"] == "Contratti"
    assert col["is_default"] is False
    assert (col["documents_total"], col["documents_ready"]) == (0, 0)

    # Duplicate (case-insensitive) -> 409 Italian error
    dup = client.post("/api/collections", json={"name": "contratti"})
    assert dup.status_code == 409
    assert "Esiste già" in dup.json()["detail"]

    # Blank or too-long names -> 422 Italian error
    blank = client.post("/api/collections", json={"name": "   "})
    assert blank.status_code == 422
    assert isinstance(blank.json()["detail"], str)
    too_long = client.post("/api/collections", json={"name": "x" * 81})
    assert too_long.status_code == 422
    assert "80" in too_long.json()["detail"]

    # Rename
    renamed = client.patch(f"/api/collections/{col['id']}", json={"name": "Fornitori"})
    assert renamed.status_code == 200
    assert renamed.json()["name"] == "Fornitori"

    # Rename conflict with default name -> 409
    conflict = client.patch(f"/api/collections/{col['id']}", json={"name": "generale"})
    assert conflict.status_code == 409

    # Unknown collection -> 404
    assert client.patch("/api/collections/999", json={"name": "Altro"}).status_code == 404
    assert client.delete("/api/collections/999").status_code == 404

    # Default collection cannot be deleted
    del_default = client.delete("/api/collections/1")
    assert del_default.status_code == 409
    assert "predefinita" in del_default.json()["detail"].lower()


def test_documents_upload_filter_move_and_safe_collection_delete(client, settings):
    col_id = client.post("/api/collections", json={"name": "Contratti"}).json()["id"]

    # Upload into explicit collection and default collection.
    doc_a = client.post(
        "/api/documents",
        files={"file": ("contratto.txt", b"Condizioni di pagamento: 60 giorni.")},
        data={"collection_id": str(col_id)},
    )
    client.app.state.ingest_worker.join()
    assert doc_a.status_code == 202
    assert doc_a.json()["collection_id"] == col_id

    doc_b = upload_and_wait(client, "nota.txt", b"Appunti generali.").json()
    assert doc_b["collection_id"] == 1

    # Upload targeting unknown collection fails 404 and writes nothing to disk.
    bad = client.post(
        "/api/documents",
        files={"file": ("orfano.txt", b"contenuto")},
        data={"collection_id": "999"},
    )
    assert bad.status_code == 404
    assert len(list((settings.data_dir / "files").iterdir())) == 2

    # Filtering documents and collection counts agree.
    assert [d["name"] for d in client.get(f"/api/documents?collection_id={col_id}").json()] == [
        "contratto.txt"
    ]
    assert [d["name"] for d in client.get("/api/documents?collection_id=1").json()] == ["nota.txt"]
    cols = {c["id"]: c for c in client.get("/api/collections").json()}
    assert (cols[col_id]["documents_total"], cols[col_id]["documents_ready"]) == (1, 1)
    assert (cols[1]["documents_total"], cols[1]["documents_ready"]) == (1, 1)

    # Move doc_b into Contratti.
    moved = client.patch(f"/api/documents/{doc_b['id']}", json={"collection_id": col_id})
    assert moved.status_code == 200
    assert moved.json()["collection_id"] == col_id
    assert client.patch("/api/documents/999", json={"collection_id": 1}).status_code == 404
    assert (
        client.patch(f"/api/documents/{doc_b['id']}", json={"collection_id": 999}).status_code
        == 404
    )

    # Conversation created in Contratti.
    conv = client.post("/api/conversations", json={"collection_id": col_id}).json()
    assert conv["collection_id"] == col_id
    assert [c["id"] for c in client.get(f"/api/conversations?collection_id={col_id}").json()] == [
        conv["id"]
    ]
    assert client.get("/api/conversations?collection_id=1").json() == []

    # Deleting Contratti moves all its documents and conversations back to Generale (no data loss).
    assert client.delete(f"/api/collections/{col_id}").status_code == 204
    docs_in_default = client.get("/api/documents?collection_id=1").json()
    assert {d["name"] for d in docs_in_default} == {"contratto.txt", "nota.txt"}
    assert [c["id"] for c in client.get("/api/conversations?collection_id=1").json()] == [
        conv["id"]
    ]
    cols_after = {c["id"]: c for c in client.get("/api/collections").json()}
    assert list(cols_after) == [1]
    assert (cols_after[1]["documents_total"], cols_after[1]["documents_ready"]) == (2, 2)


def test_library_reply_is_scoped_to_the_conversations_collection(settings, embedder):
    chat = ScriptedChat(
        "x [1].", addressee_replies=('{"target": "archivio"}', '{"target": "archivio"}')
    )
    with TestClient(create_app(settings, embedder, chat)) as client:
        col_id = client.post("/api/collections", json={"name": "Fatture"}).json()["id"]
        upload_and_wait(client, "generale.txt", b"Testo generale.")
        client.post(
            "/api/documents",
            files={"file": ("fattura_01.txt", b"Fattura numero 1.")},
            data={"collection_id": str(col_id)},
        )
        client.app.state.ingest_worker.join()

        conv_default = client.post("/api/conversations").json()["id"]
        conv_fatture = client.post("/api/conversations", json={"collection_id": col_id}).json()[
            "id"
        ]

        ev_default = ask(client, conv_default, "Quanti documenti ci sono?")
        ev_fatture = ask(client, conv_fatture, "Quanti documenti ci sono?")

        assert (
            ev_default[-1][1]["content"] == "Hai caricato 1 documento:\n- generale.txt (1 pagina)"
        )
        assert (
            ev_fatture[-1][1]["content"] == "Hai caricato 1 documento:\n- fattura_01.txt (1 pagina)"
        )
