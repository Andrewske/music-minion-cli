"""`play.record`: import one completed play recorded on the phone."""

import sqlite3
from collections.abc import Mapping
from datetime import UTC, datetime, timedelta
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator
from pydantic.alias_generators import to_camel

from music_minion.domain.radio.history import import_play
from web.backend.offline.command_types import (
    CommandConflict,
    CommandInvalid,
    HandlerResult,
)

# Native position checkpoints and wall clock drift apart a little; allow it.
LISTENED_SLACK_MS = 2000


def parse_utc(value: str) -> datetime:
    """Parse an ISO-8601 timestamp that must carry a zero UTC offset ('Z' or +00:00)."""
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is None or parsed.utcoffset() != timedelta(0):
        raise ValueError(f"timestamp must be UTC with an explicit offset: {value!r}")
    return parsed.astimezone(UTC)


class PlayRecordPayload(BaseModel):
    """camelCase wire shape; `playlistId` is accepted but radio_history has no column."""

    model_config = ConfigDict(
        alias_generator=to_camel, extra="forbid", strict=True, frozen=True
    )

    track_id: int = Field(gt=0)
    started_at_utc: datetime
    ended_at_utc: datetime
    listened_ms: int = Field(ge=0)
    end_reason: str = Field(min_length=1, max_length=32, pattern=r"^[a-z_]+$")
    source_type: str = Field(min_length=1, max_length=32)
    playlist_id: int | None = Field(default=None, gt=0)
    # The phone's play id: radio_history.client_play_id makes the import
    # idempotent forever (receipts expire; a re-appended play must not double).
    play_id: str | None = Field(default=None, min_length=1, max_length=64)

    @field_validator("started_at_utc", "ended_at_utc", mode="before")
    @classmethod
    def _utc(cls, value: Any) -> datetime:
        if not isinstance(value, str):
            raise ValueError("timestamp must be an ISO-8601 string")  # noqa: TRY004 - pydantic wants ValueError
        return parse_utc(value)


def parse_payload(payload: Mapping[str, Any]) -> PlayRecordPayload:
    """Validate shape and time rules; raises CommandInvalid with the reason."""
    try:
        play = PlayRecordPayload.model_validate(dict(payload))
    except ValidationError as e:
        raise CommandInvalid(
            f"play.record payload: {e.errors(include_url=False)}"
        ) from e
    span_ms = (play.ended_at_utc - play.started_at_utc).total_seconds() * 1000
    if span_ms < 0:
        raise CommandInvalid("play.record: endedAtUtc is before startedAtUtc")
    if play.listened_ms > span_ms + LISTENED_SLACK_MS:
        raise CommandInvalid(
            f"play.record: listenedMs {play.listened_ms} exceeds the play span "
            f"{int(span_ms)}ms (+{LISTENED_SLACK_MS}ms slack)"
        )
    return play


def _track_source(conn: sqlite3.Connection, track_id: int) -> str:
    """The track's source, as the online player records it ('local' if unset)."""
    row = conn.execute("SELECT source FROM tracks WHERE id = ?", (track_id,)).fetchone()
    if row is None:
        raise CommandConflict(f"play.record: track {track_id} does not exist")
    return row["source"] or "local"


def record_play(conn: sqlite3.Connection, payload: Mapping[str, Any]) -> HandlerResult:
    """Insert one completed radio_history row with the phone's real timestamps.

    source_type follows the online player (the track's `source`), so imported
    plays count everywhere live plays do. The payload's sourceType describes the
    phone's audio path and is not stored.
    """
    play = parse_payload(payload)
    history_id = import_play(
        conn,
        track_id=play.track_id,
        started_at=play.started_at_utc,
        ended_at=play.ended_at_utc,
        listened_ms=play.listened_ms,
        reason=play.end_reason,
        source_type=_track_source(conn, play.track_id),
        client_play_id=play.play_id,
    )
    return HandlerResult(result={"historyId": history_id})
