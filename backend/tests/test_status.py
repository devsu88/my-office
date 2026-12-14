"""Tests for GET /api/status, documents.indexed_at and measured model metadata (B5, AC-19)."""

import httpx
from fastapi.testclient import TestClient

from app.config import APP_VERSION, Settings
from app.llm import LlamaChat
from app.main import create_app
from tests.conftest import FakeEmbedder, ScriptedChat, make_pdf, upload_and_wait


def test_ac19_status_reports_measured_counts_indexed_at_models_and_version(tmp_path):
    settings = Settings(
        data_dir=tmp_path / "data",
        embed_url="http://127.0.0.1:8082",
        chat_model="Qwen3.5-4B-Q4_K_M",
        embedding_model="Qwen3-Embedding-0.6B-Q8_0",
    )
    with TestClient(create_app(settings, FakeEmbedder(), ScriptedChat())) as client:
        initial = client.get("/api/status").json()
        assert initial == {
            "chat_model": "Qwen3.5-4B-Q4_K_M",
            "embedding_model": "Qwen3-Embedding-0.6B-Q8_0",
            "documents": {"ready": 0, "processing": 0, "failed": 0},
            "last_indexed_at": None,
            "version": APP_VERSION,
        }

        # Uploading a ready document and a failed scanned PDF updates counts and indexed_at.
        upload_and_wait(client, "contratto.txt", b"Condizioni di pagamento 60 giorni.")
        upload_and_wait(client, "scansione.pdf", make_pdf([None]))

        after = client.get("/api/status").json()
        assert after["documents"] == {"ready": 1, "processing": 0, "failed": 1}
        assert isinstance(after["last_indexed_at"], str) and "T" in after["last_indexed_at"]

        docs = {d["name"]: d for d in client.get("/api/documents").json()}
        assert docs["contratto.txt"]["indexed_at"] == after["last_indexed_at"]
        assert docs["scansione.pdf"]["indexed_at"] is None


def test_status_reads_live_model_name_when_not_in_config_and_returns_none_when_down(tmp_path):
    settings = Settings(data_dir=tmp_path / "data", embed_url="http://127.0.0.1:8082")
    embedder = FakeEmbedder(model="Qwen3-Embedding-0.6B-Q8_0.gguf")
    chat = ScriptedChat(model="Qwen3.5-4B-Q4_K_M.gguf")
    with TestClient(create_app(settings, embedder, chat)) as client:
        body = client.get("/api/status").json()
        assert body["chat_model"] == "Qwen3.5-4B-Q4_K_M.gguf"
        assert body["embedding_model"] == "Qwen3-Embedding-0.6B-Q8_0.gguf"

    # When servers expose no model name, status returns None instead of inventing one.
    with TestClient(create_app(settings, FakeEmbedder(), ScriptedChat())) as client:
        body = client.get("/api/status").json()
        assert body["chat_model"] is None
        assert body["embedding_model"] is None


def test_llama_server_model_name_strips_filesystem_path_and_handles_errors():
    def ok_handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/v1/models"
        return httpx.Response(200, json={"data": [{"id": "/srv/models/Qwen3.5-4B-Q4_K_M.gguf"}]})

    def down_handler(_request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused")

    ok_client = httpx.Client(transport=httpx.MockTransport(ok_handler), base_url="http://127.0.0.1")
    down_client = httpx.Client(
        transport=httpx.MockTransport(down_handler), base_url="http://127.0.0.1"
    )
    assert LlamaChat(ok_client).model_name() == "Qwen3.5-4B-Q4_K_M.gguf"
    assert LlamaChat(down_client).model_name() is None


def test_settings_from_env_reads_optional_model_names(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    monkeypatch.setenv("CHAT_MODEL", "Qwen3.5-4B-Q4_K_M")
    monkeypatch.setenv("EMBED_MODEL", "   ")
    s = Settings.from_env()
    assert s.chat_model == "Qwen3.5-4B-Q4_K_M"
    assert s.embedding_model is None
