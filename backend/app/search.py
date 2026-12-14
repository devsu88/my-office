"""Hybrid retrieval: FTS5 keywords + sqlite-vec KNN, fused with Reciprocal Rank Fusion (FR-10)."""

import inspect
import re
import sqlite3
from collections import defaultdict
from dataclasses import dataclass

import sqlite_vec

from app.llm import CancelToken, Embedder

TOP_K_EACH = 20
RRF_K = 60
# The keyword search on the new question alone counts a quarter of the others: at full weight its
# common words ("come", "si") pulled unrelated chunks in, at 0 the rare name ("pi") was lost
# (measured on a real handout and on the sample follow-ups, plan task F).
ALONE_WEIGHT = 0.25
CONTEXT_CHUNKS = 6

# Qwen3-Embedding is asymmetric: queries carry a task instruction, documents are embedded as is.
QUERY_INSTRUCTION = "Given a question, retrieve passages from the user's documents that answer it"


@dataclass(frozen=True)
class Hit:
    chunk_id: int
    document_id: int
    document_name: str
    page: int
    text: str
    score: float


# Explicit sentinel for global (unscoped) search; passing None is rejected to prevent accidental
# collection-isolation leaks when a conversation or collection lookup returns None (MO-02).
class _AllCollections:
    pass


ALL_COLLECTIONS = _AllCollections()
CollectionScope = int | _AllCollections


def _validate_scope(collection_id: object) -> CollectionScope:
    if collection_id is ALL_COLLECTIONS:
        return ALL_COLLECTIONS
    if isinstance(collection_id, int) and not isinstance(collection_id, bool):
        return collection_id
    raise ValueError("collection_id must be an integer or ALL_COLLECTIONS, never None")


def query_text(question: str) -> str:
    return f"Instruct: {QUERY_INSTRUCTION}\nQuery:{question}"


def fts_query(question: str) -> str | None:
    """Turn free text into OR-ed quoted terms, so user input can never be FTS5 syntax."""
    terms = re.findall(r"\w+", question)
    return " OR ".join(f'"{term}"' for term in terms) or None


def keyword_search(
    conn: sqlite3.Connection, question: str, collection_id: CollectionScope = ALL_COLLECTIONS
) -> list[int]:
    scope = _validate_scope(collection_id)
    match = fts_query(question)
    if match is None:
        return []
    if scope is ALL_COLLECTIONS:
        rows = conn.execute(
            "SELECT chunks_fts.rowid "
            "FROM chunks_fts "
            "JOIN chunks c ON c.id = chunks_fts.rowid "
            "JOIN documents d ON d.id = c.document_id "
            "WHERE chunks_fts MATCH ? AND d.status = 'ready' "
            "ORDER BY chunks_fts.rank LIMIT ?",
            (match, TOP_K_EACH),
        )
    else:
        rows = conn.execute(
            "SELECT chunks_fts.rowid "
            "FROM chunks_fts "
            "JOIN chunks c ON c.id = chunks_fts.rowid "
            "JOIN documents d ON d.id = c.document_id "
            "WHERE chunks_fts MATCH ? AND d.status = 'ready' AND d.collection_id = ? "
            "ORDER BY chunks_fts.rank LIMIT ?",
            (match, scope, TOP_K_EACH),
        )
    return [row[0] for row in rows]


def vector_search(
    conn: sqlite3.Connection,
    embedder: Embedder,
    question: str,
    collection_id: CollectionScope = ALL_COLLECTIONS,
    *,
    cancel: CancelToken | None = None,
) -> list[int]:
    scope = _validate_scope(collection_id)
    if cancel is not None and cancel.cancelled:
        return []
    params = inspect.signature(embedder.embed).parameters
    vectors = (
        embedder.embed([query_text(question)], cancel=cancel)
        if "cancel" in params
        else embedder.embed([query_text(question)])
    )
    if (cancel is not None and cancel.cancelled) or not vectors:
        return []
    [vector] = vectors
    query_blob = sqlite_vec.serialize_float32(vector)
    # Use sqlite-vec's native partition key (collection_id) + metadata filter (is_ready = 1)
    # inside a MATERIALIZED KNN CTE, then join back to chunks/documents as a defensive guard.
    if scope is ALL_COLLECTIONS:
        rows = conn.execute(
            "WITH knn AS MATERIALIZED ("
            "SELECT rowid, distance FROM chunks_vec "
            "WHERE embedding MATCH ? AND is_ready = 1 AND k = ?"
            ") "
            "SELECT knn.rowid "
            "FROM knn "
            "JOIN chunks c ON c.id = knn.rowid "
            "JOIN documents d ON d.id = c.document_id "
            "WHERE d.status = 'ready' "
            "ORDER BY knn.distance, knn.rowid",
            (query_blob, TOP_K_EACH),
        )
    else:
        rows = conn.execute(
            "WITH knn AS MATERIALIZED ("
            "SELECT rowid, distance FROM chunks_vec "
            "WHERE embedding MATCH ? AND collection_id = ? AND is_ready = 1 AND k = ?"
            ") "
            "SELECT knn.rowid "
            "FROM knn "
            "JOIN chunks c ON c.id = knn.rowid "
            "JOIN documents d ON d.id = c.document_id "
            "WHERE d.status = 'ready' AND d.collection_id = ? "
            "ORDER BY knn.distance, knn.rowid",
            (query_blob, scope, TOP_K_EACH, scope),
        )
    return [row[0] for row in rows]


def reciprocal_rank_fusion(
    rankings: list[list[int]], k: int = RRF_K, weights: list[float] | None = None
) -> list[tuple[int, float]]:
    scores: dict[int, float] = defaultdict(float)
    for ranking, weight in zip(rankings, weights or [1.0] * len(rankings), strict=True):
        for rank, chunk_id in enumerate(ranking, start=1):
            scores[chunk_id] += weight / (k + rank)
    return sorted(scores.items(), key=lambda item: (-item[1], item[0]))


def search(
    conn: sqlite3.Connection,
    embedder: Embedder,
    question: str,
    limit: int = CONTEXT_CHUNKS,
    previous: str | None = None,
    collection_id: CollectionScope = ALL_COLLECTIONS,
    *,
    cancel: CancelToken | None = None,
) -> list[Hit]:
    """Hybrid search scoped to `ready` documents (and `collection_id` when specified, FR-26).

    With the previous user question (FR-17) the vector search and the keyword search run on the two
    questions as one text, so "E in agosto?" follows the old subject; the keyword search also runs
    on the new question alone, so that "E quelli di Pi?" keeps its own rare word even when the old
    question has more of them ("OpenCode"), at a low weight."""
    scope = _validate_scope(collection_id)
    if not question.strip() or (cancel is not None and cancel.cancelled):
        return []
    joined = f"{previous} {question}" if previous else question
    rankings = [
        keyword_search(conn, joined, collection_id=scope),
        vector_search(conn, embedder, joined, collection_id=scope, cancel=cancel),
    ]
    if cancel is not None and cancel.cancelled:
        return []
    weights = [1.0, 1.0]
    if previous:
        rankings.append(keyword_search(conn, question, collection_id=scope))
        weights.append(ALONE_WEIGHT)
    fused = reciprocal_rank_fusion(rankings, weights=weights)[:limit]
    if not fused:
        return []
    placeholders = ",".join("?" * len(fused))
    params: list[object] = [chunk_id for chunk_id, _ in fused]
    scope_clause = ""
    if scope is not ALL_COLLECTIONS:
        scope_clause = " AND d.collection_id = ?"
        params.append(scope)
    rows = conn.execute(
        "SELECT c.id, c.document_id, d.name, c.page, c.text "
        f"FROM chunks c JOIN documents d ON d.id = c.document_id "
        f"WHERE c.id IN ({placeholders}) AND d.status = 'ready'{scope_clause}",
        params,
    )
    by_id = {row[0]: row for row in rows}
    return [
        Hit(chunk_id, row[1], row[2], row[3], row[4], score)
        for chunk_id, score in fused
        if (row := by_id.get(chunk_id)) is not None
    ]
