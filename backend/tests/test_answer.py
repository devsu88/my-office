import json
from datetime import date

import httpx
import pytest
from fastapi.testclient import TestClient

from app import answer
from app.llm import LlamaChat
from app.main import create_app
from app.search import Hit
from tests.conftest import ScriptedChat, upload_and_wait


def hits(n: int = 6) -> list[Hit]:
    return [
        Hit(chunk_id=100 + i, document_id=i, document_name=f"doc{i}.pdf", page=i + 10,
            text=f"testo della fonte {i}", score=1 / (61 + i))
        for i in range(1, n + 1)
    ]  # fmt: skip


def run(chat, question="Qual è il totale?", sources=None):
    events = list(answer.answer_events(question, hits() if sources is None else sources, chat))
    kinds = [kind for kind, _ in events]
    assert kinds.count("final") + kinds.count("error") == 1 and kinds[-1] in {"final", "error"}
    return events


def final(events) -> answer.Answer:
    kind, payload = events[-1]
    assert kind == "final"
    return payload


# --- prompt ------------------------------------------------------------------------------------


def test_prompt_numbers_sources_with_file_and_page_and_asks_for_italian():
    messages = answer.build_messages("Qual è il totale?", hits(2))
    system, user = messages
    assert system["role"] == "system" and user["role"] == "user"
    assert "italiano" in system["content"] and answer.SENTINEL in system["content"]
    assert "[1] doc1.pdf, pagina 11\ntesto della fonte 1" in user["content"]
    assert "[2] doc2.pdf, pagina 12\ntesto della fonte 2" in user["content"]
    assert user["content"].endswith(f"Domanda: Qual è il totale?\n\n{answer.CITATION_REMINDER}")


# --- AC-5: citations ---------------------------------------------------------------------------


def test_ac5_valid_markers_become_citations_and_out_of_range_ones_are_dropped():
    chat = ScriptedChat("Il totale è 1.830 euro [1].", " La penale è del 2% [3]", "[9].")
    events = run(chat)
    assert [payload for kind, payload in events if kind == "token"] == list(chat.tokens)
    result = final(events)
    assert result.text == "Il totale è 1.830 euro [1]. La penale è del 2% [3]."
    assert [(c.n, c.document_id, c.document_name, c.page) for c in result.citations] == [
        (1, 1, "doc1.pdf", 11),
        (3, 3, "doc3.pdf", 13),
    ]
    assert result.citations[0].excerpt == "testo della fonte 1"


def test_grouped_and_repeated_markers_are_normalized():
    result = final(run(ScriptedChat("Vale [1, 3, 7] e anche [3].")))
    assert result.text == "Vale [1][3] e anche [3]."
    assert [c.n for c in result.citations] == [1, 3]


def test_think_blocks_are_stripped_before_parsing():
    result = final(run(ScriptedChat("<think>forse [5]</think>", "Il totale è 10 euro [2].")))
    assert result.text == "Il totale è 10 euro [2]."
    assert [c.n for c in result.citations] == [2]


# --- AC-6: the exact no-answer reply -----------------------------------------------------------


def test_ac6_no_retrieved_chunks_gives_no_answer_without_calling_the_model():
    chat = ScriptedChat("non dovrebbe essere chiamato [1]")
    result = final(run(chat, sources=[]))
    assert (result.text, result.citations) == (answer.NO_ANSWER, [])
    assert chat.calls == []


@pytest.mark.parametrize(
    "tokens",
    [
        (answer.SENTINEL,),
        ("Non lo so. ", answer.SENTINEL, " [1]"),
        ("Il totale è 10 euro.",),  # no citation at all
        ("Il totale è 10 euro [7][0].",),  # only out-of-range citations
        ("<think>ragiono a lungo [1]",),  # unterminated thinking, nothing else
    ],
)
def test_ac6_sentinel_or_no_valid_citation_gives_no_answer(tokens):
    result = final(run(ScriptedChat(*tokens)))
    assert (result.text, result.citations) == (answer.NO_ANSWER, [])


# --- failures ----------------------------------------------------------------------------------


def test_chat_failure_mid_stream_yields_an_italian_error_event():
    events = run(ScriptedChat("Il totale", " è", fail_after=1))
    assert events[-1] == ("error", "Modello di chat non raggiungibile.")


# --- llama-server chat client ------------------------------------------------------------------


def test_llama_chat_streams_content_deltas_with_thinking_disabled():
    sent = {}

    def handler(request: httpx.Request) -> httpx.Response:
        sent.update(json.loads(request.content))
        chunks = [
            {"choices": [{"delta": {"role": "assistant"}}]},
            {"choices": [{"delta": {"reasoning_content": "hmm"}}]},
            {"choices": [{"delta": {"content": "Ciao"}}]},
            {"choices": [{"delta": {"content": " [1]."}}]},
            {"choices": [{"delta": {}, "finish_reason": "stop"}]},
        ]
        body = "".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n"
        return httpx.Response(200, text=body, headers={"content-type": "text/event-stream"})

    client = httpx.Client(transport=httpx.MockTransport(handler), base_url="http://127.0.0.1:8081")
    messages = [{"role": "user", "content": "ciao"}]
    assert list(LlamaChat(client).stream(messages)) == ["Ciao", " [1]."]
    assert sent["stream"] is True
    assert sent["messages"] == messages
    assert sent["chat_template_kwargs"] == {"enable_thinking": False}


# --- answers are plain text (the UI shows them as is) ------------------------------------------


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (
            "Il rimborso è di **0,42 euro al chilometro** [1].",
            "Il rimborso è di 0,42 euro al chilometro [1].",
        ),
        ("### Risposta\nIl totale è __1.830 euro__ [1].", "Risposta\nIl totale è 1.830 euro [1]."),
        ("È *importante*: paga entro `30 giorni` [1].", "È importante: paga entro 30 giorni [1]."),
        # look-alikes and lists stay as they are
        ("- voce uno [1]\n- vale 2 * 3 per nome_file_v2 [2]", None),
    ],
)
def test_markdown_formatting_is_removed_from_the_final_answer(raw, expected):
    assert answer.finalize(raw, hits()).text == (expected or raw)


# --- current-date anchoring (D8) ---------------------------------------------------------------


@pytest.mark.parametrize(
    ("day", "expected"),
    [
        (date(2026, 12, 14), "lunedì 14 dicembre 2026"),
        (date(2027, 1, 3), "domenica 3 gennaio 2027"),
        (date(2026, 5, 1), "venerdì 1 maggio 2026"),
    ],
)
def test_format_italian_date_uses_italian_weekday_and_month_independent_of_os_locale(day, expected):
    assert answer.format_italian_date(day) == expected


def test_build_messages_injects_and_updates_non_citable_current_date():
    msg_dec = answer.build_messages("La fattura è scaduta?", hits(2), today=date(2026, 12, 14))
    sys_dec = msg_dec[0]["content"]
    assert "lunedì 14 dicembre 2026" in sys_dec
    assert "non è una fonte citabile" in sys_dec.lower()

    msg_jan = answer.build_messages("La fattura è scaduta?", hits(2), today=date(2027, 1, 5))
    sys_jan = msg_jan[0]["content"]
    assert "martedì 5 gennaio 2027" in sys_jan
    assert "lunedì 14 dicembre 2026" not in sys_jan


def test_app_injects_today_fn_and_rejects_uncited_date_only_reply(settings, embedder):
    from tests.test_conversations import ask

    chat = ScriptedChat("Oggi è lunedì 14 dicembre 2026.")
    with TestClient(
        create_app(settings, embedder, chat, today_fn=lambda: date(2026, 12, 14))
    ) as client:
        upload_and_wait(client, "fattura.txt", b"Fattura n. 1 del 12/03/2026, scadenza 30 giorni.")
        conv_id = client.post("/api/conversations").json()["id"]
        events = ask(client, conv_id, "Che giorno è oggi?")

    assert "lunedì 14 dicembre 2026" in chat.calls[0][0]["content"]
    final_msg = events[-1][1]
    assert final_msg["kind"] == "no_answer"
    assert final_msg["content"] == answer.NO_ANSWER
    assert final_msg["citations"] == []
