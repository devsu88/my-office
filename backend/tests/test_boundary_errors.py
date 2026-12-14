"""Boundary, Unicode, path-stripping, config, and migration tests for MO-24."""

import threading
import time

import pytest
from fastapi.testclient import TestClient

from app import config, db
from app.llm import _LlamaServer
from app.main import create_app


@pytest.mark.parametrize("bad_id", [-1, 0, 9223372036854775808])
def test_out_of_range_ids_return_422_never_500(settings, embedder, chat, bad_id: int) -> None:
    with TestClient(create_app(settings, embedder, chat)) as client:
        endpoints = [
            ("PATCH", f"/api/collections/{bad_id}", {"json": {"name": "Valido"}}),
            ("DELETE", f"/api/collections/{bad_id}", {}),
            ("PATCH", f"/api/documents/{bad_id}", {"json": {"collection_id": 1}}),
            ("POST", f"/api/documents/{bad_id}/retry", {}),
            ("DELETE", f"/api/documents/{bad_id}", {}),
            ("GET", f"/api/documents/{bad_id}/file", {}),
            ("GET", f"/api/conversations/{bad_id}", {}),
            ("DELETE", f"/api/conversations/{bad_id}", {}),
            ("POST", f"/api/conversations/{bad_id}/stop", {}),
            ("POST", f"/api/conversations/{bad_id}/messages", {"json": {"question": "Ciao?"}}),
            ("GET", f"/api/documents?collection_id={bad_id}", {}),
            ("GET", f"/api/conversations?collection_id={bad_id}", {}),
            ("POST", "/api/conversations", {"json": {"collection_id": bad_id}}),
            ("PATCH", "/api/documents/1", {"json": {"collection_id": bad_id}}),
        ]
        for method, path, kwargs in endpoints:
            res = client.request(method, path, **kwargs)
            assert res.status_code == 422, f"{method} {path} returned {res.status_code}"


def test_filter_by_missing_collection_returns_404(settings, embedder, chat) -> None:
    with TestClient(create_app(settings, embedder, chat)) as client:
        assert client.get("/api/documents?collection_id=99999").status_code == 404
        assert client.get("/api/conversations?collection_id=99999").status_code == 404


def test_unicode_casefold_and_nfc_collection_uniqueness(settings, embedder, chat) -> None:
    with TestClient(create_app(settings, embedder, chat)) as client:
        created = client.post("/api/collections", json={"name": "Città"})
        assert created.status_code == 201
        col_id = created.json()["id"]

        assert client.post("/api/collections", json={"name": "CITTÀ"}).status_code == 409
        assert client.post("/api/collections", json={"name": "Citta\u0300"}).status_code == 409

        other = client.post("/api/collections", json={"name": "Altro"})
        assert other.status_code == 201
        other_id = other.json()["id"]
        assert (
            client.patch(f"/api/collections/{other_id}", json={"name": "CITTÀ"}).status_code == 409
        )

        # Renaming the same collection to its own case/NFC variant succeeds.
        same = client.patch(f"/api/collections/{col_id}", json={"name": "CITTÀ"})
        assert same.status_code == 200
        assert same.json()["name"] == "CITTÀ"


def test_model_name_strips_windows_backslash_paths() -> None:
    class _FakeResp:
        status_code = 200

        def json(self) -> dict:
            return {"data": [{"id": r"C:\models\Qwen3.5-4B-Q4_K_M.gguf"}]}

    class _FakeHttp:
        def get(self, _path: str, **_kwargs) -> _FakeResp:
            return _FakeResp()

    server = _LlamaServer(_FakeHttp())  # type: ignore[arg-type]
    assert server.model_name() == "Qwen3.5-4B-Q4_K_M.gguf"


def test_read_app_version_falls_back_on_invalid_pyproject(tmp_path, monkeypatch) -> None:
    bad_toml = tmp_path / "pyproject.toml"
    bad_toml.write_text("[project\nversion = '1.2.3'", encoding="utf-8")
    monkeypatch.setattr(config, "_PYPROJECT", bad_toml)
    assert config._read_app_version() == "0.1.0"

    bad_bytes = tmp_path / "bad_bytes.toml"
    bad_bytes.write_bytes(b"\xff\xfe\x00")
    monkeypatch.setattr(config, "_PYPROJECT", bad_bytes)
    assert config._read_app_version() == "0.1.0"

    non_dict = tmp_path / "non_dict.toml"
    non_dict.write_text('project = "not-a-table"\n', encoding="utf-8")
    monkeypatch.setattr(config, "_PYPROJECT", non_dict)
    assert config._read_app_version() == "0.1.0"


def test_init_schema_rejects_future_user_version(tmp_path) -> None:
    db_path = tmp_path / "future.db"
    conn = db.connect(db_path)
    try:
        future_version = db.SCHEMA_VERSION + 3
        conn.execute(f"PRAGMA user_version = {future_version}")
        conn.commit()
        with pytest.raises(RuntimeError, match="version"):
            db.init_schema(conn)
        assert conn.execute("PRAGMA user_version").fetchone()[0] == future_version
    finally:
        conn.close()


def test_stop_generation_persists_interrupted_kind_smoke(settings, embedder) -> None:
    """Quick sanity helper kept separate from test_message_kind; verifies stop persists kind."""
    from tests.conftest import ScriptedChat, upload_and_wait

    started = threading.Event()
    release = threading.Event()

    class _SlowChat(ScriptedChat):
        def stream(self, messages, *, cancel=None):
            yield "Parziale "
            started.set()
            while not release.is_set() and not (cancel and cancel.cancelled):
                time.sleep(0.01)

    chat = _SlowChat()
    with TestClient(create_app(settings, embedder, chat)) as client:
        upload_and_wait(client, "doc.txt", b"Penale del 2%.")
        conv_id = client.post("/api/conversations").json()["id"]

        def _stop_soon() -> None:
            assert started.wait(timeout=2.0)
            client.post(f"/api/conversations/{conv_id}/stop")
            release.set()

        t = threading.Thread(target=_stop_soon)
        t.start()
        with client.stream(
            "POST", f"/api/conversations/{conv_id}/messages", json={"question": "Penale?"}
        ) as resp:
            assert resp.status_code == 200
            _ = resp.read()
        t.join(timeout=2.0)

        stored = client.get(f"/api/conversations/{conv_id}").json()["messages"]
        assert stored[-1]["kind"] == "interrupted"
