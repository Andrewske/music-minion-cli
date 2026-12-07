"""POST /playlists/{id}/rank-and-export: ELO order, Serato crate, phone M3U8.

Runs against the per-test migrated SQLite DB provided by the root conftest.
"""

from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from music_minion.core.config import Config, SyncthingConfig
from music_minion.core.database import get_db_connection
from web.backend.routers import playlists as playlists_router


def _make_track(path: Path, title: str) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"x")
    with get_db_connection() as conn:
        tid = conn.execute(
            "INSERT INTO tracks (title, artist, duration, local_path) VALUES (?, 'A', 200, ?)",
            (title, str(path)),
        ).lastrowid
        conn.commit()
    assert tid is not None
    return tid


def _make_playlist(name: str, track_ids: list[int], kind: str = "manual") -> int:
    with get_db_connection() as conn:
        pid = conn.execute(
            "INSERT INTO playlists (name, type, library) VALUES (?, ?, 'local')",
            (name, kind),
        ).lastrowid
        conn.executemany(
            "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)",
            [(pid, tid, pos) for pos, tid in enumerate(track_ids, 1)],
        )
        conn.commit()
    assert pid is not None
    return pid


def _rate(playlist_id: int, ratings: dict[int, float]) -> None:
    with get_db_connection() as conn:
        conn.executemany(
            "INSERT INTO playlist_elo_ratings (track_id, playlist_id, rating, comparison_count, wins)"
            " VALUES (?, ?, ?, 3, 0)",
            [(tid, playlist_id, r) for tid, r in ratings.items()],
        )
        conn.commit()


def _order(playlist_id: int) -> list[int]:
    with get_db_connection() as conn:
        rows = conn.execute(
            "SELECT track_id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position",
            (playlist_id,),
        ).fetchall()
    return [r["track_id"] for r in rows]


@pytest.fixture
def music_root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "Music"
    cfg = Config(syncthing=SyncthingConfig(enabled=True, linux_music_root=str(root)))
    monkeypatch.setattr("music_minion.core.config.load_config", lambda: cfg)
    return root


@pytest.fixture
def client() -> Iterator[TestClient]:
    app = FastAPI()
    app.include_router(playlists_router.router)
    with TestClient(app) as c:
        yield c


def test_sorts_best_first_and_writes_both_files(
    client: TestClient, music_root: Path
) -> None:
    low = _make_track(music_root / "EDM/2026/Mar 26/low.mp3", "low")
    high = _make_track(music_root / "EDM/2026/Apr 26/high.mp3", "high")
    mid = _make_track(music_root / "EDM/2026/Apr 26/mid.mp3", "mid")
    pid = _make_playlist("NYE: Top", [low, high, mid])
    _rate(pid, {low: 1400.0, high: 1600.0, mid: 1500.0})

    res = client.post(f"/playlists/{pid}/rank-and-export")

    assert res.status_code == 200, res.text
    assert _order(pid) == [high, mid, low]
    body = res.json()
    assert body["crate"]["tracks"] == 3
    assert Path(body["crate"]["path"]).is_file()
    phone = Path(body["phone"]["path"])
    assert phone == music_root / "EDM/2026/NYE Top.m3u8"
    entries = [ln for ln in phone.read_text().splitlines() if not ln.startswith("#")]
    assert entries == ["Apr 26/high.mp3", "Apr 26/mid.mp3", "Mar 26/low.mp3"]


def test_phone_skips_tracks_outside_music_root(
    client: TestClient, music_root: Path, tmp_path: Path
) -> None:
    inside = _make_track(music_root / "EDM/2026/a.mp3", "in")
    outside = _make_track(tmp_path / "elsewhere/b.mp3", "out")
    pid = _make_playlist("Mixed", [inside, outside])

    body = client.post(f"/playlists/{pid}/rank-and-export").json()

    assert body["phone"]["tracks"] == 1
    assert len(body["phone"]["skipped"]) == 1


def test_rejects_missing_and_smart(client: TestClient, music_root: Path) -> None:
    assert client.post("/playlists/999999/rank-and-export").status_code == 404
    smart = _make_playlist("Smart", [], kind="smart")
    res = client.post(f"/playlists/{smart}/rank-and-export")
    assert res.status_code == 400
    assert "local manual" in res.json()["detail"]
