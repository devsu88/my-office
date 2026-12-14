"""Local-only API boundary checks: reject external Origin/Host/Referer/Sec-Fetch-Site (MO-01)."""

import asyncio

import pytest
from fastapi.testclient import TestClient

from app.main import create_app


@pytest.mark.parametrize(
    ("method", "path", "kwargs"),
    [
        ("POST", "/api/conversations", {}),
        ("POST", "/api/collections", {"json": {"name": "Attaccante"}}),
        ("POST", "/api/documents", {"files": {"file": ("evil.txt", b"contenuto")}}),
        ("POST", "/api/conversations/1/stop", {}),
        ("DELETE", "/api/conversations/1", {}),
        ("GET", "/api/documents", {}),
        ("GET", "/api/conversations", {}),
        ("GET", "/api/health", {}),
        ("GET", "/api/status", {}),
    ],
)
@pytest.mark.parametrize(
    "headers",
    [
        {"Origin": "https://evil.example", "Host": "127.0.0.1:8000"},
        {"Origin": "http://evil.example:8000", "Host": "localhost:8000"},
        {"Origin": "null", "Host": "127.0.0.1:8000"},
        {"Origin": "https://127.0.0.1.evil.example", "Host": "127.0.0.1:8000"},
        {"Host": "evil.example"},
        {"Host": "127.0.0.1.evil.example:8000"},
        {"Host": "127.0.0.1@evil.example"},
        {"Origin": "https://evil.example", "Host": "evil.example"},
        {"Sec-Fetch-Site": "cross-site", "Host": "127.0.0.1:8000"},
        {"Referer": "https://evil.example/form.html", "Host": "127.0.0.1:8000"},
    ],
)
def test_rejects_external_origin_host_referer_or_cross_site_without_side_effects(
    settings, embedder, chat, method, path, kwargs, headers
):
    with TestClient(create_app(settings, embedder, chat)) as client:
        existing_conv = client.post("/api/conversations", headers={"Host": "127.0.0.1:8000"})
        assert existing_conv.status_code == 201
        convs_before = client.get("/api/conversations", headers={"Host": "127.0.0.1:8000"}).json()
        cols_before = client.get("/api/collections", headers={"Host": "127.0.0.1:8000"}).json()
        docs_before = client.get("/api/documents", headers={"Host": "127.0.0.1:8000"}).json()

        response = client.request(method, path, headers=headers, **kwargs)
        assert response.status_code == 403

        # Rejected requests must never mutate DB or files.
        assert (
            client.get("/api/conversations", headers={"Host": "127.0.0.1:8000"}).json()
            == convs_before
        )
        assert (
            client.get("/api/collections", headers={"Host": "127.0.0.1:8000"}).json() == cols_before
        )
        assert (
            client.get("/api/documents", headers={"Host": "127.0.0.1:8000"}).json() == docs_before
        )


@pytest.mark.parametrize(
    "headers",
    [
        {"Host": "127.0.0.1:8000"},
        {"Host": "localhost:8000"},
        {"Host": "[::1]:8000"},
        {"Host": "127.0.0.1:8000", "Origin": "http://127.0.0.1:8000"},
        {"Host": "localhost:8000", "Origin": "http://localhost:5173"},
        {"Host": "[::1]:8000", "Origin": "http://[::1]:8000"},
        {"Host": "127.0.0.1:8000", "Sec-Fetch-Site": "same-origin"},
    ],
)
def test_accepts_valid_loopback_hosts_and_origins(settings, embedder, chat, headers):
    with TestClient(create_app(settings, embedder, chat)) as client:
        assert client.get("/api/health", headers=headers).status_code == 200
        assert client.post("/api/conversations", headers=headers).status_code == 201


def test_rejects_testserver_host_from_non_testclient_peer(settings, embedder, chat):
    app = create_app(settings, embedder, chat)

    async def call_asgi() -> int:
        status_code = 0
        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "GET",
            "scheme": "http",
            "path": "/api/health",
            "raw_path": b"/api/health",
            "query_string": b"",
            "headers": [(b"host", b"testserver")],
            "client": ("127.0.0.1", 12345),
            "server": ("127.0.0.1", 8000),
        }

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            nonlocal status_code
            if message["type"] == "http.response.start":
                status_code = message["status"]

        await app(scope, receive, send)
        return status_code

    assert asyncio.run(call_asgi()) == 403
