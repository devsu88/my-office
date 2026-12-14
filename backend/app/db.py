import sqlite3
from pathlib import Path

import sqlite_vec

EMBED_DIM = 1024
SCHEMA_VERSION = 6
DEFAULT_COLLECTION_ID = 1
DEFAULT_COLLECTION_NAME = "Generale"
DOCUMENT_STAGES = ("queued", "reading", "indexing", "done", "error")
_STAGE_CHECK = ", ".join(f"'{s}'" for s in DOCUMENT_STAGES)
MESSAGE_KINDS = (
    "answer",
    "no_answer",
    "off_topic",
    "library",
    "greeting",
    "info",
    "interrupted",
)
_KIND_CHECK = ", ".join(f"'{k}'" for k in MESSAGE_KINDS)

SCHEMA = f"""
CREATE TABLE IF NOT EXISTS collections (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL COLLATE NOCASE UNIQUE,
    is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS collections_one_default
    ON collections(is_default) WHERE is_default = 1;

CREATE TABLE IF NOT EXISTS documents (
    id            INTEGER PRIMARY KEY AUTOINCREMENT, -- never reused: ids end up in citations
    name          TEXT NOT NULL,
    sha256        TEXT NOT NULL UNIQUE,
    mime          TEXT NOT NULL,
    status        TEXT NOT NULL CHECK (status IN ('processing', 'ready', 'failed')),
    stage         TEXT NOT NULL DEFAULT 'queued' CHECK (stage IN ({_STAGE_CHECK})),
    error         TEXT,
    pages         INTEGER,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    indexed_at    TEXT,
    ingest_attempt INTEGER NOT NULL DEFAULT 0,
    collection_id INTEGER NOT NULL DEFAULT {DEFAULT_COLLECTION_ID} REFERENCES collections(id)
);

CREATE TABLE IF NOT EXISTS chunks (
    id          INTEGER PRIMARY KEY,
    document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    page        INTEGER NOT NULL,
    ord         INTEGER NOT NULL,
    text        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chunks_document ON chunks(document_id);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
    text, content = chunks, content_rowid = id,
    tokenize = 'unicode61 remove_diacritics 2'
);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_vec USING vec0(
    collection_id integer partition key,
    is_ready integer,
    embedding float[{EMBED_DIM}]
);

CREATE TABLE IF NOT EXISTS conversations (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    title         TEXT, -- the first question, set when it is answered
    created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    collection_id INTEGER NOT NULL DEFAULT {DEFAULT_COLLECTION_ID} REFERENCES collections(id)
);

CREATE TABLE IF NOT EXISTS messages (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role            TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    kind            TEXT CHECK (kind IS NULL OR kind IN ({_KIND_CHECK})),
    content         TEXT NOT NULL,
    citations_json  TEXT NOT NULL DEFAULT '[]',
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS messages_conversation ON messages(conversation_id, id);

-- The FTS and vector indexes follow the chunks table, including FK cascades from documents.
CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
    INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
    DELETE FROM chunks_vec WHERE rowid = old.id;
END;
"""


def _table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    rows = conn.execute(f"PRAGMA table_info({table})").fetchall()
    return {row["name"] for row in rows}


def _migrate_v1_collections(conn: sqlite3.Connection) -> None:
    """B1: ensure default collection and backfill collection_id on pre-Slice-B tables."""
    with conn:
        default_row = conn.execute("SELECT id FROM collections WHERE is_default = 1").fetchone()
        if default_row is None:
            conn.execute(
                "INSERT INTO collections (id, name, is_default) VALUES (?, ?, 1)",
                (DEFAULT_COLLECTION_ID, DEFAULT_COLLECTION_NAME),
            )
            default_id = DEFAULT_COLLECTION_ID
        else:
            default_id = int(default_row["id"])

        # SQLite forbids adding a REFERENCES column with a non-NULL default via ALTER TABLE,
        # so pre-Slice-B tables add a nullable FK column, backfill existing rows, and default
        # any subsequent NULL insert via trigger.
        if "collection_id" not in _table_columns(conn, "documents"):
            conn.execute(
                "ALTER TABLE documents ADD COLUMN collection_id INTEGER REFERENCES collections(id)"
            )
        conn.execute(
            "UPDATE documents SET collection_id = ? WHERE collection_id IS NULL", (default_id,)
        )
        conn.execute(
            """
            CREATE TRIGGER IF NOT EXISTS documents_default_collection
            AFTER INSERT ON documents WHEN new.collection_id IS NULL BEGIN
                UPDATE documents
                SET collection_id = (SELECT id FROM collections WHERE is_default = 1)
                WHERE id = new.id;
            END
            """
        )
        conn.execute("CREATE INDEX IF NOT EXISTS documents_collection ON documents(collection_id)")

        if "collection_id" not in _table_columns(conn, "conversations"):
            conn.execute(
                "ALTER TABLE conversations ADD COLUMN collection_id INTEGER "
                "REFERENCES collections(id)"
            )
        conn.execute(
            "UPDATE conversations SET collection_id = ? WHERE collection_id IS NULL",
            (default_id,),
        )
        conn.execute(
            """
            CREATE TRIGGER IF NOT EXISTS conversations_default_collection
            AFTER INSERT ON conversations WHEN new.collection_id IS NULL BEGIN
                UPDATE conversations
                SET collection_id = (SELECT id FROM collections WHERE is_default = 1)
                WHERE id = new.id;
            END
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS conversations_collection ON conversations(collection_id)"
        )
        conn.execute("PRAGMA user_version = 1")


def _migrate_v2_message_kind(conn: sqlite3.Connection) -> None:
    """B4: additive nullable kind column on messages; historical rows stay NULL."""
    with conn:
        if "kind" not in _table_columns(conn, "messages"):
            conn.execute(
                f"ALTER TABLE messages ADD COLUMN kind TEXT "
                f"CHECK (kind IS NULL OR kind IN ({_KIND_CHECK}))"
            )
        conn.execute("PRAGMA user_version = 2")


def _migrate_v3_indexed_at(conn: sqlite3.Connection) -> None:
    """B5: additive nullable indexed_at timestamp on documents."""
    with conn:
        if "indexed_at" not in _table_columns(conn, "documents"):
            conn.execute("ALTER TABLE documents ADD COLUMN indexed_at TEXT")
        conn.execute("PRAGMA user_version = 3")


def _migrate_v4_document_stage(conn: sqlite3.Connection) -> None:
    """C1: additive stage column on documents, backfilled from status."""
    with conn:
        if "stage" not in _table_columns(conn, "documents"):
            conn.execute(
                f"ALTER TABLE documents ADD COLUMN stage TEXT NOT NULL DEFAULT 'queued' "
                f"CHECK (stage IN ({_STAGE_CHECK}))"
            )
        conn.execute("UPDATE documents SET stage = 'done' WHERE status = 'ready'")
        conn.execute("UPDATE documents SET stage = 'error' WHERE status = 'failed'")
        conn.execute("PRAGMA user_version = 4")


def _migrate_v5_ingest_attempt(conn: sqlite3.Connection) -> None:
    """MO-12: monotonic attempt token so stale workers never overwrite newer document state."""
    with conn:
        if "ingest_attempt" not in _table_columns(conn, "documents"):
            conn.execute(
                "ALTER TABLE documents ADD COLUMN ingest_attempt INTEGER NOT NULL DEFAULT 0"
            )
        conn.execute("PRAGMA user_version = 5")


def _migrate_v6_partitioned_vec(conn: sqlite3.Connection) -> None:
    """MO-18: rebuild chunks_vec with collection_id partition key and is_ready metadata."""
    with conn:
        if "collection_id" not in _table_columns(conn, "chunks_vec"):
            conn.execute(
                "CREATE TEMP TABLE _vec_v6 ("
                "id INTEGER PRIMARY KEY, "
                "collection_id INTEGER NOT NULL, "
                "is_ready INTEGER NOT NULL, "
                "embedding BLOB NOT NULL)"
            )
            conn.execute(
                "INSERT INTO _vec_v6 (id, collection_id, is_ready, embedding) "
                "SELECT v.rowid, d.collection_id, "
                "CASE WHEN d.status = 'ready' THEN 1 ELSE 0 END, v.embedding "
                "FROM chunks_vec v "
                "JOIN chunks c ON c.id = v.rowid "
                "JOIN documents d ON d.id = c.document_id"
            )
            conn.execute("DROP TABLE chunks_vec")
            conn.execute(
                f"CREATE VIRTUAL TABLE chunks_vec USING vec0("
                f"collection_id integer partition key, "
                f"is_ready integer, "
                f"embedding float[{EMBED_DIM}])"
            )
            conn.execute(
                "INSERT INTO chunks_vec (rowid, collection_id, is_ready, embedding) "
                "SELECT id, collection_id, is_ready, embedding FROM _vec_v6"
            )
            conn.execute("DROP TABLE _vec_v6")
        conn.execute("PRAGMA user_version = 6")


def _repartition_rows(
    conn: sqlite3.Connection, rows: list[sqlite3.Row], new_collection_id: int
) -> None:
    """Move vec0 rows to a new partition key (sqlite-vec forbids UPDATE on partition keys)."""
    if not rows:
        return
    conn.executemany("DELETE FROM chunks_vec WHERE rowid = ?", [(int(r["id"]),) for r in rows])
    conn.executemany(
        "INSERT INTO chunks_vec (rowid, collection_id, is_ready, embedding) VALUES (?, ?, ?, ?)",
        [(int(r["id"]), new_collection_id, int(r["is_ready"]), r["embedding"]) for r in rows],
    )


def repartition_document_vectors(
    conn: sqlite3.Connection, doc_id: int, new_collection_id: int
) -> None:
    """Synchronize chunks_vec partition_id when a document moves between collections."""
    rows = conn.execute(
        "SELECT v.rowid AS id, v.embedding, "
        "CASE WHEN d.status = 'ready' THEN 1 ELSE 0 END AS is_ready "
        "FROM chunks c "
        "JOIN documents d ON d.id = c.document_id "
        "JOIN chunks_vec v ON v.rowid = c.id "
        "WHERE c.document_id = ?",
        (doc_id,),
    ).fetchall()
    _repartition_rows(conn, rows, new_collection_id)


def repartition_collection_vectors(
    conn: sqlite3.Connection, old_collection_id: int, new_collection_id: int
) -> None:
    """Synchronize chunks_vec partition_id when a collection is deleted and merged."""
    rows = conn.execute(
        "SELECT v.rowid AS id, v.embedding, "
        "CASE WHEN d.status = 'ready' THEN 1 ELSE 0 END AS is_ready "
        "FROM chunks_vec v "
        "JOIN chunks c ON c.id = v.rowid "
        "JOIN documents d ON d.id = c.document_id "
        "WHERE d.collection_id = ?",
        (old_collection_id,),
    ).fetchall()
    _repartition_rows(conn, rows, new_collection_id)


def connect(path: Path) -> sqlite3.Connection:
    # check_same_thread=False: FastAPI may open a request's connection and use it on different
    # threadpool threads; each connection is still used by one request or task at a time.
    conn = sqlite3.connect(path, timeout=10, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.enable_load_extension(True)
    sqlite_vec.load(conn)
    conn.enable_load_extension(False)
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def init_schema(conn: sqlite3.Connection) -> None:
    version = conn.execute("PRAGMA user_version").fetchone()[0]
    if version > SCHEMA_VERSION:
        raise RuntimeError(
            f"Database schema version {version} is newer than supported version {SCHEMA_VERSION}"
        )
    conn.execute("PRAGMA journal_mode = WAL")
    conn.executescript(SCHEMA)
    if version < 1:
        _migrate_v1_collections(conn)
    if version < 2:
        _migrate_v2_message_kind(conn)
    if version < 3:
        _migrate_v3_indexed_at(conn)
    if version < 4:
        _migrate_v4_document_stage(conn)
    if version < 5:
        _migrate_v5_ingest_attempt(conn)
    if version < 6:
        _migrate_v6_partitioned_vec(conn)
