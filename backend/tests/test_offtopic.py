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


ASSISTANT_INFO = (
    "Sono il tuo assistente per i documenti. Rispondo a domande sul contenuto dei file che hai "
    "caricato e indico da quale pagina prendo l'informazione. Non uso conoscenze esterne né "
    "internet."
)


def test_the_fixed_replies_are_the_ones_of_the_spec():
    assert answer.ASSISTANT_INFO == ASSISTANT_INFO
    assert answer.ASSISTANT_SENTINEL == "SU_DI_TE"
    assert answer.OFF_TOPIC == OFF_TOPIC
    assert answer.GREETING == GREETING
    assert answer.NO_ANSWER == "Non ho trovato la risposta nei tuoi documenti."
    assert answer.OFF_TOPIC_SENTINEL == "FUORI_CONTESTO" and answer.GREETING_SENTINEL == "SALUTO"


@pytest.mark.parametrize(
    ("raw", "reply"),
    [
        ("FUORI_CONTESTO", OFF_TOPIC),
        ("SALUTO", GREETING),
        ("SU_DI_TE", ASSISTANT_INFO),
        ("NESSUNA_RISPOSTA", answer.NO_ANSWER),
        # the assistant sentinel never lets the model speak as the person of a CV
        ("Sono un analista dati con 9 anni di esperienza. SU_DI_TE", ASSISTANT_INFO),
        ("SU_DI_TE FUORI_CONTESTO", ASSISTANT_INFO),
        ("SU_DI_TE SALUTO", ASSISTANT_INFO),
        ("NESSUNA_RISPOSTA SU_DI_TE", answer.NO_ANSWER),
        # the model must not write anything of its own around the category
        ("Ciao, non lo so. FUORI_CONTESTO", OFF_TOPIC),
        ("Ciao! FUORI_CONTESTO.", OFF_TOPIC),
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


@pytest.mark.parametrize(
    "raw",
    [
        # a source heading in capitals, quoted in a cited answer
        'Il documento si chiude con "SALUTO FINALE" [1].',
        # a stray sentinel after a real answer: the cited answer wins (greeting + question)
        "Il contratto dura 24 mesi [1]. SALUTO",
        "Ciao! Il contratto dura 24 mesi [1]. FUORI_CONTESTO",
        "Il contratto dura 24 mesi [1]. SU_DI_TE",
    ],
)
def test_a_cited_answer_wins_over_the_greeting_and_off_topic_words(raw):
    result = answer.finalize(raw, hits())
    assert result.citations and result.text not in (GREETING, OFF_TOPIC, ASSISTANT_INFO)


def test_the_no_answer_sentinel_still_beats_a_citation():
    # unchanged since FR-13: the model said it has no answer, whatever else it wrote
    assert answer.finalize("Non lo so. NESSUNA_RISPOSTA [1]", hits()).text == answer.NO_ANSWER


def test_an_answer_that_only_mentions_a_word_like_a_sentinel_is_still_an_answer():
    result = answer.finalize("Il saluto finale è nell'Art. 7 [1].", hits())
    assert result.citations and "saluto finale" in result.text


def test_events_stream_the_raw_tokens_and_end_with_the_fixed_reply():
    chat = ScriptedChat("FUORI_", "CONTESTO")
    events = run(chat, question="Chi ha vinto il mondiale per club del 2025?")
    assert [p for k, p in events if k == "token"] == ["FUORI_", "CONTESTO"]
    assert (final(events).text, final(events).citations) == (OFF_TOPIC, [])


def test_the_prompt_and_the_reminder_name_all_four_sentinels():
    system, user = answer.build_messages("ciao", hits(2))
    for sentinel in ("NESSUNA_RISPOSTA", "FUORI_CONTESTO", "SU_DI_TE", "SALUTO"):
        assert sentinel in system["content"]
        assert (
            sentinel in user["content"].rsplit("Domanda:", 1)[1]
        )  # the reminder after the question


def test_the_prompt_says_that_second_person_questions_are_about_the_assistant():
    system = answer.build_messages("chi sei?", hits(1))[0]["content"]
    assert "seconda persona" in system and "mai" in system and "SU_DI_TE" in system


def test_the_reply_is_saved_without_citations_and_streamed_as_final(settings, embedder):
    with TestClient(create_app(settings, embedder, ScriptedChat("FUORI_CONTESTO"))) as client:
        _, conv_id = setup_conversation(client)
        events = ask(client, conv_id, "Chi ha vinto il mondiale per club del 2025?")

        kind, payload = events[-1]
        assert kind == "final" and payload["content"] == OFF_TOPIC and payload["citations"] == []
        stored = client.get(f"/api/conversations/{conv_id}").json()["messages"]
        assert [(m["role"], m["content"]) for m in stored][-1] == ("assistant", OFF_TOPIC)


def test_a_question_to_the_assistant_gets_its_reply_and_no_citation(settings, embedder):
    with TestClient(create_app(settings, embedder, ScriptedChat("SU_DI_TE"))) as client:
        _, conv_id = setup_conversation(client)
        kind, payload = ask(client, conv_id, "cosa sai fare?")[-1]
        assert kind == "final" and payload["content"] == ASSISTANT_INFO
        assert payload["citations"] == []


def test_a_greeting_gets_the_greeting_reply(settings, embedder):
    with TestClient(create_app(settings, embedder, ScriptedChat("SALUTO"))) as client:
        _, conv_id = setup_conversation(client)
        events = ask(client, conv_id, "ciao")
        assert events[-1][1]["content"] == GREETING


# --- the fixed replies stay out of the context of the next question -----------------------------


def test_greeting_and_off_topic_turns_are_left_out_of_history_and_previous_question(
    client, settings
):
    from app import conversations, db
    from app.answer import (
        ASSISTANT_INFO_REPLY,
        GREETING_REPLY,
        NO_ANSWER_REPLY,
        OFF_TOPIC_REPLY,
        Answer,
    )

    conv_id = client.post("/api/conversations").json()["id"]
    conn = db.connect(settings.db_path)
    turns = [
        ("Quanto dura il contratto?", Answer("Dura 24 mesi [1].", [])),
        ("ciao", GREETING_REPLY),
        ("Chi ha vinto il mondiale per club del 2025?", OFF_TOPIC_REPLY),
        ("cosa sai fare?", ASSISTANT_INFO_REPLY),
        ("Quanti dipendenti ha l'azienda?", NO_ANSWER_REPLY),  # on topic: stays
    ]
    for question, reply in turns:
        conversations.save_turn(conn, conv_id, question, reply)

    history, previous = conversations.context(conn, conv_id)
    conn.close()

    assert [m["content"] for m in history if m["role"] == "user"] == [
        "Quanto dura il contratto?",
        "Quanti dipendenti ha l'azienda?",
    ]
    assert not any(m["content"] in (GREETING, OFF_TOPIC, ASSISTANT_INFO) for m in history)
    assert previous == "Quanti dipendenti ha l'azienda?"


def test_chit_chat_does_not_use_up_the_history_window(client, settings):
    from app import conversations, db
    from app.answer import GREETING_REPLY, Answer

    conv_id = client.post("/api/conversations").json()["id"]
    conn = db.connect(settings.db_path)
    conversations.save_turn(conn, conv_id, "Quanto dura il contratto?", Answer("Dura 24 mesi.", []))
    for _ in range(5):  # more than the three turns of history
        conversations.save_turn(conn, conv_id, "ciao", GREETING_REPLY)

    history, previous = conversations.context(conn, conv_id)
    conn.close()

    assert [m["content"] for m in history] == ["Quanto dura il contratto?", "Dura 24 mesi."]
    assert previous == "Quanto dura il contratto?"


def test_last_question_is_the_latest_user_message_even_if_its_turn_is_dropped(client, settings):
    from app import conversations, db
    from app.answer import ASSISTANT_INFO_REPLY, Answer

    conv_id = client.post("/api/conversations").json()["id"]
    conn = db.connect(settings.db_path)
    assert conversations.last_question(conn, conv_id) is None
    conversations.save_turn(conn, conv_id, "Quanto dura il contratto?", Answer("Dura 24 mesi.", []))
    conversations.save_turn(conn, conv_id, "chi sei?", ASSISTANT_INFO_REPLY)

    assert conversations.last_question(conn, conv_id) == "chi sei?"
    assert conversations.context(conn, conv_id)[1] == "Quanto dura il contratto?"  # retrieval
    conn.close()
