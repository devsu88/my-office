"""Real generation stop: upstream cancel, interrupted turn persistence & context exclusion (C3)."""

import asyncio
import json
import threading
import time

import httpx
from fastapi.testclient import TestClient

from app import answer, conversations, db
from app.llm import CancelToken, LlamaChat
from app.main import create_app
from tests.conftest import ScriptedChat, upload_and_wait


def parse_sse(text: str) -> list[tuple[str, object]]:
    events = []
    for block in text.strip().split("\n\n"):
        if not block.strip():
            continue
        fields = dict(line.split(": ", 1) for line in block.split("\n"))
        events.append((fields["event"], json.loads(fields["data"])))
    return events


class GatedStreamingChat(ScriptedChat):
    """Emits `first_tokens`, waits until `release` (or `cancel`), then would emit `rest_tokens`."""

    def __init__(self, first_tokens: tuple[str, ...], rest_tokens: tuple[str, ...]) -> None:
        super().__init__()
        self.first_tokens = first_tokens
        self.rest_tokens = rest_tokens
        self.first_sent = threading.Event()
        self.release = threading.Event()
        self.cancelled_during_stream = False
        self.emitted_rest = False

    def stream(self, messages, *, cancel: CancelToken | None = None):
        self.calls.append(messages)
        if cancel is not None:
            cancel.add_closer(self.release.set)
        for token in self.first_tokens:
            if cancel is not None and cancel.cancelled:
                self.cancelled_during_stream = True
                return
            yield token
        self.first_sent.set()
        self.release.wait(timeout=5)
        if cancel is not None and cancel.cancelled:
            self.cancelled_during_stream = True
            return
        self.emitted_rest = True
        for token in self.rest_tokens:
            if cancel is not None and cancel.cancelled:
                self.cancelled_during_stream = True
                return
            yield token


class GatedBeforeFirstTokenChat(ScriptedChat):
    """Blocks inside stream() before yielding any token until released or cancelled."""

    def __init__(self, *tokens: str) -> None:
        super().__init__(*tokens)
        self.entered = threading.Event()
        self.release = threading.Event()

    def stream(self, messages, *, cancel: CancelToken | None = None):
        self.calls.append(messages)
        if cancel is not None:
            cancel.add_closer(self.release.set)
        self.entered.set()
        self.release.wait(timeout=5)
        if cancel is not None and cancel.cancelled:
            return
        yield from self.tokens


def test_llama_chat_stream_cancels_upstream_response():
    closed = threading.Event()

    class BlockingStream(httpx.SyncByteStream):
        def __iter__(self):
            yield b'data: {"choices": [{"delta": {"content": "Prima "}}]}\n\n'
            closed.wait(timeout=5)

        def close(self) -> None:
            closed.set()

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, stream=BlockingStream())

    client = httpx.Client(transport=httpx.MockTransport(handler), base_url="http://127.0.0.1:8081")
    llama = LlamaChat(client)
    token = CancelToken()

    received = []
    for part in llama.stream([{"role": "user", "content": "x"}], cancel=token):
        received.append(part)
        token.cancel()

    assert received == ["Prima "]
    assert closed.is_set()


def test_finalize_interrupted_strips_thinking_markdown_sentinels_and_markers():
    raw = "<think>ragionamento</think>**Testo** parziale [1][2] NESSUNA_RISPOSTA"
    res = answer.finalize_interrupted(raw)
    assert res is not None
    assert res.kind == "interrupted"
    assert res.citations == []
    assert res.text == "Testo parziale"

    assert answer.finalize_interrupted("   <think>solo pensiero</think>  ") is None
    assert answer.finalize_interrupted("NESSUNA_RISPOSTA") is None


def test_ac20_stop_endpoint_cancels_stream_persists_interrupted_and_excludes_from_context(
    settings, embedder
):
    chat = GatedStreamingChat(("La penale ", "prevista "), ("è del 2% [1].",))
    with TestClient(create_app(settings, embedder, chat)) as client:
        upload_and_wait(client, "contratto.txt", b"Contratto: penale del 2%.")
        conv_id = client.post("/api/conversations").json()["id"]

        result: dict[str, object] = {}

        def run_stream() -> None:
            with client.stream(
                "POST",
                f"/api/conversations/{conv_id}/messages",
                json={"question": "Qual è la penale?"},
            ) as resp:
                result["status"] = resp.status_code
                lines: list[str] = []
                token_events = 0
                for line in resp.iter_lines():
                    lines.append(line)
                    if line == "":
                        token_events += 1
                        if token_events == 2:
                            chat.first_sent.set()
                result["events"] = parse_sse("\n".join(lines))

        thread = threading.Thread(target=run_stream)
        thread.start()
        assert chat.first_sent.wait(timeout=3)

        stop_resp = client.post(f"/api/conversations/{conv_id}/stop")
        assert stop_resp.status_code == 204
        thread.join(timeout=5)
        assert not thread.is_alive()

        assert chat.cancelled_during_stream is True
        assert chat.emitted_rest is False

        events = result["events"]
        assert isinstance(events, list)
        assert [k for k, _ in events] == ["token", "token", "final"]
        _, final = events[-1]
        assert final["kind"] == "interrupted"
        assert final["content"] == "La penale prevista"
        assert final["citations"] == []

        stored = client.get(f"/api/conversations/{conv_id}").json()
        assert [(m["role"], m.get("kind"), m["content"]) for m in stored["messages"]] == [
            ("user", None, "Qual è la penale?"),
            ("assistant", "interrupted", "La penale prevista"),
        ]

        # Interrupted turn must be excluded from subsequent context() history & previous query.
        conn = db.connect(settings.db_path)
        try:
            history, previous = conversations.context(conn, conv_id)
        finally:
            conn.close()
        assert history == []
        assert previous is None

        # Follow-up question works normally and never sees the interrupted turn.
        chat.release.set()
        chat2_calls_before = len(chat.calls)
        client.post(f"/api/conversations/{conv_id}/messages", json={"question": "Altra domanda?"})
        assert len(chat.calls) == chat2_calls_before + 1
        assert len(chat.calls[-1]) == 2  # system + current user only, no interrupted history


def test_stop_before_first_token_emits_stopped_and_saves_nothing(settings, embedder):
    chat = GatedBeforeFirstTokenChat("Risposta completa [1].")
    with TestClient(create_app(settings, embedder, chat)) as client:
        upload_and_wait(client, "contratto.txt", b"Contratto: durata 24 mesi.")
        conv_id = client.post("/api/conversations").json()["id"]

        result: dict[str, object] = {}

        def run_stream() -> None:
            resp = client.post(
                f"/api/conversations/{conv_id}/messages",
                json={"question": "Quanto dura?"},
            )
            result["events"] = parse_sse(resp.text)

        thread = threading.Thread(target=run_stream)
        thread.start()
        assert chat.entered.wait(timeout=3)

        assert client.post(f"/api/conversations/{conv_id}/stop").status_code == 204
        thread.join(timeout=5)
        assert not thread.is_alive()

        assert result["events"] == [("stopped", None)]
        conv = client.get(f"/api/conversations/{conv_id}").json()
        assert conv["messages"] == []
        assert conv["title"] is None


def test_raw_client_disconnect_persists_partial_and_cleans_up_before_first_token(
    settings, embedder
):
    chat = GatedStreamingChat(("Testo parziale ",), ("resto [1].",))
    with TestClient(create_app(settings, embedder, chat)) as client:
        upload_and_wait(client, "doc.txt", b"Clausola penale.")
        conv_id = client.post("/api/conversations").json()["id"]

        with client.stream(
            "POST",
            f"/api/conversations/{conv_id}/messages",
            json={"question": "Domanda interrotta?"},
        ) as resp:
            lines = resp.iter_lines()
            # Read first SSE event ("token") then disconnect client.
            for line in lines:
                if line == "":
                    break

        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and not chat.cancelled_during_stream:
            time.sleep(0.02)
        assert chat.cancelled_during_stream is True
        assert chat.emitted_rest is False

        msgs = client.get(f"/api/conversations/{conv_id}").json()["messages"]
        assert [(m["role"], m.get("kind"), m["content"]) for m in msgs] == [
            ("user", None, "Domanda interrotta?"),
            ("assistant", "interrupted", "Testo parziale"),
        ]

    # Disconnecting before the first token must persist nothing.
    silent_chat = GatedBeforeFirstTokenChat("Non deve apparire [1].")
    with TestClient(create_app(settings, embedder, silent_chat)) as client:
        upload_and_wait(client, "doc.txt", b"Clausola.")
        conv_id = client.post("/api/conversations").json()["id"]
        with client.stream(
            "POST",
            f"/api/conversations/{conv_id}/messages",
            json={"question": "Domanda zero token?"},
        ):
            assert silent_chat.entered.wait(timeout=3)
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            if client.get(f"/api/conversations/{conv_id}").json()["messages"] == []:
                break
            time.sleep(0.02)
        assert client.get(f"/api/conversations/{conv_id}").json()["messages"] == []


def test_stop_unknown_or_idle_conversation(client):
    assert client.post("/api/conversations/9999/stop").status_code == 404
    conv_id = client.post("/api/conversations").json()["id"]
    assert client.post(f"/api/conversations/{conv_id}/stop").status_code == 204


def test_stop_right_after_post_message_before_stream_iterates_is_not_lost(
    settings, embedder, monkeypatch
):
    from app import main

    real_streaming_response = main.StreamingResponse
    response_created = threading.Event()
    allow_iterate = threading.Event()

    class GatedStreamingResponse(real_streaming_response):
        async def stream_response(self, send) -> None:
            response_created.set()
            await asyncio.to_thread(allow_iterate.wait, 5)
            await super().stream_response(send)

    monkeypatch.setattr(main, "StreamingResponse", GatedStreamingResponse)
    chat = ScriptedChat("Non deve partire [1].")
    with TestClient(create_app(settings, embedder, chat)) as client:
        upload_and_wait(client, "doc.txt", b"Contratto di prova.")
        conv_id = client.post("/api/conversations").json()["id"]
        embed_calls_after_upload = len(embedder.calls)

        result: dict[str, object] = {}

        def run_stream() -> None:
            resp = client.post(
                f"/api/conversations/{conv_id}/messages",
                json={"question": "Domanda interrotta prima dello stream?"},
            )
            result["events"] = parse_sse(resp.text)

        thread = threading.Thread(target=run_stream)
        thread.start()
        assert response_created.wait(timeout=3)

        # Repeated /stop calls before the stream body starts iterating must still cancel it.
        assert client.post(f"/api/conversations/{conv_id}/stop").status_code == 204
        assert client.post(f"/api/conversations/{conv_id}/stop").status_code == 204
        allow_iterate.set()
        thread.join(timeout=5)
        assert not thread.is_alive()

        assert result["events"] == [("stopped", None)]
        assert chat.calls == []
        assert len(embedder.calls) == embed_calls_after_upload
        assert client.get(f"/api/conversations/{conv_id}").json()["messages"] == []

        # Subsequent question must not inherit any stale cancellation.
        next_resp = client.post(
            f"/api/conversations/{conv_id}/messages",
            json={"question": "Domanda successiva?"},
        )
        next_events = parse_sse(next_resp.text)
        assert next_events[-1][0] == "final"
        assert next_events[-1][1]["content"] == "Non deve partire [1]."


class GatedClassifierChat(ScriptedChat):
    def __init__(self, *tokens: str) -> None:
        super().__init__(*tokens)
        self.entered = threading.Event()
        self.release = threading.Event()
        self.saw_cancel_token = False

    def complete_json(self, messages, schema, timeout=None, *, cancel: CancelToken | None = None):
        if "target" in schema.get("properties", {}):
            self.entered.set()
            if cancel is not None:
                self.saw_cancel_token = True
                cancel.add_closer(self.release.set)
            self.release.wait(timeout=5)
            return '{"target": "altro"}'
        return super().complete_json(messages, schema, timeout)


class GatedHighlightChat(ScriptedChat):
    def __init__(self, *tokens: str) -> None:
        super().__init__(*tokens)
        self.entered_highlight = threading.Event()
        self.release_highlight = threading.Event()
        self.saw_cancel_token = False

    def complete_json(self, messages, schema, timeout=None, *, cancel: CancelToken | None = None):
        if "sentences" in schema.get("properties", {}):
            self.entered_highlight.set()
            if cancel is not None:
                self.saw_cancel_token = True
                cancel.add_closer(self.release_highlight.set)
            self.release_highlight.wait(timeout=5)
            return '{"sentences": [1]}'
        return super().complete_json(messages, schema, timeout)


def test_stop_during_classify_phase_cancels_promptly_without_calling_stream(settings, embedder):
    chat = GatedClassifierChat("Non deve partire [1].")
    with TestClient(create_app(settings, embedder, chat)) as client:
        upload_and_wait(client, "doc.txt", b"Clausola penale 2%.")
        conv_id = client.post("/api/conversations").json()["id"]

        result: dict[str, object] = {}

        def run_stream() -> None:
            resp = client.post(
                f"/api/conversations/{conv_id}/messages",
                json={"question": "Qual è la penale?"},
            )
            result["events"] = parse_sse(resp.text)

        thread = threading.Thread(target=run_stream)
        thread.start()
        assert chat.entered.wait(timeout=3)

        assert client.post(f"/api/conversations/{conv_id}/stop").status_code == 204
        thread.join(timeout=2)
        assert not thread.is_alive()
        assert chat.saw_cancel_token is True
        assert result["events"] == [("stopped", None)]
        assert chat.calls == []


def test_stop_during_embedding_phase_cancels_promptly_without_calling_stream(settings):
    from tests.conftest import FakeEmbedder

    class GatedSearchEmbedder(FakeEmbedder):
        def __init__(self) -> None:
            super().__init__()
            self.searching = threading.Event()
            self.release = threading.Event()
            self.saw_cancel_token = False
            self.query_started = False

        def embed(self, texts: list[str], *, cancel: CancelToken | None = None):
            if any(t.startswith("Instruct:") for t in texts):
                self.query_started = True
                self.searching.set()
                if cancel is not None:
                    self.saw_cancel_token = True
                    cancel.add_closer(self.release.set)
                self.release.wait(timeout=5)
            return super().embed(texts)

    embedder = GatedSearchEmbedder()
    chat = ScriptedChat("Non deve partire [1].")
    with TestClient(create_app(settings, embedder, chat)) as client:
        upload_and_wait(client, "doc.txt", b"Clausola penale 2%.")
        conv_id = client.post("/api/conversations").json()["id"]

        result: dict[str, object] = {}

        def run_stream() -> None:
            resp = client.post(
                f"/api/conversations/{conv_id}/messages",
                json={"question": "Qual è la penale?"},
            )
            result["events"] = parse_sse(resp.text)

        thread = threading.Thread(target=run_stream)
        thread.start()
        assert embedder.searching.wait(timeout=3)

        assert client.post(f"/api/conversations/{conv_id}/stop").status_code == 204
        thread.join(timeout=2)
        assert not thread.is_alive()
        assert embedder.saw_cancel_token is True
        assert result["events"] == [("stopped", None)]
        assert chat.calls == []


def test_stop_during_highlights_cancels_without_emitting_highlights(settings, embedder):
    chat = GatedHighlightChat("La penale è del 2% [1].")
    with TestClient(create_app(settings, embedder, chat)) as client:
        upload_and_wait(client, "doc.txt", b"Prima frase. Seconda frase sulla penale.")
        conv_id = client.post("/api/conversations").json()["id"]

        result: dict[str, object] = {}

        def run_stream() -> None:
            resp = client.post(
                f"/api/conversations/{conv_id}/messages",
                json={"question": "Qual è la penale?"},
            )
            result["events"] = parse_sse(resp.text)

        thread = threading.Thread(target=run_stream)
        thread.start()
        assert chat.entered_highlight.wait(timeout=3)

        assert client.post(f"/api/conversations/{conv_id}/stop").status_code == 204
        thread.join(timeout=2)
        assert not thread.is_alive()
        assert chat.saw_cancel_token is True
        assert all(kind != "highlights" for kind, _ in result["events"])


def test_stop_does_not_block_event_loop_and_rejects_overlapping_generation(settings, embedder):
    class StubbornChat(ScriptedChat):
        def __init__(self) -> None:
            super().__init__("Token iniziale ")
            self.entered = threading.Event()
            self.unblock = threading.Event()

        def stream(self, messages, *, cancel: CancelToken | None = None):
            self.calls.append(messages)
            self.entered.set()
            yield "Token iniziale "
            # Ignore cancel briefly (0.8s) to prove stop teardown does not block the event loop.
            self.unblock.wait(timeout=0.8)

    chat = StubbornChat()
    with TestClient(create_app(settings, embedder, chat)) as client:
        upload_and_wait(client, "doc.txt", b"Clausola penale 2%.")
        conv_id = client.post("/api/conversations").json()["id"]

        def run_stream() -> None:
            client.post(
                f"/api/conversations/{conv_id}/messages",
                json={"question": "Domanda 1?"},
            )

        thread = threading.Thread(target=run_stream)
        thread.start()
        assert chat.entered.wait(timeout=3)

        # Overlapping generation on the same conversation must be rejected with 409.
        overlap = client.post(
            f"/api/conversations/{conv_id}/messages",
            json={"question": "Domanda sovrapposta?"},
        )
        assert overlap.status_code == 409

        # Stopping must not block /api/health on the event loop even if producer takes 0.8s.
        assert client.post(f"/api/conversations/{conv_id}/stop").status_code == 204
        t0 = time.monotonic()
        assert client.get("/api/health").status_code == 200
        assert time.monotonic() - t0 < 0.35

        chat.unblock.set()
        thread.join(timeout=3)

        # Immediately starting a new question after stop works cleanly.
        follow = client.post(
            f"/api/conversations/{conv_id}/messages",
            json={"question": "Domanda dopo stop?"},
        )
        assert follow.status_code == 200
        events = parse_sse(follow.text)
        assert events[-1][0] == "final"
