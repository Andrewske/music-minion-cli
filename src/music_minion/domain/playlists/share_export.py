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

import fcntl
import hashlib
import os
import shutil
import sqlite3
import tempfile
import uuid
from collections import Counter
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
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


def safe_name(name: str) -> str:
    """A playlist name usable as one path component (no separators, no '..').

    Raises:
        ValueError: Nothing usable left after cleaning
    """
    cleaned = "".join("-" if c in "/\\:" or ord(c) < 32 else c for c in name)
    cleaned = cleaned.strip(" .")
    if not cleaned:
        raise ValueError(f"Playlist name {name!r} can't be used as a file name")
    return cleaned


def _inside(root: Path, path: Path) -> Path:
    """path, after checking it resolves inside root."""
    if not path.resolve().is_relative_to(root.resolve()):
        raise ValueError(f"{path} would land outside the shared folder {root}")
    return path


def _temp_for(path: Path) -> Path:
    # Syncthing never syncs .syncthing.*.tmp, so half-written files stay local
    return path.with_name(f".syncthing.{path.name}.{uuid.uuid4().hex}.tmp")


def _publish(path: Path, write: Callable[[Path], object]) -> None:
    """Write via a unique temp file, then atomically move it into place."""
    tmp = _temp_for(path)
    try:
        write(tmp)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def dest_names(paths: list[str]) -> dict[str, str]:
    """Filename in the shared audio dir for each library path.

    Plain basenames, except tracks sharing a stem get their parent folder
    appended, so two different 'song.mp3's never collapse into one file.

    Raises:
        ValueError: Collision that the parent folder can't break
    """
    by_stem: dict[str, list[str]] = {}
    for p in dict.fromkeys(paths):
        by_stem.setdefault(_stem(p), []).append(p)
    names = {
        p: Path(p).name if len(group) == 1 else _qualified(p)
        for group in by_stem.values()
        for p in group
    }
    _reject_duplicates(names.values(), "audio files")
    return names


def _qualified(path: str) -> str:
    p = Path(path)
    return f"{p.stem} [{safe_name(p.parent.name or 'root')}]{p.suffix}"


def _reject_duplicates(names: Iterable[str], what: str) -> None:
    counts = Counter(_stem(n) for n in names)
    dupes = sorted(n for n, c in counts.items() if c > 1)
    if dupes:
        raise ValueError(f"Shared {what} would collide: {dupes}")


def sync_audio(
    audio_dir: Path, names: dict[str, str]
) -> tuple[dict[str, str], int, list[str]]:
    """Copy tracks missing from audio_dir (matched by stem of their dest name).

    Returns:
        (stem -> filename in audio_dir, number copied, paths missing on disk)
    """
    audio_dir.mkdir(parents=True, exist_ok=True)
    present = {
        _stem(f.name): f.name
        for f in audio_dir.iterdir()
        if f.is_file() and not f.name.startswith(".syncthing.")
    }
    copied, missing = 0, []
    for path, name in names.items():
        if _stem(name) in present:
            continue
        if not os.path.exists(path):
            missing.append(path)
            continue
        _publish(audio_dir / name, lambda tmp, src=path: shutil.copy2(src, tmp))
        present[_stem(name)] = name
        copied += 1
    return present, copied, missing


def _write_playlist(
    folder: Path, audio_dir: str, pl: SharedPlaylist, files: list[str]
) -> dict[str, Any]:
    path = _inside(folder, folder / f"{safe_name(pl.name)}.m3u8")
    text = build_m3u8(pl.name, audio_dir, files)
    _publish(path, lambda tmp: tmp.write_text(text, encoding="utf-8"))
    return {"name": pl.name, "path": str(path), "tracks": len(files)}


def _present_files(
    pl: SharedPlaylist, names: dict[str, str], present: dict[str, str]
) -> list[str]:
    """Files actually in the audio dir for pl (an older .opus beats the .mp3 name)."""
    stems = [_stem(names[p]) for p in pl.paths]
    return [present[s] for s in stems if s in present]


@contextmanager
def _export_lock(folder: Path) -> Iterator[None]:
    """Serialize exports into one folder across threads and processes."""
    digest = hashlib.sha1(str(folder.resolve()).encode()).hexdigest()[:12]
    lock_path = Path(tempfile.gettempdir()) / f"music-minion-share-{digest}.lock"
    with open(lock_path, "w") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


def _require_folder(playlist_id: int, cfg: Config) -> Path:
    if not cfg.share.folder or playlist_id not in cfg.share.playlist_ids:
        raise ValueError(
            f"Playlist {playlist_id} isn't shared; add it to [share] playlist_ids "
            f"in config.toml (folder={cfg.share.folder!r})"
        )
    folder = Path(cfg.share.folder)
    if not folder.is_dir():
        raise OSError(f"Shared folder {folder} doesn't exist (is it mounted?)")
    return folder


def _run_export(folder: Path, playlist_id: int) -> dict[str, Any]:
    source, children, skipped = load_share(playlist_id)
    playlists = [source, *children]
    _reject_duplicates([safe_name(pl.name) for pl in playlists], "playlist files")
    audio_dir = safe_name(source.name)
    names = dest_names([p for pl in playlists for p in pl.paths])
    present, copied, missing = sync_audio(_inside(folder, folder / audio_dir), names)
    written = [
        _write_playlist(folder, audio_dir, pl, _present_files(pl, names, present))
        for pl in playlists
    ]
    listed = {_stem(n) for n in names.values()}
    orphans = sorted(f for s, f in present.items() if s not in listed)
    return {
        "playlist_id": playlist_id,
        "folder": str(folder),
        "playlists": written,
        "copied": copied,
        "missing": missing,
        "orphans": orphans,
        "skipped": skipped,
    }


def export_share(playlist_id: int, cfg: Config) -> dict[str, Any]:
    """Copy new audio into the shared folder and rewrite every M3U8.

    Raises:
        LookupError: Playlist not found
        ValueError: Sharing not configured, or names that would collide/escape
        OSError: Shared folder unreadable or unwritable
    """
    folder = _require_folder(playlist_id, cfg)
    with _export_lock(folder):
        result = _run_export(folder, playlist_id)
    logger.info(
        f"share export: playlist {playlist_id} -> {folder}: {result['copied']} copied, "
        f"{len(result['missing'])} missing, {len(result['orphans'])} orphans, "
        f"playlists {[(w['name'], w['tracks']) for w in result['playlists']]}"
    )
    return result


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
