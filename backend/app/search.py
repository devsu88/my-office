"""Hybrid retrieval: FTS5 keywords + sqlite-vec KNN, fused with Reciprocal Rank Fusion (FR-10)."""

import re
import sqlite3
from collections import defaultdict
from dataclasses import dataclass

import sqlite_vec

from app.llm import Embedder

TOP_K_EACH = 20
RRF_K = 60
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


def query_text(question: str) -> str:
    return f"Instruct: {QUERY_INSTRUCTION}\nQuery:{question}"


def fts_query(question: str) -> str | None:
    """Turn free text into OR-ed quoted terms, so user input can never be FTS5 syntax."""
    terms = re.findall(r"\w+", question)
    return " OR ".join(f'"{term}"' for term in terms) or None


def keyword_search(conn: sqlite3.Connection, question: str) -> list[int]:
    match = fts_query(question)
    if match is None:
        return []
    rows = conn.execute(
        "SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY rank LIMIT ?",
        (match, TOP_K_EACH),
    )
    return [row[0] for row in rows]


def vector_search(conn: sqlite3.Connection, embedder: Embedder, question: str) -> list[int]:
    [vector] = embedder.embed([query_text(question)])
    rows = conn.execute(
        "SELECT rowid FROM chunks_vec WHERE embedding MATCH ? AND k = ? ORDER BY distance",
        (sqlite_vec.serialize_float32(vector), TOP_K_EACH),
    )
    return [row[0] for row in rows]


def reciprocal_rank_fusion(rankings: list[list[int]], k: int = RRF_K) -> list[tuple[int, float]]:
    scores: dict[int, float] = defaultdict(float)
    for ranking in rankings:
        for rank, chunk_id in enumerate(ranking, start=1):
            scores[chunk_id] += 1 / (k + rank)
    return sorted(scores.items(), key=lambda item: (-item[1], item[0]))


def search(
    conn: sqlite3.Connection, embedder: Embedder, question: str, limit: int = CONTEXT_CHUNKS
) -> list[Hit]:
    if not question.strip():
        return []
    fused = reciprocal_rank_fusion(
        [keyword_search(conn, question), vector_search(conn, embedder, question)]
    )[:limit]
    if not fused:
        return []
    placeholders = ",".join("?" * len(fused))
    rows = conn.execute(
        "SELECT c.id, c.document_id, d.name, c.page, c.text "
        f"FROM chunks c JOIN documents d ON d.id = c.document_id WHERE c.id IN ({placeholders})",
        [chunk_id for chunk_id, _ in fused],
    )
    by_id = {row[0]: row for row in rows}
    return [
        Hit(chunk_id, row[1], row[2], row[3], row[4], score)
        for chunk_id, score in fused
        if (row := by_id.get(chunk_id)) is not None
    ]
