"""Document collections: single collection per document and conversation (FR-26, Slice B)."""

import sqlite3
import unicodedata

from app import db
from app.db import DEFAULT_COLLECTION_ID

MAX_COLLECTION_NAME = 80
DUPLICATE_NAME_ERROR = "Esiste già una raccolta con questo nome."
EMPTY_NAME_ERROR = "Inserisci un nome valido per la raccolta."
TOO_LONG_NAME_ERROR = (
    f"Il nome della raccolta può avere al massimo {MAX_COLLECTION_NAME} caratteri."
)
DEFAULT_DELETE_ERROR = "La raccolta predefinita non può essere eliminata."
NOT_FOUND_ERROR = "Raccolta non trovata."


class CollectionError(Exception):
    def __init__(self, status_code: int, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.message = message


def is_fk_error(exc: sqlite3.IntegrityError) -> bool:
    code = getattr(exc, "sqlite_errorcode", None)
    return code == sqlite3.SQLITE_CONSTRAINT_FOREIGNKEY or "foreign key" in str(exc).lower()


def _clean_name(raw: str) -> str:
    name = unicodedata.normalize("NFC", " ".join(raw.split()).strip())
    if not name:
        raise CollectionError(422, EMPTY_NAME_ERROR)
    if len(name) > MAX_COLLECTION_NAME:
        raise CollectionError(422, TOO_LONG_NAME_ERROR)
    return name


def _has_duplicate_name(
    conn: sqlite3.Connection, name: str, *, exclude_id: int | None = None
) -> bool:
    target = name.casefold()
    rows = conn.execute("SELECT id, name FROM collections").fetchall()
    return any(
        (exclude_id is None or int(row["id"]) != exclude_id)
        and unicodedata.normalize("NFC", row["name"]).casefold() == target
        for row in rows
    )


def default_id(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT id FROM collections WHERE is_default = 1").fetchone()
    return int(row["id"]) if row else DEFAULT_COLLECTION_ID


def exists(conn: sqlite3.Connection, collection_id: int) -> bool:
    row = conn.execute("SELECT 1 FROM collections WHERE id = ?", (collection_id,)).fetchone()
    return row is not None


def get(conn: sqlite3.Connection, collection_id: int) -> dict | None:
    row = conn.execute(
        """
        SELECT c.id, c.name, c.is_default,
               COUNT(d.id) AS documents_total,
               COALESCE(SUM(CASE WHEN d.status = 'ready' THEN 1 ELSE 0 END), 0) AS documents_ready
        FROM collections c
        LEFT JOIN documents d ON d.collection_id = c.id
        WHERE c.id = ?
        GROUP BY c.id
        """,
        (collection_id,),
    ).fetchone()
    if row is None:
        return None
    return _row_to_dict(row)


def list_all(conn: sqlite3.Connection) -> list[dict]:
    rows = conn.execute(
        """
        SELECT c.id, c.name, c.is_default,
               COUNT(d.id) AS documents_total,
               COALESCE(SUM(CASE WHEN d.status = 'ready' THEN 1 ELSE 0 END), 0) AS documents_ready
        FROM collections c
        LEFT JOIN documents d ON d.collection_id = c.id
        GROUP BY c.id
        ORDER BY c.is_default DESC, c.id ASC
        """
    ).fetchall()
    return [_row_to_dict(row) for row in rows]


def create(conn: sqlite3.Connection, raw_name: str) -> dict:
    name = _clean_name(raw_name)
    if _has_duplicate_name(conn, name):
        raise CollectionError(409, DUPLICATE_NAME_ERROR)
    try:
        with conn:
            col_id = conn.execute(
                "INSERT INTO collections (name, is_default) VALUES (?, 0)", (name,)
            ).lastrowid
            created = get(conn, int(col_id))
    except sqlite3.IntegrityError:
        raise CollectionError(409, DUPLICATE_NAME_ERROR) from None
    if created is None:
        raise CollectionError(404, NOT_FOUND_ERROR)
    return created


def rename(conn: sqlite3.Connection, collection_id: int, raw_name: str) -> dict:
    name = _clean_name(raw_name)
    if _has_duplicate_name(conn, name, exclude_id=collection_id):
        raise CollectionError(409, DUPLICATE_NAME_ERROR)
    try:
        with conn:
            updated = conn.execute(
                "UPDATE collections SET name = ? WHERE id = ?", (name, collection_id)
            ).rowcount
            if updated == 0:
                raise CollectionError(404, NOT_FOUND_ERROR)
            renamed = get(conn, collection_id)
    except sqlite3.IntegrityError:
        raise CollectionError(409, DUPLICATE_NAME_ERROR) from None
    if renamed is None:
        raise CollectionError(404, NOT_FOUND_ERROR)
    return renamed


def delete(conn: sqlite3.Connection, collection_id: int) -> None:
    """Delete a non-default collection, moving its documents and conversations to default."""
    row = conn.execute(
        "SELECT id, is_default FROM collections WHERE id = ?", (collection_id,)
    ).fetchone()
    if row is None:
        raise CollectionError(404, NOT_FOUND_ERROR)
    if row["is_default"]:
        raise CollectionError(409, DEFAULT_DELETE_ERROR)
    fallback = default_id(conn)
    with conn:
        db.repartition_collection_vectors(conn, collection_id, fallback)
        conn.execute(
            "UPDATE documents SET collection_id = ? WHERE collection_id = ?",
            (fallback, collection_id),
        )
        conn.execute(
            "UPDATE conversations SET collection_id = ? WHERE collection_id = ?",
            (fallback, collection_id),
        )
        conn.execute("DELETE FROM collections WHERE id = ?", (collection_id,))


def _row_to_dict(row: sqlite3.Row) -> dict:
    return {
        "id": int(row["id"]),
        "name": row["name"],
        "is_default": bool(row["is_default"]),
        "documents_total": int(row["documents_total"]),
        "documents_ready": int(row["documents_ready"]),
    }
