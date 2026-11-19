import sqlite3
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager
from typing import Annotated

from fastapi import BackgroundTasks, Depends, FastAPI, HTTPException, UploadFile

from app import db, ingest
from app.config import Settings
from app.llm import Embedder, LlamaEmbedder


def create_app(settings: Settings | None = None, embedder: Embedder | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    embedder = embedder or LlamaEmbedder.from_url(settings.embed_url)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        settings.files_dir.mkdir(parents=True, exist_ok=True)
        conn = db.connect(settings.db_path)
        try:
            db.init_schema(conn)
            ingest.recover(conn, settings.files_dir)
        finally:
            conn.close()
        yield

    app = FastAPI(title="my-office", lifespan=lifespan)

    def get_db() -> Iterator[sqlite3.Connection]:
        conn = db.connect(settings.db_path)
        try:
            yield conn
        finally:
            conn.close()

    Conn = Annotated[sqlite3.Connection, Depends(get_db)]

    @app.get("/api/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/api/documents")
    def list_documents(conn: Conn) -> list[dict]:
        return ingest.list_documents(conn)

    @app.post("/api/documents", status_code=202)
    def upload_document(file: UploadFile, background: BackgroundTasks, conn: Conn) -> dict:
        try:
            doc = ingest.store_upload(conn, settings.files_dir, file.filename, file.file)
        except ingest.UploadRejected as exc:
            raise HTTPException(exc.status_code, exc.message) from None
        background.add_task(
            ingest.process_document, settings.db_path, settings.files_dir, doc["id"], embedder
        )
        return doc

    @app.delete("/api/documents/{doc_id}", status_code=204)
    def delete_document(doc_id: int, conn: Conn) -> None:
        if not ingest.delete_document(conn, settings.files_dir, doc_id):
            raise HTTPException(404, "Documento non trovato")

    return app


app = create_app()
