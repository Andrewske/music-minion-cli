"""Set tracklist rebuild endpoints (#127)."""

from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from mutagen.id3 import COMM, ID3

from music_minion.core.config import Config, MusicConfig
from music_minion.core.database import _migrate_v84_set_rebuild, get_db_connection
from music_minion.domain.library import track_notes
from music_minion.domain.playlists.crud import create_playlist
from web.backend.deps import get_config
from web.backend.main import app
from web.backend.routers import playlists as playlists_router

client = TestClient(app)
EMOJI = "custom-bhd03"


def _mp3(path: Path, comment: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    tags = ID3()
    tags.add(COMM(encoding=3, lang="eng", desc="", text=[comment]))
    tags.save(path, v2_version=3)
    return path


def _track(conn, path: Path, **cols) -> int:
    values = {"title": path.stem, "artist": "A", "source": "local", **cols}
    names = ", ".join(["local_path", *values])
    marks = ", ".join("?" * (len(values) + 1))
    cursor = conn.execute(
        f"INSERT INTO tracks ({names}) VALUES ({marks})", (str(path), *values.values())
    )
    return cursor.lastrowid


@pytest.fixture
def lib(tmp_path: Path) -> Iterator[dict]:
    """A library with a BHD03 set (recorded Dec 2021) and a few candidates."""
    edm = tmp_path / "EDM"
    with get_db_connection() as conn:
        ids = {
            "rec": _track(conn, _mp3(edm / "kevinbigfoot/mix.mp3", ""), duration=3600),
            "a": _track(conn, _mp3(edm / "2021/Nov 21/a.mp3", "sc text"), bpm=140, genre="Dubstep"),
            "b": _track(conn, _mp3(edm / "2021/Dec 21/b.mp3", "BHD04 | old"), bpm=150, genre="Riddim"),
            "late": _track(conn, _mp3(edm / "2022/Jan 22/late.mp3", ""), bpm=140),
            "undated": _track(conn, _mp3(edm / "ALL/u.mp3", ""), year=2023, bpm=140),
            "opus": _track(conn, edm / "2021/Dec 21/o.opus", bpm=140),
        }  # fmt: skip
        conn.execute(
            "INSERT INTO emoji_metadata (emoji_id, type, default_name, use_count)"
            " VALUES (?, 'custom', 'BHD03 Bass Heads Delight Vol 3', 0)",
            (EMOJI,),
        )
        conn.commit()
    playlist_id = create_playlist("BHD03", playlist_type="manual")
    client.patch(
        f"/api/playlists/{playlist_id}",
        json={"recording_track_id": ids["rec"], "emoji_id": EMOJI,
              "set_code": "BHD03", "recorded_on": "2021-12-10"},
    )  # fmt: skip
    app.dependency_overrides[get_config] = lambda: Config(
        music=MusicConfig(library_paths=[str(tmp_path)])
    )
    yield {"playlist": playlist_id, "edm": edm, **ids}
    app.dependency_overrides.pop(get_config, None)


def _add(lib: dict, key: str, ms: int | None) -> dict:
    response = client.post(
        f"/api/sets/{lib['playlist']}/tracks",
        json={"track_id": lib[key], "position_ms": ms},
    )
    assert response.status_code == 200, response.text
    return response.json()


def _set_emoji_rows(track_id: int, playlist_id: int) -> int:
    with get_db_connection() as conn:
        return conn.execute(
            "SELECT COUNT(*) FROM track_emojis WHERE track_id = ? AND emoji_id = ?"
            " AND source_type = 'set' AND source_id = ?",
            (track_id, EMOJI, str(playlist_id)),
        ).fetchone()[0]


def test_non_set_playlist_is_404() -> None:
    playlist_id = create_playlist("Plain", playlist_type="manual")
    assert client.get(f"/api/sets/{playlist_id}").status_code == 404


def test_add_orders_by_time_writes_comment_and_emoji(lib: dict) -> None:
    _add(lib, "a", 300_000)
    body = _add(lib, "b", 60_000)

    assert [e["track_id"] for e in body["entries"]] == [lib["b"], lib["a"]]
    assert [e["position_ms"] for e in body["entries"]] == [60_000, 300_000]
    assert body["inserted"] and body["comment_written"]
    assert track_notes.read_notes(lib["edm"] / "2021/Nov 21/a.mp3") == "BHD03 | sc text"
    assert (
        track_notes.read_notes(lib["edm"] / "2021/Dec 21/b.mp3") == "BHD03 BHD04 | old"
    )
    assert _set_emoji_rows(lib["a"], lib["playlist"]) == 1


def test_re_add_retimes_without_duplicating(lib: dict) -> None:
    _add(lib, "a", 300_000)
    body = _add(lib, "a", 10_000)

    assert not body["inserted"]
    assert [e["position_ms"] for e in body["entries"]] == [10_000]
    assert _set_emoji_rows(lib["a"], lib["playlist"]) == 1
    assert track_notes.read_notes(lib["edm"] / "2021/Nov 21/a.mp3") == "BHD03 | sc text"
    with get_db_connection() as conn:
        count = conn.execute(
            "SELECT track_count FROM playlists WHERE id = ?", (lib["playlist"],)
        ).fetchone()[0]
    assert count == 1


def test_remove_reverses_everything(lib: dict) -> None:
    _add(lib, "b", 1000)
    response = client.delete(f"/api/sets/{lib['playlist']}/tracks/{lib['b']}")

    assert response.status_code == 200
    assert response.json()["entries"] == []
    assert track_notes.read_notes(lib["edm"] / "2021/Dec 21/b.mp3") == "BHD04 | old"
    assert _set_emoji_rows(lib["b"], lib["playlist"]) == 0
    missing = client.delete(f"/api/sets/{lib['playlist']}/tracks/{lib['b']}")
    assert missing.status_code == 404


def test_retime_moves_entry(lib: dict) -> None:
    _add(lib, "a", 1000)
    _add(lib, "b", 2000)
    response = client.patch(
        f"/api/sets/{lib['playlist']}/tracks/{lib['a']}", json={"position_ms": 5000}
    )
    assert [e["track_id"] for e in response.json()["entries"]] == [lib["b"], lib["a"]]


def test_unsupported_format_still_adds(lib: dict) -> None:
    body = _add(lib, "opus", 1000)
    assert body["inserted"] and not body["comment_written"]
    assert body["entries"][0]["comment_supported"] is False


def test_writes_clear_playlist_tracks_cache(lib: dict) -> None:
    playlists_router._playlist_tracks_cache[("stale",)] = (0.0, ([], 0))
    _add(lib, "a", 1000)
    assert playlists_router._playlist_tracks_cache == {}


def test_candidates_respect_date_bpm_and_membership(lib: dict) -> None:
    url = f"/api/sets/{lib['playlist']}/candidates"
    ids = {c["id"] for c in client.get(url).json()}
    # late is after the set, undated is tagged 2023, the recording is a set
    assert ids == {lib["a"], lib["b"], lib["opus"]}

    bpm_ids = {c["id"] for c in client.get(url, params={"bpm": 140}).json()}
    assert bpm_ids == {lib["a"], lib["opus"]}

    halftime_ids = {c["id"] for c in client.get(url, params={"bpm": 280}).json()}
    assert halftime_ids == {lib["a"], lib["opus"]}  # 140 at double tempo

    _add(lib, "a", 1000)
    assert lib["a"] not in {c["id"] for c in client.get(url).json()}


def test_candidates_fuzzy_and_genre(lib: dict) -> None:
    url = f"/api/sets/{lib['playlist']}/candidates"
    top = client.get(url, params={"q": "A a"}).json()[0]
    assert top["id"] == lib["a"] and top["folder_month"] == "2021-11"
    # case-insensitive: "B" matches the title "b"
    assert client.get(url, params={"q": "B"}).json()[0]["id"] == lib["b"]
    genre_ids = {c["id"] for c in client.get(url, params={"genre": "riddim"}).json()}
    assert genre_ids == {lib["b"], lib["opus"]}  # opus has no genre: kept


def test_set_emoji_is_protected_from_manual_removal(lib: dict) -> None:
    _add(lib, "a", 1000)
    response = client.delete(f"/api/emojis/tracks/{lib['a']}/emojis/{EMOJI}")
    assert response.json() == {"removed": False, "protected": True}


def test_v84_backfills_set_code_from_emoji_name() -> None:
    playlist_id = create_playlist("Old set", playlist_type="manual")
    with get_db_connection() as conn:
        conn.execute(
            "INSERT INTO emoji_metadata (emoji_id, type, default_name, use_count)"
            " VALUES ('custom-swh01', 'custom', 'SWH01 Stoned With Headphones', 0)"
        )
        conn.execute(
            "UPDATE playlists SET emoji_id = 'custom-swh01' WHERE id = ?",
            (playlist_id,),
        )
        _migrate_v84_set_rebuild(conn)
        code = conn.execute(
            "SELECT set_code FROM playlists WHERE id = ?", (playlist_id,)
        ).fetchone()[0]
    assert code == "SWH01"
