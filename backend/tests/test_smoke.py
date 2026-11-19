import httpx

import app.main


def test_module_app_builds_from_default_env():
    assert app.main.app.title == "my-office"


def test_health_reports_backend_and_both_models(client):
    assert client.get("/api/health").json() == {"status": "ok", "chat": True, "embeddings": True}


def test_llama_server_health_check_needs_a_200():
    from app.llm import LlamaEmbedder

    def client(handler):
        return httpx.Client(transport=httpx.MockTransport(handler), base_url="http://127.0.0.1:1")

    def refused(request):
        raise httpx.ConnectError("refused")

    assert LlamaEmbedder(client(lambda r: httpx.Response(200, json={"status": "ok"}))).healthy()
    assert not LlamaEmbedder(client(lambda r: httpx.Response(503))).healthy()  # still loading
    assert not LlamaEmbedder(client(refused)).healthy()


def test_built_frontend_is_served_at_the_root_without_hiding_the_api(tmp_path):
    from fastapi.testclient import TestClient

    from app.config import Settings
    from app.main import create_app
    from tests.conftest import FakeEmbedder, ScriptedChat

    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text("<!doctype html><title>my-office</title>")
    (dist / "assets" / "app.js").write_text("console.log('ok')")
    settings = Settings(
        data_dir=tmp_path / "data", embed_url="http://127.0.0.1:8082", static_dir=dist
    )
    with TestClient(create_app(settings, FakeEmbedder(), ScriptedChat())) as client:
        assert "<title>my-office</title>" in client.get("/").text
        assert client.get("/assets/app.js").status_code == 200
        assert client.get("/api/health").json()["status"] == "ok"
        assert client.get("/api/nope").status_code == 404
