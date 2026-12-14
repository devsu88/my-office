"""Migration tests: additive, versioned, idempotent DB upgrades without data loss (B1, AC-17)."""

import json
import sqlite3

import pytest
import sqlite_vec

from app import collections, conversations, db

# Exact pre-Slice-B schema (main commit 5c8a681, user_version = 0).
PRE_SLICE_B_SCHEMA = f"""
CREATE TABLE documents (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    sha256     TEXT NOT NULL UNIQUE,
    mime       TEXT NOT NULL,
    status     TEXT NOT NULL CHECK (status IN ('processing', 'ready', 'failed')),
    error      TEXT,
    pages      INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE chunks (
    id          INTEGER PRIMARY KEY,
    document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    page        INTEGER NOT NULL,
    ord         INTEGER NOT NULL,
    text        TEXT NOT NULL
);
CREATE INDEX chunks_document ON chunks(document_id);

CREATE VIRTUAL TABLE chunks_fts USING fts5(
    text, content = chunks, content_rowid = id,
    tokenize = 'unicode61 remove_diacritics 2'
);

CREATE VIRTUAL TABLE chunks_vec USING vec0(embedding float[{db.EMBED_DIM}]);

CREATE TABLE conversations (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    title      TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE messages (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role            TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content         TEXT NOT NULL,
    citations_json  TEXT NOT NULL DEFAULT '[]',
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX messages_conversation ON messages(conversation_id, id);

CREATE TRIGGER chunks_ai AFTER INSERT ON chunks BEGIN
    INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER chunks_ad AFTER DELETE ON chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
    DELETE FROM chunks_vec WHERE rowid = old.id;
END;
"""


def _build_legacy_db(path):
    """Create a populated pre-Slice-B database with documents, chunks, indexes and conversations."""
    conn = db.connect(path)
    conn.executescript(PRE_SLICE_B_SCHEMA)
    assert conn.execute("PRAGMA user_version").fetchone()[0] == 0

    vec = sqlite_vec.serialize_float32([0.5] + [0.0] * (db.EMBED_DIM - 1))
    citations = [
        {
            "n": 1,
            "document_id": 1,
            "document_name": "contratto.pdf",
            "page": 2,
            "excerpt": "Pagamento a 60 giorni fine mese.",
            "spans": [[0, 32]],
        }
    ]
    with conn:
        conn.execute(
            "INSERT INTO documents (id, name, sha256, mime, status, pages) "
            "VALUES (1, 'contratto.pdf', 'sha-1', 'application/pdf', 'ready', 4)"
        )
        conn.execute(
            "INSERT INTO documents (id, name, sha256, mime, status, error) "
            "VALUES (2, 'scansione.pdf', 'sha-2', 'application/pdf', 'failed', 'Nessun testo')"
        )
        conn.execute(
            "INSERT INTO chunks (id, document_id, page, ord, text) "
            "VALUES (10, 1, 2, 0, 'Pagamento a 60 giorni fine mese.')"
        )
        conn.execute("INSERT INTO chunks_vec (rowid, embedding) VALUES (10, ?)", (vec,))
        conn.execute("INSERT INTO conversations (id, title) VALUES (5, 'Condizioni di pagamento?')")
        conn.execute(
            "INSERT INTO messages (conversation_id, role, content) "
            "VALUES (5, 'user', 'Condizioni di pagamento?')"
        )
        conn.execute(
            "INSERT INTO messages (conversation_id, role, content, citations_json) "
            "VALUES (5, 'assistant', 'Pagamento a 60 giorni [1].', ?)",
            (json.dumps(citations),),
        )
    conn.close()


def test_ac17_migrates_pre_slice_b_database_without_data_loss_and_is_idempotent(tmp_path):
    db_path = tmp_path / "legacy.db"
    _build_legacy_db(db_path)

    # First startup runs the migration.
    conn = db.connect(db_path)
    try:
        db.init_schema(conn)
        assert conn.execute("PRAGMA user_version").fetchone()[0] == db.SCHEMA_VERSION
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []

        # Default collection exists and owns every pre-existing document and conversation.
        cols = collections.list_all(conn)
        assert cols == [
            {
                "id": 1,
                "name": "Generale",
                "is_default": True,
                "documents_total": 2,
                "documents_ready": 1,
            }
        ]
        doc_cols = [
            (r["id"], r["name"], r["collection_id"], r["indexed_at"], r["stage"])
            for r in conn.execute(
                "SELECT id, name, collection_id, indexed_at, stage FROM documents ORDER BY id"
            )
        ]
        assert doc_cols == [
            (1, "contratto.pdf", 1, None, "done"),
            (2, "scansione.pdf", 1, None, "error"),
        ]

        conv = conn.execute("SELECT id, title, collection_id FROM conversations").fetchone()
        assert (conv["id"], conv["title"], conv["collection_id"]) == (
            5,
            "Condizioni di pagamento?",
            1,
        )

        # Chunks, FTS5, vectors and citations (including spans) remain intact.
        assert (
            conn.execute(
                "SELECT count(*) FROM chunks_fts WHERE chunks_fts MATCH 'pagamento'"
            ).fetchone()[0]
            == 1
        )
        assert conn.execute("SELECT count(*) FROM chunks_vec").fetchone()[0] == 1
        msg = conn.execute(
            "SELECT kind, citations_json FROM messages WHERE role = 'assistant'"
        ).fetchone()
        assert msg["kind"] is None  # historical rows are never rewritten (B4)
        saved_citations = json.loads(msg["citations_json"])
        assert saved_citations[0]["document_name"] == "contratto.pdf"
        assert saved_citations[0]["spans"] == [[0, 32]]

        # Running init_schema again on restart is completely idempotent.
        db.init_schema(conn)
        db.init_schema(conn)
        assert len(collections.list_all(conn)) == 1
        assert conn.execute("SELECT count(*) FROM documents").fetchone()[0] == 2
        assert conn.execute("SELECT count(*) FROM messages").fetchone()[0] == 2

        # Subsequent inserts omitting collection_id on a migrated DB still default to Generale.
        with conn:
            doc_id = conn.execute(
                "INSERT INTO documents (name, sha256, mime, status) "
                "VALUES ('nuovo.txt', 'sha-3', 'text/plain', 'processing')"
            ).lastrowid
            conv_id = conn.execute("INSERT INTO conversations DEFAULT VALUES").lastrowid
        assert (
            conn.execute("SELECT stage FROM documents WHERE id = ?", (doc_id,)).fetchone()[0]
            == "queued"
        )
        assert (
            conn.execute("SELECT collection_id FROM documents WHERE id = ?", (doc_id,)).fetchone()[
                0
            ]
            == 1
        )
        assert (
            conn.execute(
                "SELECT collection_id FROM conversations WHERE id = ?", (conv_id,)
            ).fetchone()[0]
            == 1
        )
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
    finally:
        conn.close()


def test_fresh_database_has_non_deletable_default_collection_and_case_insensitive_names(tmp_path):
    conn = db.connect(tmp_path / "fresh.db")
    try:
        db.init_schema(conn)
        assert conn.execute("PRAGMA user_version").fetchone()[0] == db.SCHEMA_VERSION
        assert collections.default_id(conn) == 1

        with pytest.raises(collections.CollectionError) as exc:
            collections.delete(conn, 1)
        assert exc.value.status_code == 409
        assert "predefinita" in exc.value.message.lower()

        created = collections.create(conn, "Contratti")
        assert created["name"] == "Contratti"
        assert created["is_default"] is False

        with pytest.raises(collections.CollectionError) as dup:
            collections.create(conn, "contratti")
        assert dup.value.status_code == 409

        # Direct DB constraint also enforces case-insensitive uniqueness.
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute("INSERT INTO collections (name, is_default) VALUES ('CONTRATTI', 0)")
    finally:
        conn.close()


def test_partial_migration_with_nullable_collection_id_nulls_is_backfilled_and_idempotent(tmp_path):
    db_path = tmp_path / "partial.db"
    conn = db.connect(db_path)
    try:
        conn.executescript(PRE_SLICE_B_SCHEMA)
        with conn:
            conn.execute(
                "INSERT INTO documents (id, name, sha256, mime, status) "
                "VALUES (1, 'contratto.pdf', 'sha-1', 'application/pdf', 'ready')"
            )
            conn.execute("INSERT INTO conversations (id, title) VALUES (5, 'Domanda parziale')")
            # Partial upgrade already added nullable collection_id columns without backfilling
            # or setting user_version.
            conn.execute("ALTER TABLE documents ADD COLUMN collection_id INTEGER")
            conn.execute("ALTER TABLE conversations ADD COLUMN collection_id INTEGER")
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 0

        db.init_schema(conn)
        db.init_schema(conn)

        assert conn.execute("PRAGMA user_version").fetchone()[0] == db.SCHEMA_VERSION
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
        assert (
            conn.execute("SELECT COUNT(*) FROM documents WHERE collection_id IS NULL").fetchone()[0]
            == 0
        )
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM conversations WHERE collection_id IS NULL"
            ).fetchone()[0]
            == 0
        )
        assert conversations.collection_id_of(conn, 5) == 1
        assert [c["id"] for c in conversations.list_all(conn, collection_id=1)] == [5]
    finally:
        conn.close()


def test_mo18_migrates_v5_chunks_vec_to_v6_partitioned_preserving_vectors(tmp_path):
    from app import search
    from tests.conftest import FakeEmbedder

    db_path = tmp_path / "v5_mig.db"
    _build_legacy_db(db_path)

    conn = db.connect(db_path)
    try:
        db.init_schema(conn)
        db.init_schema(conn)

        assert conn.execute("PRAGMA user_version").fetchone()[0] == 6
        vec_cols = {row["name"] for row in conn.execute("PRAGMA table_info(chunks_vec)")}
        assert {"collection_id", "is_ready"}.issubset(vec_cols)

        class ConstantEmbedder(FakeEmbedder):
            def embed(self, texts: list[str]) -> list[list[float]]:
                return [[0.5] + [0.0] * (db.EMBED_DIM - 1) for _ in texts]

        hits = search.vector_search(conn, ConstantEmbedder(), "pagamento", collection_id=1)
        assert hits == [10]
    finally:
        conn.close()
