"""FR-22 over the API: `final` first, then `highlights`, and the stored message is updated."""

import json

import httpx
from fastapi.testclient import TestClient

from app import db, highlight
from app.main import create_app
from tests.conftest import ScriptedChat, upload_and_wait
from tests.test_conversations import ask

DOC = (
    b"Art. 3 - Durata. Il contratto dura 24 mesi. "
    b"Art. 4 - Recesso. Il preavviso di recesso e di 90 giorni. "
    b"Art. 5 - Prezzi. I prezzi restano fissi."
)
ANSWER = ("Il preavviso di recesso e di 90 giorni [1].",)


def start(client) -> int:
    upload_and_wait(client, "contratto.txt", DOC)
    return client.post("/api/conversations").json()["id"]


def test_final_is_followed_by_highlights_and_the_message_is_updated(settings, embedder):
    chat = ScriptedChat(*ANSWER, json_replies=('{"sentences": [2]}',))
    with TestClient(create_app(settings, embedder, chat)) as client:
        conv_id = start(client)
        events = ask(client, conv_id, "Quale preavviso?")

        kinds = [kind for kind, _ in events]
        assert kinds[-2:] == ["final", "highlights"] and kinds.count("final") == 1
        final = events[-2][1]
        assert final["citations"][0]["spans"] == []  # `final` does not wait for the picks
        excerpt = final["citations"][0]["excerpt"]
        expected = highlight.utf16_spans(excerpt, [highlight.split_sentences(excerpt)[1]])

        payload = events[-1][1]
        assert payload == {"message_id": final["id"], "spans": {"1": [list(expected[0])]}}
        start_, end = payload["spans"]["1"][0]
        assert excerpt[start_:end].startswith("Art. 4 - Recesso")

        stored = client.get(f"/api/conversations/{conv_id}").json()["messages"][1]
        assert stored["citations"][0]["spans"] == [list(expected[0])]


def test_a_model_failure_after_final_is_not_an_error(settings, embedder):
    chat = ScriptedChat(*ANSWER, json_error=httpx.ConnectError("refused"))
    with TestClient(create_app(settings, embedder, chat)) as client:
        conv_id = start(client)
        events = ask(client, conv_id, "Quale preavviso?")

        assert [kind for kind, _ in events][-1] == "final"
        assert "error" not in [kind for kind, _ in events]
        stored = client.get(f"/api/conversations/{conv_id}").json()["messages"][1]
        assert stored["citations"][0]["spans"] == []


def test_no_valid_pick_sends_no_highlights_event(settings, embedder):
    chat = ScriptedChat(*ANSWER, json_replies=('{"sentences": [9]}',))
    with TestClient(create_app(settings, embedder, chat)) as client:
        events = ask(client, start(client), "Quale preavviso?")
        assert [kind for kind, _ in events][-1] == "final"


class DeletingChat(ScriptedChat):
    """Deletes the conversation (as another tab would) while the picks are computed."""

    def __init__(self, db_path, *tokens, **kwargs) -> None:
        super().__init__(*tokens, **kwargs)
        self.db_path = db_path
        self.conv_id: int | None = None

    def complete_json(self, messages, schema):
        conn = db.connect(self.db_path)
        with conn:
            conn.execute("DELETE FROM conversations WHERE id = ?", (self.conv_id,))
        conn.close()
        return super().complete_json(messages, schema)


def test_a_conversation_deleted_during_the_picks_ends_quietly(settings, embedder, caplog):
    chat = DeletingChat(settings.db_path, *ANSWER, json_replies=('{"sentences": [2]}',))
    with TestClient(create_app(settings, embedder, chat)) as client:
        chat.conv_id = start(client)
        events = ask(client, chat.conv_id, "Quale preavviso?")

        assert len(chat.json_calls) == 1  # the picks did run
        assert [kind for kind, _ in events][-1] == "final"  # nothing left to update
        # set_spans reported "gone"; an exception swallowed by the best-effort guard would log
        assert "Supporting sentences failed" not in caplog.text
        assert client.get(f"/api/conversations/{chat.conv_id}").status_code == 404


def test_a_message_saved_before_this_feature_still_loads(settings, embedder):
    with TestClient(create_app(settings, embedder, ScriptedChat(*ANSWER))) as client:
        conv_id = start(client)
        legacy = [{"n": 1, "document_id": 1, "document_name": "contratto.txt", "page": 1,
                   "excerpt": "Vecchio testo."}]  # fmt: skip
        conn = db.connect(settings.db_path)
        with conn:
            conn.execute(
                "INSERT INTO messages (conversation_id, role, content, citations_json) "
                "VALUES (?, 'assistant', 'Vecchia [1].', ?)",
                (conv_id, json.dumps(legacy)),
            )
        conn.close()

        [message] = client.get(f"/api/conversations/{conv_id}").json()["messages"]
        assert message["citations"][0].get("spans", []) == []
