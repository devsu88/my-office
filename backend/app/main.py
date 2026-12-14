import asyncio
import concurrent.futures
import contextlib
import json
import logging
import sqlite3
import threading
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import asynccontextmanager
from datetime import date
from typing import Annotated

import httpx
from fastapi import Body, Depends, FastAPI, Form, HTTPException, Query, Request, UploadFile
from fastapi import Path as FastApiPath
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, StringConstraints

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
from app.config import Settings, is_loopback_host, is_loopback_origin, is_loopback_url
from app.llm import CancelToken, ChatModel, Embedder, LlamaChat, LlamaEmbedder, model_error_message

log = logging.getLogger(__name__)

UNEXPECTED_ERROR = "Si è verificato un errore imprevisto. Riprova."
CONVERSATION_DELETED_ERROR = (
    "Questa conversazione è stata eliminata: la risposta non è stata salvata."
)


MAX_DB_ID = (1 << 63) - 1
DbId = Annotated[int, FastApiPath(ge=1, le=MAX_DB_ID)]
OptionalCollectionQuery = Annotated[int | None, Query(ge=1, le=MAX_DB_ID)]
OptionalCollectionForm = Annotated[int | None, Form(ge=1, le=MAX_DB_ID)]


class QuestionIn(BaseModel):
    question: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)
    ]


class CollectionIn(BaseModel):
    name: str


class DocumentUpdateIn(BaseModel):
    collection_id: int = Field(ge=1, le=MAX_DB_ID)


class ConversationCreateIn(BaseModel):
    collection_id: int | None = Field(default=None, ge=1, le=MAX_DB_ID)


def sse(event: str, data: object) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


def create_app(
    settings: Settings | None = None,
    embedder: Embedder | None = None,
    chat: ChatModel | None = None,
    *,
    today_fn: Callable[[], date] | None = None,
) -> FastAPI:
    settings = settings or Settings.from_env()
    embedder = embedder or LlamaEmbedder.from_url(settings.embed_url)
    chat = chat or LlamaChat.from_url(settings.chat_url)
    current_date = today_fn or answer.local_today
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

    @app.middleware("http")
    async def enforce_local_only_requests(request: Request, call_next):
        """MO-01: reject DNS rebinding (non-loopback Host) and cross-origin browser requests."""
        host = request.headers.get("host", "")
        is_testclient = request.client is not None and request.client.host == "testclient"
        host_ok = is_loopback_host(host) or (is_testclient and host.lower() == "testserver")
        if not host_ok:
            return JSONResponse(
                {"detail": "Richiesta non consentita da origine o host esterno."}, status_code=403
            )
        origin = request.headers.get("origin")
        if origin is not None and not is_loopback_origin(origin):
            return JSONResponse(
                {"detail": "Richiesta non consentita da origine o host esterno."}, status_code=403
            )
        sec_fetch_site = request.headers.get("sec-fetch-site")
        if (
            sec_fetch_site is not None
            and sec_fetch_site.strip().lower() == "cross-site"
            and (
                request.url.path.startswith("/api/")
                or request.method not in {"GET", "HEAD", "OPTIONS"}
            )
        ):
            return JSONResponse(
                {"detail": "Richiesta non consentita da origine o host esterno."},
                status_code=403,
            )
        referer = request.headers.get("referer")
        if referer is not None and request.url.path.startswith("/api/"):
            referer_ok = is_loopback_url(referer) or (
                is_testclient and referer.startswith("http://testserver")
            )
            if not referer_ok:
                return JSONResponse(
                    {"detail": "Richiesta non consentita da origine o host esterno."},
                    status_code=403,
                )
        return await call_next(request)

    app.state.ingest_worker = worker
    active_streams: dict[int, CancelToken] = {}
    active_streams_lock = threading.Lock()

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
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            chat_ok = pool.submit(chat.healthy)
            embed_ok = pool.submit(embedder.healthy)
            return {"status": "ok", "chat": chat_ok.result(), "embeddings": embed_ok.result()}

    @app.get("/api/status")
    def status(conn: Conn) -> dict:
        """B5 / FR-21: measured local runtime info (never invented values)."""
        summary = ingest.status_summary(conn)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            chat_name = pool.submit(_resolve_model_name, settings.chat_model, chat)
            embed_name = pool.submit(_resolve_model_name, settings.embedding_model, embedder)
            chat_model = chat_name.result()
            embedding_model = embed_name.result()
        return {
            "chat_model": chat_model,
            "embedding_model": embedding_model,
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
    def rename_collection(col_id: DbId, body: CollectionIn, conn: Conn) -> dict:
        try:
            return collections.rename(conn, col_id, body.name)
        except collections.CollectionError as exc:
            raise HTTPException(exc.status_code, exc.message) from None

    @app.delete("/api/collections/{col_id}", status_code=204)
    def delete_collection(col_id: DbId, conn: Conn) -> None:
        try:
            collections.delete(conn, col_id)
        except collections.CollectionError as exc:
            raise HTTPException(exc.status_code, exc.message) from None

    # --- documents ------------------------------------------------------------------------------

    @app.get("/api/documents")
    def list_documents(conn: Conn, collection_id: OptionalCollectionQuery = None) -> list[dict]:
        if collection_id is not None and not collections.exists(conn, collection_id):
            raise HTTPException(404, collections.NOT_FOUND_ERROR)
        return ingest.list_documents(conn, collection_id=collection_id)

    @app.post("/api/documents", status_code=202)
    def upload_document(
        file: UploadFile,
        conn: Conn,
        collection_id: OptionalCollectionForm = None,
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
    def update_document(doc_id: DbId, body: DocumentUpdateIn, conn: Conn) -> dict:
        try:
            doc = ingest.move_document(conn, doc_id, body.collection_id)
        except collections.CollectionError as exc:
            raise HTTPException(exc.status_code, exc.message) from None
        if doc is None:
            raise HTTPException(404, "Documento non trovato")
        return doc

    @app.post("/api/documents/{doc_id}/retry", status_code=202)
    def retry_document(doc_id: DbId, conn: Conn) -> dict:
        try:
            doc = ingest.retry_document(conn, settings.files_dir, doc_id)
        except ingest.RetryRejected as exc:
            raise HTTPException(exc.status_code, exc.message) from None
        worker.submit(doc["id"])
        return doc

    @app.delete("/api/documents/{doc_id}", status_code=204)
    def delete_document(doc_id: DbId, conn: Conn) -> None:
        if not ingest.delete_document(conn, settings.files_dir, doc_id):
            raise HTTPException(404, "Documento non trovato")

    @app.get("/api/documents/{doc_id}/preview")
    def document_preview(doc_id: DbId, conn: Conn) -> dict:
        """MO-22 / D10: return indexed extracted text grouped by page for lightweight preview."""
        preview = ingest.get_document_preview(conn, doc_id)
        if preview is None:
            raise HTTPException(404, "Documento non trovato")
        return preview

    @app.get("/api/documents/{doc_id}/file")
    def document_file(doc_id: DbId, conn: Conn) -> FileResponse:
        """NFR-2: files are looked up by document id only, never by a client-supplied path."""
        doc = ingest.get_document(conn, doc_id)
        path = ingest.file_path(settings.files_dir, doc_id, doc["mime"]) if doc else None
        if path is None or not path.is_file():
            raise HTTPException(404, "Documento non trovato")
        headers = {"X-Content-Type-Options": "nosniff"}
        if doc["mime"] == "application/pdf":
            media_type = "application/pdf"
        else:  # FR-14: .txt and .md open as plain text, declared in the file's own encoding
            media_type = f"text/plain; charset={ingest.text_encoding(path.read_bytes())}"
            headers["Content-Security-Policy"] = "default-src 'none'; sandbox"
        return FileResponse(
            path,
            media_type=media_type,
            filename=doc["name"],
            content_disposition_type="inline",
            headers=headers,
        )

    # --- conversations --------------------------------------------------------------------------

    @app.get("/api/conversations")
    def list_conversations(conn: Conn, collection_id: OptionalCollectionQuery = None) -> list[dict]:
        if collection_id is not None and not collections.exists(conn, collection_id):
            raise HTTPException(404, collections.NOT_FOUND_ERROR)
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
    def get_conversation(conv_id: DbId, conn: Conn) -> dict:
        conversation = conversations.get(conn, conv_id)
        if conversation is None:
            raise HTTPException(404, "Conversazione non trovata")
        return conversation

    @app.delete("/api/conversations/{conv_id}", status_code=204)
    def delete_conversation(conv_id: DbId, conn: Conn) -> None:
        if not conversations.delete(conn, conv_id):
            raise HTTPException(404, "Conversazione non trovata")

    @app.post("/api/conversations/{conv_id}/stop", status_code=204)
    def stop_generation(conv_id: DbId, conn: Conn) -> None:
        """C3 / FR-28: cancel any active generation stream on this conversation."""
        if not conversations.exists(conn, conv_id):
            raise HTTPException(404, "Conversazione non trovata")
        with active_streams_lock:
            token = active_streams.get(conv_id)
        if token is not None:
            token.cancel()

    @app.post("/api/conversations/{conv_id}/messages")
    def post_message(conv_id: DbId, body: QuestionIn, conn: Conn) -> StreamingResponse:
        """Answer over SSE: `token`* then one `final` (the stored assistant message), `error`,
        or `stopped`. Completed turns and non-empty interrupted replies are persisted."""
        if not conversations.exists(conn, conv_id):
            raise HTTPException(404, "Conversazione non trovata")
        cancel = CancelToken()
        with active_streams_lock:
            existing = active_streams.get(conv_id)
            if existing is not None and not existing.cancelled:
                raise HTTPException(409, "Una risposta è già in corso per questa conversazione.")
            active_streams[conv_id] = cancel
        return StreamingResponse(
            _answer_stream(conv_id, body.question, cancel), media_type="text/event-stream"
        )

    def _compute_highlights(
        db_path, result: answer.Answer, message_id: int, cancel: CancelToken
    ) -> dict[str, list[list[int]]] | None:
        if cancel.cancelled:
            return None
        conn = db.connect(db_path)
        try:
            spans = {
                n: [list(span) for span in found]
                for n, found in highlight.pick_spans(result, chat, cancel=cancel).items()
            }
            if cancel.cancelled:
                return None
            if spans and conversations.set_spans(conn, message_id, spans):
                return {str(n): found for n, found in spans.items()}
            return None
        except Exception:
            log.exception("Supporting sentences failed for message %s", message_id)
            return None
        finally:
            conn.close()

    async def _answer_stream(
        conv_id: int, question: str, cancel: CancelToken
    ) -> AsyncIterator[str]:
        if cancel.cancelled:
            with active_streams_lock:
                if active_streams.get(conv_id) is cancel:
                    active_streams.pop(conv_id, None)
            yield sse("stopped", None)
            return

        loop = asyncio.get_running_loop()
        items: asyncio.Queue[tuple[str, object]] = asyncio.Queue()
        producer_done = asyncio.Event()
        cancel_event = asyncio.Event()

        def _push(item: tuple[str, object]) -> None:
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(items.put_nowait, item)

        def _on_cancel() -> None:
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(cancel_event.set)
            _push(("stopped", None))

        cancel.add_closer(_on_cancel)

        def _produce() -> None:
            producer_conn = db.connect(settings.db_path)
            try:
                conv_collection = conversations.collection_id_of(producer_conn, conv_id)
                if conv_collection is None:
                    _push(("error", CONVERSATION_DELETED_ERROR))
                    return
                history, previous = conversations.context(producer_conn, conv_id)
                last_q = conversations.last_question(producer_conn, conv_id)
                last_r = conversations.last_reply(producer_conn, conv_id)
                classify_done = threading.Event()
                classify_result = ["altro"]
                cancel.add_closer(classify_done.set)

                def _run_classify() -> None:
                    try:
                        classify_result[0] = addressee.classify(
                            chat, question, last_q, last_r, cancel=cancel
                        )
                    finally:
                        classify_done.set()

                threading.Thread(
                    target=_run_classify, name=f"classify-{conv_id}", daemon=True
                ).start()

                hits, search_error = [], None
                try:
                    hits = search.search(
                        producer_conn,
                        embedder,
                        question,
                        previous=previous,
                        collection_id=conv_collection,
                        cancel=cancel,
                    )
                except httpx.HTTPError as exc:
                    if not cancel.cancelled:
                        search_error = exc
                classify_done.wait()
                category = classify_result[0]
                if cancel.cancelled:
                    return
                if category == "assistente":
                    _push(("final", answer.ASSISTANT_INFO_REPLY))
                elif category == "archivio":
                    _push(("final", library.reply(producer_conn, collection_id=conv_collection)))
                elif search_error is not None:
                    log.warning("Embedding request failed while searching: %r", search_error)
                    _push(("error", model_error_message(search_error, "embedding")))
                else:
                    for kind, payload in answer.answer_events(
                        question, hits, chat, history, cancel=cancel, today=current_date()
                    ):
                        if cancel.cancelled:
                            return
                        _push((kind, payload))
            except Exception:
                if not cancel.cancelled:
                    log.exception("Answer stream failed for conversation %s", conv_id)
                    _push(("error", UNEXPECTED_ERROR))
            finally:
                producer_conn.close()
                _push(("eof", None))
                with contextlib.suppress(RuntimeError):
                    loop.call_soon_threadsafe(producer_done.set)

        producer = threading.Thread(target=_produce, name=f"answer-stream-{conv_id}", daemon=True)
        producer.start()

        stream_conn = db.connect(settings.db_path)
        streamed_parts: list[str] = []
        saved_message: dict | None = None
        error_sent = False

        def _persist_interrupted_if_needed() -> dict | None:
            nonlocal saved_message
            if saved_message is not None or error_sent:
                return None
            partial = answer.finalize_interrupted("".join(streamed_parts))
            if partial is None:
                return None
            try:
                saved_message = conversations.save_turn(stream_conn, conv_id, question, partial)
                return saved_message
            except sqlite3.IntegrityError:
                if conversations.exists(stream_conn, conv_id):
                    raise
                return None

        try:
            while True:
                kind, payload = await items.get()
                if cancel.cancelled or kind == "stopped":
                    break
                if kind == "eof":
                    break
                if kind == "error":
                    error_sent = True
                    yield sse("error", payload)
                    return
                if kind == "token":
                    streamed_parts.append(str(payload))
                    yield sse("token", payload)
                elif kind == "final":
                    result = payload
                    try:
                        saved_message = conversations.save_turn(
                            stream_conn, conv_id, question, result
                        )
                    except sqlite3.IntegrityError:
                        if conversations.exists(stream_conn, conv_id):
                            raise
                        error_sent = True
                        yield sse("error", CONVERSATION_DELETED_ERROR)
                        return
                    yield sse("final", saved_message)
                    if result.citations and not cancel.cancelled:
                        hl_task = asyncio.create_task(
                            asyncio.to_thread(
                                _compute_highlights,
                                settings.db_path,
                                result,
                                saved_message["id"],
                                cancel,
                            )
                        )
                        cancel_task = asyncio.create_task(cancel_event.wait())
                        done, _ = await asyncio.wait(
                            {hl_task, cancel_task}, return_when=asyncio.FIRST_COMPLETED
                        )
                        cancel_task.cancel()
                        spans = hl_task.result() if hl_task in done else None
                        if spans and not cancel.cancelled:
                            yield sse(
                                "highlights", {"message_id": saved_message["id"], "spans": spans}
                            )
                    return

            if cancel.cancelled and saved_message is None and not error_sent:
                interrupted_msg = _persist_interrupted_if_needed()
                if interrupted_msg is not None:
                    yield sse("final", interrupted_msg)
                else:
                    yield sse("stopped", None)
        except BaseException:
            cancel.cancel()
            _persist_interrupted_if_needed()
            raise
        finally:
            cancel.cancel()
            with active_streams_lock:
                if active_streams.get(conv_id) is cancel:
                    active_streams.pop(conv_id, None)
            if not producer_done.is_set():
                with contextlib.suppress(TimeoutError, asyncio.CancelledError):
                    await asyncio.wait_for(producer_done.wait(), timeout=0.05)
            stream_conn.close()

    # Last, so /api routes win. Skipped in development, where Vite serves the SPA.
    if (settings.static_dir / "index.html").is_file():
        app.mount("/", StaticFiles(directory=settings.static_dir, html=True), name="spa")

    return app


app = create_app()
