"""Questions about the library itself (FR-24): the reply comes from the documents table.

Retrieval hands the model six chunks and no list of files, so "quanti documenti ci sono?" got
"not found". This reply needs no model call and has no citations."""

import re
import sqlite3
import unicodedata

from app.answer import Answer

NO_DOCUMENTS = "Non hai ancora caricato documenti consultabili."
_OPENING = re.compile(r"Hai caricato \d+ document[oi]:\n")


class _AllCollections:
    pass


ALL_COLLECTIONS = _AllCollections()
CollectionScope = int | _AllCollections


def reply(conn: sqlite3.Connection, collection_id: CollectionScope = ALL_COLLECTIONS) -> Answer:
    """The `ready` documents (in the active collection when specified), by name, with pages."""
    if collection_id is ALL_COLLECTIONS:
        cursor = conn.execute(
            "SELECT name, pages FROM documents WHERE status = 'ready' ORDER BY id"
        )
    elif isinstance(collection_id, int) and not isinstance(collection_id, bool):
        cursor = conn.execute(
            "SELECT name, pages FROM documents WHERE status = 'ready' AND collection_id = ? "
            "ORDER BY id",
            (collection_id,),
        )
    else:
        raise ValueError("collection_id must be an integer or ALL_COLLECTIONS, never None")
    rows = sorted(
        cursor,
        key=lambda row: _sort_key(row[0]),  # SQLite's lower() folds ASCII only
    )
    if not rows:
        return Answer(NO_DOCUMENTS, [], "library")
    count = f"{len(rows)} documento" if len(rows) == 1 else f"{len(rows)} documenti"
    lines = [
        f"- {name} ({pages} pagina)" if pages == 1 else f"- {name} ({pages} pagine)"
        for name, pages in rows
    ]
    return Answer(f"Hai caricato {count}:\n" + "\n".join(lines), [], "library")


def _sort_key(name: str) -> str:
    decomposed = unicodedata.normalize("NFKD", name.casefold())
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch))


def is_library_reply(text: str) -> bool:
    """The reply changes with the library, so it is recognised by its opening (FR-24)."""
    return text == NO_DOCUMENTS or _OPENING.match(text) is not None
