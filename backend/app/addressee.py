"""Who a question is for (FR-23): the assistant itself, or anything else.

A model that sees a CV next to "Di cosa ti occupi?" answers as the CV's owner, and no wording of
the answering prompt fixed that on a 4B model. So one short call sees only the question (and the
previous user question, as context) and never a document. Anything that goes wrong means "not the
assistant": the normal flow decides."""

import json
import logging

from app.llm import ChatModel

log = logging.getLogger(__name__)

REPLY_MAX = 200  # characters of the previous reply shown to the classifier
TIMEOUT = 5  # seconds: this call runs in front of every answer, a slow one must not hold it back

SCHEMA = {
    "type": "object",
    "properties": {"target": {"type": "string", "enum": ["assistente", "altro"]}},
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


def is_for_assistant(raw: str) -> bool:
    """True only for the exact reply {"target": "assistente"}."""
    try:
        return json.loads(raw)["target"] == "assistente"
    except (ValueError, KeyError, TypeError):
        return False


def about_assistant(
    chat: ChatModel, question: str, previous: str | None, reply: str | None = None
) -> bool:
    try:
        raw = chat.complete_json(build_messages(question, previous, reply), SCHEMA, timeout=TIMEOUT)
    except Exception as exc:  # best effort: whatever goes wrong, the normal flow answers
        log.warning("Classification of the question failed: %r", exc)
        return False
    return is_for_assistant(raw)
