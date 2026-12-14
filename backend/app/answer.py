"""Grounded answers: prompt with numbered sources, stream, then resolve citations (FR-11…13)."""

import inspect
import logging
import re
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Literal

import httpx

from app.llm import CancelToken, ChatModel, model_error_message
from app.search import Hit

log = logging.getLogger(__name__)

NO_ANSWER = "Non ho trovato la risposta nei tuoi documenti."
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
# The model never writes these replies: it answers with one of the sentinels (FR-13, FR-23).
SENTINEL = "NESSUNA_RISPOSTA"
OFF_TOPIC_SENTINEL = "FUORI_CONTESTO"
ASSISTANT_SENTINEL = "SU_DI_TE"
GREETING_SENTINEL = "SALUTO"

SYSTEM_PROMPT = f"""\
Sei un assistente che risponde a domande sui documenti dell'utente.
Regole:
- Rispondi sempre in italiano, in modo breve e preciso.
- Usa solo le informazioni delle fonti numerate che ricevi, mai conoscenze esterne.
- Dopo ogni affermazione cita la fonte con il suo numero tra parentesi quadre,
  ad esempio [1] o [2][3].
- Se la domanda riguarda i documenti ma le fonti non contengono la risposta, rispondi
  soltanto: {SENTINEL}
- Se la domanda è rivolta a te (chi sei, cosa sai fare, come puoi aiutare, come funzioni,
  perché non rispondi), rispondi soltanto: {ASSISTANT_SENTINEL}. Le domande in seconda persona
  ("tu", "puoi", "sai") riguardano sempre te, mai le persone citate nei documenti. In quel caso
  non descrivere te stesso con parole tue e non usare le fonti: scrivi solo {ASSISTANT_SENTINEL}.
- Se la domanda non ha a che fare con i contenuti dei documenti (cultura generale, attualità,
  richieste di altro tipo), rispondi soltanto: {OFF_TOPIC_SENTINEL}
- Se il messaggio è solo un saluto o un ringraziamento, rispondi soltanto: {GREETING_SENTINEL}"""

# Repeated after the question: with chat history (whose answers have no markers) the 4B model
# otherwise often drops the citations (a follow-up: ~1/8 → 18/20 cited with it; follow-ups cited
# 75/75 with the four sentinels in it, plan tasks D and E).
CITATION_REMINDER = (
    "Rispondi solo con le fonti qui sopra e cita ogni affermazione con [n]. "
    f"Se le fonti non contengono la risposta, scrivi soltanto {SENTINEL}; "
    f"se la domanda è rivolta a te, {ASSISTANT_SENTINEL}; "
    f"se la domanda non riguarda i documenti, {OFF_TOPIC_SENTINEL}; "
    f"se è solo un saluto, {GREETING_SENTINEL}."
)

THINK_BLOCK = re.compile(r"<think>.*?(?:</think>|$)", re.DOTALL)
MARKER_GROUP = re.compile(r"\[(\d+(?:\s*,\s*\d+)*)\]")
SPACE_BEFORE_PUNCT = re.compile(r"[ \t]+([.,;:!?])")
MULTI_SPACE = re.compile(r"[ \t]{2,}")

# The UI shows answers as plain text, but the model copies markdown from the sources. Remove
# emphasis, headings and inline code; keep list markers and look-alikes such as "2 * 3".
MARKDOWN = [
    (re.compile(r"(\*\*|__)(?=\S)(.+?)(?<=\S)\1"), r"\2"),  # **bold**, __bold__
    (re.compile(r"(?<![\w*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\w*])"), r"\1"),  # *italic*
    (re.compile(r"(?<!\w)_(?=\S)([^_\n]+?)(?<=\S)_(?!\w)"), r"\1"),  # _italic_
    (re.compile(r"`([^`\n]+)`"), r"\1"),  # `code`
    (re.compile(r"^#{1,6}[ \t]+", re.MULTILINE), ""),  # # heading
]


MessageKind = Literal[
    "answer", "no_answer", "off_topic", "library", "greeting", "info", "interrupted"
]


@dataclass(frozen=True)
class Citation:
    n: int  # the [n] marker in the answer text
    document_id: int
    document_name: str
    page: int
    excerpt: str
    spans: list[list[int]] = field(default_factory=list)  # FR-22; filled after `final`


@dataclass(frozen=True)
class Answer:
    text: str
    citations: list[Citation]
    kind: MessageKind = "answer"


NO_ANSWER_REPLY = Answer(NO_ANSWER, [], "no_answer")
OFF_TOPIC_REPLY = Answer(OFF_TOPIC, [], "off_topic")
GREETING_REPLY = Answer(GREETING, [], "greeting")
ASSISTANT_INFO_REPLY = Answer(ASSISTANT_INFO, [], "info")
# Checked in this order when a reply holds more than one sentinel.
SENTINEL_REPLIES = [
    (SENTINEL, NO_ANSWER_REPLY),
    (ASSISTANT_SENTINEL, ASSISTANT_INFO_REPLY),
    (OFF_TOPIC_SENTINEL, OFF_TOPIC_REPLY),
    (GREETING_SENTINEL, GREETING_REPLY),
]

Event = (
    tuple[Literal["token"], str] | tuple[Literal["final"], Answer] | tuple[Literal["error"], str]
)


_ITALIAN_WEEKDAYS = (
    "lunedì",
    "martedì",
    "mercoledì",
    "giovedì",
    "venerdì",
    "sabato",
    "domenica",
)
_ITALIAN_MONTHS = (
    "",
    "gennaio",
    "febbraio",
    "marzo",
    "aprile",
    "maggio",
    "giugno",
    "luglio",
    "agosto",
    "settembre",
    "ottobre",
    "novembre",
    "dicembre",
)


def local_today() -> date:
    """Return today's date in the machine's local timezone."""
    return datetime.now().astimezone().date()


def format_italian_date(day: date) -> str:
    """Format a calendar date in Italian without relying on OS locale settings."""
    return f"{_ITALIAN_WEEKDAYS[day.weekday()]} {day.day} {_ITALIAN_MONTHS[day.month]} {day.year}"


def build_system_prompt(today: date) -> str:
    """Build the system prompt with a non-citable local-date anchor for deadline checks."""
    return (
        f"{SYSTEM_PROMPT}\n"
        "Data odierna (solo riferimento temporale, non è una fonte citabile): "
        f"{format_italian_date(today)}.\n"
        "- Usa la data odierna solo per valutare date o scadenze di calendario esplicite presenti "
        "nelle fonti numerate (ad esempio se una scadenza è già passata, è oggi o è futura), "
        "citando sempre la fonte con [n]. Se la fonte indica solo un termine relativo senza una "
        "data di calendario di partenza, non dedurre se è scaduto: rispondi soltanto "
        f"{SENTINEL}.\n"
        "- Se la domanda chiede solo che giorno è oggi o informazioni non presenti nelle fonti, "
        f"non usare la data odierna per rispondere: scrivi soltanto {OFF_TOPIC_SENTINEL} "
        f"(se fuori tema) oppure {SENTINEL} (se riguarda i documenti ma manca la data)."
    )


def strip_markers(text: str) -> str:
    """Remove [n] markers, e.g. from past answers whose sources were numbered differently."""
    return _tidy(MARKER_GROUP.sub("", text))


def _tidy(text: str) -> str:
    return MULTI_SPACE.sub(" ", SPACE_BEFORE_PUNCT.sub(r"\1", text)).strip()


def build_messages(
    question: str,
    hits: list[Hit],
    history: Sequence[dict] = (),
    *,
    today: date | None = None,
) -> list[dict]:
    """System prompt, then past turns (plain role/content dicts), then sources + question."""
    sources = "\n\n".join(
        f"[{n}] {hit.document_name}, pagina {hit.page}\n{hit.text}"
        for n, hit in enumerate(hits, start=1)
    )
    return [
        {"role": "system", "content": build_system_prompt(today or local_today())},
        *history,
        {
            "role": "user",
            "content": f"Fonti:\n\n{sources}\n\nDomanda: {question}\n\n{CITATION_REMINDER}",
        },
    ]


def _cited(text: str, sources: int) -> bool:
    """True when the text has a marker that points at one of the numbered sources."""
    return any(
        1 <= int(n) <= sources for group in MARKER_GROUP.findall(text) for n in group.split(",")
    )


def finalize(raw: str, hits: list[Hit]) -> Answer:
    """Clean the streamed text and resolve its [n] markers against the numbered sources."""
    text = THINK_BLOCK.sub("", raw).strip()
    if not text:
        return NO_ANSWER_REPLY
    if SENTINEL in text:
        return NO_ANSWER_REPLY
    # The greeting and off-topic words are plain Italian in capitals: a source heading quoted in a
    # cited answer, or a stray one after a real answer, must not discard that answer.
    if not _cited(text, len(hits)):
        for sentinel, reply in SENTINEL_REPLIES[1:]:
            if sentinel in text:
                return reply
    for pattern, replacement in MARKDOWN:
        text = pattern.sub(replacement, text)

    used: list[int] = []

    def keep_valid(match: re.Match) -> str:
        valid = [n for n in map(int, match.group(1).split(",")) if 1 <= n <= len(hits)]
        used.extend(n for n in valid if n not in used)
        return "".join(f"[{n}]" for n in dict.fromkeys(valid))

    text = MARKER_GROUP.sub(keep_valid, text)
    if not used:
        return NO_ANSWER_REPLY
    text = _tidy(text)
    citations = [
        Citation(n, hits[n - 1].document_id, hits[n - 1].document_name, hits[n - 1].page,
                 hits[n - 1].text)
        for n in used
    ]  # fmt: skip
    return Answer(text, citations)


def finalize_interrupted(raw: str) -> Answer | None:
    """Clean a partially streamed answer when generation was stopped by the user (C3 / FR-28).

    Returns an Answer with `kind="interrupted"` and no citations, or None when nothing usable
    was streamed yet."""
    text = THINK_BLOCK.sub("", raw).strip()
    for sentinel, _ in SENTINEL_REPLIES:
        text = text.replace(sentinel, "")
    for pattern, replacement in MARKDOWN:
        text = pattern.sub(replacement, text)
    text = strip_markers(text)
    if not text:
        return None
    return Answer(text, [], "interrupted")


def answer_events(
    question: str,
    hits: list[Hit],
    chat: ChatModel,
    history: Sequence[dict] = (),
    *,
    cancel: CancelToken | None = None,
    today: date | None = None,
) -> Iterator[Event]:
    """Yield `token` events while the model streams, then exactly one `final` or `error`.

    When `cancel` is triggered mid-stream, the upstream stream is closed and no `final` is emitted.
    """
    if not hits:
        if cancel is not None and cancel.cancelled:
            return
        yield "final", NO_ANSWER_REPLY
        return
    if cancel is not None and cancel.cancelled:
        return
    parts: list[str] = []
    messages = build_messages(question, hits, history, today=today)
    params = inspect.signature(chat.stream).parameters
    raw_stream = (
        chat.stream(messages, cancel=cancel) if "cancel" in params else chat.stream(messages)
    )
    try:
        for token in raw_stream:
            if cancel is not None and cancel.cancelled:
                return
            parts.append(token)
            yield "token", token
    except httpx.HTTPError as exc:
        if cancel is not None and cancel.cancelled:
            return
        log.warning("Chat request failed: %r", exc)
        yield "error", model_error_message(exc, "chat")
        return
    finally:
        close = getattr(raw_stream, "close", None)
        if callable(close):
            close()
    if cancel is not None and cancel.cancelled:
        return
    yield "final", finalize("".join(parts), hits)
