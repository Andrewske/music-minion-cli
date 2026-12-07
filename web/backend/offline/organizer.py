"""`bucket.assign` / `bucket.unassign`: offline organizer membership edits.

v1 scope: unlinked buckets in the session's active state. Linked buckets push
to playlists (and SoundCloud) after commit through an in-memory queue, which
has no durable contract yet, so they stay online-only.

Results are desired state: assigning a present track or unassigning an absent
one is `applied` with `changed: false` and re-runs nothing (no emoji
use_count bump, no queue refresh).
"""

import sqlite3
from collections.abc import Mapping
from typing import Any, Literal

from anyio import NoEventLoopError, from_thread
from loguru import logger
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from pydantic.alias_generators import to_camel

from web.backend.offline.command_types import (
    CommandConflict,
    CommandInvalid,
    HandlerResult,
    SideEffect,
)
from web.backend.queries.buckets import (
    add_bucket_emoji,
    insert_bucket_track,
    remove_bucket_track,
)
from web.backend.routers.player import (
    mark_organizer_queue_dirty,
    update_organizer_queue,
)

Membership = Literal["present", "absent"]


class BucketTrackPayload(BaseModel):
    model_config = ConfigDict(
        alias_generator=to_camel, extra="forbid", strict=True, frozen=True
    )

    session_id: str = Field(min_length=1, max_length=64)
    bucket_id: str = Field(min_length=1, max_length=64)
    track_id: int = Field(gt=0)


def parse_payload(kind: str, payload: Mapping[str, Any]) -> BucketTrackPayload:
    try:
        return BucketTrackPayload.model_validate(dict(payload))
    except ValidationError as e:
        raise CommandInvalid(f"{kind} payload: {e.errors(include_url=False)}") from e


def _bucket_row(conn: sqlite3.Connection, bucket_id: str) -> sqlite3.Row | None:
    return conn.execute(
        """
        SELECT b.session_id, b.emoji_id, s.status, s.playlist_id,
               bpl.playlist_id AS linked_playlist_id
        FROM buckets b
        JOIN bucket_sessions s ON s.id = b.session_id
        LEFT JOIN bucket_playlist_links bpl ON bpl.bucket_id = b.id
        WHERE b.id = ?
        """,
        (bucket_id,),
    ).fetchone()


def _check_bucket(
    kind: str, row: sqlite3.Row | None, cmd: BucketTrackPayload
) -> sqlite3.Row:
    """Bucket exists, belongs to the session, session is active, bucket unlinked."""
    where = f"{kind} bucket {cmd.bucket_id}"
    if row is None:
        raise CommandConflict(f"{where}: bucket does not exist")
    if row["session_id"] != cmd.session_id:
        raise CommandConflict(
            f"{where}: belongs to session {row['session_id']}, not {cmd.session_id}"
        )
    if row["status"] != "active":
        raise CommandConflict(f"{where}: session is {row['status']}, not active")
    if row["linked_playlist_id"] is not None:
        raise CommandConflict(f"{where}: linked buckets are online-only for now")
    return row


def _check_track(
    conn: sqlite3.Connection, kind: str, playlist_id: int, track_id: int
) -> None:
    in_playlist = conn.execute(
        "SELECT 1 FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?",
        (playlist_id, track_id),
    ).fetchone()
    if not in_playlist:
        raise CommandConflict(
            f"{kind}: track {track_id} is not in the session's playlist {playlist_id}"
        )


def _validated(
    conn: sqlite3.Connection, kind: str, payload: Mapping[str, Any]
) -> tuple[BucketTrackPayload, sqlite3.Row]:
    """Parse the payload and check every precondition; raises typed failures."""
    cmd = parse_payload(kind, payload)
    row = _check_bucket(kind, _bucket_row(conn, cmd.bucket_id), cmd)
    _check_track(conn, kind, row["playlist_id"], cmd.track_id)
    return cmd, row


def refresh_live_queue(session_id: str) -> None:
    """Recompute the live organizer queue from committed state, on the app loop.

    Handlers run in FastAPI's threadpool (the offline router is a sync def),
    so `anyio.from_thread.run` schedules the coroutine on the server's event
    loop and waits for it. update_organizer_queue takes the player lock and
    keeps the current track playing; it only rewrites the upcoming queue.
    Outside a worker thread (scripts, direct engine calls) there is no live
    player to refresh, so that case is logged and skipped. update_organizer_queue
    marks the queue dirty on its own failures; if scheduling itself fails the
    mark happens here, so the next player action rebuilds it (a replayed
    receipt carries no side effects, so this is the only retry).
    """
    try:
        from_thread.run(update_organizer_queue, session_id)
    except NoEventLoopError:
        logger.warning(
            f"offline organizer: no event loop, live queue for session "
            f"{session_id} not refreshed"
        )
    except Exception:  # noqa: BLE001 - post-commit; must stay recoverable
        mark_organizer_queue_dirty(session_id)
        logger.exception(
            f"offline organizer: live queue refresh for session {session_id} "
            "failed; marked dirty"
        )


def _result(
    cmd: BucketTrackPayload, membership: Membership, changed: bool
) -> HandlerResult:
    effects: tuple[SideEffect, ...] = (
        (lambda: refresh_live_queue(cmd.session_id),) if changed else ()
    )
    return HandlerResult(
        result={"membership": membership, "changed": changed}, side_effects=effects
    )


def assign(conn: sqlite3.Connection, payload: Mapping[str, Any]) -> HandlerResult:
    """Desired state: the track is in the bucket."""
    cmd, bucket = _validated(conn, "bucket.assign", payload)
    _, inserted = insert_bucket_track(conn, cmd.bucket_id, cmd.track_id)
    if inserted:
        add_bucket_emoji(conn, cmd.bucket_id, bucket["emoji_id"], cmd.track_id)
    return _result(cmd, "present", inserted)


def unassign(conn: sqlite3.Connection, payload: Mapping[str, Any]) -> HandlerResult:
    """Desired state: the track is not in the bucket."""
    cmd, bucket = _validated(conn, "bucket.unassign", payload)
    removed = remove_bucket_track(conn, cmd.bucket_id, bucket["emoji_id"], cmd.track_id)
    return _result(cmd, "absent", removed)
