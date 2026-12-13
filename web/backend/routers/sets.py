"""DJ-set tracklist rebuild endpoints (#127)."""

import sqlite3
import threading
from pathlib import Path
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query
from loguru import logger
from mutagen import MutagenError
from pydantic import BaseModel, Field

from music_minion.core.config import Config
from music_minion.core.database import get_db_connection
from music_minion.core.path_security import validate_track_path
from music_minion.domain.playlists import set_rebuild

from ..deps import get_config
from .playlists import clear_playlist_tracks_cache

router = APIRouter(prefix="/api/sets", tags=["sets"])
# One writer at a time: each mutation is a file write plus a DB transaction,
# and two overlapping ones on the same file would race on its temp copy.
_WRITE_LOCK = threading.Lock()
ConfigDep = Annotated[Config, Depends(get_config)]


class SetEntryBody(BaseModel):
    track_id: int
    position_ms: int | None = Field(default=None, ge=0)


class SetEntryTimeBody(BaseModel):
    position_ms: int | None = Field(default=None, ge=0)


def _require_set(playlist_id: int) -> dict[str, Any]:
    with get_db_connection() as conn:
        set_row = set_rebuild.get_set(playlist_id, conn)
    if set_row is None:
        raise HTTPException(
            status_code=404,
            detail=f"Playlist {playlist_id} is not a set (needs set_code and recording)",
        )
    return set_row


def _validated_path(track_id: int, config: Config) -> Path | None:
    """The track's file when it exists inside the library, else None."""
    with get_db_connection() as conn:
        row = conn.execute(
            "SELECT local_path FROM tracks WHERE id = ?", (track_id,)
        ).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail=f"Track {track_id} not found")
    if not row["local_path"]:
        return None
    return validate_track_path(Path(row["local_path"]), config.music)


def _write_code(
    set_row: dict[str, Any], track_id: int, config: Config, add: bool
) -> bool:
    path = _validated_path(track_id, config)
    try:
        return set_rebuild.write_comment_code(track_id, path, set_row["set_code"], add)
    except (OSError, MutagenError) as error:
        logger.exception(f"Set {set_row['set_code']}: COMMENT write failed for {path}")
        raise HTTPException(
            status_code=500,
            detail=f"COMMENT write failed for track {track_id}: {error}",
        )


def _detail(set_row: dict[str, Any]) -> dict[str, Any]:
    with get_db_connection() as conn:
        entries = set_rebuild.get_set_entries(set_row["id"], conn)
    return {
        "set": set_row,
        "entries": [{k: v for k, v in e.items() if k != "local_path"} for e in entries],
    }


@router.get("/{playlist_id}")
def get_set_detail(playlist_id: int) -> dict[str, Any]:
    """Set metadata, recording and entries in playlist order."""
    return _detail(_require_set(playlist_id))


@router.get("/{playlist_id}/candidates")
def get_candidates(
    playlist_id: int,
    q: str = "",
    bpm: float | None = Query(default=None, gt=0),
    band: float = Query(default=6.0, ge=0, le=50),
    genre: Annotated[list[str] | None, Query()] = None,
    limit: int = Query(default=100, ge=1, le=500),
) -> list[dict[str, Any]]:
    """Library tracks that could be in this set (date, BPM band, genre, fuzzy q)."""
    set_row = _require_set(playlist_id)
    return set_rebuild.get_set_candidates(set_row, q, bpm, band, genre, limit)


def _undo_code(
    set_row: dict[str, Any], track_id: int, config: Config, added: bool
) -> None:
    """Best-effort compensation when the DB step fails after the COMMENT write."""
    try:
        _write_code(set_row, track_id, config, add=not added)
    except HTTPException:
        logger.error(
            f"Set {set_row['set_code']}: track {track_id} COMMENT left "
            f"{'with' if added else 'without'} its code after a DB failure"
        )


@router.post("/{playlist_id}/tracks")
def add_set_track(
    playlist_id: int, body: SetEntryBody, config: ConfigDep
) -> dict[str, Any]:
    """Add (or retime) a track: COMMENT code first, then entry + set emoji."""
    set_row = _require_set(playlist_id)
    with _WRITE_LOCK:
        comment_written = _write_code(set_row, body.track_id, config, add=True)
        try:
            inserted = set_rebuild.save_set_entry(
                set_row, body.track_id, body.position_ms
            )
        except sqlite3.Error:
            _undo_code(set_row, body.track_id, config, added=True)
            raise
    clear_playlist_tracks_cache()
    return {
        **_detail(set_row),
        "inserted": inserted,
        "comment_written": comment_written,
    }


def _not_in_set(track_id: int) -> HTTPException:
    return HTTPException(status_code=404, detail=f"Track {track_id} is not in the set")


@router.patch("/{playlist_id}/tracks/{track_id}")
def retime_set_track(
    playlist_id: int, track_id: int, body: SetEntryTimeBody
) -> dict[str, Any]:
    """Move an entry to a new recording time (never re-adds a removed one)."""
    set_row = _require_set(playlist_id)
    with _WRITE_LOCK:
        if not set_rebuild.retime_set_entry(playlist_id, track_id, body.position_ms):
            raise _not_in_set(track_id)
    clear_playlist_tracks_cache()
    return _detail(set_row)


@router.delete("/{playlist_id}/tracks/{track_id}")
def remove_set_track(
    playlist_id: int, track_id: int, config: ConfigDep
) -> dict[str, Any]:
    """Remove an entry: strip the COMMENT code, drop the entry and set emoji.

    Membership is checked first, so a non-member's file is never touched."""
    set_row = _require_set(playlist_id)
    with _WRITE_LOCK:
        if not set_rebuild.is_in_set(playlist_id, track_id):
            raise _not_in_set(track_id)
        _write_code(set_row, track_id, config, add=False)
        try:
            set_rebuild.delete_set_entry(set_row, track_id)
        except sqlite3.Error:
            _undo_code(set_row, track_id, config, added=False)
            raise
    clear_playlist_tracks_cache()
    return _detail(set_row)
