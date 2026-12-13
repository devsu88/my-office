"""Supporting sentences (FR-22): which sentence of a cited chunk supports the claim citing it.

The model never copies text. The chunk is split into numbered sentences, the model answers with
sentence numbers under a JSON schema, and the server keeps only valid ones. The result is a hint
about support, not proof of what the model used; any failure leaves the whole passage."""

import inspect
import json
import logging
import re
import unicodedata

import httpx

from app.answer import MARKER_GROUP, Answer, strip_markers
from app.llm import CancelToken, ChatModel

log = logging.getLogger(__name__)

MAX_PICKS = 2

SCHEMA = {
    "type": "object",
    "properties": {
        "sentences": {
            "type": "array",
            "items": {"type": "integer", "minimum": 1},
            "maxItems": MAX_PICKS,
        }
    },
    "required": ["sentences"],
    "additionalProperties": False,
}

SYSTEM_PROMPT = (
    "Sei un revisore di citazioni. Ricevi le frasi numerate di un testo e un'affermazione. "
    "Scegli la frase del testo che dimostra l'affermazione. Rispondi solo con JSON."
)

# --- splitting into sentences ------------------------------------------------------------------

# A period after these words does not end a sentence ("Art. 4", "n. 47", "S.r.l.", "Sig. Rossi").
ABBREVIATIONS = {
    "art", "artt", "n", "nr", "p", "pp", "pag", "sig", "sigg", "dott", "dr", "prof", "ing", "avv",
    "ca", "cfr", "es", "tel", "cap", "fig", "tab", "sez", "s.r.l", "s.p.a", "s.n.c", "s.a.s",
    "sig.ra", "ecc",
}  # fmt: skip
# "Punto 1." and "Art. 3." keep the number with the heading word.
HEADING_WORDS = {"punto", "art", "articolo", "comma", "capitolo", "cap", "sezione", "n", "nr"}
# "Art. 4 - Recesso." is a heading: the sentence goes on after it.
HEADING = re.compile(
    r"^\s*(?:art\.|articolo|punto|comma|sezione)\s*\d+\w?\s*[-–—:]\s*[^.]{1,60}$", re.I
)
NEXT_HEADING = re.compile(r"\s*(?:art\.|articolo|punto|comma|sezione)\s*\d", re.I)
# The next sentence starts with a capital, a digit, a quote or bracket, or a list marker + capital.
CANDIDATE = re.compile(r"[.!?]+(?=\s+(?:[A-ZÀ-Ý0-9\"'«(]|[-*•]\s+[A-ZÀ-Ý]))")
HARD_BREAK = re.compile(r"\n\s*\n|\n(?=\s*(?:[-*•]\s|\d+[.)]\s))")


def _vetoed_period(text: str, start: int, period: int) -> bool:
    """True when the period at `period` does not end the sentence that began at `start`."""
    before = text[start:period]
    words = before.split()
    last = words[-1].strip("(«\"'").lower() if words else ""
    if last in ABBREVIATIONS:
        return True
    if last.isdigit() and len(words) > 1:
        heading_word = words[-2].strip("(«\"'").rstrip(".").lower()
        if heading_word in HEADING_WORDS:
            return True
    # A heading goes on into its body, unless another heading follows: then it was a sentence.
    return bool(HEADING.match(before)) and not NEXT_HEADING.match(text, period + 1)


def split_sentences(text: str) -> list[tuple[int, int]]:
    """Sentence spans as (start, end) offsets into `text`, trimmed, in order, not overlapping."""
    # (offset after the boundary, offset of its period if a single "." can be vetoed)
    boundaries = [(m.end(), None) for m in HARD_BREAK.finditer(text)]
    for m in CANDIDATE.finditer(text):
        single_period = m.end() - m.start() == 1 and text[m.start()] == "."
        boundaries.append((m.end(), m.start() if single_period else None))
    spans = []
    start = 0
    for end, period in sorted(boundaries):
        if period is not None and _vetoed_period(text, start, period):
            continue
        spans.extend(_trimmed(text, start, end))
        start = end
    spans.extend(_trimmed(text, start, len(text)))
    return spans


def _trimmed(text: str, start: int, end: int) -> list[tuple[int, int]]:
    segment = text[start:end]
    stripped = segment.strip()
    if not stripped:
        return []
    begin = start + len(segment) - len(segment.lstrip())
    return [(begin, begin + len(stripped))]


def utf16_spans(text: str, spans: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """The same spans counted in UTF-16 code units, which is how the browser indexes strings."""

    def units(offset: int) -> int:
        return len(text[:offset].encode("utf-16-le")) // 2

    return [(units(start), units(end)) for start, end in spans]


# --- claims, prompt and reply ------------------------------------------------------------------


def claims_by_citation(answer_text: str) -> dict[int, str]:
    """For each source number, the answer sentences that cite it, markers removed."""
    claims: dict[int, str] = {}
    for start, end in split_sentences(answer_text):
        sentence = answer_text[start:end]
        numbers = [int(n) for group in MARKER_GROUP.findall(sentence) for n in group.split(",")]
        clean = strip_markers(sentence)
        for n in dict.fromkeys(numbers):
            claims[n] = f"{claims[n]} {clean}" if n in claims else clean
    return claims


def build_messages(sentences: list[str], claim: str) -> list[dict]:
    """The numbered sentences first, then the claim: the order that a 4B model gets right."""
    numbered = "\n".join(f"{i}) {' '.join(s.split())}" for i, s in enumerate(sentences, start=1))
    user = (
        f'Testo:\n{numbered}\n\nAffermazione da dimostrare: "{claim}"\n\n'
        'Numero della frase che la dimostra (JSON {"sentences": [n]}, al massimo '
        f"{MAX_PICKS} numeri, elenco vuoto se nessuna frase la dimostra):"
    )
    return [{"role": "system", "content": SYSTEM_PROMPT}, {"role": "user", "content": user}]


def parse_picks(raw: str, count: int) -> list[int]:
    """The valid, distinct sentence numbers (1..count) of the model's reply, at most two, sorted."""
    try:
        picks = json.loads(raw)["sentences"]
    except (ValueError, KeyError, TypeError):
        return []
    if not isinstance(picks, list):
        return []
    valid = [i for i in picks if type(i) is int and 1 <= i <= count]
    return sorted(list(dict.fromkeys(valid))[:MAX_PICKS])


# --- the measurement reference -----------------------------------------------------------------

STOPWORDS = {
    "il", "lo", "la", "i", "gli", "le", "un", "uno", "una", "di", "a", "da", "in", "con", "su",
    "per", "tra", "fra", "e", "ed", "o", "che", "si", "è", "non", "del", "dello", "della", "dei",
    "degli", "delle", "al", "allo", "alla", "ai", "agli", "alle", "dal", "nel", "nella", "sono",
    "ha", "ho",
}  # fmt: skip
TOKEN = re.compile(r"\d+(?:[.,]\d+)*|\w+")


def _fold(text: str) -> str:
    """Lowercase without accents, so "è" and "e" compare equal."""
    decomposed = unicodedata.normalize("NFKD", text.lower())
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch))


FOLDED_STOPWORDS = {_fold(w) for w in STOPWORDS}


def _tokens(text: str) -> set[str]:
    return {t for t in TOKEN.findall(_fold(text)) if t not in FOLDED_STOPWORDS}


def overlap_pick(claim: str, sentences: list[str]) -> list[int]:
    """Reference for measurement only: the sentence sharing most content words with the claim."""
    wanted = _tokens(claim)
    scores = [len(wanted & _tokens(s)) for s in sentences]
    best = max(scores, default=0)
    return [scores.index(best) + 1] if best > 0 else []


# --- the step ----------------------------------------------------------------------------------


def pick_spans(
    answer: Answer, chat: ChatModel, *, cancel: CancelToken | None = None
) -> dict[int, list[tuple[int, int]]]:
    """For each cited source, the marked sentences as UTF-16 spans into its excerpt. A source with
    one sentence, no citing claim, a failed call or no valid pick is left out: whole passage."""
    claims = claims_by_citation(answer.text)
    result: dict[int, list[tuple[int, int]]] = {}
    params = inspect.signature(chat.complete_json).parameters
    supports_cancel = "cancel" in params
    for citation in answer.citations:
        if cancel is not None and cancel.cancelled:
            return result
        claim = claims.get(citation.n)
        spans = split_sentences(citation.excerpt)
        if not claim or len(spans) < 2:
            continue
        texts = [citation.excerpt[start:end] for start, end in spans]
        try:
            messages = build_messages(texts, claim)
            raw = (
                chat.complete_json(messages, SCHEMA, cancel=cancel)
                if supports_cancel
                else chat.complete_json(messages, SCHEMA)
            )
        except (httpx.HTTPError, ValueError, KeyError, IndexError, TypeError) as exc:
            # A server that is down, slow, or answers with something that is not a completion:
            # this citation stays whole and the others are still tried.
            if cancel is not None and cancel.cancelled:
                return result
            log.warning("Supporting-sentence call failed for source %s: %r", citation.n, exc)
            continue
        if cancel is not None and cancel.cancelled:
            return result
        picks = parse_picks(raw, len(spans))
        if not picks or len(picks) == len(spans):  # every sentence is the whole passage
            continue
        result[citation.n] = utf16_spans(citation.excerpt, [spans[i - 1] for i in picks])
    return result
