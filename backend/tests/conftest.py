import hashlib
import math
import textwrap
from io import BytesIO

import httpx
import pytest
from fastapi.testclient import TestClient
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from app.config import Settings
from app.db import EMBED_DIM
from app.main import create_app


class FakeEmbedder:
    """Deterministic unit vectors derived from the text hash: no model, no network."""

    def __init__(
        self, dim: int = EMBED_DIM, healthy: bool = True, model: str | None = None
    ) -> None:
        self.dim = dim
        self.is_healthy = healthy
        self.model = model
        self.calls: list[list[str]] = []

    def healthy(self) -> bool:
        return self.is_healthy

    def model_name(self) -> str | None:
        return self.model

    def embed(self, texts: list[str]) -> list[list[float]]:
        self.calls.append(list(texts))
        return [self._vector(t) for t in texts]

    def _vector(self, text: str) -> list[float]:
        seed = hashlib.sha256(text.encode()).digest()
        raw = [((seed[i % len(seed)] + i) % 251) - 125.0 for i in range(self.dim)]
        norm = math.sqrt(sum(x * x for x in raw)) or 1.0
        return [x / norm for x in raw]


class ScriptedChat:
    """Streams the same pre-written tokens on every call and records the messages it got.

    `complete_json` (the supporting-sentence picks, FR-22) returns the next of `json_replies`, or
    an empty pick when they run out; `json_error` makes it fail like a model that is down. The
    classification of FR-23 has its own `addressee_replies` (default: `altro`) and error."""

    def __init__(
        self,
        *tokens: str,
        fail_after: int | None = None,
        healthy: bool = True,
        model: str | None = None,
        json_replies: tuple[str, ...] = (),
        json_error: Exception | None = None,
        addressee_replies: tuple[str, ...] = (),
        addressee_error: Exception | None = None,
    ) -> None:
        self.tokens = tokens
        self.fail_after = fail_after
        self.is_healthy = healthy
        self.model = model
        self.calls: list[list[dict]] = []
        self.json_replies = list(json_replies)
        self.json_error = json_error
        self.json_calls: list[list[dict]] = []
        self.addressee_replies = list(addressee_replies)
        self.addressee_error = addressee_error
        self.addressee_calls: list[tuple[list[dict], float | None]] = []

    def stream(self, messages):
        self.calls.append(messages)
        for i, token in enumerate(self.tokens):
            if self.fail_after is not None and i == self.fail_after:
                raise httpx.ReadError("connection lost")
            yield token

    def complete_json(self, messages, schema, timeout=None) -> str:
        if "target" in schema.get("properties", {}):  # the classification of FR-23
            self.addressee_calls.append((messages, timeout))
            if self.addressee_error is not None:
                raise self.addressee_error
            reply = self.addressee_replies.pop(0) if self.addressee_replies else None
            return reply or '{"target": "altro"}'
        self.json_calls.append(messages)
        if self.json_error is not None:
            raise self.json_error
        return self.json_replies.pop(0) if self.json_replies else '{"sentences": []}'

    def healthy(self) -> bool:
        return self.is_healthy

    def model_name(self) -> str | None:
        return self.model


def make_pdf(pages: list[str | None]) -> bytes:
    """Build a PDF with one page per item: a string becomes its text layer, None a blank page."""
    writer = PdfWriter()
    font = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        }
    )
    font_ref = writer._add_object(font)
    for text in pages:
        page = writer.add_blank_page(width=612, height=792)
        if text is None:
            continue
        page[NameObject("/Resources")] = DictionaryObject(
            {NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref})}
        )
        lines = textwrap.wrap(text, 90)
        escaped = [ln.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)") for ln in lines]
        ops = ["BT", "/F1 10 Tf", "12 TL", "40 760 Td", *(f"({ln}) '" for ln in escaped), "ET"]
        stream = DecodedStreamObject()
        stream.set_data("\n".join(ops).encode("latin-1"))
        page[NameObject("/Contents")] = writer._add_object(stream)
    buffer = BytesIO()
    writer.write(buffer)
    return buffer.getvalue()


def upload_and_wait(client, name: str, content: bytes):
    """Upload through the API, then wait for the ingestion worker to finish."""
    response = client.post("/api/documents", files={"file": (name, content)})
    client.app.state.ingest_worker.join()
    return response


@pytest.fixture
def settings(tmp_path):
    return Settings(data_dir=tmp_path / "data", embed_url="http://127.0.0.1:8082")


@pytest.fixture
def embedder():
    return FakeEmbedder()


@pytest.fixture
def chat():
    return ScriptedChat("Risposta dai documenti [1].")


@pytest.fixture
def client(settings, embedder, chat):
    with TestClient(create_app(settings, embedder, chat)) as test_client:
        yield test_client
