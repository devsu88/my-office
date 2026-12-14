"""The real app with fake models, for the Playwright tests (`frontend/e2e/`).

Run from `backend/`: `uv run python -m tests.e2e_server --port 8766`. It serves the built SPA from
`frontend/dist` and keeps its data in a fresh temp dir that is removed on exit, so it never uses
`DATA_DIR` or touches the user's documents. (Importing `app.main` still builds the default app
from the environment, which only reads the variables: a non-loopback `EMBED_URL`/`CHAT_URL` in
the shell makes this server refuse to start, like the real one.)
"""

import argparse
import signal
import sys
import tempfile
from pathlib import Path

import uvicorn

from app.config import Settings
from app.main import create_app
from tests.conftest import FakeEmbedder, ScriptedChat

# Cites the first two sources: the e2e test uploads a two-page invoice, whose two chunks are the
# only sources, so both pages get a citation chip whatever order the fake embeddings rank them in.
ANSWER = "Il totale della fattura n. 47 è 1.830,00 euro [1] [2]."


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--port", type=int, default=8766)
    args = parser.parse_args()
    # uvicorn shuts down gracefully on SIGTERM, then re-raises it once its own handler is gone;
    # exiting from it (instead of the default kill) lets the `with` below remove the data dir.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    with tempfile.TemporaryDirectory(prefix="my-office-e2e-") as data_dir:
        settings = Settings(data_dir=Path(data_dir), embed_url="http://127.0.0.1:8082")
        app = create_app(
            settings,
            FakeEmbedder(),
            ScriptedChat(ANSWER, model="Qwen3.5-4B-Q4_K_M.gguf"),
        )
        uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
