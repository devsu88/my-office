import json
import logging
import sqlite3
from collections.abc import AsyncIterator, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from typing import Annotated

import httpx
from fastapi import Body, Depends, FastAPI, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, StringConstraints

from app import (
    addressee,
    answer,
    collections,
    conversations,
    db,
    highlight,
    ingest,
    library,
    search,
)
from app.config import Settings
from app.llm import ChatModel, Embedder, LlamaChat, LlamaEmbedder, model_error_message

log = logging.getLogger(__name__)

UNEXPECTED_ERROR = "Si è verificato un errore imprevisto. Riprova."
CONVERSATION_DELETED_ERROR = (
    "Questa conversazione è stata eliminata: la risposta non è stata salvata."
)


class QuestionIn(BaseModel):
    question: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)
    ]


class CollectionIn(BaseModel):
    name: str


class DocumentUpdateIn(BaseModel):
    collection_id: int


class ConversationCreateIn(BaseModel):
    collection_id: int | None = None


def sse(event: str, data: object) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


def create_app(
    settings: Settings | None = None,
    embedder: Embedder | None = None,
    chat: ChatModel | None = None,
) -> FastAPI:
    settings = settings or Settings.from_env()
    embedder = embedder or LlamaEmbedder.from_url(settings.embed_url)
    chat = chat or LlamaChat.from_url(settings.chat_url)
    worker = ingest.IngestWorker(settings.db_path, settings.files_dir, embedder)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        settings.files_dir.mkdir(parents=True, exist_ok=True)
        conn = db.connect(settings.db_path)
        try:
            db.init_schema(conn)
            ingest.recover(conn, settings.files_dir)
        finally:
            conn.close()
        worker.start()
        yield
        worker.stop()

    app = FastAPI(title="my-office", lifespan=lifespan)
    app.state.ingest_worker = worker

    def get_db() -> Iterator[sqlite3.Connection]:
        conn = db.connect(settings.db_path)
        try:
            yield conn
        finally:
            conn.close()

    Conn = Annotated[sqlite3.Connection, Depends(get_db)]

    def _resolve_model_name(configured: str | None, server: object) -> str | None:
        if configured:
            return configured
        getter = getattr(server, "model_name", None)
        return getter() if callable(getter) else None

    @app.get("/api/health")
    def health() -> dict:
        return {"status": "ok", "chat": chat.healthy(), "embeddings": embedder.healthy()}

    @app.get("/api/status")
    def status(conn: Conn) -> dict:
        """B5 / FR-21: measured local runtime info (never invented values)."""
        summary = ingest.status_summary(conn)
        return {
            "chat_model": _resolve_model_name(settings.chat_model, chat),
            "embedding_model": _resolve_model_name(settings.embedding_model, embedder),
            "documents": summary["documents"],
            "last_indexed_at": summary["last_indexed_at"],
            "version": settings.version,
        }

    # --- collections (FR-26) --------------------------------------------------------------------

    @app.get("/api/collections")
    def list_collections(conn: Conn) -> list[dict]:
        return collections.list_all(conn)

    @app.post("/api/collections", status_code=201)
    def create_collection(body: CollectionIn, conn: Conn) -> dict:
        try:
            return collections.create(conn, body.name)
        except collections.CollectionError as exc:
            raise HTTPException(exc.status_code, exc.message) from None

    @app.patch("/api/collections/{col_id}")
    def rename_collection(col_id: int, body: CollectionIn, conn: Conn) -> dict:
        try:
            return collections.rename(conn, col_id, body.name)
        except collections.CollectionError as exc:
            raise HTTPException(exc.status_code, exc.message) from None

    @app.delete("/api/collections/{col_id}", status_code=204)
    def delete_collection(col_id: int, conn: Conn) -> None:
        try:
            collections.delete(conn, col_id)
        except collections.CollectionError as exc:
            raise HTTPException(exc.status_code, exc.message) from None

    # --- documents ------------------------------------------------------------------------------

    @app.get("/api/documents")
    def list_documents(conn: Conn, collection_id: int | None = None) -> list[dict]:
        return ingest.list_documents(conn, collection_id=collection_id)

    @app.post("/api/documents", status_code=202)
    def upload_document(
        file: UploadFile,
        conn: Conn,
        collection_id: Annotated[int | None, Form()] = None,
    ) -> dict:
        try:
            doc = ingest.store_upload(
                conn, settings.files_dir, file.filename, file.file, collection_id=collection_id
            )
        except ingest.UploadRejected as exc:
            raise HTTPException(exc.status_code, exc.message) from None
        worker.submit(doc["id"])
        return doc

    @app.patch("/api/documents/{doc_id}")
    def update_document(doc_id: int, body: DocumentUpdateIn, conn: Conn) -> dict:
        try:
            doc = ingest.move_document(conn, doc_id, body.collection_id)
        except collections.CollectionError as exc:
            raise HTTPException(exc.status_code, exc.message) from None
        if doc is None:
            raise HTTPException(404, "Documento non trovato")
        return doc

    @app.post("/api/documents/{doc_id}/retry", status_code=202)
    def retry_document(doc_id: int, conn: Conn) -> dict:
        try:
            doc = ingest.retry_document(conn, settings.files_dir, doc_id)
        except ingest.RetryRejected as exc:
            raise HTTPException(exc.status_code, exc.message) from None
        worker.submit(doc["id"])
        return doc

    @app.delete("/api/documents/{doc_id}", status_code=204)
    def delete_document(doc_id: int, conn: Conn) -> None:
        if not ingest.delete_document(conn, settings.files_dir, doc_id):
            raise HTTPException(404, "Documento non trovato")

    @app.get("/api/documents/{doc_id}/file")
    def document_file(doc_id: int, conn: Conn) -> FileResponse:
        """NFR-2: files are looked up by document id only, never by a client-supplied path."""
        doc = ingest.get_document(conn, doc_id)
        path = ingest.file_path(settings.files_dir, doc_id, doc["mime"]) if doc else None
        if path is None or not path.is_file():
            raise HTTPException(404, "Documento non trovato")
        if doc["mime"] == "application/pdf":
            media_type = "application/pdf"
        else:  # FR-14: .txt and .md open as plain text, declared in the file's own encoding
            media_type = f"text/plain; charset={ingest.text_encoding(path.read_bytes())}"
        return FileResponse(
            path,
            media_type=media_type,
            filename=doc["name"],
            content_disposition_type="inline",
        )

    # --- conversations --------------------------------------------------------------------------

    @app.get("/api/conversations")
    def list_conversations(conn: Conn, collection_id: int | None = None) -> list[dict]:
        return conversations.list_all(conn, collection_id=collection_id)

    @app.post("/api/conversations", status_code=201)
    def create_conversation(
        conn: Conn,
        body: Annotated[ConversationCreateIn | None, Body()] = None,
    ) -> dict:
        try:
            return conversations.create(conn, collection_id=body.collection_id if body else None)
        except collections.CollectionError as exc:
            raise HTTPException(exc.status_code, exc.message) from None

    @app.get("/api/conversations/{conv_id}")
    def get_conversation(conv_id: int, conn: Conn) -> dict:
        conversation = conversations.get(conn, conv_id)
        if conversation is None:
            raise HTTPException(404, "Conversazione non trovata")
        return conversation

    @app.delete("/api/conversations/{conv_id}", status_code=204)
    def delete_conversation(conv_id: int, conn: Conn) -> None:
        if not conversations.delete(conn, conv_id):
            raise HTTPException(404, "Conversazione non trovata")

    @app.post("/api/conversations/{conv_id}/messages")
    def post_message(conv_id: int, body: QuestionIn, conn: Conn) -> StreamingResponse:
        """Answer over SSE: `token`* then one `final` (the stored assistant message) or `error`.
        The turn is persisted only when the answer completes."""
        if not conversations.exists(conn, conv_id):
            raise HTTPException(404, "Conversazione non trovata")
        return StreamingResponse(
            _answer_stream(conv_id, body.question), media_type="text/event-stream"
        )

    def _answer_stream(conv_id: int, question: str) -> Iterator[str]:
        conn = db.connect(settings.db_path)  # own connection: outlives the request handler
        try:
            yield from _answer_events(conn, conv_id, question)
        except Exception:
            # Always end with `error` so the client never waits on a half-finished stream.
            log.exception("Answer stream failed for conversation %s", conv_id)
            yield sse("error", UNEXPECTED_ERROR)
        finally:
            conn.close()

    def _answer_events(conn: sqlite3.Connection, conv_id: int, question: str) -> Iterator[str]:
        conv_collection = conversations.collection_id_of(conn, conv_id)
        history, previous = conversations.context(conn, conv_id)
        # FR-23, FR-24: whether the question is for the assistant or about the library is
        # decided while the search runs.
        with ThreadPoolExecutor(max_workers=1) as pool:
            asked = pool.submit(
                addressee.classify,
                chat,
                question,
                conversations.last_question(conn, conv_id),
                conversations.last_reply(conn, conv_id),
            )
            hits, search_error = [], None
            try:
                hits = search.search(
                    conn,
                    embedder,
                    question,
                    previous=previous,
                    collection_id=conv_collection,
                )
            except httpx.HTTPError as exc:
                search_error = exc
            category = asked.result()
        if category == "assistente":
            events = iter([("final", answer.ASSISTANT_INFO_REPLY)])
        elif category == "archivio":
            events = iter([("final", library.reply(conn, collection_id=conv_collection))])
        elif search_error is not None:
            log.warning("Embedding request failed while searching: %r", search_error)
            yield sse("error", model_error_message(search_error, "embedding"))
            return
        else:
            events = answer.answer_events(question, hits, chat, history)
        result = saved = None
        for kind, payload in events:
            if kind == "final":
                result = payload
                try:
                    payload = saved = conversations.save_turn(conn, conv_id, question, payload)
                except sqlite3.IntegrityError:
                    # Deleted while the answer streamed (another tab, or the API): the foreign
                    # key refuses the turn. Any other integrity failure stays unexpected.
                    if conversations.exists(conn, conv_id):
                        raise
                    yield sse("error", CONVERSATION_DELETED_ERROR)
                    return
            yield sse(kind, payload)
        if saved is not None:
            yield from _highlight_events(conn, result, saved["id"])

    def _highlight_events(conn: sqlite3.Connection, result: answer.Answer, message_id: int):
        """FR-22, after `final`: one `highlights` event if any source got marked sentences. This
        is best effort: whatever goes wrong is logged and the stream just ends."""
        try:
            spans = {
                n: [list(span) for span in found]
                for n, found in highlight.pick_spans(result, chat).items()
            }
            if spans and conversations.set_spans(conn, message_id, spans):
                payload = {str(n): found for n, found in spans.items()}
                yield sse("highlights", {"message_id": message_id, "spans": payload})
        except Exception:
            log.exception("Supporting sentences failed for message %s", message_id)

    # Last, so /api routes win. Skipped in development, where Vite serves the SPA.
    if (settings.static_dir / "index.html").is_file():
        app.mount("/", StaticFiles(directory=settings.static_dir, html=True), name="spa")

    return app


app = create_app()
