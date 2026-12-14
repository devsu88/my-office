import ipaddress
import os
import tomllib
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

# The production build of the SPA (`npm run build`), served by the backend when present.
DEFAULT_STATIC_DIR = Path(__file__).resolve().parents[2] / "frontend" / "dist"
_PYPROJECT = Path(__file__).resolve().parents[1] / "pyproject.toml"


def _read_app_version() -> str:
    try:
        data = tomllib.loads(_PYPROJECT.read_text(encoding="utf-8"))
        project = data.get("project")
        if isinstance(project, dict):
            version = project.get("version")
            if isinstance(version, str) and version.strip():
                return version.strip()
    except (OSError, UnicodeDecodeError, tomllib.TOMLDecodeError):
        pass
    return "0.1.0"


APP_VERSION = _read_app_version()


def _optional_env(name: str) -> str | None:
    raw = os.environ.get(name, "").strip()
    return raw or None


def is_loopback_url(url: str) -> bool:
    parts = urlsplit(url)
    host = parts.hostname or ""
    if parts.scheme not in {"http", "https"} or not host:
        return False
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def is_loopback_host(raw_host: str) -> bool:
    """True when an HTTP Host header names only a loopback host (with optional valid port)."""
    host = raw_host.strip()
    if not host or any(ch.isspace() for ch in host) or any(ch in host for ch in "/@?#"):
        return False
    try:
        parts = urlsplit(f"http://{host}")
        _ = parts.port
    except ValueError:
        return False
    hostname = parts.hostname or ""
    if not hostname or parts.username is not None or parts.password is not None:
        return False
    if parts.path or parts.query or parts.fragment:
        return False
    if hostname == "localhost":
        return True
    try:
        return ipaddress.ip_address(hostname).is_loopback
    except ValueError:
        return False


def is_loopback_origin(origin: str) -> bool:
    """True when an HTTP Origin header is a valid http(s) loopback origin."""
    raw = origin.strip()
    if not raw or raw.lower() == "null" or any(ch.isspace() for ch in raw):
        return False
    try:
        parts = urlsplit(raw)
        _ = parts.port
    except ValueError:
        return False
    if parts.scheme not in {"http", "https"}:
        return False
    if parts.username is not None or parts.password is not None:
        return False
    if parts.path or parts.query or parts.fragment:
        return False
    hostname = parts.hostname or ""
    if not hostname:
        return False
    if hostname == "localhost":
        return True
    try:
        return ipaddress.ip_address(hostname).is_loopback
    except ValueError:
        return False


@dataclass(frozen=True)
class Settings:
    data_dir: Path
    embed_url: str
    chat_url: str = "http://127.0.0.1:8081"
    static_dir: Path = DEFAULT_STATIC_DIR
    chat_model: str | None = None
    embedding_model: str | None = None
    version: str = APP_VERSION

    def __post_init__(self) -> None:
        # NFR-1: the backend only ever talks to llama-servers on this machine.
        for name, url in (("EMBED_URL", self.embed_url), ("CHAT_URL", self.chat_url)):
            if not is_loopback_url(url):
                raise ValueError(
                    f"{name} must point to a loopback host (127.0.0.1, ::1, localhost)"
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
            chat_model=_optional_env("CHAT_MODEL"),
            embedding_model=_optional_env("EMBED_MODEL"),
        )
