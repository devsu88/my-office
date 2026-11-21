import json

import httpx
import pytest
from fastapi.testclient import TestClient

from app import db, main, search
from app.config import Settings
from app.main import create_app
from tests.conftest import FakeEmbedder, ScriptedChat, make_pdf, upload_and_wait

DOC_TEXT = b"Contratto di fornitura: in caso di ritardo si applica una penale del 2%."
ANSWER_TOKENS = ("La penale è del 2%", " [1].")


def ask(client, conv_id: int, question: str) -> list[tuple[str, object]]:
    response = client.post(f"/api/conversations/{conv_id}/messages", json={"question": question})
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    events = []
    for block in response.text.strip().split("\n\n"):
        fields = dict(line.split(": ", 1) for line in block.split("\n"))
        events.append((fields["event"], json.loads(fields["data"])))
    return events


def setup_conversation(client) -> tuple[int, int]:
    doc = upload_and_wait(client, "contratto.txt", DOC_TEXT).json()
    conv = client.post("/api/conversations").json()
    return doc["id"], conv["id"]


@pytest.fixture
def chat():
    return ScriptedChat(*ANSWER_TOKENS)


# --- answering over SSE and persisting the turn (FR-12, FR-15) ---------------------------------


def test_answer_streams_tokens_then_final_and_persists_the_turn(client):
    doc_id, conv_id = setup_conversation(client)
    events = ask(client, conv_id, "Quanto è la penale?")

    assert [payload for kind, payload in events if kind == "token"] == list(ANSWER_TOKENS)
    kind, final = events[-1]
    assert kind == "final"
    assert final["content"] == "La penale è del 2% [1]."
    [citation] = final["citations"]
    assert (citation["n"], citation["document_id"], citation["page"]) == (1, doc_id, 1)
    assert citation["document_name"] == "contratto.txt" and citation["document_exists"] is True

    conversation = client.get(f"/api/conversations/{conv_id}").json()
    assert conversation["title"] == "Quanto è la penale?"
    assert [(m["role"], m["content"]) for m in conversation["messages"]] == [
        ("user", "Quanto è la penale?"),
        ("assistant", "La penale è del 2% [1]."),
    ]
    assert conversation["messages"][1]["citations"] == final["citations"]


def test_title_is_the_first_question_truncated_to_60_chars(client):
    _, conv_id = setup_conversation(client)
    first = "Vorrei sapere con precisione quanto vale la penale prevista dal contratto?"
    ask(client, conv_id, first)
    ask(client, conv_id, "E per due settimane?")
    assert client.get(f"/api/conversations/{conv_id}").json()["title"] == first[:60]


def test_blank_question_and_unknown_conversation_are_rejected(client):
    _, conv_id = setup_conversation(client)
    response = client.post(f"/api/conversations/{conv_id}/messages", json={"question": "  "})
    assert response.status_code == 422
    assert client.post("/api/conversations/999/messages", json={"question": "x"}).status_code == 404
    assert client.get("/api/conversations/999").status_code == 404


# --- AC-8: conversations survive a restart and can be continued (FR-17, FR-18) ----------------


def test_ac8_conversation_survives_restart_and_continues_with_history(settings, embedder):
    with TestClient(create_app(settings, embedder, ScriptedChat(*ANSWER_TOKENS))) as client:
        _, conv_id = setup_conversation(client)
        ask(client, conv_id, "Quanto è la penale?")

    later_chat = ScriptedChat(*ANSWER_TOKENS)  # new app instance, new DB connections
    with TestClient(create_app(settings, embedder, later_chat)) as client:
        assert [c["id"] for c in client.get("/api/conversations").json()] == [conv_id]
        assert len(client.get(f"/api/conversations/{conv_id}").json()["messages"]) == 2
        ask(client, conv_id, "E per due settimane?")

    [messages] = later_chat.calls
    assert messages[1:3] == [
        {"role": "user", "content": "Quanto è la penale?"},
        {"role": "assistant", "content": "La penale è del 2%."},  # old [n] markers stripped
    ]
    assert "Domanda: E per due settimane?" in messages[-1]["content"]
    # FR-17: retrieval uses the previous user question too
    assert [search.query_text("Quanto è la penale? E per due settimane?")] in embedder.calls


def test_history_is_limited_to_the_last_three_turns(client, chat):
    _, conv_id = setup_conversation(client)
    for i in range(1, 5):
        ask(client, conv_id, f"Domanda {i}")
    ask(client, conv_id, "Domanda 5")
    messages = chat.calls[-1]
    history = messages[1:-1]
    assert len(history) == 6
    assert [m["content"] for m in history if m["role"] == "user"] == [
        "Domanda 2",
        "Domanda 3",
        "Domanda 4",
    ]


# --- FR-16: listing and deleting --------------------------------------------------------------


def test_conversations_are_listed_most_recent_first_and_can_be_deleted(client, settings):
    _, first = setup_conversation(client)
    second = client.post("/api/conversations").json()["id"]
    assert [c["id"] for c in client.get("/api/conversations").json()] == [second, first]

    ask(client, first, "Quanto è la penale?")
    assert [c["id"] for c in client.get("/api/conversations").json()] == [first, second]

    assert client.delete(f"/api/conversations/{first}").status_code == 204
    assert client.delete(f"/api/conversations/{first}").status_code == 404
    assert [c["id"] for c in client.get("/api/conversations").json()] == [second]
    conn = db.connect(settings.db_path)
    try:
        assert conn.execute("SELECT count(*) FROM messages").fetchone()[0] == 0
    finally:
        conn.close()


# --- FR-8: citations of deleted documents keep their text -------------------------------------


def test_citation_of_a_deleted_document_keeps_its_text_and_is_flagged(client):
    doc_id, conv_id = setup_conversation(client)
    ask(client, conv_id, "Quanto è la penale?")
    assert client.delete(f"/api/documents/{doc_id}").status_code == 204

    [citation] = client.get(f"/api/conversations/{conv_id}").json()["messages"][1]["citations"]
    assert citation["document_exists"] is False
    assert (citation["document_name"], citation["page"]) == ("contratto.txt", 1)
    assert citation["excerpt"] == DOC_TEXT.decode()


# --- failures: nothing is persisted -----------------------------------------------------------


class SwitchableEmbedder(FakeEmbedder):
    fail = False

    def embed(self, texts):
        if self.fail:
            raise httpx.ConnectError("connection refused")
        return super().embed(texts)


def test_embedder_down_during_search_yields_error_and_saves_nothing(settings):
    embedder = SwitchableEmbedder()
    with TestClient(create_app(settings, embedder, ScriptedChat(*ANSWER_TOKENS))) as client:
        _, conv_id = setup_conversation(client)
        embedder.fail = True
        assert ask(client, conv_id, "Quanto è la penale?") == [
            ("error", "Modello di embedding non raggiungibile.")
        ]
        assert client.get(f"/api/conversations/{conv_id}").json()["messages"] == []


def test_chat_down_mid_stream_yields_error_and_saves_nothing(settings, embedder):
    chat = ScriptedChat(*ANSWER_TOKENS, fail_after=1)
    with TestClient(create_app(settings, embedder, chat)) as client:
        _, conv_id = setup_conversation(client)
        events = ask(client, conv_id, "Quanto è la penale?")
        assert events[-1] == ("error", "Modello di chat non raggiungibile.")
        conversation = client.get(f"/api/conversations/{conv_id}").json()
        assert conversation["messages"] == [] and conversation["title"] is None


class DeletingChat(ScriptedChat):
    """Deletes the conversation (as another tab would) while the answer is streaming."""

    def __init__(self, db_path, *tokens: str) -> None:
        super().__init__(*tokens)
        self.db_path = db_path
        self.conv_id: int | None = None

    def stream(self, messages):
        conn = db.connect(self.db_path)
        with conn:
            conn.execute("DELETE FROM conversations WHERE id = ?", (self.conv_id,))
        conn.close()
        yield from super().stream(messages)


def test_conversation_deleted_mid_stream_yields_a_specific_error(settings, embedder):
    chat = DeletingChat(settings.db_path, *ANSWER_TOKENS)
    with TestClient(create_app(settings, embedder, chat)) as client:
        _, chat.conv_id = setup_conversation(client)
        events = ask(client, chat.conv_id, "Quanto è la penale?")
        assert [payload for kind, payload in events if kind == "token"] == list(ANSWER_TOKENS)
        assert events[-1] == (
            "error",
            "Questa conversazione è stata eliminata: la risposta non è stata salvata.",
        )
        assert client.get(f"/api/conversations/{chat.conv_id}").status_code == 404


# --- AC-9: loopback-only model URLs; files only by id -----------------------------------------


@pytest.mark.parametrize(
    "url",
    [
        "http://192.168.1.10:8081",
        "http://example.com:8081",
        "http://127.0.0.1.example.com:8081",
        "ftp://127.0.0.1:8081",
        "127.0.0.1:8081",
    ],
)
def test_ac9_non_loopback_model_url_refuses_startup(url, tmp_path, monkeypatch):
    with pytest.raises(ValueError, match="loopback"):
        Settings(data_dir=tmp_path, embed_url=url)
    monkeypatch.setenv("CHAT_URL", url)
    with pytest.raises(ValueError, match="CHAT_URL"):
        create_app()


@pytest.mark.parametrize(
    "url", ["http://127.0.0.1:8081", "http://localhost:8081", "http://[::1]:8081"]
)
def test_loopback_model_urls_are_accepted(url, tmp_path):
    assert Settings(data_dir=tmp_path, embed_url=url, chat_url=url).chat_url == url


def test_ac9_file_endpoint_serves_by_id_and_rejects_unknown_ids(client):
    pdf = make_pdf(["Pagina uno"])
    pdf_doc = client.post("/api/documents", files={"file": ("../fattura è.pdf", pdf)}).json()
    txt_doc = client.post("/api/documents", files={"file": ("note.md", b"# Note")}).json()

    response = client.get(f"/api/documents/{pdf_doc['id']}/file")
    assert response.status_code == 200
    assert response.content == pdf
    assert response.headers["content-type"] == "application/pdf"
    assert response.headers["content-disposition"].startswith("inline;")

    response = client.get(f"/api/documents/{txt_doc['id']}/file")
    assert response.headers["content-type"] == "text/plain; charset=utf-8"
    assert response.text == "# Note"

    assert client.get("/api/documents/999/file").status_code == 404
    assert client.get("/api/documents/..%2F..%2Fetc%2Fpasswd/file").status_code in {404, 422}


# --- FR-21: health -------------------------------------------------------------------------------


def test_health_reports_models_down(settings):
    app = create_app(settings, FakeEmbedder(healthy=False), ScriptedChat(healthy=False))
    with TestClient(app) as client:
        assert client.get("/api/health").json() == {
            "status": "ok",
            "chat": False,
            "embeddings": False,
        }


class ExplodingEmbedder(SwitchableEmbedder):
    def embed(self, texts):
        if self.fail:
            raise RuntimeError("unexpected bug")
        return super().embed(texts)


def test_unexpected_failure_still_ends_the_stream_with_an_error(settings):
    embedder = ExplodingEmbedder()
    with TestClient(create_app(settings, embedder, ScriptedChat(*ANSWER_TOKENS))) as client:
        _, conv_id = setup_conversation(client)
        embedder.fail = True
        assert ask(client, conv_id, "Quanto è la penale?") == [("error", main.UNEXPECTED_ERROR)]
        assert client.get(f"/api/conversations/{conv_id}").json()["messages"] == []
