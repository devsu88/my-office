"""Concurrent collection assignment & deletion race tests (MO-10)."""

from fastapi.testclient import TestClient

from app import collections, db
from app.main import create_app
from tests.conftest import upload_and_wait


def test_upload_to_collection_deleted_mid_stream_returns_404_not_409_duplicate(
    settings, embedder, chat
):
    with TestClient(create_app(settings, embedder, chat)) as client:
        col_id = client.post("/api/collections", json={"name": "Temporanea"}).json()["id"]

        # Delete the collection while store_upload is reading the file stream.
        original_store_upload = __import__("app.ingest", fromlist=["store_upload"]).store_upload

        class DeletingStream:
            def __init__(self, data: bytes, db_path, cid: int) -> None:
                self._chunks = [data]
                self._db_path = db_path
                self._cid = cid

            def read(self, _n: int = -1) -> bytes:
                if not self._chunks:
                    return b""
                conn = db.connect(self._db_path)
                try:
                    collections.delete(conn, self._cid)
                finally:
                    conn.close()
                return self._chunks.pop(0)

        conn = db.connect(settings.db_path)
        try:
            import pytest

            from app.ingest import UploadRejected

            with pytest.raises(UploadRejected) as exc:
                original_store_upload(
                    conn,
                    settings.files_dir,
                    "doc.txt",
                    DeletingStream(b"contenuto", settings.db_path, col_id),
                    collection_id=col_id,
                )
            assert exc.value.status_code == 404
            assert exc.value.message == collections.NOT_FOUND_ERROR
        finally:
            conn.close()
        assert list((settings.data_dir / "files").iterdir()) == []


def test_move_document_and_create_conversation_race_with_collection_delete_return_404(
    settings, embedder, chat, monkeypatch
):
    with TestClient(create_app(settings, embedder, chat)) as client:
        col_id = client.post("/api/collections", json={"name": "Effimera"}).json()["id"]
        doc = upload_and_wait(client, "doc.txt", b"Testo").json()

        # Simulate collection deleted right after exists() returns True.
        def exists_then_delete(conn, cid):
            collections.delete(conn, cid)
            return True

        monkeypatch.setattr(collections, "exists", exists_then_delete)

        move_resp = client.patch(
            f"/api/documents/{doc['id']}",
            json={"collection_id": col_id},
        )
        assert move_resp.status_code == 404
        assert move_resp.json()["detail"] == collections.NOT_FOUND_ERROR

        col2_id = client.post("/api/collections", json={"name": "Effimera 2"}).json()["id"]
        conv_resp = client.post("/api/conversations", json={"collection_id": col2_id})
        assert conv_resp.status_code == 404
        assert conv_resp.json()["detail"] == collections.NOT_FOUND_ERROR


def test_rename_and_create_collection_never_return_null_when_deleted_concurrently(
    settings, embedder, chat, monkeypatch
):
    with TestClient(create_app(settings, embedder, chat)) as client:
        col_id = client.post("/api/collections", json={"name": "Rinomina"}).json()["id"]

        # Simulate concurrent deletion right before final get().
        monkeypatch.setattr(collections, "get", lambda _conn, _cid: None)

        rename_resp = client.patch(f"/api/collections/{col_id}", json={"name": "Nuovo nome"})
        assert rename_resp.status_code == 404
        assert rename_resp.json() is not None

        create_resp = client.post("/api/collections", json={"name": "Creata"})
        assert create_resp.status_code in {404, 409}
        assert create_resp.json() is not None
