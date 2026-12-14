import contextlib
import json
import threading
from collections.abc import Callable, Iterator
from pathlib import PurePosixPath
from typing import Literal, Protocol

import httpx

HEALTH_TIMEOUT = 2.0
JSON_TIMEOUT = httpx.Timeout(15, connect=5)  # a pick is a few tokens: a slow call is a failure


class CancelToken:
    """Thread-safe cancellation token that closes registered upstream resources at once."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._cancelled = False
        self._closers: list[Callable[[], None]] = []

    @property
    def cancelled(self) -> bool:
        with self._lock:
            return self._cancelled

    def add_closer(self, fn: Callable[[], None]) -> None:
        run_now = False
        with self._lock:
            if self._cancelled:
                run_now = True
            else:
                self._closers.append(fn)
        if run_now:
            with contextlib.suppress(Exception):
                fn()

    def cancel(self) -> None:
        with self._lock:
            if self._cancelled:
                return
            self._cancelled = True
            closers = list(self._closers)
            self._closers.clear()
        for fn in closers:
            with contextlib.suppress(Exception):
                fn()


def model_error_message(error: httpx.HTTPError, model: Literal["chat", "embedding"]) -> str:
    """The Italian message shown to the user for a failed llama-server call: "unreachable" only
    when the server did not answer, otherwise the HTTP status it returned."""
    if isinstance(error, httpx.HTTPStatusError):
        code = error.response.status_code
        return f"Il modello di {model} ha risposto con un errore (HTTP {code})."
    return f"Modello di {model} non raggiungibile."


class Embedder(Protocol):
    def embed(self, texts: list[str]) -> list[list[float]]: ...

    def healthy(self) -> bool: ...


class ChatModel(Protocol):
    def stream(self, messages: list[dict]) -> Iterator[str]: ...

    def complete_json(
        self, messages: list[dict], schema: dict, timeout: float | None = None
    ) -> str: ...

    def healthy(self) -> bool: ...


class _LlamaServer:
    def __init__(self, client: httpx.Client) -> None:
        self._client = client

    def healthy(self) -> bool:
        """True when llama-server answers /health with 200 (it returns 503 while loading)."""
        try:
            return self._client.get("/health", timeout=HEALTH_TIMEOUT).status_code == 200
        except httpx.HTTPError:
            return False

    def model_name(self) -> str | None:
        """Read the loaded model name from llama-server's OpenAI-compatible /v1/models endpoint."""
        try:
            response = self._client.get("/v1/models", timeout=HEALTH_TIMEOUT)
            if response.status_code != 200:
                return None
            data = response.json().get("data")
            if isinstance(data, list) and data and isinstance(data[0], dict):
                model_id = data[0].get("id")
                if isinstance(model_id, str) and model_id.strip():
                    # llama-server often reports a POSIX or Windows file path: expose only basename.
                    normalized = model_id.strip().rstrip("/\\").replace("\\", "/")
                    return PurePosixPath(normalized).name or model_id.strip()
        except (httpx.HTTPError, ValueError, TypeError, AttributeError):
            return None
        return None


class LlamaEmbedder(_LlamaServer):
    """Client for llama-server's OpenAI-compatible /v1/embeddings endpoint."""

    @classmethod
    def from_url(cls, base_url: str) -> "LlamaEmbedder":
        return cls(httpx.Client(base_url=base_url, timeout=120, trust_env=False))

    def embed(self, texts: list[str], *, cancel: CancelToken | None = None) -> list[list[float]]:
        if cancel is not None and cancel.cancelled:
            return []
        try:
            with self._client.stream("POST", "/v1/embeddings", json={"input": texts}) as response:
                if cancel is not None:
                    cancel.add_closer(response.close)
                    if cancel.cancelled:
                        return []
                response.raise_for_status()
                raw = response.read()
        except httpx.HTTPError:
            if cancel is not None and cancel.cancelled:
                return []
            raise
        data = sorted(json.loads(raw)["data"], key=lambda item: item["index"])
        return [item["embedding"] for item in data]


class LlamaChat(_LlamaServer):
    """Streaming client for llama-server's OpenAI-compatible /v1/chat/completions endpoint."""

    @classmethod
    def from_url(cls, base_url: str) -> "LlamaChat":
        return cls(
            httpx.Client(base_url=base_url, timeout=httpx.Timeout(120, connect=5), trust_env=False)
        )

    def stream(self, messages: list[dict], *, cancel: CancelToken | None = None) -> Iterator[str]:
        if cancel is not None and cancel.cancelled:
            return
        body = {
            "messages": messages,
            "stream": True,
            "temperature": 0.3,
            # Qwen3.5 thinks by default; the server also runs with --reasoning-budget 0.
            "chat_template_kwargs": {"enable_thinking": False},
        }
        try:
            with self._client.stream("POST", "/v1/chat/completions", json=body) as response:
                if cancel is not None:
                    cancel.add_closer(response.close)
                    if cancel.cancelled:
                        return
                response.raise_for_status()
                for line in response.iter_lines():
                    if cancel is not None and cancel.cancelled:
                        return
                    if not line.startswith("data: "):
                        continue
                    data = line.removeprefix("data: ")
                    if data == "[DONE]":
                        break
                    for choice in json.loads(data).get("choices", []):
                        if content := choice.get("delta", {}).get("content"):
                            yield content
        except httpx.HTTPError:
            if cancel is not None and cancel.cancelled:
                return
            raise

    def complete_json(
        self,
        messages: list[dict],
        schema: dict,
        timeout: float | None = None,
        *,
        cancel: CancelToken | None = None,
    ) -> str:
        """One non-streaming call whose reply the server's grammar forces to match `schema`.
        `timeout` (seconds) replaces the default of JSON_TIMEOUT for this call."""
        if cancel is not None and cancel.cancelled:
            return ""
        body = {
            "messages": messages,
            "stream": False,
            "temperature": 0,
            "max_tokens": 48,
            "chat_template_kwargs": {"enable_thinking": False},
            "response_format": {
                "type": "json_schema",
                "json_schema": {"name": "picks", "strict": True, "schema": schema},
            },
        }
        effective_timeout = JSON_TIMEOUT if timeout is None else timeout
        try:
            with self._client.stream(
                "POST", "/v1/chat/completions", json=body, timeout=effective_timeout
            ) as response:
                if cancel is not None:
                    cancel.add_closer(response.close)
                    if cancel.cancelled:
                        return ""
                response.raise_for_status()
                raw = response.read()
        except httpx.HTTPError:
            if cancel is not None and cancel.cancelled:
                return ""
            raise
        return json.loads(raw)["choices"][0]["message"]["content"]
