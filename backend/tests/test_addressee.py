"""Who is the question for (FR-23): a classification call on the question alone."""

import threading

import httpx
import pytest
from fastapi.testclient import TestClient

from app import addressee
from app.answer import ASSISTANT_INFO
from app.llm import JSON_TIMEOUT, LlamaChat
from app.main import create_app
from tests.conftest import FakeEmbedder, ScriptedChat
from tests.test_conversations import ask, setup_conversation

ASSISTANT = '{"target": "assistente"}'
OTHER = '{"target": "altro"}'
LIBRARY = '{"target": "archivio"}'


def test_the_schema_is_a_three_value_enum_and_the_call_is_short():
    schema = addressee.SCHEMA
    assert schema["properties"]["target"]["enum"] == ["assistente", "archivio", "altro"]
    assert schema["required"] == ["target"] and schema["additionalProperties"] is False
    assert addressee.TIMEOUT == 5


def test_the_prompt_has_the_question_and_the_previous_one_only():
    messages = addressee.build_messages(
        "E in agosto?", "Con quanto anticipo vanno chieste le ferie?"
    )
    assert [m["role"] for m in messages] == ["system", "user"]
    user = messages[1]["content"]
    assert "E in agosto?" in user
    assert "Con quanto anticipo vanno chieste le ferie?" in user
    assert user.index("Con quanto anticipo") < user.index("E in agosto?")  # context first


def test_without_a_previous_question_the_prompt_has_none():
    user = addressee.build_messages("chi sei?", None)[1]["content"]
    assert "chi sei?" in user and "precedente" not in user.lower()


def test_the_prompt_carries_the_previous_reply_between_the_old_question_and_the_new_one():
    # "non ci sono?" means nothing for the classifier alone, and after a question about commands it
    # sounded like a question about the assistant's own: the reply it reacts to says what it is.
    user = addressee.build_messages(
        "non ci sono?", "Quali comandi ha Zeta?", "Non ho trovato la risposta nei tuoi documenti."
    )[1]["content"]
    assert "Risposta precedente (solo contesto): Non ho trovato la risposta" in user
    assert (
        user.index("Quali comandi") < user.index("Risposta precedente") < user.index("non ci sono?")
    )


def test_the_previous_reply_is_cut_to_a_short_text():
    reply = "".join(str(i % 10) for i in range(400))
    user = addressee.build_messages("sicuro?", "Domanda?", reply)[1]["content"]
    assert reply[: addressee.REPLY_MAX] in user
    assert reply[: addressee.REPLY_MAX + 1] not in user


def test_without_a_previous_reply_the_prompt_has_none():
    user = addressee.build_messages("chi sei?", "Domanda?", None)[1]["content"]
    assert "Risposta precedente" not in user


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (ASSISTANT, "assistente"),
        (LIBRARY, "archivio"),
        (OTHER, "altro"),
        ('{"target": "Assistente"}', "altro"),
        ('{"target": "documenti"}', "altro"),
        ('{"target": ["assistente"]}', "altro"),
        ('["assistente"]', "altro"),
        ("assistente", "altro"),
        ("", "altro"),
    ],
)
def test_only_an_exact_value_counts_anything_else_is_altro(raw, expected):
    assert addressee.target(raw) == expected


def test_the_call_uses_the_short_timeout_and_the_schema():
    chat = ScriptedChat(addressee_replies=(ASSISTANT,))
    assert addressee.classify(chat, "chi sei?", None) == "assistente"
    [(messages, timeout)] = chat.addressee_calls
    assert timeout == addressee.TIMEOUT and "chi sei?" in messages[1]["content"]


@pytest.mark.parametrize(
    "error",
    [
        httpx.ReadTimeout("slow"),
        httpx.ConnectError("down"),
        ValueError("x"),
        KeyError("choices"),
        IndexError("empty choices"),
        RuntimeError("client has been closed"),  # outside any list of expected errors
        httpx.InvalidURL("bad"),  # not an httpx.HTTPError
    ],
)
def test_a_failed_call_means_the_normal_flow(error):
    chat = ScriptedChat(addressee_error=error)
    assert addressee.classify(chat, "chi sei?", None) == "altro"


def test_llama_chat_passes_the_timeout_of_the_call():
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["timeout"] = request.extensions["timeout"]
        return httpx.Response(200, json={"choices": [{"message": {"content": OTHER}}]})

    client = httpx.Client(transport=httpx.MockTransport(handler), base_url="http://127.0.0.1:8081")
    LlamaChat(client).complete_json([{"role": "user", "content": "x"}], addressee.SCHEMA, timeout=5)
    assert seen["timeout"]["read"] == 5
    LlamaChat(client).complete_json([{"role": "user", "content": "x"}], addressee.SCHEMA)
    assert seen["timeout"]["read"] == JSON_TIMEOUT.read


# --- over the API ------------------------------------------------------------------------------


def test_a_question_to_the_assistant_gets_its_reply_and_no_answer_is_generated(settings, embedder):
    chat = ScriptedChat("Sono un analista dati [1].", addressee_replies=(ASSISTANT,))
    with TestClient(create_app(settings, embedder, chat)) as client:
        _, conv_id = setup_conversation(client)
        events = ask(client, conv_id, "Di cosa ti occupi?")

        assert [kind for kind, _ in events] == ["final"]  # nothing was streamed
        assert events[-1][1]["content"] == ASSISTANT_INFO and events[-1][1]["citations"] == []
        assert chat.calls == []  # the answering model was never called
        stored = client.get(f"/api/conversations/{conv_id}").json()["messages"]
        assert [m["content"] for m in stored][-1] == ASSISTANT_INFO


def test_any_other_question_is_answered_as_before(settings, embedder):
    chat = ScriptedChat("La penale è del 2% [1].", addressee_replies=(OTHER,))
    with TestClient(create_app(settings, embedder, chat)) as client:
        _, conv_id = setup_conversation(client)
        events = ask(client, conv_id, "Puoi dirmi quanto è la penale?")
        assert events[-1][1]["content"] == "La penale è del 2% [1]."
        assert len(chat.calls) == 1


def test_a_failing_classification_does_not_stop_the_answer(settings, embedder):
    chat = ScriptedChat("La penale è del 2% [1].", addressee_error=httpx.ReadTimeout("slow"))
    with TestClient(create_app(settings, embedder, chat)) as client:
        _, conv_id = setup_conversation(client)
        events = ask(client, conv_id, "Quanto è la penale?")
        assert events[-1][1]["content"] == "La penale è del 2% [1]."


def test_the_classification_runs_while_the_search_does(settings):
    searching = threading.Event()

    class Embedder(FakeEmbedder):
        def embed(self, texts):
            searching.set()
            return super().embed(texts)

    class Chat(ScriptedChat):
        waited = None

        def complete_json(self, messages, schema, timeout=None):
            if "target" in schema.get("properties", {}):
                # sequential code would wait here for a search that has not started yet
                Chat.waited = searching.wait(timeout=2)
            return super().complete_json(messages, schema, timeout)

    chat = Chat("La penale è del 2% [1].", addressee_replies=(OTHER,))
    with TestClient(create_app(settings, Embedder(), chat)) as client:
        _, conv_id = setup_conversation(client)
        ask(client, conv_id, "Quanto è la penale?")
    assert Chat.waited is True


def test_a_search_error_does_not_hide_the_assistant_reply(settings):
    class Embedder(FakeEmbedder):
        fail = False

        def embed(self, texts):
            if self.fail:
                raise httpx.ConnectError("refused")
            return super().embed(texts)

    embedder = Embedder()
    chat = ScriptedChat("x [1].", addressee_replies=(ASSISTANT,))
    with TestClient(create_app(settings, embedder, chat)) as client:
        _, conv_id = setup_conversation(client)
        embedder.fail = True
        events = ask(client, conv_id, "chi sei?")
        assert events[-1] == ("final", events[-1][1]) and events[-1][1]["content"] == ASSISTANT_INFO


def test_a_search_error_still_shows_for_a_question_about_the_documents(settings):
    class Embedder(FakeEmbedder):
        fail = False

        def embed(self, texts):
            if self.fail:
                raise httpx.ConnectError("refused")
            return super().embed(texts)

    embedder = Embedder()
    with TestClient(create_app(settings, embedder, ScriptedChat("x [1]."))) as client:
        _, conv_id = setup_conversation(client)
        embedder.fail = True
        assert ask(client, conv_id, "Quanto è la penale?") == [
            ("error", "Modello di embedding non raggiungibile.")
        ]


def test_the_classification_and_the_sentinel_lead_to_the_same_reply(settings, embedder):
    from app import answer

    by_sentinel = answer.finalize("SU_DI_TE", [])
    chat = ScriptedChat("x [1].", addressee_replies=(ASSISTANT,))
    with TestClient(create_app(settings, embedder, chat)) as client:
        _, conv_id = setup_conversation(client)
        by_call = ask(client, conv_id, "chi sei?")[-1][1]
    assert by_sentinel.text == by_call["content"] == ASSISTANT_INFO
    assert by_sentinel.citations == [] and by_call["citations"] == []


def test_the_classifier_sees_the_last_question_even_when_its_turn_was_dropped(settings, embedder):
    chat = ScriptedChat("x [1].", addressee_replies=(ASSISTANT, OTHER))
    with TestClient(create_app(settings, embedder, chat)) as client:
        _, conv_id = setup_conversation(client)
        ask(client, conv_id, "chi sei?")  # for the assistant: its turn leaves the history
        ask(client, conv_id, "E tu?")
        second = chat.addressee_calls[-1][0][1]["content"]
        assert "Domanda precedente (solo contesto): chi sei?" in second


def test_the_classifier_sees_the_reply_to_the_last_question(settings, embedder):
    chat = ScriptedChat("La penale è del 2% [1].", addressee_replies=(OTHER, OTHER))
    with TestClient(create_app(settings, embedder, chat)) as client:
        _, conv_id = setup_conversation(client)
        ask(client, conv_id, "Quanto è la penale?")
        ask(client, conv_id, "sicuro?")
        second = chat.addressee_calls[-1][0][1]["content"]
        # The reply as the model sees it in the history: without its [n] markers.
        assert "Risposta precedente (solo contesto): La penale è del 2%." in second


# --- questions about the library (FR-24) -------------------------------------------------------


@pytest.mark.parametrize(
    "question",
    ["Quanti documenti ci sono?", "che file hai?", "quanti PDF ti ho dato?", "elencami i caricati"],
)
def test_archivio_needs_a_word_about_the_library(question):
    chat = ScriptedChat(addressee_replies=(LIBRARY,))
    assert addressee.classify(chat, question, None) == "archivio"


@pytest.mark.parametrize("question", ["sicuro?", "non ci sono?", "E con quale preavviso?"])
def test_archivio_on_a_question_with_no_such_word_is_altro(question):
    # measured: without this check, 12 of 18 reactions to a refusal were sent to the list
    chat = ScriptedChat(addressee_replies=(LIBRARY,))
    assert addressee.classify(chat, question, "Qual è il codice IBAN?") == "altro"


def test_the_prompt_names_the_library_category():
    assert '"archivio"' in addressee.SYSTEM_PROMPT and "Quanti documenti" in addressee.SYSTEM_PROMPT


@pytest.mark.parametrize(
    "question",
    [
        "in quale documento si parla della penale?",
        "quale documento parla delle ferie?",
        "in quale file trovo il budget del progetto?",
        "c'è un file che menziona Elena Marchi?",
        "ci sono documenti che parlano di rimborsi?",
    ],
)
def test_archivio_on_a_question_asking_which_document_says_something_is_altro(question):
    # measured: "in quale file trovo il budget del progetto?" got the list in 5 of 5 runs. Only a
    # question that asks which document holds something is overruled ("cosa trattano i
    # documenti?" is left to the classifier: review of task I).
    chat = ScriptedChat(addressee_replies=(LIBRARY,))
    assert addressee.classify(chat, question, None) == "altro"


@pytest.mark.parametrize(
    "question",
    ["mi dici quanti documenti ci sono?", "quante pagine ha il contratto?", "che file hai?"],
)
def test_a_library_question_with_no_content_verb_stays_archivio(question):
    chat = ScriptedChat(addressee_replies=(LIBRARY,))
    assert addressee.classify(chat, question, None) == "archivio"


@pytest.mark.parametrize(
    "question",
    [
        # from the review of task I: library questions with a content verb in them
        "quante pagine contiene il contratto?",
        "quanti documenti contiene la libreria?",
        "quali file si trovano nell'archivio?",
        "dove trovo la lista dei documenti?",
        "mi spieghi quali documenti hai?",
        "di quali documenti stiamo parlando?",
        "sono contento: quanti file ho caricato?",
    ],
)
def test_a_library_question_with_a_content_verb_stays_archivio(question):
    chat = ScriptedChat(addressee_replies=(LIBRARY,))
    assert addressee.classify(chat, question, None) == "archivio"


@pytest.mark.parametrize("question", ["Quanto costa il filetto?", "Chi ha documentato il bug?"])
def test_library_words_are_whole_words(question):
    chat = ScriptedChat(addressee_replies=(LIBRARY,))
    assert addressee.classify(chat, question, None) == "altro"
