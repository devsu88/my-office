import json
import sqlite3
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from io import BytesIO

import httpx
import pytest
from fastapi.testclient import TestClient
from pypdf import PdfReader

from app import db, ingest
from app.llm import LlamaEmbedder
from app.main import create_app
from tests.conftest import FakeEmbedder, make_pdf, upload_and_wait

LONG = " ".join(f"parola{i}" for i in range(400))  # ~4000 chars: several chunks


def upload(client, name: str, content: bytes):
    """Upload without waiting: ingestion runs on the worker thread."""
    return client.post("/api/documents", files={"file": (name, content)})


def documents(client) -> dict[str, dict]:
    return {d["name"]: d for d in client.get("/api/documents").json()}


@contextmanager
def connect(settings) -> Iterator[sqlite3.Connection]:
    conn = db.connect(settings.db_path)
    try:
        with conn:
            yield conn
    finally:
        conn.close()


def stored_files(settings) -> list[str]:
    files_dir = settings.data_dir / "files"
    return sorted(p.name for p in files_dir.iterdir()) if files_dir.exists() else []


# --- fixtures and building blocks -------------------------------------------------------------


def test_pdf_fixture_round_trips():
    reader = PdfReader(BytesIO(make_pdf(["PAGINA UNO testo", None])))
    assert "PAGINA UNO" in reader.pages[0].extract_text()
    assert reader.pages[1].extract_text().strip() == ""


def test_chunks_respect_size_overlap_and_cover_every_word():
    chunks = ingest.chunk_text(LONG, size=800, overlap=120)
    assert len(chunks) > 4
    assert all(len(c) <= 800 for c in chunks)
    for previous, current in zip(chunks, chunks[1:], strict=False):
        assert previous.split()[-1] in current.split()  # consecutive chunks overlap
    covered = {w for c in chunks for w in c.split()}
    assert covered == set(LONG.split())


def test_chunk_text_handles_short_and_empty_text():
    assert ingest.chunk_text("  ciao \n mondo  ") == ["ciao mondo"]
    assert ingest.chunk_text(" \n ") == []


def test_llama_embedder_posts_batch_and_orders_by_index():
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/v1/embeddings"
        texts = json.loads(request.content)["input"]
        data = [{"index": i, "embedding": [float(i)]} for i in range(len(texts))]
        return httpx.Response(200, json={"data": list(reversed(data))})

    client = httpx.Client(transport=httpx.MockTransport(handler), base_url="http://127.0.0.1:8082")
    assert LlamaEmbedder(client).embed(["a", "b", "c"]) == [[0.0], [1.0], [2.0]]


# --- AC-1: PDF, txt and md become ready, chunks mapped to the right pages ----------------------


def test_ac1_pdf_txt_md_are_indexed_with_correct_pages(client, settings):
    pdf = make_pdf([f"PAGINAUNO {LONG}", "PAGINADUE fattura numero 12", "PAGINATRE contratto"])
    assert upload_and_wait(client, "tre-pagine.pdf", pdf).status_code == 202
    assert (
        upload_and_wait(
            client, "note.txt", b"Verbale della riunione.\nPresenti: tutti."
        ).status_code
        == 202
    )
    assert (
        upload_and_wait(client, "appunti.md", b"# Titolo\n\nUn appunto in *markdown*.").status_code
        == 202
    )

    docs = documents(client)
    assert {name: d["status"] for name, d in docs.items()} == {
        "tre-pagine.pdf": "ready",
        "note.txt": "ready",
        "appunti.md": "ready",
    }
    assert docs["tre-pagine.pdf"]["pages"] == 3

    with connect(settings) as conn:
        rows = conn.execute(
            "SELECT d.name, c.page, c.text FROM chunks c JOIN documents d ON d.id = c.document_id"
        ).fetchall()
        n_chunks = len(rows)
        n_vec = conn.execute("SELECT count(*) FROM chunks_vec").fetchone()[0]
        n_fts = conn.execute(
            "SELECT count(*) FROM chunks_fts WHERE chunks_fts MATCH 'fattura'"
        ).fetchone()[0]

    pdf_pages = {}
    for name, page, text in rows:
        if name == "tre-pagine.pdf":
            pdf_pages.setdefault(page, []).append(text)
        else:
            assert page == 1
    assert sorted(pdf_pages) == [1, 2, 3]
    assert len(pdf_pages[1]) > 1  # the long page is split into several chunks
    markers = {1: "PAGINAUNO", 2: "PAGINADUE", 3: "PAGINATRE"}
    for page, texts in pdf_pages.items():
        others = [m for p, m in markers.items() if p != page]
        assert all(not any(m in t for m in others) for t in texts)  # no chunk spans two pages
    assert n_vec == n_chunks
    assert n_fts == 1


def test_blank_pdf_pages_are_skipped(client, settings):
    upload_and_wait(client, "con-bianca.pdf", make_pdf(["PRIMA pagina", None, "TERZA pagina"]))
    assert documents(client)["con-bianca.pdf"]["status"] == "ready"
    with connect(settings) as conn:
        pages = [r[0] for r in conn.execute("SELECT page FROM chunks ORDER BY page")]
    assert pages == [1, 3]


def test_upload_name_is_sanitized_and_file_stored_by_id(client, settings):
    response = upload_and_wait(client, "../../etc/segreto.txt", b"contenuto")
    assert response.status_code == 202
    doc = response.json()
    assert doc["name"] == "segreto.txt"
    assert stored_files(settings) == [f"{doc['id']}.txt"]


def test_long_upload_name_is_shortened_but_keeps_its_extension(client):
    name = "Contratto di fornitura " + "x" * 300 + ".PDF"
    response = upload_and_wait(client, name, make_pdf(["Testo del contratto"]))
    assert response.status_code == 202
    doc = response.json()
    assert len(doc["name"]) == 255
    assert doc["name"].startswith("Contratto di fornitura xxx") and doc["name"].endswith("x.PDF")
    assert documents(client)[doc["name"]]["status"] == "ready"


# --- AC-2: text-less PDF fails; oversize and unsupported files are rejected -------------------


def test_ac2_textless_pdf_fails_with_scan_message(client):
    upload_and_wait(client, "scansione.pdf", make_pdf([None, None]))
    doc = documents(client)["scansione.pdf"]
    assert doc["status"] == "failed"
    assert doc["error"] == "Nessun testo trovato (le scansioni non sono ancora supportate)"


def test_ac2_unsupported_type_is_rejected_and_nothing_stored(client, settings):
    response = upload_and_wait(client, "lettera.docx", b"PK\x03\x04")
    assert response.status_code == 415
    assert "non supportato" in response.json()["detail"]
    assert documents(client) == {}
    assert stored_files(settings) == []


def test_ac2_oversize_file_is_rejected_and_nothing_stored(client, settings, monkeypatch):
    monkeypatch.setattr(ingest, "MAX_UPLOAD_BYTES", 1000)
    response = upload_and_wait(client, "grande.txt", b"x" * 1001)
    assert response.status_code == 413
    assert "troppo grande" in response.json()["detail"]
    assert documents(client) == {}
    assert stored_files(settings) == []


# --- AC-3: duplicates ---------------------------------------------------------------------------


def test_ac3_duplicate_content_is_rejected(client, settings):
    assert upload_and_wait(client, "a.txt", b"stesso contenuto").status_code == 202
    response = upload_and_wait(client, "b.txt", b"stesso contenuto")
    assert response.status_code == 409
    assert "già presente" in response.json()["detail"]
    assert list(documents(client)) == ["a.txt"]
    assert len(stored_files(settings)) == 1


# --- AC-7: deleting a document removes file, chunks, FTS and vector rows ----------------------


def test_ac7_delete_removes_file_chunks_fts_and_vectors(client, settings):
    gone = upload_and_wait(client, "da-eliminare.txt", f"elefante {LONG}".encode()).json()
    kept = upload_and_wait(client, "da-tenere.txt", b"giraffa nel parco").json()
    with connect(settings) as conn:
        gone_ids = [
            r[0] for r in conn.execute("SELECT id FROM chunks WHERE document_id = ?", (gone["id"],))
        ]
    assert len(gone_ids) > 1

    assert client.delete(f"/api/documents/{gone['id']}").status_code == 204
    assert client.delete(f"/api/documents/{gone['id']}").status_code == 404

    assert list(documents(client)) == ["da-tenere.txt"]
    assert stored_files(settings) == [f"{kept['id']}.txt"]
    with connect(settings) as conn:
        assert (
            conn.execute(
                "SELECT count(*) FROM chunks WHERE document_id = ?", (gone["id"],)
            ).fetchone()[0]
            == 0
        )

        def fts(term: str) -> int:
            sql = "SELECT count(*) FROM chunks_fts WHERE chunks_fts MATCH ?"
            return conn.execute(sql, (term,)).fetchone()[0]

        assert fts("elefante") == 0
        assert fts("giraffa") == 1
        conn.execute("INSERT INTO chunks_fts(chunks_fts) VALUES('integrity-check')")
        vec_ids = {r[0] for r in conn.execute("SELECT rowid FROM chunks_vec")}
        assert vec_ids.isdisjoint(gone_ids)
        assert len(vec_ids) == 1


# --- failures during processing -----------------------------------------------------------------


class BrokenEmbedder:
    def embed(self, texts):
        raise httpx.ConnectError("connection refused")


class WrongDimEmbedder(FakeEmbedder):
    def __init__(self):
        super().__init__(dim=8)


@pytest.mark.parametrize(
    ("bad_embedder", "message"),
    [
        (BrokenEmbedder(), "Modello di embedding non raggiungibile."),
        (
            WrongDimEmbedder(),
            "Il modello di embedding restituisce vettori da 8 dimensioni invece di 1024",
        ),
    ],
)
def test_embedder_problems_mark_document_failed(settings, bad_embedder, message):
    with TestClient(create_app(settings, bad_embedder)) as client:
        upload_and_wait(client, "doc.txt", b"testo da indicizzare")
        doc = documents(client)["doc.txt"]
    assert doc["status"] == "failed"
    assert doc["error"] == message
    with connect(settings) as conn:
        assert conn.execute("SELECT count(*) FROM chunks").fetchone()[0] == 0


def test_documents_left_processing_are_marked_interrupted_at_startup(settings, embedder):
    settings.data_dir.mkdir(parents=True)
    with connect(settings) as conn:
        db.init_schema(conn)
        conn.execute(
            "INSERT INTO documents (name, sha256, mime, status) "
            "VALUES ('x.txt', 'abc', 'text/plain', 'processing')"
        )
    with TestClient(create_app(settings, embedder)) as client:
        doc = documents(client)["x.txt"]
    assert (doc["status"], doc["error"]) == ("failed", "interrotto")


# --- document ids are never reused (deleted docs must not alias new ones) ----------------------


def test_deleted_document_id_is_not_reused(client):
    first = upload_and_wait(client, "a.txt", b"primo documento").json()
    assert client.delete(f"/api/documents/{first['id']}").status_code == 204
    second = upload_and_wait(client, "b.txt", b"secondo documento").json()
    assert second["id"] != first["id"]


# --- FR-6: keyword search ignores diacritics ----------------------------------------------------


def test_fts_matches_without_diacritics(client, settings):
    upload_and_wait(client, "accenti.txt", "Perché la qualità è più alta?".encode())
    with connect(settings) as conn:
        sql = "SELECT count(*) FROM chunks_fts WHERE chunks_fts MATCH ?"
        assert conn.execute(sql, ("perche qualita piu",)).fetchone()[0] == 1


# --- ingestion never runs on the request path (review finding, 2026-11-19) ----------------------


class GatedEmbedder(FakeEmbedder):
    """Blocks every embed call until the test opens the gate (or a safety timeout passes)."""

    def __init__(self):
        super().__init__()
        self.gate = threading.Event()

    def embed(self, texts):
        self.gate.wait(timeout=3)
        return super().embed(texts)


def test_uploads_return_and_the_api_answers_while_ingestion_is_busy(settings):
    embedder = GatedEmbedder()
    with TestClient(create_app(settings, embedder)) as client:
        started = time.monotonic()
        for i in range(3):
            assert upload(client, f"doc{i}.txt", f"documento {i}".encode()).status_code == 202
        assert client.get("/api/health").status_code == 200
        statuses = {d["status"] for d in client.get("/api/documents").json()}
        assert time.monotonic() - started < 1.0  # nothing above waited for the embedder
        assert statuses == {"processing"}

        embedder.gate.set()
        client.app.state.ingest_worker.join()
        assert {d["status"] for d in client.get("/api/documents").json()} == {"ready"}


# --- .txt files not in UTF-8 (FR-3, FR-14) ------------------------------------------------------

# What Windows editors save for Italian text: Windows-1252, where €, ’ and — are 0x80, 0x92, 0x97.
WINDOWS_TEXT = "Il preventivo costa 1.200 € — l’IVA è inclusa."


def test_windows_1252_txt_is_indexed_with_its_characters(client, settings):
    doc = upload_and_wait(client, "preventivo.txt", WINDOWS_TEXT.encode("cp1252")).json()
    with connect(settings) as conn:
        [(text,)] = conn.execute("SELECT text FROM chunks WHERE document_id = ?", (doc["id"],))
    assert text == WINDOWS_TEXT


def test_windows_1252_txt_opens_with_its_own_charset(client):
    doc = upload_and_wait(client, "preventivo.txt", WINDOWS_TEXT.encode("cp1252")).json()
    response = client.get(f"/api/documents/{doc['id']}/file")
    assert response.headers["content-type"] == "text/plain; charset=windows-1252"
    assert response.text == WINDOWS_TEXT


def test_windows_1252_txt_with_an_undefined_byte_keeps_its_characters(client, settings):
    # 0x81 is undefined in Windows-1252; browsers show it as U+0081 and still read € as €.
    raw = WINDOWS_TEXT.encode("cp1252") + b" \x81"
    doc = upload_and_wait(client, "preventivo.txt", raw).json()
    with connect(settings) as conn:
        [(text,)] = conn.execute("SELECT text FROM chunks WHERE document_id = ?", (doc["id"],))
    assert text == WINDOWS_TEXT + " \x81"
    response = client.get(f"/api/documents/{doc['id']}/file")
    assert response.headers["content-type"] == "text/plain; charset=windows-1252"


def test_utf16_txt_with_bom_is_indexed_and_served_as_utf16(client, settings):
    # Notepad's "Unicode" save: UTF-16 with a byte order mark.
    doc = upload_and_wait(client, "note.txt", WINDOWS_TEXT.encode("utf-16")).json()
    with connect(settings) as conn:
        [(text,)] = conn.execute("SELECT text FROM chunks WHERE document_id = ?", (doc["id"],))
    assert text == WINDOWS_TEXT
    response = client.get(f"/api/documents/{doc['id']}/file")
    assert response.headers["content-type"] == "text/plain; charset=utf-16"
    assert response.text == WINDOWS_TEXT


def test_utf8_txt_with_one_stray_byte_stays_utf8(client, settings):
    # A UTF-8 file with one byte pasted from a Windows-1252 one: reading the whole file as
    # Windows-1252 would garble every accent ("è" → "Ã¨"). Only the stray byte is lost.
    raw = WINDOWS_TEXT.encode("utf-8") + b" caff\xe8"
    doc = upload_and_wait(client, "preventivo.txt", raw).json()
    with connect(settings) as conn:
        [(text,)] = conn.execute("SELECT text FROM chunks WHERE document_id = ?", (doc["id"],))
    assert text == WINDOWS_TEXT + " caff�"
    response = client.get(f"/api/documents/{doc['id']}/file")
    assert response.headers["content-type"] == "text/plain; charset=utf-8"
    assert response.text == WINDOWS_TEXT + " caff�"


def test_utf8_txt_ending_in_a_truncated_character_stays_utf8(client, settings):
    # A cut-off 4-byte emoji (3 bytes left) is one damaged character, not three: two accents
    # outweigh one, but would not outweigh three. (With a single accent it would be a tie, and
    # ties read as Windows-1252.)
    text = "Il caffè costa di più"
    doc = upload_and_wait(client, "nota.txt", text.encode() + "😀".encode()[:3]).json()
    response = client.get(f"/api/documents/{doc['id']}/file")
    assert response.headers["content-type"] == "text/plain; charset=utf-8"
    with connect(settings) as conn:
        [(indexed,)] = conn.execute("SELECT text FROM chunks WHERE document_id = ?", (doc["id"],))
    assert indexed == text + "\ufffd"


@pytest.mark.parametrize(
    "text",
    [
        "Il motto della campagna: «PIÙ» lavoro",
        "Titolo: «PERCHÉ»",
        # Ending in à è é ì ò (UTF-8 lead bytes), as Notepad saves it: no final newline.
        "Ecco PERCHÉ… lo farò",
        "È… così",
        "Vogliamo di PIÙ» e libertà",
    ],
)
def test_short_windows_1252_note_with_a_chance_utf8_pair_stays_windows_1252(client, settings, text):
    # Each note holds one byte pair that is valid UTF-8 by chance ("Ù»" D9 BB, "É…" C9 85,
    # "È…" C8 85) and one invalid run ("«" before a letter, or a final à è é ì ò): a tie, which
    # must read as Windows-1252, the editor default for Italian.
    doc = upload_and_wait(client, "motto.txt", text.encode("cp1252")).json()
    response = client.get(f"/api/documents/{doc['id']}/file")
    assert response.headers["content-type"] == "text/plain; charset=windows-1252"
    with connect(settings) as conn:
        [(indexed,)] = conn.execute("SELECT text FROM chunks WHERE document_id = ?", (doc["id"],))
    assert indexed == text


# --- MO-22: lightweight extracted-text document preview (D10) ---------------------------------


def test_mo22_preview_returns_stitched_pages_for_ready_pdf_txt_and_md(client):
    long_page = " ".join(f"parola{i:03d}" for i in range(180))  # > CHUNK_SIZE, tests overlap stitch
    pdf_doc = upload_and_wait(
        client, "contratto.pdf", make_pdf([long_page, "Seconda pagina del contratto."])
    ).json()
    txt_doc = upload_and_wait(client, "appunti.txt", b"Testo semplice degli appunti.").json()
    md_doc = upload_and_wait(client, "verbale.md", b"# Verbale\n\nDecisione approvata.").json()

    pdf_resp = client.get(f"/api/documents/{pdf_doc['id']}/preview")
    assert pdf_resp.status_code == 200
    pdf_body = pdf_resp.json()
    assert pdf_body["id"] == pdf_doc["id"]
    assert pdf_body["name"] == "contratto.pdf"
    assert pdf_body["mime"] == "application/pdf"
    assert pdf_body["status"] == "ready"
    assert pdf_body["stage"] == "done"
    assert pdf_body["pages"] == 2
    assert pdf_body["collection_name"] == "Generale"
    assert pdf_body["truncated"] is False
    assert [p["page"] for p in pdf_body["preview_pages"]] == [1, 2]
    assert pdf_body["preview_pages"][0]["text"] == long_page
    assert pdf_body["preview_pages"][1]["text"] == "Seconda pagina del contratto."

    txt_body = client.get(f"/api/documents/{txt_doc['id']}/preview").json()
    assert txt_body["preview_pages"] == [{"page": 1, "text": "Testo semplice degli appunti."}]
    md_body = client.get(f"/api/documents/{md_doc['id']}/preview").json()
    assert md_body["preview_pages"] == [{"page": 1, "text": "# Verbale Decisione approvata."}]


def test_mo22_preview_handles_failed_processing_truncated_and_404(settings, embedder):
    # Failed scanned PDF -> 200 with empty preview_pages and honest error.
    with TestClient(create_app(settings, embedder)) as client:
        scan = upload_and_wait(client, "scansione.pdf", make_pdf([None])).json()
        resp = client.get(f"/api/documents/{scan['id']}/preview")
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "failed"
        assert body["error"] == ingest.NO_TEXT_PDF_ERROR
        assert body["preview_pages"] == []
        assert body["truncated"] is False

        # Unknown id -> 404.
        assert client.get("/api/documents/9999/preview").status_code == 404

    # Processing document (gated embedder) -> 200 with empty preview_pages.
    gated = GatedEmbedder()
    with TestClient(create_app(settings, gated)) as client:
        proc = client.post(
            "/api/documents", files={"file": ("coda.txt", b"Testo in attesa.")}
        ).json()
        proc_resp = client.get(f"/api/documents/{proc['id']}/preview")
        assert proc_resp.status_code == 200
        assert proc_resp.json()["status"] == "processing"
        assert proc_resp.json()["preview_pages"] == []
        assert proc_resp.json()["truncated"] is False
        gated.gate.set()
        client.app.state.ingest_worker.join()

    # Large document exceeding MAX_PREVIEW_CHARS -> truncated=True and capped length.
    big_text = ("Articolo lungo con molte clausole ripetute. " * 1400).strip()
    assert len(big_text) > 55_000
    with TestClient(create_app(settings, embedder)) as client:
        big = upload_and_wait(client, "lungo.txt", big_text.encode()).json()
        big_resp = client.get(f"/api/documents/{big['id']}/preview")
        assert big_resp.status_code == 200
        big_body = big_resp.json()
        assert big_body["truncated"] is True
        total_chars = sum(len(p["text"]) for p in big_body["preview_pages"])
        assert 0 < total_chars <= ingest.MAX_PREVIEW_CHARS
