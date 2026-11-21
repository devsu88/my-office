"""Off-topic messages and greetings (FR-23): the model picks a category, the server the reply."""

import pytest
from fastapi.testclient import TestClient

from app import answer
from app.main import create_app
from tests.conftest import ScriptedChat
from tests.test_answer import final, hits, run
from tests.test_conversations import ask, setup_conversation

OFF_TOPIC = (
    "Questa domanda non riguarda i tuoi documenti. Rispondo solo in base ai file che hai "
    "caricato, senza usare conoscenze esterne né internet. Prova a chiedermi qualcosa sul "
    "loro contenuto."
)
GREETING = (
    "Ciao! Sono il tuo assistente per i documenti: chiedimi qualcosa sul contenuto dei file "
    "che hai caricato."
)


def test_the_fixed_replies_are_the_ones_of_the_spec():
    assert answer.OFF_TOPIC == OFF_TOPIC
    assert answer.GREETING == GREETING
    assert answer.NO_ANSWER == "Non ho trovato la risposta nei tuoi documenti."
    assert answer.OFF_TOPIC_SENTINEL == "FUORI_CONTESTO" and answer.GREETING_SENTINEL == "SALUTO"


@pytest.mark.parametrize(
    ("raw", "reply"),
    [
        ("FUORI_CONTESTO", OFF_TOPIC),
        ("SALUTO", GREETING),
        ("NESSUNA_RISPOSTA", answer.NO_ANSWER),
        # the model must not write anything of its own around the category
        ("Ciao, non lo so. FUORI_CONTESTO", OFF_TOPIC),
        ("Il totale è 1.830 euro [1]. SALUTO", GREETING),
        ("<think>penso</think>FUORI_CONTESTO", OFF_TOPIC),
        # more than one sentinel: no-answer first, then off-topic, then greeting
        ("NESSUNA_RISPOSTA FUORI_CONTESTO", answer.NO_ANSWER),
        ("SALUTO FUORI_CONTESTO", OFF_TOPIC),
        ("SALUTO NESSUNA_RISPOSTA", answer.NO_ANSWER),
    ],
)
def test_a_sentinel_replaces_the_whole_answer_with_its_fixed_reply(raw, reply):
    result = answer.finalize(raw, hits())
    assert (result.text, result.citations) == (reply, [])


def test_an_answer_that_only_mentions_a_word_like_a_sentinel_is_still_an_answer():
    result = answer.finalize("Il saluto finale è nell'Art. 7 [1].", hits())
    assert result.citations and "saluto finale" in result.text


def test_events_stream_the_raw_tokens_and_end_with_the_fixed_reply():
    chat = ScriptedChat("FUORI_", "CONTESTO")
    events = run(chat, question="Chi ha vinto il mondiale per club del 2025?")
    assert [p for k, p in events if k == "token"] == ["FUORI_", "CONTESTO"]
    assert (final(events).text, final(events).citations) == (OFF_TOPIC, [])


def test_the_prompt_and_the_reminder_name_all_three_sentinels():
    system, user = answer.build_messages("ciao", hits(2))
    for sentinel in ("NESSUNA_RISPOSTA", "FUORI_CONTESTO", "SALUTO"):
        assert sentinel in system["content"]
        assert (
            sentinel in user["content"].rsplit("Domanda:", 1)[1]
        )  # the reminder after the question


def test_the_reply_is_saved_without_citations_and_streamed_as_final(settings, embedder):
    with TestClient(create_app(settings, embedder, ScriptedChat("FUORI_CONTESTO"))) as client:
        _, conv_id = setup_conversation(client)
        events = ask(client, conv_id, "Chi ha vinto il mondiale per club del 2025?")

        kind, payload = events[-1]
        assert kind == "final" and payload["content"] == OFF_TOPIC and payload["citations"] == []
        stored = client.get(f"/api/conversations/{conv_id}").json()["messages"]
        assert [(m["role"], m["content"]) for m in stored][-1] == ("assistant", OFF_TOPIC)


def test_a_greeting_gets_the_greeting_reply(settings, embedder):
    with TestClient(create_app(settings, embedder, ScriptedChat("SALUTO"))) as client:
        _, conv_id = setup_conversation(client)
        events = ask(client, conv_id, "ciao")
        assert events[-1][1]["content"] == GREETING
