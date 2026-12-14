"""Real document indexing stages and error transitions (C1, FR-28, AC-20)."""

import threading

import httpx
import sqlite_vec
from fastapi.testclient import TestClient

from app import db, ingest
from app.main import create_app
from tests.conftest import FakeEmbedder, make_pdf, upload_and_wait


class GatedEmbedder(FakeEmbedder):
    def __init__(self) -> None:
        super().__init__()
        self.entered = threading.Event()
        self.release = threading.Event()

    def embed(self, texts: list[str]) -> list[list[float]]:
        self.entered.set()
        self.release.wait(timeout=5)
        return super().embed(texts)


class BrokenEmbedder(FakeEmbedder):
    def embed(self, texts: list[str]) -> list[list[float]]:
        raise httpx.ConnectError("connection refused")


def test_ac20_document_stage_transitions_queued_reading_indexing_done(settings, monkeypatch):
    reading_entered = threading.Event()
    reading_release = threading.Event()
    real_extract = ingest.extract_pages

    def gated_extract(path, mime):
        reading_entered.set()
        reading_release.wait(timeout=5)
        return real_extract(path, mime)

    monkeypatch.setattr(ingest, "extract_pages", gated_extract)
    embedder = GatedEmbedder()

    with TestClient(create_app(settings, embedder)) as client:
        # Pause before reading: stage must start as queued while worker is blocked on doc1.
        created1 = client.post("/api/documents", files={"file": ("uno.txt", b"primo file")}).json()
        assert created1["status"] == "processing"
        assert created1["stage"] == "queued"

        assert reading_entered.wait(timeout=3)
        doc1 = [d for d in client.get("/api/documents").json() if d["id"] == created1["id"]][0]
        assert (doc1["status"], doc1["stage"]) == ("processing", "reading")

        # Second upload while worker is busy with doc1 stays queued.
        created2 = client.post(
            "/api/documents", files={"file": ("due.txt", b"secondo file")}
        ).json()
        assert (created2["status"], created2["stage"]) == ("processing", "queued")

        # Release reading -> worker enters indexing (embedder).
        reading_release.set()
        assert embedder.entered.wait(timeout=3)
        doc1 = [d for d in client.get("/api/documents").json() if d["id"] == created1["id"]][0]
        assert (doc1["status"], doc1["stage"]) == ("processing", "indexing")

        # Release indexing -> doc1 becomes ready/done, then doc2 runs through to ready/done.
        embedder.release.set()
        client.app.state.ingest_worker.join()

        docs = {d["name"]: d for d in client.get("/api/documents").json()}
        assert (docs["uno.txt"]["status"], docs["uno.txt"]["stage"]) == ("ready", "done")
        assert (docs["due.txt"]["status"], docs["due.txt"]["stage"]) == ("ready", "done")


def test_ac20_stage_becomes_error_on_reading_and_indexing_failures(settings):
    with TestClient(create_app(settings, BrokenEmbedder())) as client:
        scan = upload_and_wait(client, "scansione.pdf", make_pdf([None])).json()
        txt = upload_and_wait(client, "note.txt", b"contenuto valido da indicizzare").json()
        docs = {d["id"]: d for d in client.get("/api/documents").json()}

        assert (docs[scan["id"]]["status"], docs[scan["id"]]["stage"]) == ("failed", "error")
        assert docs[scan["id"]]["error"] == ingest.NO_TEXT_PDF_ERROR

        assert (docs[txt["id"]]["status"], docs[txt["id"]]["stage"]) == ("failed", "error")
        assert docs[txt["id"]]["error"] == "Modello di embedding non raggiungibile."


def test_startup_recovery_sets_stage_error_with_interrupted_message(settings, embedder):
    settings.data_dir.mkdir(parents=True)
    conn = db.connect(settings.db_path)
    try:
        db.init_schema(conn)
        with conn:
            conn.execute(
                "INSERT INTO documents (name, sha256, mime, status, stage) "
                "VALUES ('interrotto.txt', 'sha-int', 'text/plain', 'processing', 'indexing')"
            )
    finally:
        conn.close()

    with TestClient(create_app(settings, embedder)) as client:
        [doc] = client.get("/api/documents").json()
        assert (doc["status"], doc["stage"], doc["error"]) == ("failed", "error", "interrotto")


class SwitchableEmbedder(FakeEmbedder):
    def __init__(self) -> None:
        super().__init__()
        self.fail = True
        self.entered = threading.Event()
        self.release: threading.Event | None = None

    def embed(self, texts: list[str]) -> list[list[float]]:
        self.entered.set()
        if self.release is not None:
            self.release.wait(timeout=5)
        if self.fail:
            raise httpx.ConnectError("connection refused")
        return super().embed(texts)


def test_ac20_retry_failed_document_reindexes_cleanly_without_duplicates(settings):
    embedder = SwitchableEmbedder()
    with TestClient(create_app(settings, embedder)) as client:
        failed = upload_and_wait(client, "riprovami.txt", b"Contratto con clausola finale.").json()
        doc_id = failed["id"]
        assert client.get("/api/documents").json()[0]["status"] == "failed"

        # Seed a residual chunk/FTS/vec row to prove retry cleans up before re-indexing.
        conn = db.connect(settings.db_path)
        try:
            with conn:
                cur = conn.execute(
                    "INSERT INTO chunks (document_id, page, ord, text) VALUES (?, 1, 0, 'residuo')",
                    (doc_id,),
                )
                conn.execute(
                    "INSERT INTO chunks_vec (rowid, collection_id, is_ready, embedding) "
                    "VALUES (?, ?, 0, ?)",
                    (
                        cur.lastrowid,
                        db.DEFAULT_COLLECTION_ID,
                        sqlite_vec.serialize_float32([0.0] * db.EMBED_DIM),
                    ),
                )
        finally:
            conn.close()

        embedder.fail = False
        embedder.release = threading.Event()
        embedder.entered.clear()

        retry_resp = client.post(f"/api/documents/{doc_id}/retry")
        assert retry_resp.status_code == 202
        retried = retry_resp.json()
        assert (retried["id"], retried["status"], retried["stage"], retried["error"]) == (
            doc_id,
            "processing",
            "queued",
            None,
        )

        # Double-click while processing/queued is rejected cleanly with 409.
        assert embedder.entered.wait(timeout=3)
        dup_retry = client.post(f"/api/documents/{doc_id}/retry")
        assert dup_retry.status_code == 409
        assert "elaborazione" in dup_retry.json()["detail"].lower()

        embedder.release.set()
        client.app.state.ingest_worker.join()

        docs = client.get("/api/documents").json()
        assert len(docs) == 1
        assert (docs[0]["id"], docs[0]["status"], docs[0]["stage"], docs[0]["error"]) == (
            doc_id,
            "ready",
            "done",
            None,
        )
        assert docs[0]["indexed_at"] is not None

        conn = db.connect(settings.db_path)
        try:
            chunk_count = conn.execute(
                "SELECT count(*) FROM chunks WHERE document_id = ?", (doc_id,)
            ).fetchone()[0]
            fts_residuo = conn.execute(
                "SELECT count(*) FROM chunks_fts WHERE chunks_fts MATCH 'residuo'"
            ).fetchone()[0]
            vec_count = conn.execute("SELECT count(*) FROM chunks_vec").fetchone()[0]
        finally:
            conn.close()
        assert chunk_count == 1
        assert fts_residuo == 0
        assert vec_count == 1


def test_retry_rejects_ready_unknown_and_missing_file(settings, embedder):
    with TestClient(create_app(settings, embedder)) as client:
        ready = upload_and_wait(client, "pronto.txt", b"Testo pronto.").json()
        assert client.post(f"/api/documents/{ready['id']}/retry").status_code == 409
        assert client.post("/api/documents/9999/retry").status_code == 404

        scan = upload_and_wait(client, "scansione.pdf", make_pdf([None])).json()
        ingest.file_path(settings.files_dir, scan["id"], scan["mime"]).unlink()
        missing = client.post(f"/api/documents/{scan['id']}/retry")
        assert missing.status_code == 409
        assert "non è più disponibile" in missing.json()["detail"]
        # Ensure status stays failed if file is missing.
        docs = {d["id"]: d for d in client.get("/api/documents").json()}
        assert docs[scan["id"]]["status"] == "failed"


def test_stale_worker_cannot_overwrite_newer_ready_state_or_chunks(settings, embedder):
    from io import BytesIO

    settings.files_dir.mkdir(parents=True, exist_ok=True)
    conn = db.connect(settings.db_path)
    try:
        db.init_schema(conn)
        doc = ingest.store_upload(
            conn, settings.files_dir, "gara.txt", BytesIO(b"Testo aggiornato.")
        )
        doc_id = doc["id"]
    finally:
        conn.close()

    stale_entered = threading.Event()
    stale_release = threading.Event()

    class StaleFailingEmbedder(FakeEmbedder):
        def embed(self, texts: list[str]) -> list[list[float]]:
            stale_entered.set()
            stale_release.wait(timeout=5)
            raise httpx.ConnectError("stale worker timed out")

    stale_thread = threading.Thread(
        target=ingest.process_document,
        args=(settings.db_path, settings.files_dir, doc_id, StaleFailingEmbedder()),
    )
    stale_thread.start()
    assert stale_entered.wait(timeout=3)

    # Simulate restart recovery + retry + newer worker finishing while stale worker is stuck.
    conn = db.connect(settings.db_path)
    try:
        ingest.recover(conn, settings.files_dir)
        ingest.retry_document(conn, settings.files_dir, doc_id)
    finally:
        conn.close()

    ingest.process_document(settings.db_path, settings.files_dir, doc_id, embedder)

    conn = db.connect(settings.db_path)
    try:
        fresh = ingest.get_document(conn, doc_id)
        assert fresh is not None
        assert (fresh["status"], fresh["stage"], fresh["error"]) == ("ready", "done", None)
        fresh_indexed_at = fresh["indexed_at"]
    finally:
        conn.close()

    # Now let the stale worker finish with an error: it must not overwrite `ready`.
    stale_release.set()
    stale_thread.join(timeout=3)

    conn = db.connect(settings.db_path)
    try:
        after = ingest.get_document(conn, doc_id)
        assert after is not None
        assert (after["status"], after["stage"], after["error"]) == ("ready", "done", None)
        assert after["indexed_at"] == fresh_indexed_at
    finally:
        conn.close()


def test_stale_worker_after_recover_cannot_mark_interrupted_doc_ready(settings):
    from io import BytesIO

    settings.files_dir.mkdir(parents=True, exist_ok=True)
    conn = db.connect(settings.db_path)
    try:
        db.init_schema(conn)
        doc = ingest.store_upload(
            conn, settings.files_dir, "restart.txt", BytesIO(b"Contenuto valido.")
        )
        doc_id = doc["id"]
    finally:
        conn.close()

    entered = threading.Event()
    release = threading.Event()

    class SlowEmbedder(FakeEmbedder):
        def embed(self, texts: list[str]) -> list[list[float]]:
            entered.set()
            release.wait(timeout=5)
            return super().embed(texts)

    worker = threading.Thread(
        target=ingest.process_document,
        args=(settings.db_path, settings.files_dir, doc_id, SlowEmbedder()),
    )
    worker.start()
    assert entered.wait(timeout=3)

    conn = db.connect(settings.db_path)
    try:
        ingest.recover(conn, settings.files_dir)
    finally:
        conn.close()

    release.set()
    worker.join(timeout=3)

    conn = db.connect(settings.db_path)
    try:
        after = ingest.get_document(conn, doc_id)
        assert after is not None
        assert (after["status"], after["stage"], after["error"]) == (
            "failed",
            "error",
            ingest.INTERRUPTED_ERROR,
        )
        chunk_count = conn.execute(
            "SELECT count(*) FROM chunks WHERE document_id = ?", (doc_id,)
        ).fetchone()[0]
        assert chunk_count == 0
    finally:
        conn.close()
