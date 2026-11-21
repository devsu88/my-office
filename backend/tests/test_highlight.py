"""Supporting sentences (FR-22): splitting, claims, picks, and the model call. No models."""

import json

import httpx
import pytest

from app import highlight
from app.answer import Answer, Citation
from app.llm import LlamaChat
from tests.conftest import ScriptedChat


def sentences(text: str) -> list[str]:
    return [text[start:end] for start, end in highlight.split_sentences(text)]


# --- splitting the chunk into sentences --------------------------------------------------------


def test_splits_plain_sentences_and_keeps_offsets_exact():
    text = "Il contratto dura 24 mesi. Si rinnova ogni anno! Si può recedere?"
    assert sentences(text) == [
        "Il contratto dura 24 mesi.",
        "Si rinnova ogni anno!",
        "Si può recedere?",
    ]
    for start, end in highlight.split_sentences(text):
        assert text[start:end] == text[start:end].strip()


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        # company forms and abbreviations are not sentence ends
        (
            "Fornitore: Officine Fittizie S.r.l., via dei Mille 12, 40121 Bologna. "
            "Cliente: Rossi S.p.A. via Emilia 200.",
            [
                "Fornitore: Officine Fittizie S.r.l., via dei Mille 12, 40121 Bologna.",
                "Cliente: Rossi S.p.A. via Emilia 200.",
            ],
        ),
        # amounts, dates and "n. 47"
        (
            "Il totale è 1.830,00 euro. Pagamento entro 30 giorni.",
            ["Il totale è 1.830,00 euro.", "Pagamento entro 30 giorni."],
        ),
        (
            "FATTURA N. 47 del 12/03/2026. Intervento eseguito il 5 marzo 2026.",
            ["FATTURA N. 47 del 12/03/2026.", "Intervento eseguito il 5 marzo 2026."],
        ),
        # an article or point heading stays with its body
        (
            "Art. 3 - Durata. Il contratto dura 24 mesi. "
            "Art. 4 - Recesso. Si recede con 90 giorni.",
            [
                "Art. 3 - Durata. Il contratto dura 24 mesi.",
                "Art. 4 - Recesso. Si recede con 90 giorni.",
            ],
        ),
        (
            "Punto 1. Il consiglio approva il bilancio. Punto 2. Si rinvia la decisione.",
            ["Punto 1. Il consiglio approva il bilancio.", "Punto 2. Si rinvia la decisione."],
        ),
        # an article that is a whole short sentence is not a heading when another article follows
        (
            "Art. 5 - I prezzi restano fissi. Art. 6 - Penali del 5% sul ritardo. "
            "Art. 7 - Foro di Bologna.",
            [
                "Art. 5 - I prezzi restano fissi.",
                "Art. 6 - Penali del 5% sul ritardo.",
                "Art. 7 - Foro di Bologna.",
            ],
        ),
        # list items and blank lines are boundaries, a single line break is not
        (
            "- Responsabile: Giulia Verdi\n- Budget: 45.000 euro",
            ["- Responsabile: Giulia Verdi", "- Budget: 45.000 euro"],
        ),
        # the ingestion flattens line breaks: a list item after a period still starts a sentence
        (
            "Obiettivo: digitalizzare l'archivio. - Budget approvato: 45.000 euro. "
            "- Scadenza: 30 giugno 2026.",
            [
                "Obiettivo: digitalizzare l'archivio.",
                "- Budget approvato: 45.000 euro.",
                "- Scadenza: 30 giugno 2026.",
            ],
        ),
        (
            "Prima parte\ndella stessa frase. Seconda.",
            ["Prima parte\ndella stessa frase.", "Seconda."],
        ),
        (
            "Primo paragrafo senza punto\n\nSecondo paragrafo",
            ["Primo paragrafo senza punto", "Secondo paragrafo"],
        ),
        # no final period
        ("Una frase. Senza punto finale", ["Una frase.", "Senza punto finale"]),
    ],
)
def test_italian_sentence_splitting(text, expected):
    assert sentences(text) == expected


def test_empty_and_blank_text_have_no_sentences():
    assert highlight.split_sentences("") == []
    assert highlight.split_sentences("  \n\n ") == []


def test_offsets_are_converted_to_utf16_for_the_browser():
    text = "😀 Sì. Ok."  # the emoji is one code point but two UTF-16 code units
    spans = highlight.split_sentences(text)
    assert [text[s:e] for s, e in spans] == ["😀 Sì.", "Ok."]
    assert highlight.utf16_spans(text, spans) == [(0, 6), (7, 10)]


# --- which answer sentences cite which source --------------------------------------------------


def test_claims_are_the_answer_sentences_that_cite_each_source_without_markers():
    answer_text = (
        "Il contratto dura 24 mesi [1]. Il preavviso è di 90 giorni [2]. Si rinnova [1][3]."
    )
    assert highlight.claims_by_citation(answer_text) == {
        1: "Il contratto dura 24 mesi. Si rinnova.",
        2: "Il preavviso è di 90 giorni.",
        3: "Si rinnova.",
    }


def test_an_answer_without_markers_has_no_claims():
    assert highlight.claims_by_citation("Non so.") == {}


def test_a_marker_before_the_full_stop_is_handled():
    assert highlight.claims_by_citation("Dura 24 mesi [1]. Altro.") == {1: "Dura 24 mesi."}


# --- the prompt: sentences first, then the claim -----------------------------------------------


def test_prompt_numbers_the_sentences_before_the_claim():
    messages = highlight.build_messages(["Prima frase.", "Seconda frase."], "La seconda dice così.")
    assert [m["role"] for m in messages] == ["system", "user"]
    user = messages[1]["content"]
    assert user.index("1) Prima frase.") < user.index("2) Seconda frase.")
    assert user.index("2) Seconda frase.") < user.index("La seconda dice così.")
    assert "sentences" in user  # names the key the JSON schema asks for


def test_the_schema_asks_for_at_most_two_sentence_numbers():
    schema = highlight.SCHEMA
    assert schema["required"] == ["sentences"] and schema["additionalProperties"] is False
    assert schema["properties"]["sentences"]["maxItems"] == 2


# --- reading the model's reply -----------------------------------------------------------------


@pytest.mark.parametrize(
    ("raw", "count", "expected"),
    [
        ('{"sentences": [2]}', 3, [2]),
        ('{"sentences": [3, 1]}', 3, [1, 3]),
        ('{"sentences": [0, 4, 2]}', 3, [2]),  # out of range dropped
        ('{"sentences": [2, 2]}', 3, [2]),  # duplicates
        ('{"sentences": [3, 1, 2]}', 3, [1, 3]),  # at most 2, the model's first two
        ('{"sentences": []}', 3, []),
        ('{"sentences": [true, "2", 2.0, -1]}', 3, []),  # not integers
        ('{"sentences": "2"}', 3, []),
        ("[2]", 3, []),
        ("not json", 3, []),
        ("", 3, []),
    ],
)
def test_parse_picks_keeps_only_valid_sentence_numbers(raw, count, expected):
    assert highlight.parse_picks(raw, count) == expected


# --- the measurement reference: the most similar sentence --------------------------------------

CONTRACT = [
    "Art. 3 - Durata. Il contratto ha una durata di 24 mesi.",
    "Art. 4 - Recesso. Ciascuna parte può recedere con un preavviso di 90 giorni.",
    "Art. 5 - Prezzi. I prezzi del listino restano fissi per 12 mesi.",
]


def test_overlap_pick_chooses_the_sentence_sharing_the_most_content_words():
    assert highlight.overlap_pick("Il preavviso di recesso è di 90 giorni.", CONTRACT) == [2]
    assert highlight.overlap_pick("I prezzi restano fissi per 12 mesi.", CONTRACT) == [3]


def test_overlap_pick_matches_amounts_as_whole_tokens_and_ignores_stopwords():
    parts = ["Il costo è di 6.500 euro.", "Il termine è di 10 settimane."]
    assert highlight.overlap_pick("Costano 6.500 euro.", parts) == [1]
    assert highlight.overlap_pick("Il di è la e.", parts) == []  # stopwords only: no pick


# --- the whole step: one short model call per cited source -------------------------------------

EXCERPT = (
    "Art. 3 - Durata. Il contratto dura 24 mesi. "
    "Art. 4 - Recesso. Il preavviso è di 90 giorni. "
    "Art. 5 - Prezzi. I prezzi restano fissi."
)


def citation(n: int, excerpt: str = EXCERPT) -> Citation:
    return Citation(n=n, document_id=n, document_name=f"doc{n}.pdf", page=1, excerpt=excerpt)


def answer_with(*citations: Citation, text: str = "Il preavviso è di 90 giorni [1].") -> Answer:
    return Answer(text, list(citations))


def test_pick_spans_marks_the_sentence_the_model_chose():
    chat = ScriptedChat(json_replies=('{"sentences": [2]}',))
    spans = highlight.pick_spans(answer_with(citation(1)), chat)

    [(start, end)] = spans[1]
    assert EXCERPT[start:end] == "Art. 4 - Recesso. Il preavviso è di 90 giorni."
    [call] = chat.json_calls
    assert "Il preavviso è di 90 giorni." in call[1]["content"]  # the claim, markers removed
    assert "[1]" not in call[1]["content"]


def test_one_call_per_cited_source_each_with_its_own_claim():
    chat = ScriptedChat(json_replies=('{"sentences": [1]}', '{"sentences": [3]}'))
    text = "Il contratto dura 24 mesi [1]. I prezzi restano fissi [2]."
    spans = highlight.pick_spans(answer_with(citation(1), citation(2), text=text), chat)

    assert set(spans) == {1, 2} and len(chat.json_calls) == 2
    assert "Il contratto dura 24 mesi." in chat.json_calls[0][1]["content"]
    assert "I prezzi restano fissi." in chat.json_calls[1][1]["content"]
    # (the excerpt itself holds that sentence: compare the claim line)
    assert 'dimostrare: "I prezzi restano fissi."' not in chat.json_calls[0][1]["content"]


def test_a_failed_call_leaves_that_citation_whole_and_the_others_marked():
    class FlakyChat(ScriptedChat):
        def complete_json(self, messages, schema):
            if not self.json_calls:
                self.json_calls.append(messages)
                raise httpx.ReadTimeout("slow")
            return super().complete_json(messages, schema)

    chat = FlakyChat(json_replies=('{"sentences": [2]}',))
    text = "Il preavviso è di 90 giorni [1]. I prezzi restano fissi [2]."
    spans = highlight.pick_spans(answer_with(citation(1), citation(2), text=text), chat)

    assert set(spans) == {2}


@pytest.mark.parametrize("error", [KeyError("choices"), IndexError("list"), ValueError("not json")])
def test_a_malformed_server_reply_leaves_only_that_citation_whole(error):
    class BrokenOnce(ScriptedChat):
        def complete_json(self, messages, schema):
            if not self.json_calls:
                self.json_calls.append(messages)
                raise error
            return super().complete_json(messages, schema)

    chat = BrokenOnce(json_replies=('{"sentences": [2]}',))
    text = "Il preavviso è di 90 giorni [1]. I prezzi restano fissi [2]."
    spans = highlight.pick_spans(answer_with(citation(1), citation(2), text=text), chat)

    assert set(spans) == {2}  # the earlier failure does not discard the later pick


@pytest.mark.parametrize("reply", ["not json", '{"sentences": []}', '{"sentences": [9]}'])
def test_no_valid_pick_means_no_spans(reply):
    chat = ScriptedChat(json_replies=(reply,))
    assert highlight.pick_spans(answer_with(citation(1)), chat) == {}


def test_a_chunk_of_one_sentence_needs_no_call_and_no_spans():
    chat = ScriptedChat()
    one = citation(1, "Un'unica frase nel passaggio.")
    assert highlight.pick_spans(answer_with(one), chat) == {}
    assert chat.json_calls == []


def test_picking_every_sentence_is_the_same_as_the_whole_passage():
    two = citation(1, "Prima frase. Seconda frase.")
    chat = ScriptedChat(json_replies=('{"sentences": [1, 2]}',))
    assert highlight.pick_spans(answer_with(two), chat) == {}


def test_a_citation_no_answer_sentence_cites_gets_no_call():
    chat = ScriptedChat()
    assert (
        highlight.pick_spans(answer_with(citation(1), text="Risposta senza marcatori."), chat) == {}
    )
    assert chat.json_calls == []


# --- the real model client ---------------------------------------------------------------------


def test_llama_chat_complete_json_sends_the_schema_and_returns_the_content():
    sent = {}

    def handler(request: httpx.Request) -> httpx.Response:
        sent.update(json.loads(request.content))
        return httpx.Response(
            200, json={"choices": [{"message": {"content": '{"sentences": [2]}'}}]}
        )

    client = httpx.Client(transport=httpx.MockTransport(handler), base_url="http://127.0.0.1:8081")
    messages = [{"role": "user", "content": "ciao"}]
    reply = LlamaChat(client).complete_json(messages, highlight.SCHEMA)

    assert reply == '{"sentences": [2]}'
    assert sent["messages"] == messages and sent.get("stream") in (None, False)
    assert sent["temperature"] == 0
    assert sent["chat_template_kwargs"] == {"enable_thinking": False}
    assert sent["response_format"]["type"] == "json_schema"
    assert sent["response_format"]["json_schema"]["schema"] == highlight.SCHEMA
