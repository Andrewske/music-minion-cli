"""Offline comparisons (plan Phase 4c): `comparison.record` and `comparison.undo`.

The server recomputes ELO from its own current ratings inside the command
transaction, so commands replayed in outbox order rate exactly like the same
sequence of online `/comparisons/record` calls.
"""

import json
import sqlite3
from collections.abc import Mapping
from datetime import datetime
from typing import Any

import anyio.from_thread
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator
from pydantic.alias_generators import to_camel

from music_minion.domain.rating.database import (
    get_playlist_comparison_progress,
    record_rated_comparison,
    undo_comparison_on,
)
from web.backend.offline.command_types import (
    CommandConflict,
    CommandInvalid,
    HandlerResult,
    SideEffect,
)
from web.backend.offline.play import parse_utc

_WIRE = ConfigDict(alias_generator=to_camel, extra="forbid", strict=True, frozen=True)


class ComparisonRecordPayload(BaseModel):
    model_config = _WIRE

    playlist_id: int = Field(gt=0)
    track_a_id: int = Field(gt=0)
    track_b_id: int = Field(gt=0)
    winner_id: int = Field(gt=0)
    compared_at_utc: datetime

    @field_validator("compared_at_utc", mode="before")
    @classmethod
    def _utc(cls, value: Any) -> datetime:
        if not isinstance(value, str):
            raise ValueError("timestamp must be an ISO-8601 string")  # noqa: TRY004 - pydantic wants ValueError
        return parse_utc(value)


class ComparisonUndoPayload(BaseModel):
    model_config = _WIRE

    playlist_id: int = Field(gt=0)
    command_id: str = Field(min_length=1, max_length=128)


def _parse[T: BaseModel](model: type[T], kind: str, payload: Mapping[str, Any]) -> T:
    try:
        return model.model_validate(dict(payload))
    except ValidationError as e:
        raise CommandInvalid(f"{kind} payload: {e.errors(include_url=False)}") from e


def parse_record(payload: Mapping[str, Any]) -> ComparisonRecordPayload:
    """Shape, UTC timestamp, distinct tracks, winner is one of them."""
    c = _parse(ComparisonRecordPayload, "comparison.record", payload)
    if c.track_a_id == c.track_b_id:
        raise CommandInvalid(
            "comparison.record: trackAId and trackBId are the same track"
        )
    if c.winner_id not in (c.track_a_id, c.track_b_id):
        raise CommandInvalid(
            f"comparison.record: winnerId {c.winner_id} is neither track"
            f" ({c.track_a_id}, {c.track_b_id})"
        )
    return c


def _require_members(
    conn: sqlite3.Connection, playlist_id: int, ids: tuple[int, int]
) -> None:
    rows = conn.execute(
        "SELECT track_id FROM playlist_tracks WHERE playlist_id = ? AND track_id IN (?, ?)",
        (playlist_id, *ids),
    ).fetchall()
    missing = sorted(set(ids) - {r["track_id"] for r in rows})
    if missing:
        raise CommandConflict(
            f"comparison: track(s) {missing} not in playlist {playlist_id}"
        )


def _broadcast_progress(playlist_id: int) -> None:
    """Same `comparison:update` the online endpoints send.

    Runs on the request's AnyIO worker thread; outside one (direct engine use)
    it raises, and the engine logs the failure without undoing the commit.
    """
    from web.backend.sync_manager import sync_manager

    progress = get_playlist_comparison_progress(playlist_id)
    anyio.from_thread.run(
        sync_manager.broadcast_comparison_update, playlist_id, progress
    )


def _clear_playlist_tracks_cache() -> None:
    from web.backend.routers.playlists import clear_playlist_tracks_cache

    clear_playlist_tracks_cache()


def _after_rating_write(playlist_id: int) -> tuple[SideEffect, ...]:
    """What the online record/undo endpoints do after their commit."""
    return (_clear_playlist_tracks_cache, lambda: _broadcast_progress(playlist_id))


def _sqlite_utc(moment: datetime) -> str:
    """CURRENT_TIMESTAMP's format, so imported and live rows sort together."""
    return moment.strftime("%Y-%m-%d %H:%M:%S")


def record_comparison(
    conn: sqlite3.Connection, payload: Mapping[str, Any]
) -> HandlerResult:
    """Record one phone comparison, rated from the server's current ratings.

    A pair already compared since the phone's snapshot is recorded anyway: it
    is a real judgement, and the online endpoint doesn't refuse repeats either.
    """
    c = parse_record(payload)
    _require_members(conn, c.playlist_id, (c.track_a_id, c.track_b_id))
    recorded = record_rated_comparison(
        conn,
        c.playlist_id,
        c.track_a_id,
        c.track_b_id,
        c.winner_id,
        compared_at=_sqlite_utc(c.compared_at_utc),
    )
    result = {
        "comparisonId": recorded.comparison_id,
        "ratings": {
            str(c.track_a_id): recorded.track_a_rating,
            str(c.track_b_id): recorded.track_b_rating,
        },
        "ratingDelta": recorded.rating_delta,
    }
    return HandlerResult(result=result, side_effects=_after_rating_write(c.playlist_id))


def _recorded_comparison_id(conn: sqlite3.Connection, command_id: str) -> int:
    """The comparison row an applied `comparison.record` command wrote."""
    row = conn.execute(
        "SELECT status, result_json FROM offline_command_receipts"
        " WHERE command_id = ? AND kind = 'comparison.record'",
        (command_id,),
    ).fetchone()
    if row is None or row["status"] != "applied":
        state = "no receipt" if row is None else f"status {row['status']!r}"
        raise CommandConflict(
            f"comparison.undo: command {command_id!r} was never applied ({state})"
        )
    return int(json.loads(row["result_json"])["result"]["comparisonId"])


def undo_comparison(
    conn: sqlite3.Connection, payload: Mapping[str, Any]
) -> HandlerResult:
    """Undo an applied `comparison.record` by its command id (online undo rules)."""
    u = _parse(ComparisonUndoPayload, "comparison.undo", payload)
    comparison_id = _recorded_comparison_id(conn, u.command_id)
    undone = undo_comparison_on(conn, u.playlist_id, comparison_id)
    if undone is None:
        raise CommandConflict(
            f"comparison.undo: cannot undo comparison {comparison_id} in playlist"
            f" {u.playlist_id}: already undone, other playlist, or a later comparison"
            " or rating change involves these tracks"
        )
    result = {"comparisonId": comparison_id, "trackIds": list(undone)}
    return HandlerResult(result=result, side_effects=_after_rating_write(u.playlist_id))
