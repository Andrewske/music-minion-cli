"""Share export: source playlist + bucket-linked children into a shared folder."""

from pathlib import Path

import pytest

from music_minion.core.config import Config, ShareConfig
from music_minion.core.database import get_db_connection
from music_minion.domain.playlists.share_export import (
    SharedPlaylist,
    build_m3u8,
    export_share,
    order_source,
    share_targets,
)


def test_order_source_follows_children_then_leftovers() -> None:
    children = [
        SharedPlaylist("a", ("/x/3", "/x/1")),
        SharedPlaylist("b", ("/x/9", "/x/2")),
    ]
    # /x/9 isn't in the source, /x/4 isn't in a child
    assert order_source(["/x/1", "/x/2", "/x/3", "/x/4"], children) == [
        "/x/3",
        "/x/1",
        "/x/2",
        "/x/4",
    ]


def test_build_m3u8_relative_entries() -> None:
    assert build_m3u8("Mix", "Mix", ["a.mp3", "b.opus"]) == (
        "#EXTM3U\n#PLAYLIST:Mix\nMix/a.mp3\nMix/b.opus\n"
    )


def test_share_targets_empty_without_folder() -> None:
    assert share_targets(Config(share=ShareConfig(folder="", playlist_ids=[1]))) == []


def _track(conn, path: Path) -> int:
    return conn.execute(
        "INSERT INTO tracks (title, local_path) VALUES (?, ?)", (path.stem, str(path))
    ).lastrowid


def _playlist(conn, name: str, track_ids: list[int]) -> int:
    pid = conn.execute(
        "INSERT INTO playlists (name, type, library) VALUES (?, 'manual', 'local')",
        (name,),
    ).lastrowid
    conn.executemany(
        "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)",
        [(pid, t, i) for i, t in enumerate(track_ids)],
    )
    return pid


def _link_buckets(conn, source_id: int, links: list[tuple[str, int]]) -> None:
    conn.execute(
        "INSERT INTO bucket_sessions (id, playlist_id, status) VALUES ('s', ?, 'active')",
        (source_id,),
    )
    for pos, (bucket, target) in enumerate(links):
        conn.execute(
            "INSERT INTO buckets (id, session_id, name, position) VALUES (?, 's', ?, ?)",
            (bucket, bucket, pos),
        )
        conn.execute(
            "INSERT INTO bucket_playlist_links (id, bucket_id, playlist_id) VALUES (?, ?, ?)",
            (f"l-{bucket}", bucket, target),
        )


@pytest.fixture
def library(tmp_path: Path) -> dict:
    lib = tmp_path / "lib"
    lib.mkdir()
    files = [lib / f"{n}.mp3" for n in ("soft", "warm", "heavy", "loose")]
    for f in files:
        f.write_bytes(b"audio")
    with get_db_connection() as conn:
        soft, warm, heavy, loose = (_track(conn, f) for f in files)
        src = _playlist(conn, "Ours", [loose, heavy, warm, soft])
        chill = _playlist(conn, "Chill", [soft, warm])
        hard = _playlist(conn, "Hard", [heavy])
        _link_buckets(conn, src, [("c1", chill), ("h1", hard), ("h2", hard)])
        conn.commit()
    share = tmp_path / "share"
    (share / "Ours").mkdir(parents=True)
    (share / "Ours" / "soft.opus").write_bytes(b"old copy")  # matched by stem
    (share / "Ours" / "gone.mp3").write_bytes(b"orphan")
    return {
        "src": src,
        "share": share,
        "cfg": Config(share=ShareConfig(str(share), [src])),
    }


def test_export_share_writes_all_playlists(library: dict) -> None:
    result = export_share(library["src"], library["cfg"])
    share = library["share"]

    assert result["copied"] == 3  # soft already present as .opus
    assert result["orphans"] == ["gone.mp3"]
    assert [(p["name"], p["tracks"]) for p in result["playlists"]] == [
        ("Ours", 4),
        ("Chill", 2),
        ("Hard", 1),
    ]
    assert (share / "Ours.m3u8").read_text().splitlines()[2:] == [
        "Ours/soft.opus",
        "Ours/warm.mp3",
        "Ours/heavy.mp3",
        "Ours/loose.mp3",
    ]
    assert (share / "Hard.m3u8").read_text().splitlines()[2:] == ["Ours/heavy.mp3"]
    assert (share / "Ours" / "gone.mp3").exists()  # never deletes


def test_export_share_is_idempotent(library: dict) -> None:
    export_share(library["src"], library["cfg"])
    assert export_share(library["src"], library["cfg"])["copied"] == 0


def test_export_share_rejects_unconfigured_playlist(library: dict) -> None:
    cfg = Config(share=ShareConfig(str(library["share"]), []))
    with pytest.raises(ValueError, match="isn't shared"):
        export_share(library["src"], cfg)


def test_export_share_missing_folder(library: dict, tmp_path: Path) -> None:
    cfg = Config(share=ShareConfig(str(tmp_path / "nope"), [library["src"]]))
    with pytest.raises(OSError, match="mounted"):
        export_share(library["src"], cfg)
