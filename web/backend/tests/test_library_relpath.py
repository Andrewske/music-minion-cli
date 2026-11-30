"""library_relpath: pure helper + presence in the payloads the mobile app reads."""

from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient

from music_minion.core.database import get_db_connection
from music_minion.domain.playlists.crud import add_track_to_playlist, create_playlist
from web.backend import library_relpath as lr
from web.backend.library_relpath import compute_library_relpath, with_library_relpath
from web.backend.main import app

client = TestClient(app)
ROOTS = ("/home/kevin/Music",)


@pytest.mark.parametrize(
    ("local_path", "expected"),
    [
        ("/home/kevin/Music/EDM/2026/Jan 26/x.mp3", "EDM/2026/Jan 26/x.mp3"),
        ("/home/kevin/Music/EDM/2026/Ünïcødé – Mix.m4a", "EDM/2026/Ünïcødé – Mix.m4a"),
        ("/home/kevin/music/youtube/clip.m4a", None),  # lowercase outlier
        ("/home/kevin/MusicArchive/a.mp3", None),  # prefix but not a segment
        ("/home/kevin/Music", None),
        ("/home/kevin/Music/", None),
        ("/home/kevin/Music/EDM/../secret.mp3", None),
        ("/home/kevin/Music/EDM//x.mp3", None),
        ("relative/x.mp3", None),
        ("", None),
        ("   ", None),
        (None, None),
    ],
)
def test_compute_library_relpath(local_path: str | None, expected: str | None) -> None:
    assert compute_library_relpath(local_path, ROOTS) == expected


def test_trailing_slash_root_and_outermost_root_wins() -> None:
    roots = ["/home/kevin/Music/EDM/", "/home/kevin/Music/"]
    assert compute_library_relpath("/home/kevin/Music/EDM/a.mp3", roots) == "EDM/a.mp3"


def test_no_roots_gives_none() -> None:
    assert compute_library_relpath("/home/kevin/Music/a.mp3", []) is None


def test_with_library_relpath_does_not_mutate() -> None:
    track = {"id": 1, "local_path": "/home/kevin/Music/a.mp3"}
    out = with_library_relpath(track, ROOTS)
    assert out["library_relpath"] == "a.mp3"
    assert "library_relpath" not in track


@pytest.fixture
def music_root(monkeypatch: pytest.MonkeyPatch) -> Iterator[str]:
    root = "/srv/test-music"
    monkeypatch.setattr(lr, "configured_library_roots", lambda: (root,))
    for mod in (
        "web.backend.routers.tracks",
        "web.backend.routers.playlists",
        "web.backend.queries.tracks",
    ):
        monkeypatch.setattr(f"{mod}.configured_library_roots", lambda: (root,))
    yield root


def _seed(local_path: str | None, title: str) -> int:
    with get_db_connection() as conn:
        cursor = conn.execute(
            "INSERT INTO tracks (title, artist, local_path, source) VALUES (?, 'Relpath Artist', ?, 'local')",
            (title, local_path),
        )
        conn.commit()
        return int(cursor.lastrowid)


def test_playlist_tracks_carry_relpath(music_root: str) -> None:
    inside = _seed(f"{music_root}/EDM/2026/in.mp3", "Inside")
    outside = _seed("/elsewhere/out.mp3", "Outside")
    playlist_id = create_playlist("Relpath PL", playlist_type="manual")
    add_track_to_playlist(playlist_id, inside)
    add_track_to_playlist(playlist_id, outside)
    tracks = client.get(f"/api/playlists/{playlist_id}/tracks").json()["tracks"]
    by_id = {t["id"]: t for t in tracks}
    assert by_id[inside]["library_relpath"] == "EDM/2026/in.mp3"
    assert by_id[outside]["library_relpath"] is None
    assert "local_path" not in by_id[inside]


def test_search_and_lookup_carry_relpath(music_root: str) -> None:
    track_id = _seed(f"{music_root}/a b/Zyxwv.mp3", "Zyxwv")
    found = client.get("/api/tracks/search?q=Zyxwv").json()
    assert found[0]["library_relpath"] == "a b/Zyxwv.mp3"
    assert "local_path" not in found[0]
    looked = client.post("/api/tracks/lookup", json={"ids": [track_id]}).json()
    assert looked[0]["library_relpath"] == "a b/Zyxwv.mp3"


def test_player_queue_tracks_carry_relpath(music_root: str) -> None:
    from web.backend.queries.tracks import batch_fetch_tracks_with_metadata

    track_id = _seed(f"{music_root}/q.mp3", "Queue")
    with get_db_connection() as conn:
        (track,) = batch_fetch_tracks_with_metadata([track_id], conn)
    assert track["library_relpath"] == "q.mp3"
