"""A follow-up that names its own subject is searched on its own words too (plan, task F).

The previous question is context for a follow-up like "E in agosto?", but when the new question
names another subject ("E quelli di Xi?") the old subject's words must not bury it: a real
handout answered "the commands of Pi" with OpenCode's pages, because "opencode" outweighed "pi"."""

from fastapi.testclient import TestClient

from app import search
from app.main import create_app
from tests.conftest import ScriptedChat, upload_and_wait
from tests.test_conversations import ask
from tests.test_search import MappedEmbedder, unit

QUARZO = [f"Quarzo comandi numero {i}: /salva{i} salva la sessione." for i in range(3)]
XI = "Xi: il comando /esporta esporta la sessione."
FIRST = "Quali comandi ha Quarzo?"
FOLLOW_UP = "E quelli di Xi?"


def embedder() -> MappedEmbedder:
    # The new question alone is close to Xi's chunk; with the previous question prefixed it is
    # close to Quarzo's chunks, as a real embedding is when the old subject has more words.
    return MappedEmbedder(
        {
            search.query_text(FIRST): unit((1, 1.0)),
            search.query_text(FOLLOW_UP): unit((0, 1.0)),
            search.query_text(f"{FIRST} {FOLLOW_UP}"): unit((1, 1.0), (0, 0.3)),
            XI: unit((0, 1.0)),
            **{text: unit((1, 1.0), (i + 2, 0.1)) for i, text in enumerate(QUARZO)},
        }
    )


def first_source(chat: ScriptedChat) -> str:
    prompt = chat.calls[-1][-1]["content"]
    return prompt[prompt.index("[1] ") :].split("\n", 1)[0]


def test_a_follow_up_naming_a_new_subject_finds_that_subject_first(settings):
    chat = ScriptedChat("Risposta [1].")
    with TestClient(create_app(settings, embedder(), chat)) as client:
        for i, text in enumerate(QUARZO):
            upload_and_wait(client, f"quarzo{i}.txt", text.encode())
        upload_and_wait(client, "xi.txt", XI.encode())
        conv_id = client.post("/api/conversations").json()["id"]
        ask(client, conv_id, FIRST)
        ask(client, conv_id, FOLLOW_UP)

    assert first_source(chat).startswith("[1] xi.txt")


def test_a_follow_up_without_a_subject_still_uses_the_previous_question(settings):
    # A guard for the empty keyword search on the question alone ("agosto" is in no chunk); the
    # weight of that search against common words ("come", "si") is measured, not tested (plan F).
    chat = ScriptedChat("Risposta [1].")
    emb = embedder()
    with TestClient(create_app(settings, emb, chat)) as client:
        for i, text in enumerate(QUARZO):
            upload_and_wait(client, f"quarzo{i}.txt", text.encode())
        upload_and_wait(client, "xi.txt", XI.encode())
        conv_id = client.post("/api/conversations").json()["id"]
        ask(client, conv_id, FIRST)
        ask(client, conv_id, "E in agosto?")

    # Nothing in "E in agosto?" points anywhere: the previous question's subject leads.
    assert first_source(chat).startswith("[1] quarzo")
