"""Tests for MO-25 technical hardening and declared behaviors."""

import time

from fastapi.testclient import TestClient

from app import ingest
from app.llm import LlamaChat, LlamaEmbedder, _LlamaServer
from app.main import create_app
from tests.conftest import FakeEmbedder, ScriptedChat, make_pdf, upload_and_wait
from tests.test_conversations import ask


def test_llama_clients_ignore_env_proxies_and_hostile_no_proxy(monkeypatch) -> None:
    monkeypatch.setenv("NO_PROXY", "[::1]")
    monkeypatch.setenv("HTTP_PROXY", "http://proxy.invalid:9999")
    monkeypatch.setenv("HTTPS_PROXY", "http://proxy.invalid:9999")

    embedder = LlamaEmbedder.from_url("http://127.0.0.1:8082")
    chat = LlamaChat.from_url("http://127.0.0.1:8081")
    try:
        assert embedder._client._trust_env is False
        assert chat._client._trust_env is False
        assert embedder._client._mounts == {}
        assert chat._client._mounts == {}
    finally:
        embedder._client.close()
        chat._client.close()


def test_document_file_serves_nosniff_and_csp_for_non_pdf(settings, embedder, chat) -> None:
    with TestClient(create_app(settings, embedder, chat)) as client:
        pdf_doc = upload_and_wait(client, "doc.pdf", make_pdf(["Testo PDF"])).json()
        txt_doc = upload_and_wait(client, "nota.txt", b"Testo semplice").json()

        pdf_resp = client.get(f"/api/documents/{pdf_doc['id']}/file")
        assert pdf_resp.status_code == 200
        assert pdf_resp.headers.get("x-content-type-options") == "nosniff"
        assert "sandbox" not in pdf_resp.headers.get("content-security-policy", "")

        txt_resp = client.get(f"/api/documents/{txt_doc['id']}/file")
        assert txt_resp.status_code == 200
        assert txt_resp.headers.get("x-content-type-options") == "nosniff"
        csp = txt_resp.headers.get("content-security-policy", "")
        assert "default-src 'none'" in csp
        assert "sandbox" in csp


def test_status_and_health_probe_concurrently_and_guard_malformed_models(settings) -> None:
    class _SlowEmbedder(FakeEmbedder):
        def healthy(self) -> bool:
            time.sleep(0.25)
            return True

        def model_name(self) -> str | None:
            time.sleep(0.25)
            return "embed.gguf"

    class _SlowChat(ScriptedChat):
        def healthy(self) -> bool:
            time.sleep(0.25)
            return True

        def model_name(self) -> str | None:
            time.sleep(0.25)
            return "chat.gguf"

    with TestClient(create_app(settings, _SlowEmbedder(), _SlowChat())) as client:
        t0 = time.perf_counter()
        health_resp = client.get("/api/health")
        health_elapsed = time.perf_counter() - t0
        assert health_resp.status_code == 200
        assert health_elapsed < 0.42

        t1 = time.perf_counter()
        status_resp = client.get("/api/status")
        status_elapsed = time.perf_counter() - t1
        assert status_resp.status_code == 200
        assert status_elapsed < 0.42

    class _BadModelsResp:
        status_code = 200

        def json(self) -> dict:
            return {"data": ["not-a-dict"]}

    class _BadModelsHttp:
        def get(self, _path: str, **_kwargs) -> _BadModelsResp:
            return _BadModelsResp()

    assert _LlamaServer(_BadModelsHttp()).model_name() is None  # type: ignore[arg-type]


def test_startup_recovers_orphaned_queued_doc_before_worker_submit(
    settings, embedder, chat
) -> None:
    from app import db

    settings.files_dir.mkdir(parents=True, exist_ok=True)
    conn = db.connect(settings.db_path)
    try:
        db.init_schema(conn)
        with conn:
            doc_id = int(
                conn.execute(
                    "INSERT INTO documents (name, sha256, mime, status, stage, collection_id) "
                    "VALUES ('orfano.txt', 'sha_orfano', 'text/plain', 'processing', 'queued', 1)"
                ).lastrowid
            )
        ingest.file_path(settings.files_dir, doc_id, "text/plain").write_text(
            "Contenuto recuperabile", encoding="utf-8"
        )
    finally:
        conn.close()

    with TestClient(create_app(settings, embedder, chat)) as client:
        docs = client.get("/api/documents").json()
        assert docs[0]["status"] == "failed"
        assert docs[0]["stage"] == "error"
        assert docs[0]["error"] == ingest.INTERRUPTED_ERROR

        retry = client.post(f"/api/documents/{doc_id}/retry")
        assert retry.status_code == 202
        client.app.state.ingest_worker.join()
        ready = client.get("/api/documents").json()[0]
        assert ready["status"] == "ready"


def test_deleted_collection_merges_conversation_to_default_and_isolates_others(
    settings, embedder
) -> None:
    chat = ScriptedChat("Risposta B [1].", "Risposta post-delete [1].")
    with TestClient(create_app(settings, embedder, chat)) as client:
        col_b = client.post("/api/collections", json={"name": "Raccolta B"}).json()["id"]
        col_c = client.post("/api/collections", json={"name": "Raccolta C"}).json()["id"]

        for name, content, cid in [
            ("doc_a.txt", b"Informazione generale alfa.", 1),
            ("doc_b.txt", b"Informazione B beta.", col_b),
            ("doc_c.txt", b"Segreto C gamma.", col_c),
        ]:
            resp = client.post(
                "/api/documents",
                files={"file": (name, content)},
                data={"collection_id": str(cid)},
            )
            assert resp.status_code == 202
        client.app.state.ingest_worker.join()

        conv_id = client.post("/api/conversations", json={"collection_id": col_b}).json()["id"]
        first = ask(client, conv_id, "Cosa dice B?")
        assert first[-1][0] == "final"
        assert first[-1][1]["citations"][0]["document_name"] == "doc_b.txt"

        del_resp = client.delete(f"/api/collections/{col_b}")
        assert del_resp.status_code == 204

        conv_after = client.get(f"/api/conversations/{conv_id}").json()
        assert conv_after["collection_id"] == 1
        assert len(conv_after["messages"]) == 2

        follow = ask(client, conv_id, "Cosa dice Segreto C gamma?")
        assert follow[-1][0] == "final"
        for cite in follow[-1][1]["citations"]:
            assert cite["document_name"] != "doc_c.txt"
