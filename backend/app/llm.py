import json
from collections.abc import Iterator
from typing import Protocol

import httpx


class Embedder(Protocol):
    def embed(self, texts: list[str]) -> list[list[float]]: ...


class ChatModel(Protocol):
    def stream(self, messages: list[dict]) -> Iterator[str]: ...


class LlamaChat:
    """Streaming client for llama-server's OpenAI-compatible /v1/chat/completions endpoint."""

    def __init__(self, client: httpx.Client) -> None:
        self._client = client

    @classmethod
    def from_url(cls, base_url: str) -> "LlamaChat":
        return cls(httpx.Client(base_url=base_url, timeout=httpx.Timeout(120, connect=5)))

    def stream(self, messages: list[dict]) -> Iterator[str]:
        body = {
            "messages": messages,
            "stream": True,
            "temperature": 0.3,
            # Qwen3.5 thinks by default; the server also runs with --reasoning-budget 0.
            "chat_template_kwargs": {"enable_thinking": False},
        }
        with self._client.stream("POST", "/v1/chat/completions", json=body) as response:
            response.raise_for_status()
            for line in response.iter_lines():
                if not line.startswith("data: "):
                    continue
                data = line.removeprefix("data: ")
                if data == "[DONE]":
                    break
                for choice in json.loads(data).get("choices", []):
                    if content := choice.get("delta", {}).get("content"):
                        yield content


class LlamaEmbedder:
    """Client for llama-server's OpenAI-compatible /v1/embeddings endpoint."""

    def __init__(self, client: httpx.Client) -> None:
        self._client = client

    @classmethod
    def from_url(cls, base_url: str) -> "LlamaEmbedder":
        return cls(httpx.Client(base_url=base_url, timeout=120))

    def embed(self, texts: list[str]) -> list[list[float]]:
        response = self._client.post("/v1/embeddings", json={"input": texts})
        response.raise_for_status()
        data = sorted(response.json()["data"], key=lambda item: item["index"])
        return [item["embedding"] for item in data]
