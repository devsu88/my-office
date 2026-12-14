"""Who a question is for (FR-23): the assistant itself, the library (FR-24), or anything else.

A model that sees a CV next to "Di cosa ti occupi?" answers as the CV's owner, and no wording of
the answering prompt fixed that on a 4B model. So one short call sees only the question (and the
previous user question, as context) and never a document. Anything that goes wrong means "altro":
the normal flow decides."""

import inspect
import json
import logging
import re

from app.llm import CancelToken, ChatModel

log = logging.getLogger(__name__)

REPLY_MAX = 200  # characters of the previous reply shown to the classifier
TIMEOUT = 5  # seconds: this call runs in front of every answer, a slow one must not hold it back

TARGETS = ("assistente", "archivio", "altro")
# Two hand-written checks on "archivio" (plan task I):
# - it counts only for a question that names the library: with the classifier alone, 12 of 18
#   reactions to a refusal ("sicuro?", "non ci sono?") came back "archivio" without this check;
# - it is overruled for a question asking which document holds something: "in quale file trovo il
#   budget del progetto?" got the list in 5 of 5 runs, and naming that case in the prompt made it
#   worse. A broader content-verb check also blocked library questions ("quante pagine contiene
#   il contratto?"), so only "quale/che documento + verb" is overruled.
LIBRARY_WORDS = re.compile(
    r"\b(documento|documenti|file|pdf|libreria|archivio|caricat\w*|pagin[ae])\b", re.IGNORECASE
)
WHICH_DOCUMENT = re.compile(
    r"\b(quale|quali|che|c'è un|ci sono)\s+(documento|documenti|file|pdf)\b", re.IGNORECASE
)
CONTENT_VERBS = re.compile(
    r"\b(parla|parlano|tratta|trattano|contiene|contengono|menziona|menzionano|scritto|scritta|"
    r"spiega|spiegano|riguarda|riguardano|descrive|descrivono|trovo)\b",
    re.IGNORECASE,
)

SCHEMA = {
    "type": "object",
    "properties": {"target": {"type": "string", "enum": list(TARGETS)}},
    "required": ["target"],
    "additionalProperties": False,
}

SYSTEM_PROMPT = (
    "Ricevi la domanda di un utente a un assistente che risponde sui suoi documenti. "
    "Decidi di chi parla la domanda.\n"
    '- "assistente": la domanda riguarda l\'assistente stesso: chi è, a cosa serve, cosa sa fare, '
    "come funziona, quali sono i suoi limiti, perché non risponde o non sa qualcosa, "
    'cosa gli si può chiedere (per esempio: "Qual è il '
    'tuo scopo?").\n'
    '- "archivio": la domanda riguarda l\'elenco dei documenti caricati: quali o quanti sono, '
    'come si chiamano, quante pagine hanno (per esempio: "Quanti documenti ci sono?"). Una '
    'domanda su cosa dicono i documenti (riassumerli, spiegarli) è "altro".\n'
    '- "altro": tutto il resto, compresa ogni richiesta di un\'informazione su documenti, persone '
    'o fatti, anche se è scritta con "puoi", "sai", "mi dici" o "hai" (per esempio: "Mi dici '
    'quanto pesa il pacco?"), e i saluti.\n'
    'Una reazione alla risposta precedente (per esempio "sicuro?": dubbio, richiesta di '
    'controllare ancora) riguarda quella risposta, quindi i documenti: "altro".\n'
    "Rispondi solo con JSON."
)


def build_messages(question: str, previous: str | None, reply: str | None = None) -> list[dict]:
    """The question, preceded by the previous user question and the reply it got, when there are
    any (a fragment such as "E in agosto?" or "non ci sono?" means nothing alone)."""
    context = f"Domanda precedente (solo contesto): {previous}\n" if previous else ""
    if previous and reply:
        context += f"Risposta precedente (solo contesto): {reply[:REPLY_MAX]}\n"
    user = (
        f"{context}\nDomanda da classificare: {question}"
        if context
        else (f"Domanda da classificare: {question}")
    )
    return [{"role": "system", "content": SYSTEM_PROMPT}, {"role": "user", "content": user}]


def target(raw: str) -> str:
    """One of TARGETS for an exact reply such as {"target": "archivio"}; "altro" otherwise."""
    try:
        value = json.loads(raw)["target"]
    except (ValueError, KeyError, TypeError):
        return "altro"
    return value if isinstance(value, str) and value in TARGETS else "altro"


def classify(
    chat: ChatModel,
    question: str,
    previous: str | None,
    reply: str | None = None,
    *,
    cancel: CancelToken | None = None,
) -> str:
    if cancel is not None and cancel.cancelled:
        return "altro"
    try:
        messages = build_messages(question, previous, reply)
        params = inspect.signature(chat.complete_json).parameters
        if "cancel" in params:
            raw = chat.complete_json(messages, SCHEMA, timeout=TIMEOUT, cancel=cancel)
        else:
            raw = chat.complete_json(messages, SCHEMA, timeout=TIMEOUT)
    except Exception as exc:  # best effort: whatever goes wrong, the normal flow answers
        if cancel is not None and cancel.cancelled:
            return "altro"
        log.warning("Classification of the question failed: %r", exc)
        return "altro"
    if cancel is not None and cancel.cancelled:
        return "altro"
    found = target(raw)
    if found == "archivio" and (
        not LIBRARY_WORDS.search(question)
        or (WHICH_DOCUMENT.search(question) and CONTENT_VERBS.search(question))
    ):
        return "altro"
    return found
