import os
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Settings:
    data_dir: Path
    embed_url: str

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
        )
