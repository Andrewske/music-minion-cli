"""Export a playlist, and the playlists its buckets link to, into a shared folder.

Built for sharing with someone over Syncthing: the folder holds one audio
directory named after the source playlist, plus one M3U8 per playlist whose
entries point into that directory. Audio is copied once and shared by every
M3U8, so the child playlists cost no extra disk.

Layout:
    <folder>/<source>.m3u8
    <folder>/<child>.m3u8 ...
    <folder>/<source>/<audio files>

Files already in the audio directory are matched by filename stem, so an older
.opus copy of a track counts as present even when the library has the .mp3.
Audio no longer in any playlist is reported, never deleted.
"""

import os
import shutil
import sqlite3
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from loguru import logger

from music_minion.core.config import Config
from music_minion.core.database import get_db_connection


@dataclass(frozen=True)
class SharedPlaylist:
    name: str
    paths: tuple[str, ...]  # Library file paths, in playlist order


def _stem(path: str) -> str:
    return Path(path).stem.lower()


def _playlist_name(conn: sqlite3.Connection, playlist_id: int) -> str:
    row = conn.execute(
        "SELECT name FROM playlists WHERE id = ?", (playlist_id,)
    ).fetchone()
    if not row:
        raise LookupError(f"Playlist {playlist_id} not found")
    return row["name"]


def _playlist_paths(conn: sqlite3.Connection, playlist_id: int) -> list[str | None]:
    rows = conn.execute(
        """SELECT t.local_path FROM playlist_tracks pt
           JOIN tracks t ON t.id = pt.track_id
           WHERE pt.playlist_id = ? ORDER BY pt.position""",
        (playlist_id,),
    ).fetchall()
    return [r["local_path"] for r in rows]


def _linked_playlist_ids(conn: sqlite3.Connection, playlist_id: int) -> list[int]:
    """Playlists linked to the source's active bucket session, in bucket order."""
    rows = conn.execute(
        """SELECT bpl.playlist_id FROM bucket_sessions s
           JOIN buckets b ON b.session_id = s.id
           JOIN bucket_playlist_links bpl ON bpl.bucket_id = b.id
           WHERE s.playlist_id = ? AND s.status = 'active'
           ORDER BY b.position""",
        (playlist_id,),
    ).fetchall()
    return list(dict.fromkeys(r["playlist_id"] for r in rows))


def order_source(source: list[str], children: list[SharedPlaylist]) -> list[str]:
    """Source tracks in child (bucket) order, then any not in a child, deduped."""
    members = set(source)
    in_children = [p for c in children for p in c.paths if p in members]
    return list(dict.fromkeys(in_children + source))


def load_share(
    playlist_id: int,
) -> tuple[SharedPlaylist, list[SharedPlaylist], list[str]]:
    """Read the source playlist and its linked children.

    Returns:
        (source, children, notes about tracks skipped for having no local file)
    """
    with get_db_connection() as conn:
        name = _playlist_name(conn, playlist_id)
        raw = _playlist_paths(conn, playlist_id)
        children = [
            SharedPlaylist(
                _playlist_name(conn, cid),
                tuple(p for p in _playlist_paths(conn, cid) if p),
            )
            for cid in _linked_playlist_ids(conn, playlist_id)
        ]
    source = [p for p in raw if p]
    skipped = len(raw) - len(source)
    notes = [f"{skipped} tracks in '{name}' have no local file"] if skipped else []
    for note in notes:
        logger.warning(f"share export: {note}")
    ordered = SharedPlaylist(name, tuple(order_source(source, children)))
    return ordered, children, notes


def build_m3u8(name: str, audio_dir: str, filenames: list[str]) -> str:
    """M3U8 text whose entries are relative to the shared folder root."""
    lines = ["#EXTM3U", f"#PLAYLIST:{name}"]
    return "\n".join(lines + [f"{audio_dir}/{f}" for f in filenames]) + "\n"


def _write_atomic(path: Path, text: str) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def sync_audio(
    audio_dir: Path, paths: list[str]
) -> tuple[dict[str, str], int, list[str]]:
    """Copy tracks missing from audio_dir (matched by stem).

    Returns:
        (stem -> filename in audio_dir, number copied, paths missing on disk)
    """
    audio_dir.mkdir(parents=True, exist_ok=True)
    present = {_stem(f.name): f.name for f in audio_dir.iterdir() if f.is_file()}
    copied, missing = 0, []
    for path in dict.fromkeys(paths):
        if _stem(path) in present:
            continue
        if not os.path.exists(path):
            missing.append(path)
            continue
        shutil.copy2(path, audio_dir / Path(path).name)
        present[_stem(path)] = Path(path).name
        copied += 1
    return present, copied, missing


def _write_playlist(
    folder: Path, audio_dir: str, pl: SharedPlaylist, present: dict[str, str]
) -> dict[str, Any]:
    files = [present[_stem(p)] for p in pl.paths if _stem(p) in present]
    path = folder / f"{pl.name}.m3u8"
    _write_atomic(path, build_m3u8(pl.name, audio_dir, files))
    return {"name": pl.name, "path": str(path), "tracks": len(files)}


def export_share(playlist_id: int, cfg: Config) -> dict[str, Any]:
    """Copy new audio into the shared folder and rewrite every M3U8.

    Raises:
        LookupError: Playlist not found
        ValueError: Sharing not configured for this playlist
        OSError: Shared folder unreadable or unwritable
    """
    if not cfg.share.folder or playlist_id not in cfg.share.playlist_ids:
        raise ValueError(
            f"Playlist {playlist_id} isn't shared; add it to [share] playlist_ids "
            f"in config.toml (folder={cfg.share.folder!r})"
        )
    folder = Path(cfg.share.folder)
    if not folder.is_dir():
        raise OSError(f"Shared folder {folder} doesn't exist (is it mounted?)")
    source, children, skipped = load_share(playlist_id)
    all_paths = list(source.paths) + [p for c in children for p in c.paths]
    present, copied, missing = sync_audio(folder / source.name, all_paths)
    written = [
        _write_playlist(folder, source.name, pl, present) for pl in [source, *children]
    ]
    listed = {_stem(p) for p in all_paths}
    orphans = sorted(f for s, f in present.items() if s not in listed)
    logger.info(
        f"share export: playlist {playlist_id} '{source.name}' -> {folder}: "
        f"{copied} copied, {len(missing)} missing, {len(orphans)} orphans, "
        f"playlists {[(w['name'], w['tracks']) for w in written]}"
    )
    return {
        "playlist_id": playlist_id,
        "folder": str(folder),
        "playlists": written,
        "copied": copied,
        "missing": missing,
        "orphans": orphans,
        "skipped": skipped,
    }


def share_targets(cfg: Config) -> list[int]:
    """Playlist ids that can be exported to the shared folder."""
    return list(cfg.share.playlist_ids) if cfg.share.folder else []


def resolve_share_target(target: str) -> int:
    """Playlist id from an id string or an exact playlist name.

    Raises:
        LookupError: No playlist with that name
    """
    if target.isdigit():
        return int(target)
    with get_db_connection() as conn:
        row = conn.execute(
            "SELECT id FROM playlists WHERE name = ?", (target,)
        ).fetchone()
    if not row:
        raise LookupError(f"No playlist named {target!r}")
    return row["id"]
