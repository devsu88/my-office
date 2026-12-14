"""Deterministic scaling & collection-isolation benchmark for vector_search and hybrid search.

Ticket: MO-18. Run from ``backend/``::

    uv run python ../scripts/benchmark_search.py

Measured on this workstation (sandboxed Python, 2026-12-14, 5 collections, 10 runs; 50k: 5 runs):
Before (linear O(N) JOIN scan):
- 500 chunks:   col_vec p50/p95 = 4.49/4.92 ms,     all_vec = 19.29/21.02 ms,
                col_hyb p50/p95 = 5.64/5.98 ms,     leaks = 0, rss = 49.4 MB
- 2000 chunks:  col_vec p50/p95 = 153.47/163.76 ms, all_vec = 774.02/823.88 ms,
                col_hyb p50/p95 = 159.40/192.15 ms, leaks = 0, rss = 109.6 MB
- 10000 chunks: col_vec p50/p95 = 766.85/784.60 ms, all_vec = 3848.33/3937.00 ms,
                col_hyb p50/p95 = 783.50/798.36 ms, leaks = 0, rss = 429.6 MB

After (MO-18 partitioned sqlite-vec `collection_id` + `is_ready`, `WITH knn AS MATERIALIZED`):
- 500 chunks:   col_vec p50/p95 = 1.87/3.42 ms,     all_vec = 8.25/9.94 ms,
                col_hyb p50/p95 = 3.01/3.34 ms,     leaks = 0, rss = 49.4 MB
- 2000 chunks:  col_vec p50/p95 = 2.19/2.69 ms,     all_vec = 9.67/10.61 ms,
                col_hyb p50/p95 = 5.58/6.10 ms,     leaks = 0, rss = 52.5 MB
- 10000 chunks: col_vec p50/p95 = 5.26/6.00 ms,     all_vec = 25.31/31.44 ms,
                col_hyb p50/p95 = 19.88/22.03 ms,   leaks = 0, rss = 52.7 MB
- 50000 chunks: col_vec p50/p95 = 25.28/31.87 ms,   all_vec = 126.29/170.16 ms,
                col_hyb p50/p95 = 99.44/119.84 ms,  leaks = 0, rss = 51.0 MB
"""

from __future__ import annotations

import argparse
import hashlib
import math
import resource
import sqlite3
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

import sqlite_vec

_REPO_ROOT = Path(__file__).resolve().parents[1]
_BACKEND_DIR = _REPO_ROOT / "backend"
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

from app.collections import create as create_collection  # noqa: E402
from app.db import DEFAULT_COLLECTION_ID, EMBED_DIM, connect, init_schema  # noqa: E402
from app.search import ALL_COLLECTIONS, search, vector_search  # noqa: E402


class DeterministicEmbedder:
    """Fast, zero-network embedder producing deterministic unit-length EMBED_DIM vectors."""

    def embed(self, texts: list[str], *, cancel=None) -> list[list[float]]:  # noqa: ARG002
        out: list[list[float]] = []
        for text in texts:
            digest = hashlib.sha256(text.encode("utf-8")).digest()
            vec = [0.0] * EMBED_DIM
            for i in range(8):
                bucket = int.from_bytes(digest[i * 2 : i * 2 + 2], "little") % EMBED_DIM
                vec[bucket] += 1.0
            norm = math.sqrt(sum(v * v for v in vec)) or 1.0
            out.append([v / norm for v in vec])
        return out


@dataclass(frozen=True)
class ScaleResult:
    total_chunks: int
    num_collections: int
    runs: int
    vector_scoped_p50_ms: float
    vector_scoped_p95_ms: float
    vector_all_p50_ms: float
    vector_all_p95_ms: float
    hybrid_scoped_p50_ms: float
    hybrid_scoped_p95_ms: float
    hybrid_all_p50_ms: float
    hybrid_all_p95_ms: float
    cross_collection_leaks: int
    peak_rss_mb: float


def _percentile(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, math.ceil((pct / 100.0) * len(ordered)) - 1))
    return ordered[idx]


def populate_chunks(
    conn: sqlite3.Connection,
    embedder: DeterministicEmbedder,
    total_chunks: int,
    num_collections: int = 5,
) -> list[int]:
    """Populate `total_chunks` across `num_collections` collections and return their IDs."""
    collection_ids = [DEFAULT_COLLECTION_ID]
    for i in range(1, num_collections):
        col = create_collection(conn, f"Raccolta Bench {i}")
        collection_ids.append(int(col["id"]))

    doc_ids: list[tuple[int, int]] = []
    for idx, cid in enumerate(collection_ids):
        cur = conn.execute(
            "INSERT INTO documents (name, sha256, mime, status, stage, pages, collection_id) "
            "VALUES (?, ?, 'application/pdf', 'ready', 'done', ?, ?)",
            (f"doc_{idx}.pdf", f"bench_sha_{idx}_{total_chunks}", 10, cid),
        )
        doc_ids.append((int(cur.lastrowid), cid))

    batch_size = 256
    with conn:
        for start in range(0, total_chunks, batch_size):
            end = min(start + batch_size, total_chunks)
            texts = [
                f"articolo {i} contratto fornitura fattura riunione progetto alpha beta"
                for i in range(start, end)
            ]
            vectors = embedder.embed(texts)
            for offset, (text, vec) in enumerate(zip(texts, vectors, strict=True)):
                i = start + offset
                doc_id, cid = doc_ids[i % len(doc_ids)]
                cur = conn.execute(
                    "INSERT INTO chunks (document_id, page, ord, text) VALUES (?, ?, ?, ?)",
                    (doc_id, (i % 10) + 1, i, text),
                )
                chunk_id = int(cur.lastrowid)
                conn.execute("INSERT INTO chunks_fts (rowid, text) VALUES (?, ?)", (chunk_id, text))
                conn.execute(
                    "INSERT INTO chunks_vec (rowid, collection_id, is_ready, embedding) "
                    "VALUES (?, ?, 1, ?)",
                    (chunk_id, cid, sqlite_vec.serialize_float32(vec)),
                )
    return collection_ids


def run_benchmark_for_scale(
    total_chunks: int,
    *,
    num_collections: int = 5,
    runs: int = 10,
) -> ScaleResult:
    embedder = DeterministicEmbedder()
    with tempfile.TemporaryDirectory() as tmpdir:
        db_path = Path(tmpdir) / f"bench_{total_chunks}.db"
        conn = connect(db_path)
        try:
            init_schema(conn)
            collection_ids = populate_chunks(conn, embedder, total_chunks, num_collections)
            target_cid = collection_ids[-1]

            vec_scoped_ms: list[float] = []
            vec_all_ms: list[float] = []
            hyb_scoped_ms: list[float] = []
            hyb_all_ms: list[float] = []
            leaks = 0

            for r in range(runs):
                query = f"contratto articolo {r * 7} fornitura"

                t0 = time.perf_counter()
                scoped_ids = vector_search(conn, embedder, query, collection_id=target_cid)
                vec_scoped_ms.append((time.perf_counter() - t0) * 1000.0)
                if scoped_ids:
                    placeholders = ",".join("?" for _ in scoped_ids)
                    rows = conn.execute(
                        f"SELECT DISTINCT d.collection_id FROM chunks c "
                        f"JOIN documents d ON d.id = c.document_id WHERE c.id IN ({placeholders})",
                        scoped_ids,
                    ).fetchall()
                    if any(int(row[0]) != target_cid for row in rows):
                        leaks += 1

                t0 = time.perf_counter()
                vector_search(conn, embedder, query, collection_id=ALL_COLLECTIONS)
                vec_all_ms.append((time.perf_counter() - t0) * 1000.0)

                t0 = time.perf_counter()
                hits = search(conn, embedder, query, collection_id=target_cid)
                hyb_scoped_ms.append((time.perf_counter() - t0) * 1000.0)
                if hits:
                    hit_ids = [h.chunk_id for h in hits]
                    placeholders = ",".join("?" for _ in hit_ids)
                    rows = conn.execute(
                        f"SELECT DISTINCT d.collection_id FROM chunks c "
                        f"JOIN documents d ON d.id = c.document_id WHERE c.id IN ({placeholders})",
                        hit_ids,
                    ).fetchall()
                    if any(int(row[0]) != target_cid for row in rows):
                        leaks += 1

                t0 = time.perf_counter()
                search(conn, embedder, query, collection_id=ALL_COLLECTIONS)
                hyb_all_ms.append((time.perf_counter() - t0) * 1000.0)

            peak_rss_mb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0
            return ScaleResult(
                total_chunks=total_chunks,
                num_collections=num_collections,
                runs=runs,
                vector_scoped_p50_ms=_percentile(vec_scoped_ms, 50),
                vector_scoped_p95_ms=_percentile(vec_scoped_ms, 95),
                vector_all_p50_ms=_percentile(vec_all_ms, 50),
                vector_all_p95_ms=_percentile(vec_all_ms, 95),
                hybrid_scoped_p50_ms=_percentile(hyb_scoped_ms, 50),
                hybrid_scoped_p95_ms=_percentile(hyb_scoped_ms, 95),
                hybrid_all_p50_ms=_percentile(hyb_all_ms, 50),
                hybrid_all_p95_ms=_percentile(hyb_all_ms, 95),
                cross_collection_leaks=leaks,
                peak_rss_mb=peak_rss_mb,
            )
        finally:
            conn.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Benchmark vector_search and hybrid search.")
    parser.add_argument(
        "--scales",
        type=int,
        nargs="+",
        default=[500, 2000, 10000],
        help="Chunk counts to benchmark (default: 500 2000 10000).",
    )
    parser.add_argument("--runs", type=int, default=10, help="Queries per scale (default: 10).")
    args = parser.parse_args()

    print("chunks | col_vec p50/p95 ms | all_vec p50/p95 ms | col_hyb p50/p95 ms | leaks | rss MB")
    for n in args.scales:
        res = run_benchmark_for_scale(n, runs=args.runs)
        print(
            f"{res.total_chunks:6d} | "
            f"{res.vector_scoped_p50_ms:6.2f}/{res.vector_scoped_p95_ms:6.2f}     | "
            f"{res.vector_all_p50_ms:6.2f}/{res.vector_all_p95_ms:6.2f}     | "
            f"{res.hybrid_scoped_p50_ms:6.2f}/{res.hybrid_scoped_p95_ms:6.2f}     | "
            f"{res.cross_collection_leaks:5d} | {res.peak_rss_mb:6.1f}"
        )


if __name__ == "__main__":
    main()
