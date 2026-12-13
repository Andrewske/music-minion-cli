"""Set tracklist rebuild (#127): place tracks in a DJ-set playlist by recording time.

A set entry is three things kept together: the playlist_tracks row (with
position_ms), the set emoji (track_emojis source_type='set', source_id=<id>)
and the set code at the front of the file's COMMENT. The COMMENT write runs
first because it is idempotent: if the DB step then fails, a retry is safe.
"""

import uuid
from datetime import date
from pathlib import Path
from sqlite3 import Connection
from typing import Any

from loguru import logger
from rapidfuzz import fuzz, process, utils

from music_minion.core.database import get_db_connection
from music_minion.domain.library import track_notes
from music_minion.domain.playlists.set_codes import (
    add_set_code,
    folder_month,
    is_candidate_date_ok,
    remove_set_code,
)
from music_minion.domain.sync.engine import get_file_mtime, mtime_after_own_write

FUZZY_CUTOFF = 60  # WRatio: partial names ("skrill") score ~90, noise stays under
_ENTRY_COLUMNS = (
    "pt.track_id, pt.position, pt.position_ms, t.title, t.artist, t.bpm,"
    " t.genre, t.local_path, t.duration"
)


def get_set(playlist_id: int, conn: Connection) -> dict[str, Any] | None:
    """The playlist row when it is a set (has set_code and a recording), else None."""
    row = conn.execute(
        "SELECT p.*, t.title AS recording_title, t.duration AS recording_duration"
        " FROM playlists p JOIN tracks t ON t.id = p.recording_track_id"
        " WHERE p.id = ? AND p.set_code IS NOT NULL",
        (playlist_id,),
    ).fetchone()
    return dict(row) if row else None


def get_set_entries(playlist_id: int, conn: Connection) -> list[dict[str, Any]]:
    """Set entries in playlist order, flagged with whether COMMENT is writable."""
    rows = conn.execute(
        f"SELECT {_ENTRY_COLUMNS} FROM playlist_tracks pt"
        " JOIN tracks t ON t.id = pt.track_id"
        " WHERE pt.playlist_id = ? ORDER BY pt.position",
        (playlist_id,),
    ).fetchall()
    return [
        {**dict(r), "comment_supported": _comment_supported(r["local_path"])}
        for r in rows
    ]


def _comment_supported(local_path: str | None) -> bool:
    return bool(local_path) and track_notes.supports_notes(Path(local_path))


def write_comment_code(track_id: int, path: Path | None, code: str, add: bool) -> bool:
    """Add or strip `code` in the file's COMMENT. False when the file can't carry one.

    Raises OSError/MutagenError when the write itself fails.
    """
    if path is None or not track_notes.supports_notes(path):
        return False
    old = track_notes.read_notes(path)
    new = add_set_code(old, code) if add else remove_set_code(old, code)
    if new == old:
        return True
    before = get_file_mtime(str(path))
    track_notes.write_notes(path, new)
    logger.info(f"Set code {code} {'added to' if add else 'removed from'} {path.name}")
    _record_own_write(track_id, before, path)
    return True


def _record_own_write(track_id: int, before: float | None, path: Path) -> None:
    """Advance file_mtime past our own write (see mtime_after_own_write)."""
    with get_db_connection() as conn:
        row = conn.execute(
            "SELECT file_mtime FROM tracks WHERE id = ?", (track_id,)
        ).fetchone()
        stored = row["file_mtime"] if row else None
        conn.execute(
            "UPDATE tracks SET file_mtime = ? WHERE id = ?",
            (
                mtime_after_own_write(stored, before, get_file_mtime(str(path))),
                track_id,
            ),
        )
        conn.commit()


def _renumber(conn: Connection, playlist_id: int) -> None:
    """Positions follow recording time; untimed entries keep their order, last."""
    rows = conn.execute(
        "SELECT id FROM playlist_tracks WHERE playlist_id = ?"
        " ORDER BY position_ms IS NULL, position_ms, position",
        (playlist_id,),
    ).fetchall()
    conn.executemany(
        "UPDATE playlist_tracks SET position = ? WHERE id = ?",
        [(index, row["id"]) for index, row in enumerate(rows)],
    )


def _upsert_entry(
    conn: Connection, playlist_id: int, track_id: int, position_ms: int | None
) -> bool:
    """Insert the entry, or retime it when already present. True when inserted."""
    updated = conn.execute(
        "UPDATE playlist_tracks SET position_ms = ? WHERE playlist_id = ? AND track_id = ?",
        (position_ms, playlist_id, track_id),
    ).rowcount
    if updated:
        return False
    conn.execute(
        "INSERT INTO playlist_tracks (playlist_id, track_id, position, position_ms)"
        " VALUES (?, ?, (SELECT COALESCE(MAX(position) + 1, 0) FROM playlist_tracks"
        " WHERE playlist_id = ?), ?)",
        (playlist_id, track_id, playlist_id, position_ms),
    )
    conn.execute(
        "UPDATE playlists SET track_count = track_count + 1,"
        " updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        (playlist_id,),
    )
    return True


def ensure_set_emoji(
    conn: Connection, track_id: int, emoji_id: str | None, playlist_id: int
) -> None:
    """Tag the track with the set emoji once. track_emojis has a uuid PK, so
    INSERT OR IGNORE would never dedupe; check explicitly."""
    if not emoji_id:
        return
    exists = conn.execute(
        "SELECT 1 FROM track_emojis WHERE track_id = ? AND source_type = 'set'"
        " AND source_id = ?",
        (track_id, str(playlist_id)),
    ).fetchone()
    if exists:
        return
    conn.execute(
        "INSERT INTO track_emojis (id, track_id, emoji_id, source_type, source_id)"
        " VALUES (?, ?, ?, 'set', ?)",
        (uuid.uuid4().hex, track_id, emoji_id, str(playlist_id)),
    )
    conn.execute(
        "UPDATE emoji_metadata SET use_count = use_count + 1,"
        " last_used = CURRENT_TIMESTAMP WHERE emoji_id = ?",
        (emoji_id,),
    )


def is_in_set(playlist_id: int, track_id: int) -> bool:
    with get_db_connection() as conn:
        row = conn.execute(
            "SELECT 1 FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?",
            (playlist_id, track_id),
        ).fetchone()
    return row is not None


def save_set_entry(
    set_row: dict[str, Any], track_id: int, position_ms: int | None
) -> bool:
    """Add or retime a set entry and its emoji in one transaction. True when new."""
    playlist_id = set_row["id"]
    with get_db_connection() as conn:
        inserted = _upsert_entry(conn, playlist_id, track_id, position_ms)
        ensure_set_emoji(conn, track_id, set_row["emoji_id"], playlist_id)
        _renumber(conn, playlist_id)
        conn.commit()
    return inserted


def retime_set_entry(playlist_id: int, track_id: int, position_ms: int | None) -> bool:
    """Move an existing entry; never inserts. False when the track isn't in the set."""
    with get_db_connection() as conn:
        updated = conn.execute(
            "UPDATE playlist_tracks SET position_ms = ?"
            " WHERE playlist_id = ? AND track_id = ?",
            (position_ms, playlist_id, track_id),
        ).rowcount
        if updated:
            _renumber(conn, playlist_id)
        conn.commit()
    return bool(updated)


def delete_set_entry(set_row: dict[str, Any], track_id: int) -> bool:
    """Drop a set entry and its set emoji. False when the track wasn't in the set."""
    playlist_id = set_row["id"]
    with get_db_connection() as conn:
        deleted = conn.execute(
            "DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?",
            (playlist_id, track_id),
        ).rowcount
        if not deleted:
            return False
        conn.execute(
            "DELETE FROM track_emojis WHERE track_id = ? AND source_type = 'set'"
            " AND source_id = ?",
            (track_id, str(playlist_id)),
        )
        conn.execute(
            "UPDATE playlists SET track_count = track_count - 1,"
            " updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (playlist_id,),
        )
        _renumber(conn, playlist_id)
        conn.commit()
    return True


def _candidate_pool(conn: Connection, playlist_id: int) -> list[dict[str, Any]]:
    """Local tracks not already in the set, minus recordings of sets."""
    rows = conn.execute(
        "SELECT id, title, artist, genre, bpm, year, duration, local_path FROM tracks"
        " WHERE local_path IS NOT NULL AND local_path != ''"
        " AND local_path NOT LIKE '%/kevinbigfoot/%'"
        " AND local_path NOT LIKE '%/live_sets/%'"
        " AND id NOT IN (SELECT track_id FROM playlist_tracks WHERE playlist_id = ?)"
        " AND id NOT IN (SELECT recording_track_id FROM playlists"
        "                WHERE recording_track_id IS NOT NULL)",
        (playlist_id,),
    ).fetchall()
    return [dict(r) for r in rows]


def _bpm_ok(track_bpm: float | None, bpm: float | None, band_pct: float) -> bool:
    """Missing BPM never hides a track; the band allows for mix pitch.

    Half and double tempo match too: Serato tags a lot of DnB at ~87, not ~174.
    """
    if not bpm or not track_bpm:
        return True
    return any(
        abs(track_bpm * factor - bpm) <= bpm * band_pct / 100 for factor in (0.5, 1, 2)
    )


def _genre_ok(track_genre: str | None, genres: set[str]) -> bool:
    return not genres or not track_genre or track_genre.lower() in genres


def _rank(tracks: list[dict[str, Any]], q: str, limit: int) -> list[dict[str, Any]]:
    """Fuzzy rank on "artist title" when q is given, else newest folder first."""
    if not q.strip():
        undated = (0, 0)
        ordered = sorted(
            tracks, key=lambda t: folder_month(t["local_path"]) or undated, reverse=True
        )
        return ordered[:limit]
    choices = [f"{t['artist'] or ''} {t['title'] or ''}" for t in tracks]
    hits = process.extract(
        q,
        choices,
        scorer=fuzz.WRatio,
        processor=utils.default_process,
        score_cutoff=FUZZY_CUTOFF,
        limit=limit,
    )
    return [tracks[index] for _, _, index in hits]


def _public_candidate(track: dict[str, Any]) -> dict[str, Any]:
    month = folder_month(track["local_path"])
    return {
        **{k: v for k, v in track.items() if k != "local_path"},
        "folder_month": f"{month[0]}-{month[1]:02d}" if month else None,
    }


def get_set_candidates(
    set_row: dict[str, Any],
    q: str = "",
    bpm: float | None = None,
    band_pct: float = 6.0,
    genres: list[str] | None = None,
    limit: int = 100,
) -> list[dict[str, Any]]:
    """Tracks that could be in this set: dated no later than the recording,
    within the BPM band and genres, ranked by the fuzzy query."""
    recorded_on = (
        date.fromisoformat(set_row["recorded_on"]) if set_row["recorded_on"] else None
    )
    wanted_genres = {g.lower() for g in genres or []}
    with get_db_connection() as conn:
        pool = _candidate_pool(conn, set_row["id"])
    matching = [
        t
        for t in pool
        if is_candidate_date_ok(t["local_path"], t["year"], recorded_on)
        and _bpm_ok(t["bpm"], bpm, band_pct)
        and _genre_ok(t["genre"], wanted_genres)
    ]
    return [_public_candidate(t) for t in _rank(matching, q, limit)]
