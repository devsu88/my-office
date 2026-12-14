"""Document ingestion: validate and store uploads, then parse → chunk → embed → index (FR-1…9)."""

import hashlib
import logging
import queue
import re
import sqlite3
import threading
from pathlib import Path
from typing import BinaryIO
from uuid import uuid4

import httpx
import sqlite_vec
from pypdf import PdfReader

from app import collections, db
from app.llm import Embedder, model_error_message

log = logging.getLogger(__name__)

SUPPORTED_TYPES = {".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown"}
EXTENSIONS = {mime: ext for ext, mime in SUPPORTED_TYPES.items()}
MAX_UPLOAD_BYTES = 50 * 1024 * 1024
MAX_NAME = 255
CHUNK_SIZE = 800
CHUNK_OVERLAP = 120  # 15%
EMBED_BATCH = 16
MAX_PREVIEW_CHARS = 50_000

NO_TEXT_PDF_ERROR = "Nessun testo trovato (le scansioni non sono ancora supportate)"
NO_TEXT_ERROR = "Nessun testo trovato"
INTERRUPTED_ERROR = "interrotto"
GENERIC_ERROR = "Errore durante l'elaborazione del file"

DOCUMENT_COLUMNS = (
    "id, name, mime, status, stage, error, pages, created_at, indexed_at, collection_id"
)


class UploadRejected(Exception):
    def __init__(self, status_code: int, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.message = message


class RetryRejected(Exception):
    def __init__(self, status_code: int, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.message = message


class IngestError(Exception):
    """A processing failure whose message is shown to the user as is."""


def display_name(raw: str | None) -> str:
    """The upload's base name without path parts or control characters; used only for display."""
    name = (raw or "").replace("\\", "/").rsplit("/", 1)[-1]
    name = "".join(ch for ch in name if ch.isprintable()).strip()
    if len(name) > MAX_NAME:  # shorten the stem: the extension decides the file type
        stem, dot, ext = name.rpartition(".")
        keep = dot + ext if stem and len(ext) <= 8 else ""
        name = name[: MAX_NAME - len(keep)].rstrip() + keep
    return name or "documento"


def file_path(files_dir: Path, doc_id: int, mime: str) -> Path:
    return files_dir / f"{doc_id}{EXTENSIONS[mime]}"


def get_document(conn: sqlite3.Connection, doc_id: int) -> dict | None:
    row = conn.execute(
        f"SELECT {DOCUMENT_COLUMNS} FROM documents WHERE id = ?", (doc_id,)
    ).fetchone()
    return dict(row) if row else None


def _stitch_page_chunks(texts: list[str]) -> str:
    """Reconstruct one page's extracted text from ordered chunks, removing CHUNK_OVERLAP."""
    if not texts:
        return ""
    acc = texts[0]
    for chunk in texts[1:]:
        limit = min(len(acc), len(chunk), CHUNK_OVERLAP + 64)
        overlap = 0
        for size in range(limit, 0, -1):
            if acc.endswith(chunk[:size]):
                overlap = size
                break
        if overlap:
            acc += chunk[overlap:]
        else:
            acc = f"{acc} {chunk}" if acc and chunk else (acc or chunk)
    return acc


def get_document_preview(
    conn: sqlite3.Connection, doc_id: int, *, max_chars: int = MAX_PREVIEW_CHARS
) -> dict | None:
    """Return document metadata and indexed extracted text grouped by page (MO-22, D10)."""
    row = conn.execute(
        "SELECT d.id, d.name, d.mime, d.status, d.stage, d.error, d.pages, "
        "d.collection_id, c.name AS collection_name "
        "FROM documents d "
        "JOIN collections c ON c.id = d.collection_id "
        "WHERE d.id = ?",
        (doc_id,),
    ).fetchone()
    if row is None:
        return None
    preview_pages: list[dict[str, object]] = []
    truncated = False
    if row["status"] == "ready":
        chunk_rows = conn.execute(
            "SELECT page, text FROM chunks WHERE document_id = ? ORDER BY page ASC, ord ASC",
            (doc_id,),
        ).fetchall()
        grouped: dict[int, list[str]] = {}
        for chunk_row in chunk_rows:
            grouped.setdefault(int(chunk_row["page"]), []).append(chunk_row["text"])
        remaining = max_chars
        for page_num, page_chunks in grouped.items():
            if remaining <= 0:
                truncated = True
                break
            page_text = _stitch_page_chunks(page_chunks)
            if len(page_text) > remaining:
                page_text = page_text[:remaining].rstrip()
                truncated = True
            if page_text:
                preview_pages.append({"page": page_num, "text": page_text})
                remaining -= len(page_text)
    return {
        "id": int(row["id"]),
        "name": row["name"],
        "mime": row["mime"],
        "status": row["status"],
        "stage": row["stage"],
        "error": row["error"],
        "pages": row["pages"],
        "collection_id": int(row["collection_id"]),
        "collection_name": row["collection_name"],
        "preview_pages": preview_pages,
        "truncated": truncated,
    }


def status_summary(conn: sqlite3.Connection) -> dict:
    """Measured document counts and latest completed indexing timestamp for GET /api/status."""
    row = conn.execute(
        """
        SELECT
            COALESCE(SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END), 0) AS ready,
            COALESCE(SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END), 0) AS processing,
            COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
            MAX(CASE WHEN status = 'ready' THEN indexed_at END) AS last_indexed_at
        FROM documents
        """
    ).fetchone()
    return {
        "documents": {
            "ready": int(row["ready"]),
            "processing": int(row["processing"]),
            "failed": int(row["failed"]),
        },
        "last_indexed_at": row["last_indexed_at"],
    }


def list_documents(conn: sqlite3.Connection, collection_id: int | None = None) -> list[dict]:
    if collection_id is None:
        rows = conn.execute(f"SELECT {DOCUMENT_COLUMNS} FROM documents ORDER BY id DESC")
    else:
        rows = conn.execute(
            f"SELECT {DOCUMENT_COLUMNS} FROM documents WHERE collection_id = ? ORDER BY id DESC",
            (collection_id,),
        )
    return [dict(row) for row in rows]


def move_document(conn: sqlite3.Connection, doc_id: int, collection_id: int) -> dict | None:
    if not collections.exists(conn, collection_id):
        raise collections.CollectionError(404, collections.NOT_FOUND_ERROR)
    try:
        with conn:
            updated = conn.execute(
                "UPDATE documents SET collection_id = ? WHERE id = ?",
                (collection_id, doc_id),
            ).rowcount
            if updated:
                db.repartition_document_vectors(conn, doc_id, collection_id)
            return get_document(conn, doc_id) if updated else None
    except sqlite3.IntegrityError as exc:
        if collections.is_fk_error(exc):
            raise collections.CollectionError(404, collections.NOT_FOUND_ERROR) from None
        raise


def store_upload(
    conn: sqlite3.Connection,
    files_dir: Path,
    filename: str | None,
    stream: BinaryIO,
    collection_id: int | None = None,
) -> dict:
    """Validate and store an upload as a `processing` document. Nothing is kept on rejection."""
    target_collection = collections.default_id(conn) if collection_id is None else collection_id
    if not collections.exists(conn, target_collection):
        raise UploadRejected(404, collections.NOT_FOUND_ERROR)

    name = display_name(filename)
    mime = SUPPORTED_TYPES.get(Path(name).suffix.lower())
    if mime is None:
        raise UploadRejected(415, "Tipo di file non supportato: puoi caricare PDF, .txt e .md.")

    files_dir.mkdir(parents=True, exist_ok=True)
    tmp = files_dir / f".upload-{uuid4().hex}.part"
    digest = hashlib.sha256()
    size = 0
    try:
        with tmp.open("wb") as out:
            while block := stream.read(1 << 20):
                size += len(block)
                if size > MAX_UPLOAD_BYTES:
                    limit_mb = MAX_UPLOAD_BYTES // (1024 * 1024)
                    raise UploadRejected(413, f"File troppo grande: il limite è {limit_mb} MB.")
                digest.update(block)
                out.write(block)
        try:
            with conn:
                cursor = conn.execute(
                    "INSERT INTO documents (name, sha256, mime, status, stage, collection_id) "
                    "VALUES (?, ?, ?, 'processing', 'queued', ?)",
                    (name, digest.hexdigest(), mime, target_collection),
                )
                doc_id = cursor.lastrowid
                tmp.rename(file_path(files_dir, doc_id, mime))
                doc = get_document(conn, doc_id)
        except sqlite3.IntegrityError as exc:
            if collections.is_fk_error(exc):
                raise UploadRejected(404, collections.NOT_FOUND_ERROR) from None
            raise UploadRejected(
                409,
                "Questo file è già presente tra i tuoi documenti. "
                "Se la sua elaborazione è fallita, usa «Riprova» oppure eliminalo e caricalo "
                "di nuovo.",
            ) from None
    finally:
        tmp.unlink(missing_ok=True)
    if doc is None:
        raise UploadRejected(404, collections.NOT_FOUND_ERROR)
    return doc


def retry_document(conn: sqlite3.Connection, files_dir: Path, doc_id: int) -> dict:
    """Re-queue a `failed` document atomically, clearing residual chunks without duplicating."""
    doc = get_document(conn, doc_id)
    if doc is None:
        raise RetryRejected(404, "Documento non trovato")
    if doc["status"] == "ready":
        raise RetryRejected(409, "Questo documento è già pronto.")
    if doc["status"] == "processing":
        raise RetryRejected(409, "Questo documento è già in elaborazione.")
    if not file_path(files_dir, doc_id, doc["mime"]).is_file():
        raise RetryRejected(409, "Il file originale non è più disponibile su questo computer.")
    with conn:
        updated = conn.execute(
            "UPDATE documents SET status = 'processing', stage = 'queued', "
            "ingest_attempt = ingest_attempt + 1, "
            "error = NULL, pages = NULL, indexed_at = NULL "
            "WHERE id = ? AND status = 'failed'",
            (doc_id,),
        ).rowcount
        if updated == 0:
            current = get_document(conn, doc_id)
            if current is None:
                raise RetryRejected(404, "Documento non trovato")
            if current["status"] == "ready":
                raise RetryRejected(409, "Questo documento è già pronto.")
            raise RetryRejected(409, "Questo documento è già in elaborazione.")
        conn.execute("DELETE FROM chunks WHERE document_id = ?", (doc_id,))
    return get_document(conn, doc_id)


def delete_document(conn: sqlite3.Connection, files_dir: Path, doc_id: int) -> bool:
    """Delete a document; chunks, FTS and vector rows follow via FK cascade and triggers."""
    doc = get_document(conn, doc_id)
    if doc is None:
        return False
    with conn:
        conn.execute("DELETE FROM documents WHERE id = ?", (doc_id,))
    file_path(files_dir, doc_id, doc["mime"]).unlink(missing_ok=True)
    return True


def recover(conn: sqlite3.Connection, files_dir: Path) -> None:
    """At startup: documents left `processing` by a previous run failed; drop partial uploads."""
    with conn:
        conn.execute(
            "UPDATE documents SET status = 'failed', stage = 'error', error = ?, "
            "ingest_attempt = ingest_attempt + 1 "
            "WHERE status = 'processing'",
            (INTERRUPTED_ERROR,),
        )
    for partial in files_dir.glob(".upload-*.part"):
        partial.unlink(missing_ok=True)


def extract_pages(path: Path, mime: str) -> tuple[list[tuple[int, str]], int]:
    """Return the (page number, text) pairs that have text, and the total page count."""
    if mime == "application/pdf":
        reader = PdfReader(path)
        pages = [(n, page.extract_text() or "") for n, page in enumerate(reader.pages, start=1)]
        return [(n, text) for n, text in pages if text.strip()], len(reader.pages)
    text = decode_text(path.read_bytes())
    return ([(1, text)] if text.strip() else []), 1


# Windows-1252 as browsers decode it (WHATWG): its five undefined bytes (0x81, 0x8D, 0x8F, 0x90,
# 0x9D) map to the same code points as in latin-1, instead of failing the whole file.
_CP1252_C1 = {
    byte: char for byte in range(0x80, 0xA0) if (char := bytes([byte]).decode("cp1252", "ignore"))
}


_INVALID_RUN = re.compile("[\udc80-\udcff]+")
_VALID_NON_ASCII = re.compile("[^\x00-\x7f\udc80-\udcff]")


def text_encoding(raw: bytes) -> str:
    """The encoding of a .txt/.md file, as a charset name browsers accept.

    UTF-16 when the file starts with its byte order mark (Notepad's "Unicode"); UTF-8 when the
    bytes are valid UTF-8, or when its valid non-ASCII characters outnumber its runs of invalid
    bytes (a UTF-8 file with a stray byte pasted in, or a character cut off); otherwise
    Windows-1252, which Windows editors write for Italian (€ ’ — live in 0x80–0x9F, where latin-1
    has control characters). In Windows-1252 text nearly every accented letter is an invalid UTF-8
    byte, and valid pairs only occur by chance ('Ù»'), so it fails that test. Very short files can
    tie; they read as Windows-1252, the likelier source of a file that isn't valid UTF-8."""
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return "utf-16"
    try:
        raw.decode("utf-8")  # the common case, and the fast one: the file endpoint calls this too
        return "utf-8"
    except UnicodeDecodeError:
        pass
    decoded = raw.decode("utf-8", errors="surrogateescape")  # invalid bytes → U+DC80…U+DCFF
    damaged = len(_INVALID_RUN.findall(decoded))  # a run of bad bytes is one damaged character
    valid = len(_VALID_NON_ASCII.findall(decoded))
    return "utf-8" if valid > damaged else "windows-1252"


def decode_text(raw: bytes) -> str:
    """Decode a .txt/.md file the way a browser shows it under `text_encoding(raw)`."""
    encoding = text_encoding(raw)
    if encoding == "utf-16":
        return raw.decode("utf-16", errors="replace")
    if encoding == "utf-8":
        # A stray byte becomes U+FFFD, as browsers show it.
        return raw.decode("utf-8-sig", errors="replace")
    return raw.decode("latin-1").translate(_CP1252_C1)


def chunk_text(text: str, size: int = CHUNK_SIZE, overlap: int = CHUNK_OVERLAP) -> list[str]:
    """Split one page's text into chunks of at most `size` chars, overlapping by about `overlap`,
    breaking on whitespace whenever possible."""
    text = " ".join(text.split())
    chunks: list[str] = []
    start = 0
    while start < len(text):
        end = min(start + size, len(text))
        if end < len(text):
            cut = text.rfind(" ", start, end + 1)
            if cut > start + overlap:  # guarantees progress: the next start is after this one
                end = cut
        chunks.append(text[start:end].strip())
        if end >= len(text):
            break
        next_start = end - overlap
        space = text.find(" ", next_start, end)
        start = space + 1 if space != -1 else next_start
    return chunks


def embed_all(embedder: Embedder, texts: list[str]) -> list[list[float]]:
    vectors: list[list[float]] = []
    for i in range(0, len(texts), EMBED_BATCH):
        batch = embedder.embed(texts[i : i + EMBED_BATCH])
        for vector in batch:
            if len(vector) != db.EMBED_DIM:
                raise IngestError(
                    f"Il modello di embedding restituisce vettori da {len(vector)} dimensioni "
                    f"invece di {db.EMBED_DIM}"
                )
        vectors.extend(batch)
    return vectors


class IngestWorker:
    """One dedicated thread that indexes uploaded documents in order (FR-7).

    Uploads only enqueue an id, so they return at once and never hold a request thread while
    the embedder works. One thread also means one GPU user and one SQLite writer at a time.
    Documents still queued at shutdown stay `processing` and are marked "interrotto" by
    `recover()` at the next start."""

    def __init__(self, db_path: Path, files_dir: Path, embedder: Embedder) -> None:
        self._db_path = db_path
        self._files_dir = files_dir
        self._embedder = embedder
        self._queue: queue.Queue[int | None] = queue.Queue()
        self._thread = threading.Thread(target=self._run, name="ingest-worker", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def submit(self, doc_id: int) -> None:
        self._queue.put(doc_id)

    def join(self) -> None:
        """Wait until every submitted document has been processed."""
        self._queue.join()

    def stop(self, timeout: float = 5.0) -> None:
        self._queue.put(None)
        self._thread.join(timeout)

    def _run(self) -> None:
        while (doc_id := self._queue.get()) is not None:
            try:
                process_document(self._db_path, self._files_dir, doc_id, self._embedder)
            except Exception:
                log.exception("Ingestion worker failed on document %s", doc_id)
            finally:
                self._queue.task_done()
        self._queue.task_done()


def process_document(db_path: Path, files_dir: Path, doc_id: int, embedder: Embedder) -> None:
    """Index one `processing` document and mark it `ready` or `failed`."""
    conn = db.connect(db_path)
    try:
        _process(conn, files_dir, doc_id, embedder)
    finally:
        conn.close()


def _set_stage(conn: sqlite3.Connection, doc_id: int, stage: str, attempt: int) -> bool:
    with conn:
        updated = conn.execute(
            "UPDATE documents SET stage = ? WHERE id = ? AND status = 'processing' "
            "AND ingest_attempt = ?",
            (stage, doc_id, attempt),
        ).rowcount
    return updated > 0


def _process(conn: sqlite3.Connection, files_dir: Path, doc_id: int, embedder: Embedder) -> None:
    with conn:
        claimed = conn.execute(
            "UPDATE documents SET stage = 'reading', ingest_attempt = ingest_attempt + 1 "
            "WHERE id = ? AND status = 'processing' "
            "RETURNING ingest_attempt, mime",
            (doc_id,),
        ).fetchone()
    if claimed is None:
        return  # deleted meanwhile, or already handled
    attempt = int(claimed["ingest_attempt"])
    mime = claimed["mime"]
    try:
        pages, page_count = extract_pages(file_path(files_dir, doc_id, mime), mime)
        chunks = [(page, chunk) for page, text in pages for chunk in chunk_text(text)]
        if not chunks:
            is_pdf = mime == "application/pdf"
            raise IngestError(NO_TEXT_PDF_ERROR if is_pdf else NO_TEXT_ERROR)
        if not _set_stage(conn, doc_id, "indexing", attempt):
            return
        vectors = embed_all(embedder, [chunk for _, chunk in chunks])
        with conn:
            still_current = conn.execute(
                "SELECT collection_id FROM documents WHERE id = ? AND status = 'processing' "
                "AND ingest_attempt = ?",
                (doc_id, attempt),
            ).fetchone()
            if still_current is None:
                return  # deleted, recovered, or superseded while embedding
            doc_collection_id = int(still_current["collection_id"])
            conn.execute("DELETE FROM chunks WHERE document_id = ?", (doc_id,))
            for ord_, ((page, chunk), vector) in enumerate(zip(chunks, vectors, strict=True)):
                cursor = conn.execute(
                    "INSERT INTO chunks (document_id, page, ord, text) VALUES (?, ?, ?, ?)",
                    (doc_id, page, ord_, chunk),
                )
                conn.execute(
                    "INSERT INTO chunks_vec (rowid, collection_id, is_ready, embedding) "
                    "VALUES (?, ?, 1, ?)",
                    (cursor.lastrowid, doc_collection_id, sqlite_vec.serialize_float32(vector)),
                )
            conn.execute(
                "UPDATE documents SET status = 'ready', stage = 'done', error = NULL, pages = ?, "
                "indexed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') "
                "WHERE id = ? AND status = 'processing' AND ingest_attempt = ?",
                (page_count, doc_id, attempt),
            )
        return
    except IngestError as exc:
        error = str(exc)
    except httpx.HTTPError as exc:
        log.warning("Embedding request failed while indexing document %s: %r", doc_id, exc)
        error = model_error_message(exc, "embedding")
    except Exception:
        log.exception("Failed to index document %s", doc_id)
        error = GENERIC_ERROR
    with conn:
        conn.execute(
            "UPDATE documents SET status = 'failed', stage = 'error', error = ? "
            "WHERE id = ? AND status = 'processing' AND ingest_attempt = ?",
            (error, doc_id, attempt),
        )
