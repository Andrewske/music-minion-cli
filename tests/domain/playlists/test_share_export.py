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


def test_resolve_share_target_by_id_and_name(library: dict) -> None:
    from music_minion.domain.playlists.share_export import resolve_share_target

    assert resolve_share_target(str(library["src"])) == library["src"]
    assert resolve_share_target("Ours") == library["src"]
    with pytest.raises(LookupError, match="No playlist named"):
        resolve_share_target("Nope")


def test_cli_share_exports_configured_playlists(
    library: dict, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    from music_minion import cli

    monkeypatch.setattr("music_minion.core.config.load_config", lambda: library["cfg"])
    assert cli.run_share(None) == 0
    out = capsys.readouterr().out
    assert "copied: 3" in out
    assert "Hard.m3u8: 1 tracks" in out
    assert "1 files no longer in any playlist (kept)" in out


def test_cli_share_unknown_name_fails(
    library: dict, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    from music_minion import cli

    monkeypatch.setattr("music_minion.core.config.load_config", lambda: library["cfg"])
    assert cli.run_share("Nope") == 1
    assert "No playlist named" in capsys.readouterr().out


# --- Review hardening: escapes, collisions, partial copies, concurrency ---


def _rename(playlist_id: int, name: str, library: str = "local") -> None:
    with get_db_connection() as conn:
        conn.execute(
            "UPDATE playlists SET name = ?, library = ? WHERE id = ?",
            (name, library, playlist_id),
        )
        conn.commit()


def _child_id(name: str) -> int:
    with get_db_connection() as conn:
        return conn.execute(
            "SELECT id FROM playlists WHERE name = ?", (name,)
        ).fetchone()[0]


def test_safe_name_strips_separators_and_dots() -> None:
    from music_minion.domain.playlists.share_export import safe_name

    assert safe_name("../victim") == "-victim"
    assert safe_name("Genre/Chill") == "Genre-Chill"
    with pytest.raises(ValueError):
        safe_name("..")


def test_playlist_name_cannot_escape_share_folder(library: dict) -> None:
    _rename(_child_id("Hard"), "../victim")
    export_share(library["src"], library["cfg"])
    assert not (library["share"].parent / "victim.m3u8").exists()
    assert (library["share"] / "-victim.m3u8").exists()


def test_same_stem_tracks_get_distinct_files(library: dict, tmp_path: Path) -> None:
    other = tmp_path / "elsewhere"
    other.mkdir()
    (other / "warm.mp3").write_bytes(b"different audio")
    with get_db_connection() as conn:
        tid = _track(conn, other / "warm.mp3")
        conn.execute(
            "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, 99)",
            (library["src"], tid),
        )
        conn.commit()
    export_share(library["src"], library["cfg"])
    audio = library["share"] / "Ours"
    assert (audio / "warm [lib].mp3").read_bytes() == b"audio"
    assert (audio / "warm [elsewhere].mp3").read_bytes() == b"different audio"


def test_failed_copy_leaves_nothing_behind(
    library: dict, monkeypatch: pytest.MonkeyPatch
) -> None:
    def half_copy(src: str, dst: Path) -> None:
        Path(dst).write_bytes(b"trunc")
        raise OSError("disk full")

    monkeypatch.setattr("shutil.copy2", half_copy)
    with pytest.raises(OSError, match="disk full"):
        export_share(library["src"], library["cfg"])
    assert sorted(f.name for f in (library["share"] / "Ours").iterdir()) == [
        "gone.mp3",
        "soft.opus",
    ]


def test_colliding_playlist_names_rejected_before_writing(library: dict) -> None:
    _rename(_child_id("Hard"), "Ours", library="soundcloud")
    with pytest.raises(ValueError, match="collide"):
        export_share(library["src"], library["cfg"])
    assert not (library["share"] / "Ours.m3u8").exists()


def test_concurrent_exports_both_succeed(library: dict) -> None:
    from concurrent.futures import ThreadPoolExecutor

    with ThreadPoolExecutor(4) as pool:
        results = list(
            pool.map(lambda _: export_share(library["src"], library["cfg"]), range(4))
        )
    assert sum(r["copied"] for r in results) == 3
    assert not list(library["share"].rglob(".syncthing.*"))
