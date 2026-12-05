"""server_id: generated once, persisted next to the DB, exposed on /health."""

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from web.backend import server_identity
from web.backend.main import app
from web.backend.server_identity import load_or_create_server_id, server_id_path


def test_load_or_create_is_stable(tmp_path: Path) -> None:
    path = tmp_path / "nested" / "server_id"
    first = load_or_create_server_id(path)
    assert len(first) == 32
    assert load_or_create_server_id(path) == first
    assert path.read_text().strip() == first


def test_existing_file_wins(tmp_path: Path) -> None:
    path = tmp_path / "server_id"
    path.write_text("abc123\n")
    assert load_or_create_server_id(path) == "abc123"


def test_empty_file_is_regenerated(tmp_path: Path) -> None:
    path = tmp_path / "server_id"
    path.write_text("\n")
    assert len(load_or_create_server_id(path)) == 32


def test_snapshot_db_gets_its_own_file(tmp_path: Path) -> None:
    assert server_id_path(tmp_path / "music_minion.db") == tmp_path / "server_id"
    snap = tmp_path / "snap-2026.db"
    assert server_id_path(snap) == tmp_path / "snap-2026.db.server_id"


def test_health_returns_stable_server_id(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(server_identity, "_cached", None)
    client = TestClient(app)
    first = client.get("/health").json()
    second = client.get("/health").json()
    assert first["status"] == "healthy"
    assert len(first["server_id"]) == 32
    assert first["server_id"] == second["server_id"]
