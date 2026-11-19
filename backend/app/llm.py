from typing import Protocol

import httpx


class Embedder(Protocol):
    def embed(self, texts: list[str]) -> list[list[float]]: ...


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
