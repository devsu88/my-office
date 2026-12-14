"""Conversations: persisted question/answer turns with citations (FR-15…18)."""

import json
import sqlite3
from dataclasses import asdict

from app import collections
from app.answer import ASSISTANT_INFO, GREETING, OFF_TOPIC, Answer, strip_markers
from app.library import is_library_reply

TITLE_MAX = 60
HISTORY_TURNS = 3
CHIT_CHAT_KINDS = frozenset({"greeting", "off_topic", "info", "library"})
EXCLUDED_CONTEXT_KINDS = CHIT_CHAT_KINDS | frozenset({"interrupted"})
CHIT_CHAT_REPLIES = (GREETING, OFF_TOPIC, ASSISTANT_INFO)
CONTEXT_SCAN = 60  # messages read back before chit-chat turns are dropped from the context
NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
CONVERSATION_COLUMNS = "id, title, created_at, updated_at, collection_id"


def create(conn: sqlite3.Connection, collection_id: int | None = None) -> dict:
    target = collections.default_id(conn) if collection_id is None else collection_id
    if not collections.exists(conn, target):
        raise collections.CollectionError(404, collections.NOT_FOUND_ERROR)
    try:
        with conn:
            conv_id = conn.execute(
                "INSERT INTO conversations (collection_id) VALUES (?)", (target,)
            ).lastrowid
            row = _get_row(conn, conv_id)
    except sqlite3.IntegrityError as exc:
        if collections.is_fk_error(exc):
            raise collections.CollectionError(404, collections.NOT_FOUND_ERROR) from None
        raise
    if row is None:
        raise collections.CollectionError(404, collections.NOT_FOUND_ERROR)
    return row


def list_all(conn: sqlite3.Connection, collection_id: int | None = None) -> list[dict]:
    if collection_id is None:
        rows = conn.execute(
            f"SELECT {CONVERSATION_COLUMNS} FROM conversations ORDER BY updated_at DESC, id DESC"
        )
    else:
        rows = conn.execute(
            f"SELECT {CONVERSATION_COLUMNS} FROM conversations "
            "WHERE collection_id = ? ORDER BY updated_at DESC, id DESC",
            (collection_id,),
        )
    return [dict(row) for row in rows]


def collection_id_of(conn: sqlite3.Connection, conv_id: int) -> int | None:
    row = conn.execute(
        "SELECT collection_id FROM conversations WHERE id = ?", (conv_id,)
    ).fetchone()
    return int(row["collection_id"]) if row and row["collection_id"] is not None else None


def exists(conn: sqlite3.Connection, conv_id: int) -> bool:
    return _get_row(conn, conv_id) is not None


def get(conn: sqlite3.Connection, conv_id: int) -> dict | None:
    """The conversation with its messages. Citations of deleted documents keep their text and
    page, flagged with `document_exists: false` (FR-8)."""
    conversation = _get_row(conn, conv_id)
    if conversation is None:
        return None
    rows = conn.execute(
        "SELECT id, role, kind, content, citations_json, created_at FROM messages "
        "WHERE conversation_id = ? ORDER BY id",
        (conv_id,),
    ).fetchall()
    messages = [{**dict(row), "citations": json.loads(row["citations_json"])} for row in rows]
    cited = {c["document_id"] for m in messages for c in m["citations"]}
    existing = _existing_documents(conn, cited)
    for message in messages:
        del message["citations_json"]
        for citation in message["citations"]:
            citation["document_exists"] = citation["document_id"] in existing
            citation.setdefault("spans", [])  # messages saved before FR-22
    return {**conversation, "messages": messages}


def delete(conn: sqlite3.Connection, conv_id: int) -> bool:
    with conn:
        return conn.execute("DELETE FROM conversations WHERE id = ?", (conv_id,)).rowcount > 0


def _is_excluded_from_context(row) -> bool:
    if row["role"] != "assistant":
        return False
    kind = row["kind"]
    if kind is not None:
        return kind in EXCLUDED_CONTEXT_KINDS
    # Pre-Slice-B messages have kind = NULL: fall back to text matching only for that legacy data.
    return row["content"] in CHIT_CHAT_REPLIES or is_library_reply(row["content"])


def _without_chit_chat(rows: list) -> list:
    """Drop turns answered with greeting, off-topic, assistant or library replies (FR-23, FR-24):
    shown back to the model as plain prose they teach it to copy them, and their question would
    pollute the retrieval query of the next one. Turns answered with "not found" stay."""
    kept: list = []
    for row in rows:
        if _is_excluded_from_context(row):
            if kept and kept[-1]["role"] == "user":
                kept.pop()
            continue
        kept.append(row)
    return kept


def last_question(conn: sqlite3.Connection, conv_id: int) -> str | None:
    """The latest user message of the conversation, whatever its answer was. `context` leaves the
    turns answered with a fixed reply out of the retrieval query; the classification of FR-23
    wants the real previous question ("E tu?" after "chi sei?")."""
    row = conn.execute(
        "SELECT content FROM messages WHERE conversation_id = ? AND role = 'user' "
        "ORDER BY id DESC LIMIT 1",
        (conv_id,),
    ).fetchone()
    return row["content"] if row else None


def last_reply(conn: sqlite3.Connection, conv_id: int) -> str | None:
    """The latest assistant message, without its [n] markers: what a short reaction ("sicuro?")
    reacts to. The classification of FR-23 reads it next to `last_question`."""
    row = conn.execute(
        "SELECT content FROM messages WHERE conversation_id = ? AND role = 'assistant' "
        "ORDER BY id DESC LIMIT 1",
        (conv_id,),
    ).fetchone()
    return strip_markers(row["content"]) if row else None


def context(conn: sqlite3.Connection, conv_id: int) -> tuple[list[dict], str | None]:
    """The last HISTORY_TURNS turns as chat messages, and the previous user question (FR-17).

    Past answers lose their [n] markers: those numbers referred to sources the model no longer
    sees."""
    rows = conn.execute(
        "SELECT role, kind, content FROM messages "
        "WHERE conversation_id = ? ORDER BY id DESC LIMIT ?",
        (conv_id, CONTEXT_SCAN),
    ).fetchall()
    history = [
        {
            "role": row["role"],
            "content": strip_markers(row["content"])
            if row["role"] == "assistant"
            else row["content"],
        }
        for row in _without_chit_chat(list(reversed(rows)))
    ][-HISTORY_TURNS * 2 :]
    previous = next((m["content"] for m in reversed(history) if m["role"] == "user"), None)
    return history, previous


def save_turn(conn: sqlite3.Connection, conv_id: int, question: str, answer: Answer) -> dict:
    """Persist one question/answer pair; the first question becomes the title. Returns the
    stored assistant message."""
    citations = [asdict(c) for c in answer.citations]
    with conn:
        conn.execute(
            "INSERT INTO messages (conversation_id, role, content) VALUES (?, 'user', ?)",
            (conv_id, question),
        )
        message_id = conn.execute(
            "INSERT INTO messages (conversation_id, role, kind, content, citations_json) "
            "VALUES (?, 'assistant', ?, ?, ?)",
            (conv_id, answer.kind, answer.text, json.dumps(citations, ensure_ascii=False)),
        ).lastrowid
        conn.execute(
            f"UPDATE conversations SET title = COALESCE(title, ?), updated_at = {NOW} WHERE id = ?",
            (question[:TITLE_MAX], conv_id),
        )
    existing = _existing_documents(conn, {c["document_id"] for c in citations})
    return {
        "id": message_id,
        "role": "assistant",
        "kind": answer.kind,
        "content": answer.text,
        "citations": [{**c, "document_exists": c["document_id"] in existing} for c in citations],
    }


def set_spans(conn: sqlite3.Connection, message_id: int, spans: dict[int, list[list[int]]]) -> bool:
    """Store the supporting-sentence spans on a saved message. False when it is gone."""
    row = conn.execute("SELECT citations_json FROM messages WHERE id = ?", (message_id,)).fetchone()
    if row is None:
        return False
    citations = json.loads(row[0])
    for citation in citations:
        if citation["n"] in spans:
            citation["spans"] = spans[citation["n"]]
    with conn:
        conn.execute(
            "UPDATE messages SET citations_json = ? WHERE id = ?",
            (json.dumps(citations, ensure_ascii=False), message_id),
        )
    return True


def _get_row(conn: sqlite3.Connection, conv_id: int) -> dict | None:
    row = conn.execute(
        f"SELECT {CONVERSATION_COLUMNS} FROM conversations WHERE id = ?", (conv_id,)
    ).fetchone()
    return dict(row) if row else None


def _existing_documents(conn: sqlite3.Connection, ids: set[int]) -> set[int]:
    if not ids:
        return set()
    placeholders = ",".join("?" * len(ids))
    rows = conn.execute(f"SELECT id FROM documents WHERE id IN ({placeholders})", list(ids))
    return {row[0] for row in rows}
