import ipaddress
import os
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

# The production build of the SPA (`npm run build`), served by the backend when present.
DEFAULT_STATIC_DIR = Path(__file__).resolve().parents[2] / "frontend" / "dist"


# Service names of the llama-servers on Docker Compose's private network.
# They resolve only inside that network, never from outside the host.
COMPOSE_MODEL_HOSTS = frozenset({"llama-chat", "llama-embed"})


def is_loopback_url(url: str) -> bool:
    parts = urlsplit(url)
    host = parts.hostname or ""
    if parts.scheme not in {"http", "https"} or not host:
        return False
    if host == "localhost" or host in COMPOSE_MODEL_HOSTS:
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


@dataclass(frozen=True)
class Settings:
    data_dir: Path
    embed_url: str
    chat_url: str = "http://127.0.0.1:8081"
    static_dir: Path = DEFAULT_STATIC_DIR

    def __post_init__(self) -> None:
        # NFR-1: the backend only ever talks to llama-servers on this machine,
        # or to the llama-server services on Compose's private network.
        for name, url in (("EMBED_URL", self.embed_url), ("CHAT_URL", self.chat_url)):
            if not is_loopback_url(url):
                raise ValueError(
                    f"{name} must point to a loopback host (127.0.0.1, ::1, localhost)"
                    " or a Compose model service (llama-chat, llama-embed)"
                )

    @property
    def db_path(self) -> Path:
        return self.data_dir / "my-office.db"

    @property
    def files_dir(self) -> Path:
        return self.data_dir / "files"

    @classmethod
    def from_env(cls) -> "Settings":
        return cls(
            data_dir=Path(os.environ.get("DATA_DIR", "~/.local/share/my-office")).expanduser(),
            embed_url=os.environ.get("EMBED_URL", "http://127.0.0.1:8082"),
            chat_url=os.environ.get("CHAT_URL", "http://127.0.0.1:8081"),
        )
