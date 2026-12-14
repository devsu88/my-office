import math

from fastapi.testclient import TestClient

from app import db, search
from app.db import EMBED_DIM
from app.main import create_app
from tests.conftest import FakeEmbedder, upload_and_wait


def unit(*components: tuple[int, float]) -> list[float]:
    vector = [0.0] * EMBED_DIM
    for index, value in components:
        vector[index] = value
    norm = math.sqrt(sum(x * x for x in vector))
    return [x / norm for x in vector]


class MappedEmbedder(FakeEmbedder):
    """Returns chosen vectors for chosen texts; everything else gets the hash-based fake vector."""

    def __init__(self, mapping: dict[str, list[float]]) -> None:
        super().__init__()
        self.mapping = mapping

    def embed(self, texts: list[str]) -> list[list[float]]:
        self.calls.append(list(texts))
        return [self.mapping.get(t) or self._vector(t) for t in texts]


IBAN = "IT60X0542811101000000123456"
KEYWORD_ONLY = f"Il codice IBAN del fornitore è {IBAN}."
VECTOR_ONLY = "Il saldo va versato entro sessanta giorni dalla consegna."
QUESTION = f"Su quale conto {IBAN} si paga?"
DISTRACTORS = [f"Nota di magazzino numero {i}: scaffale {i} riordinato." for i in range(25)]


def build_index(settings, embedder) -> None:
    with TestClient(create_app(settings, embedder)) as client:
        for i, text in enumerate([KEYWORD_ONLY, VECTOR_ONLY, *DISTRACTORS]):
            response = upload_and_wait(client, f"doc{i}.txt", text.encode())
            assert response.status_code == 202
        assert {d["status"] for d in client.get("/api/documents").json()} == {"ready"}


def test_ac4_hybrid_search_returns_keyword_only_and_vector_only_chunks(settings):
    # The question's vector equals VECTOR_ONLY's; the 25 distractors sit closer to it than
    # KEYWORD_ONLY, which is pushed out of the vector top 20. Only KEYWORD_ONLY contains the IBAN.
    embedder = MappedEmbedder(
        {
            search.query_text(QUESTION): unit((0, 1.0)),
            VECTOR_ONLY: unit((0, 1.0)),
            KEYWORD_ONLY: unit((0, -1.0)),
            **{text: unit((0, 1.0), (i + 1, 1.0)) for i, text in enumerate(DISTRACTORS)},
        }
    )
    build_index(settings, embedder)
    conn = db.connect(settings.db_path)
    try:

        def chunk_id(text: str) -> int:
            return conn.execute("SELECT id FROM chunks WHERE text = ?", (text,)).fetchone()[0]

        keyword_id, vector_id = chunk_id(KEYWORD_ONLY), chunk_id(VECTOR_ONLY)
        fts_ids = search.keyword_search(conn, QUESTION)
        vec_ids = search.vector_search(conn, embedder, QUESTION)
        assert keyword_id in fts_ids and keyword_id not in vec_ids
        assert vector_id in vec_ids and vector_id not in fts_ids
        assert len(vec_ids) == search.TOP_K_EACH

        hits = search.search(conn, embedder, QUESTION)
    finally:
        conn.close()

    assert len(hits) == search.CONTEXT_CHUNKS
    assert {h.chunk_id for h in hits[:2]} == {keyword_id, vector_id}
    keyword_hit = next(h for h in hits if h.chunk_id == keyword_id)
    assert (keyword_hit.document_name, keyword_hit.page, keyword_hit.text) == (
        "doc0.txt",
        1,
        KEYWORD_ONLY,
    )


def test_reciprocal_rank_fusion_rewards_agreement():
    fused = search.reciprocal_rank_fusion([[1, 2, 3], [3, 4]])
    assert [chunk_id for chunk_id, _ in fused] == [3, 1, 2, 4]
    assert fused[0][1] == 1 / (60 + 3) + 1 / (60 + 1)


def test_reciprocal_rank_fusion_weights_a_ranking():
    # Equal weights: 1 and 2 tie on score, the lower id first. A ranking at a quarter of the
    # weight can no longer lift its first chunk above the other's.
    assert [c for c, _ in search.reciprocal_rank_fusion([[1], [2]])] == [1, 2]
    fused = search.reciprocal_rank_fusion([[1], [2]], weights=[0.25, 1.0])
    assert [chunk_id for chunk_id, _ in fused] == [2, 1]
    assert fused[1][1] == 0.25 / (60 + 1)


def test_fts_query_quotes_terms_so_user_input_is_not_fts_syntax():
    assert search.fts_query('perché "NEAR(a b)" OR x* -y') == (
        '"perché" OR "NEAR" OR "a" OR "b" OR "OR" OR "x" OR "y"'
    )
    assert search.fts_query(" ?!* ") is None


def test_search_survives_fts_syntax_and_empty_index(settings, embedder):
    settings.data_dir.mkdir(parents=True)
    conn = db.connect(settings.db_path)
    try:
        db.init_schema(conn)
        assert search.search(conn, embedder, 'NEAR("x" y) AND *') == []
        assert search.search(conn, embedder, "   ") == []
    finally:
        conn.close()


def test_query_uses_qwen3_instruct_prefix_and_documents_do_not():
    text = search.query_text("Chi è il fornitore?")
    assert text.startswith("Instruct: ")
    assert text.endswith("\nQuery:Chi è il fornitore?")


# --- AC-18 / B3: strict collection isolation in FTS5, vector search and answers ----------------


def test_ac18_same_question_in_two_collections_cites_only_active_collection(settings):
    from tests.conftest import ScriptedChat
    from tests.test_conversations import ask

    target_text = "Condizioni del contratto Alpha: pagamento a 60 giorni fine mese."
    other_text = "Condizioni del contratto Beta: pagamento a 30 giorni vista fattura."
    q = "Quali sono le condizioni di pagamento del contratto?"

    # Place 25 distractors in collection B with vectors identical to the query so a buggy
    # post-KNN filter would evict collection A's chunk completely.
    other_distractors = [
        f"Contratto Beta allegato {i}: condizioni di pagamento speciali." for i in range(25)
    ]
    embedder = MappedEmbedder(
        {
            search.query_text(q): unit((0, 1.0)),
            target_text: unit((0, 0.5), (1, 0.5)),
            other_text: unit((0, 1.0)),
            **{t: unit((0, 1.0)) for t in other_distractors},
        }
    )

    chat = ScriptedChat("Pagamento secondo fonte [1].")
    with TestClient(create_app(settings, embedder, chat)) as client:
        col_a = client.post("/api/collections", json={"name": "Clienti A"}).json()["id"]
        col_b = client.post("/api/collections", json={"name": "Clienti B"}).json()["id"]
        col_empty = client.post("/api/collections", json={"name": "Vuota"}).json()["id"]

        client.post(
            "/api/documents",
            files={"file": ("alpha.txt", target_text.encode())},
            data={"collection_id": str(col_a)},
        )
        client.post(
            "/api/documents",
            files={"file": ("beta.txt", other_text.encode())},
            data={"collection_id": str(col_b)},
        )
        for i, text in enumerate(other_distractors):
            client.post(
                "/api/documents",
                files={"file": (f"beta_dist_{i}.txt", text.encode())},
                data={"collection_id": str(col_b)},
            )
        client.app.state.ingest_worker.join()

        # Also check that non-ready documents in col_a are never returned.
        conn = db.connect(settings.db_path)
        try:
            with conn:
                non_ready_doc = conn.execute(
                    "INSERT INTO documents (name, sha256, mime, status, collection_id) "
                    "VALUES ('bozza.txt', 'sha-bozza', 'text/plain', 'processing', ?)",
                    (col_a,),
                ).lastrowid
                conn.execute(
                    "INSERT INTO chunks (document_id, page, ord, text) VALUES (?, 1, 0, ?)",
                    (non_ready_doc, "Condizioni di pagamento bozza non pronta."),
                )
        finally:
            conn.close()

        conv_a = client.post("/api/conversations", json={"collection_id": col_a}).json()["id"]
        conv_b = client.post("/api/conversations", json={"collection_id": col_b}).json()["id"]
        conv_empty = client.post("/api/conversations", json={"collection_id": col_empty}).json()[
            "id"
        ]

        ev_a = ask(client, conv_a, q)
        ev_b = ask(client, conv_b, q)
        ev_empty = ask(client, conv_empty, q)

        cites_a = ev_a[-1][1]["citations"]
        cites_b = ev_b[-1][1]["citations"]
        assert len(cites_a) == 1
        assert cites_a[0]["document_name"] == "alpha.txt"
        assert len(cites_b) == 1
        assert cites_b[0]["document_name"].startswith("beta")
        assert ev_empty[-1][1]["citations"] == []
        assert ev_empty[-1][1]["content"] == "Non ho trovato la risposta nei tuoi documenti."


# --- MO-18: partitioned sqlite-vec top-k equivalence & lifecycle synchronization ----------------


def test_mo18_vector_search_matches_exact_l2_topk_across_collections(settings):
    import sqlite_vec

    q = "scadenza contratto fornitura"
    texts: dict[str, list[float]] = {search.query_text(q): unit((0, 1.0))}
    docs_per_col = 25
    doc_specs: list[tuple[int, str, str]] = []
    for col_idx in range(3):
        for doc_idx in range(docs_per_col):
            # Distinct angles in (dim0, dim1, dim2) -> strictly distinct L2 distances, no ties.
            angle = 0.03 * (col_idx * docs_per_col + doc_idx + 1)
            text = (
                f"Documento raccolta {col_idx} numero {doc_idx} clausola {col_idx * 100 + doc_idx}"
            )
            texts[text] = unit(
                (0, math.cos(angle)), (1, math.sin(angle)), (2, 0.05 * (col_idx + 1))
            )
            doc_specs.append((col_idx, f"c{col_idx}_d{doc_idx}.txt", text))

    embedder = MappedEmbedder(texts)
    with TestClient(create_app(settings, embedder)) as client:
        col_ids = [
            client.post("/api/collections", json={"name": "Col Zero"}).json()["id"],
            client.post("/api/collections", json={"name": "Col Uno"}).json()["id"],
            client.post("/api/collections", json={"name": "Col Due"}).json()["id"],
        ]
        for col_idx, filename, text in doc_specs:
            resp = client.post(
                "/api/documents",
                files={"file": (filename, text.encode())},
                data={"collection_id": str(col_ids[col_idx])},
            )
            assert resp.status_code == 202
        client.app.state.ingest_worker.join()

    conn = db.connect(settings.db_path)
    try:
        vec_cols = {row["name"] for row in conn.execute("PRAGMA table_info(chunks_vec)")}
        assert {"collection_id", "is_ready"}.issubset(vec_cols)

        qblob = sqlite_vec.serialize_float32(texts[search.query_text(q)])
        for cid in col_ids:
            expected_scoped = [
                row[0]
                for row in conn.execute(
                    "SELECT c.id FROM chunks c "
                    "JOIN documents d ON d.id = c.document_id "
                    "JOIN chunks_vec v ON v.rowid = c.id "
                    "WHERE d.status = 'ready' AND d.collection_id = ? "
                    "ORDER BY vec_distance_L2(v.embedding, ?) LIMIT ?",
                    (cid, qblob, search.TOP_K_EACH),
                )
            ]
            assert search.vector_search(conn, embedder, q, collection_id=cid) == expected_scoped

        expected_all = [
            row[0]
            for row in conn.execute(
                "SELECT c.id FROM chunks c "
                "JOIN documents d ON d.id = c.document_id "
                "JOIN chunks_vec v ON v.rowid = c.id "
                "WHERE d.status = 'ready' "
                "ORDER BY vec_distance_L2(v.embedding, ?) LIMIT ?",
                (qblob, search.TOP_K_EACH),
            )
        ]
        assert (
            search.vector_search(conn, embedder, q, collection_id=search.ALL_COLLECTIONS)
            == expected_all
        )
    finally:
        conn.close()


def test_mo18_vector_search_reflects_upload_move_delete_retry_and_collection_delete(settings):
    import threading

    import httpx

    class PausingEmbedder(MappedEmbedder):
        def __init__(self, mapping):
            super().__init__(mapping)
            self.fail = False
            self.pause = False
            self.entered = threading.Event()
            self.release = threading.Event()

        def embed(self, texts: list[str]) -> list[list[float]]:
            if self.pause and not any(t.startswith("Instruct:") for t in texts):
                self.entered.set()
                assert self.release.wait(timeout=5)
            if self.fail and not any(t.startswith("Instruct:") for t in texts):
                raise httpx.ConnectError("refused")
            return super().embed(texts)

    q = "clausola speciale"
    doc_text = "Documento con clausola speciale per verifica partizioni."
    retry_text = "Documento fallito poi recuperato con clausola speciale."
    moving_text = "Documento spostato durante l'embedding con clausola speciale."
    embedder = PausingEmbedder(
        {
            search.query_text(q): unit((0, 1.0)),
            doc_text: unit((0, 1.0)),
            retry_text: unit((0, 0.99), (1, 0.1)),
            moving_text: unit((0, 0.98), (2, 0.2)),
        }
    )

    with TestClient(create_app(settings, embedder)) as client:
        col_a = client.post("/api/collections", json={"name": "Part A"}).json()["id"]
        col_b = client.post("/api/collections", json={"name": "Part B"}).json()["id"]

        resp_doc = client.post(
            "/api/documents",
            files={"file": ("doc.txt", doc_text.encode())},
            data={"collection_id": str(col_a)},
        )
        assert resp_doc.status_code == 202
        client.app.state.ingest_worker.join()
        doc_id = resp_doc.json()["id"]

        conn = db.connect(settings.db_path)
        try:
            assert search.vector_search(conn, embedder, q, collection_id=col_a) != []
            assert search.vector_search(conn, embedder, q, collection_id=col_b) == []

            # Move document A -> B: vector partition updates immediately.
            assert (
                client.patch(f"/api/documents/{doc_id}", json={"collection_id": col_b}).status_code
                == 200
            )
            assert search.vector_search(conn, embedder, q, collection_id=col_a) == []
            assert len(search.vector_search(conn, embedder, q, collection_id=col_b)) == 1

            # Delete collection B -> document moves to Generale (id=1).
            assert client.delete(f"/api/collections/{col_b}").status_code == 204
            assert len(search.vector_search(conn, embedder, q, collection_id=1)) == 1

            # Failed document -> retry -> immediately searchable.
            embedder.fail = True
            resp_fail = client.post(
                "/api/documents",
                files={"file": ("retry.txt", retry_text.encode())},
                data={"collection_id": str(col_a)},
            )
            assert resp_fail.status_code == 202
            client.app.state.ingest_worker.join()
            failed_id = resp_fail.json()["id"]
            assert search.vector_search(conn, embedder, q, collection_id=col_a) == []
            embedder.fail = False
            assert client.post(f"/api/documents/{failed_id}/retry").status_code == 202
            client.app.state.ingest_worker.join()
            assert len(search.vector_search(conn, embedder, q, collection_id=col_a)) == 1

            # Delete document -> immediately removed from vector_search.
            assert client.delete(f"/api/documents/{failed_id}").status_code == 204
            assert search.vector_search(conn, embedder, q, collection_id=col_a) == []

            # Move a processing document mid-embedding from Generale (1) to Part A.
            embedder.pause = True
            resp = client.post(
                "/api/documents",
                files={"file": ("moving.txt", moving_text.encode())},
                data={"collection_id": "1"},
            )
            moving_id = resp.json()["id"]
            assert embedder.entered.wait(timeout=5)
            assert (
                client.patch(
                    f"/api/documents/{moving_id}", json={"collection_id": col_a}
                ).status_code
                == 200
            )
            embedder.pause = False
            embedder.release.set()
            client.app.state.ingest_worker.join()

            hits_a = search.vector_search(conn, embedder, q, collection_id=col_a)
            hits_default = search.vector_search(conn, embedder, q, collection_id=1)
            assert len(hits_a) == 1
            row = conn.execute(
                "SELECT document_id FROM chunks WHERE id = ?", (hits_a[0],)
            ).fetchone()
            assert row[0] == moving_id
            assert all(
                conn.execute("SELECT document_id FROM chunks WHERE id = ?", (cid,)).fetchone()[0]
                != moving_id
                for cid in hits_default
            )
        finally:
            conn.close()
