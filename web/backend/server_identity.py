"""Stable server identity for clients that cache server data offline.

The mobile app namespaces its offline state (index, outbox) by `server_id`
from `/health`: numeric track ids mean nothing on a different database. The
id is a uuid generated once and stored in a small file next to the DB, so a
snapshot DB (MUSIC_MINION_DB_PATH) gets its own id and never collides with
the pi's.
"""

import os
import uuid
from pathlib import Path

from loguru import logger

SERVER_ID_FILENAME = "server_id"

_cached: tuple[Path, str] | None = None


def server_id_path(db_path: Path) -> Path:
    """`server_id` file beside the DB; a snapshot DB gets `<db>.server_id`."""
    if db_path.name == "music_minion.db":
        return db_path.parent / SERVER_ID_FILENAME
    return db_path.with_name(f"{db_path.name}.{SERVER_ID_FILENAME}")


def _read_id(path: Path) -> str | None:
    try:
        value = path.read_text().strip()
    except FileNotFoundError:
        return None
    return value or None


def _write_id_atomic(path: Path, value: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    tmp.write_text(value + "\n")
    os.replace(tmp, path)


def load_or_create_server_id(path: Path) -> str:
    """Read the id at `path`, creating it (atomically) on first use."""
    existing = _read_id(path)
    if existing:
        return existing
    created = uuid.uuid4().hex
    _write_id_atomic(path, created)
    logger.info(f"Generated server_id {created} at {path}")
    # Re-read: a concurrent worker may have won the replace race.
    return _read_id(path) or created


def get_server_id() -> str:
    """Server id for the current DB path, cached per path."""
    global _cached
    from music_minion.core.database import get_database_path

    path = server_id_path(get_database_path())
    if _cached is None or _cached[0] != path:
        _cached = (path, load_or_create_server_id(path))
    return _cached[1]
