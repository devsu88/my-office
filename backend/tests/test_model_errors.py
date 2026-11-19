"""User-facing messages for model failures (code review, 2026-11-19).

"Unreachable" must mean the server did not answer; an HTTP error from a running llama-server is
reported as such. The same failure gets the same wording wherever it surfaces."""

import json

import httpx
from fastapi.testclient import TestClient

from app import answer
from app.main import create_app
from app.search import Hit
from tests.conftest import FakeEmbedder, ScriptedChat, upload_and_wait


def status_error(code: int) -> httpx.HTTPStatusError:
    request = httpx.Request("POST", "http://127.0.0.1:8081/v1/chat/completions")
    return httpx.HTTPStatusError("error", request=request, response=httpx.Response(code))


class FailingChat(ScriptedChat):
    def __init__(self, error: Exception) -> None:
        super().__init__()
        self.error = error

    def stream(self, messages):
        raise self.error
        yield  # pragma: no cover


class FailingEmbedder(FakeEmbedder):
    def __init__(self, error: Exception) -> None:
        super().__init__()
        self.error = error
        self.fail = True

    def embed(self, texts):
        if self.fail:
            raise self.error
        return super().embed(texts)


HIT = Hit(1, 1, "doc.pdf", 1, "testo", 0.1)


def test_chat_http_error_is_not_reported_as_unreachable():
    events = list(answer.answer_events("domanda", [HIT], FailingChat(status_error(400))))
    assert events == [("error", "Il modello di chat ha risposto con un errore (HTTP 400).")]


def test_chat_connection_error_is_reported_as_unreachable():
    events = list(answer.answer_events("domanda", [HIT], FailingChat(httpx.ConnectError("no"))))
    assert events == [("error", "Modello di chat non raggiungibile.")]


def test_embedding_http_error_during_ingestion_is_not_reported_as_unreachable(settings):
    embedder = FailingEmbedder(status_error(500))
    with TestClient(create_app(settings, embedder, ScriptedChat())) as client:
        upload_and_wait(client, "doc.txt", b"testo da indicizzare")
        [doc] = client.get("/api/documents").json()
    assert doc["error"] == "Il modello di embedding ha risposto con un errore (HTTP 500)."


def test_embedder_down_has_the_same_message_in_ingestion_and_in_chat(settings):
    embedder = FailingEmbedder(httpx.ConnectError("no"))
    with TestClient(create_app(settings, embedder, ScriptedChat())) as client:
        upload_and_wait(client, "doc.txt", b"testo da indicizzare")
        [doc] = client.get("/api/documents").json()
        conv_id = client.post("/api/conversations").json()["id"]
        body = client.post(
            f"/api/conversations/{conv_id}/messages", json={"question": "Che dice?"}
        ).text
    error_event = json.loads(body.split("data: ", 1)[1])
    assert doc["error"] == error_event == "Modello di embedding non raggiungibile."
