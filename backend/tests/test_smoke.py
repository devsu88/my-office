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
