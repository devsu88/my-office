"""Real document indexing stages and error transitions (C1, FR-28, AC-20)."""

import threading

import httpx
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
