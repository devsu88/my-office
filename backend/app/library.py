"""Questions about the library itself (FR-24): the reply comes from the documents table.

Retrieval hands the model six chunks and no list of files, so "quanti documenti ci sono?" got
"not found". This reply needs no model call and has no citations."""

import re
import sqlite3

from app.answer import Answer

NO_DOCUMENTS = "Non hai ancora caricato documenti consultabili."
_OPENING = re.compile(r"Hai caricato \d+ document[oi]:\n")


def reply(conn: sqlite3.Connection) -> Answer:
    """The `ready` documents (the only ones that can be searched), by name, with their pages."""
    rows = conn.execute(
        "SELECT name, pages FROM documents WHERE status = 'ready' ORDER BY lower(name), id"
    ).fetchall()
    if not rows:
        return Answer(NO_DOCUMENTS, [])
    count = f"{len(rows)} documento" if len(rows) == 1 else f"{len(rows)} documenti"
    lines = [
        f"- {name} ({pages} pagina)" if pages == 1 else f"- {name} ({pages} pagine)"
        for name, pages in rows
    ]
    return Answer(f"Hai caricato {count}:\n" + "\n".join(lines), [])


def is_library_reply(text: str) -> bool:
    """The reply changes with the library, so it is recognised by its opening (FR-24)."""
    return text == NO_DOCUMENTS or _OPENING.match(text) is not None
