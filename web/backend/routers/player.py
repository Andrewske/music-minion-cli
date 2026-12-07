"""Player router for global playback control and device management."""

import time
from asyncio import Lock
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from loguru import logger
from pydantic import BaseModel, ConfigDict, Field, field_validator
from pydantic.alias_generators import to_camel

from ..deps import get_db
from ..player_state import (
    PlaybackState,
    get_queue_page,
    get_state,
    get_state_dict,
    update_state,
)
from ..queue_manager import (
    REFILL_THRESHOLD,
    WINDOW_SIZE,
    get_next_tracks,
    get_unavailable_ids,
    initialize_queue,
    invalidate_context_cache,
    load_queue_state,
    rebuild_queue,
    save_queue_state,
    update_queue_position,
)
from ..schemas import PlayContext

router = APIRouter()


# Pydantic models
class PlayRequest(BaseModel):
    """Request to start playback."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)

    track_id: int
    context: PlayContext
    target_device_id: str | None = None
    # The device sending the request. Trusted even when its WebSocket hasn't
    # registered yet (a phone resuming from background taps play before its
    # socket reconnects).
    source_device_id: str | None = None
    # Start mid-track (comparison flips keep the position across A/B)
    start_position_ms: int = Field(default=0, ge=0)
    # Handback from the phone: the server's open play really ended when the
    # phone took over, not now. ISO-8601 with a zero UTC offset.
    previous_play_ended_at_utc: datetime | None = None
    # Position the previous play had reached at that moment; caps its
    # credited listening time.
    previous_play_position_ms: int | None = Field(default=None, ge=0)
    # radio_history id of the play the phone took over. The two fields above
    # apply only while that row is still the open one; any other open row
    # (someone played something else since) closes normally.
    previous_play_history_id: int | None = None
    # 409 (and no state change) unless track_id can be made the current track.
    require_exact_track: bool = False

    @field_validator("previous_play_ended_at_utc", mode="before")
    @classmethod
    def _utc(cls, value: object) -> datetime | None:
        if value is None:
            return None
        if not isinstance(value, str):
            raise ValueError("previousPlayEndedAtUtc must be an ISO-8601 string")  # noqa: TRY004
        return _parse_utc(value)


def _parse_utc(value: str) -> datetime:
    """Parse ISO-8601 that carries a zero UTC offset ('Z' or +00:00)."""
    from web.backend.offline.play import parse_utc

    return parse_utc(value)


def resolve_active_device(
    target: str | None, source: str | None, connected: dict
) -> str | None:
    """Pick the device that should own playback.

    A target is honored when it's connected or is the requester itself; a
    stale target (ghost device) falls back to the requester, then to the
    first connected device. Never routes to an id nobody can vouch for.
    """
    if target and (target in connected or target == source):
        return target
    if source:
        return source
    return next(iter(connected), None)


def pin_track_first(queue_ids: list[int], track_id: int, window_size: int) -> list[int]:
    """Put the clicked track at the head of a shuffled window.

    A random sample of a large pool can leave the clicked track out, which
    made play() fall back to index 0 (a random track). Pinning it first also
    keeps a small pool's shuffle from hiding it mid-queue.
    """
    rest = [tid for tid in queue_ids if tid != track_id]
    return [track_id, *rest][:window_size]


class SeekRequest(BaseModel):
    """Request to seek to a specific position."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)

    position_ms: int


class SetSortRequest(BaseModel):
    """Request to set manual sort order."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)

    field: str  # 'title', 'artist', 'bpm', 'year', 'elo_rating'
    direction: Literal["asc", "desc"]


class RebindOrganizerRequest(BaseModel):
    """Move live organizer playback to another session of the same playlist."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)

    from_session_id: str
    to_session_id: str


class DeviceInfo(BaseModel):
    """Device information."""

    id: str
    name: str
    connected_at: float
    is_active: bool


# Serializes ALL player mutations (play/pause/resume/next/prev/seek/
# toggle-shuffle/set-sort/transfer, queue insert/jump, organizer queue updates,
# dead-track prune, live sc_liked patches).
# Every mutating endpoint does an unlocked-unsafe read-compute-write on
# player_state; this lock makes those sequences atomic w.r.t. each other.
#
# Lock ordering / deadlock avoidance: _player_lock is always acquired BEFORE
# player_state._state_lock (via update_state), never the other way around, and
# asyncio.Lock is NOT reentrant — nothing that holds _player_lock may call
# another helper that acquires it (update_organizer_queue,
# prune_track_from_live_queue, and the endpoints below all acquire it at their
# top level only; _restart_organizer_loop, _calculate_final_duration,
# _close_open_play and _heal_dirty_organizer_queue are called while it is held
# and must not lock).
_player_lock = Lock()


# A live play never credits more than the track's length plus this slack (a
# play left open across a phone takeover would otherwise collect hours).
LISTEN_CAP_SLACK_MS = 10_000


def cap_listened_ms(duration_ms: int, track: dict | None) -> int:
    """Clamp listening time to the track's duration (+slack). Pure.

    Tracks without a known duration (None/0) are not capped.
    """
    seconds = (track or {}).get("duration") or 0
    if seconds <= 0:
        return max(0, duration_ms)
    return max(0, min(duration_ms, int(seconds * 1000) + LISTEN_CAP_SLACK_MS))


def _calculate_final_duration(ended_at: float | None = None) -> int:
    """Total listening ms (accumulated + current segment up to `ended_at`).

    `ended_at` is epoch seconds (default now). Capped at the track's length.
    Reads player state — call while holding _player_lock.
    """
    state = get_state()
    end = time.time() if ended_at is None else ended_at
    duration = int(state.duration_ms)
    if state.track_started_at:
        duration += max(0, int((end - state.track_started_at) * 1000))
    return cap_listened_ms(duration, state.current_track)


def _handback_close(request: PlayRequest) -> tuple[datetime | None, int | None]:
    """(ended_at, position_ms) for closing the open row on /play. Pure-ish.

    The phone's takeover time and position only describe the row it took over
    (`previousPlayHistoryId`). Without that id, or once another row is open,
    the open row closes at now with its own elapsed time.
    """
    history_id = request.previous_play_history_id
    if history_id is None or history_id != get_state().current_history_id:
        return None, None
    return request.previous_play_ended_at_utc, request.previous_play_position_ms


# Comparison A/B switching merges into the rows THIS comparison wrote
# (pair -> {track_id: history_id}). Any other context or pair starts over, so
# a preview never reuses (and end_play never overwrites) a regular listen.
@dataclass
class _ComparisonRows:
    pair: tuple[int, ...] | None = None
    rows: dict[int, int] = field(default_factory=dict)


_comparison = _ComparisonRows()


def _comparison_pair(context: PlayContext | None) -> tuple[int, ...] | None:
    if context is None or context.type != "comparison" or not context.track_ids:
        return None
    return tuple(sorted(context.track_ids))


def _start_live_play(track: dict, context: PlayContext | None) -> int:
    """start_play for `track`; a comparison reuses its own earlier row of it."""
    from music_minion.domain.radio.history import start_play

    pair = _comparison_pair(context)
    if pair != _comparison.pair:
        _comparison.pair, _comparison.rows = pair, {}
    history_id = start_play(
        track_id=track["id"],
        source_type=track.get("source", "local"),
        reuse_id=_comparison.rows.get(track["id"]),
    )
    if pair is not None:
        _comparison.rows[track["id"]] = history_id
    return history_id


def _close_open_play(
    reason: str,
    ended_at: datetime | None = None,
    position_ms: int | None = None,
) -> None:
    """Close the open live history entry, at `ended_at` (aware UTC) if given.

    A future `ended_at` is clamped to now. `position_ms` caps the credited
    time. Call while holding _player_lock.
    """
    from music_minion.domain.radio.history import end_play

    state = get_state()
    if not state.current_history_id:
        return
    end_epoch = min(ended_at.timestamp(), time.time()) if ended_at else None
    duration = _calculate_final_duration(end_epoch)
    if position_ms is not None:
        duration = min(duration, position_ms)
    end_dt = None if end_epoch is None else datetime.fromtimestamp(end_epoch, UTC)
    end_play(state.current_history_id, duration, reason=reason, ended_at=end_dt)


def _live_position_ms(state: PlaybackState) -> int:
    """Where the current track is now (position + running segment)."""
    if not state.is_playing or not state.track_started_at:
        return state.position_ms
    return state.position_ms + int((time.time() - state.track_started_at) * 1000)


def advance_queue(s: PlaybackState, conn=None) -> PlaybackState:
    """Advance to next track in queue.

    If current_track was displaced from queue (e.g., assigned to a bucket),
    queue_index already points at the next track to play — don't +1.

    Args:
        s: Current playback state
        conn: Main-DB connection to reuse for the dead-track check (e.g. the
            request-scoped FastAPI dependency). Opens its own if None.
    """
    new_index = _upcoming_start(s)

    # Skip over dead upstream tracks already sitting in the live queue (built before
    # they were marked unavailable). Prevents a dead track being served as "next".
    if conn is not None:
        dead = get_unavailable_ids([t["id"] for t in s.queue], conn)
    else:
        from music_minion.core.database import get_db_connection

        with get_db_connection() as own_conn:
            dead = get_unavailable_ids([t["id"] for t in s.queue], own_conn)
    while new_index < len(s.queue) and s.queue[new_index]["id"] in dead:
        new_index += 1

    if new_index >= len(s.queue):
        # End of queue
        return s.model_copy(
            update={
                "is_playing": False,
                "current_track": None,
                "current_history_id": None,
            }
        )

    history_id = _start_live_play(s.queue[new_index], s.current_context)

    return s.model_copy(
        update={
            "queue_index": new_index,
            "current_track": s.queue[new_index],
            "position_ms": 0,
            "track_started_at": time.time(),
            "duration_ms": 0,
            "current_history_id": history_id,
        }
    )


def get_playback_state() -> dict:
    """Get current playback state with server time for clock sync."""
    state_dict = get_state_dict()
    state_dict["sortSpec"] = get_state().sort_spec
    return state_dict


# Organizer sessions whose live queue refresh failed after a committed
# assign/unassign. The next /next, /prev or /resume rebuilds the queue (under
# _player_lock) while playback is still bound to that session; /play clears it.
_dirty_organizer_sessions: set[str] = set()


def mark_organizer_queue_dirty(session_id: str) -> None:
    """Remember that the live queue for session_id missed a refresh."""
    _dirty_organizer_sessions.add(session_id)


async def update_organizer_queue(session_id: str) -> None:
    """Update playback queue if currently playing from this organizer session.

    Removes assigned tracks from queue, adds unassigned tracks back, and
    broadcasts via update_state. Called after bucket membership commits
    (buckets.py, offline organizer commands). The bound context and the
    session pool are read UNDER _player_lock, so a context switch while
    waiting for the lock is never overwritten with the old session's pool.
    A failure never raises: the queue is marked dirty and rebuilt on the
    next player action.
    """
    # Organizer pool changed — cached resolved context ids are stale.
    invalidate_context_cache()
    async with _player_lock:
        await _refresh_organizer_queue_or_mark(session_id)


async def _refresh_organizer_queue_or_mark(session_id: str) -> None:
    """Refresh under the (already held) lock; on failure mark dirty and log."""
    try:
        await _refresh_organizer_queue_locked(session_id)
    except Exception:  # noqa: BLE001 - post-commit work must never fail the caller
        mark_organizer_queue_dirty(session_id)
        logger.exception(
            f"Organizer queue refresh failed for session {session_id}; "
            "marked dirty, next player action rebuilds it"
        )


async def _heal_dirty_organizer_queue() -> None:
    """Retry a failed organizer refresh for the bound session. Holds no lock
    itself — call while holding _player_lock."""
    context = get_state().current_context
    if context is None or context.type != "organizer":
        return
    if context.session_id in _dirty_organizer_sessions:
        await _refresh_organizer_queue_or_mark(context.session_id)


async def _refresh_organizer_queue_locked(session_id: str) -> None:
    """Rebuild the upcoming organizer queue from committed state.

    Caller holds _player_lock. No-op (and the dirty flag is dropped) when
    playback is no longer bound to session_id or the session isn't active.
    """
    from ..queries.buckets import get_session_with_data

    if not _bound_to_session(get_state().current_context, session_id):
        _dirty_organizer_sessions.discard(session_id)
        return
    session = get_session_with_data(session_id)
    if not session or session["status"] != "active":
        _dirty_organizer_sessions.discard(session_id)
        return
    updated_queue, new_index = _organizer_queue_from_pool(
        get_state(), set(session["unassigned_track_ids"])
    )
    await update_state({"queue": tuple(updated_queue), "queue_index": new_index})
    _dirty_organizer_sessions.discard(session_id)
    logger.info(
        f"Updated organizer queue: {len(updated_queue)} unassigned tracks remaining"
    )


def _organizer_queue_from_pool(
    state: PlaybackState, unassigned: set[int]
) -> tuple[list[dict], int]:
    """New queue (unassigned, alive tracks) and cursor; keeps the current track."""
    from music_minion.core.database import get_db_connection

    from ..queries.tracks import batch_fetch_tracks_with_metadata

    current_queue = state.queue
    with get_db_connection() as db_conn:
        dead_ids = get_unavailable_ids(
            [t["id"] for t in current_queue] + list(unassigned), db_conn
        )
        updated_queue = [
            t
            for t in current_queue
            if t["id"] in unassigned and t["id"] not in dead_ids
        ]
        current_ids = {t["id"] for t in current_queue}
        newly = [tid for tid in unassigned if tid not in current_ids | dead_ids]
        if newly:
            updated_queue.extend(batch_fetch_tracks_with_metadata(newly, db_conn))
    return updated_queue, _organizer_cursor(state, updated_queue)


def _organizer_cursor(state: PlaybackState, updated_queue: list[dict]) -> int:
    """Cursor after a pool change: the current track, else its next survivor."""
    current_id = state.current_track.get("id") if state.current_track else None
    if not current_id:
        return state.queue_index
    index = find_track_index(updated_queue, current_id)
    if index is not None:
        return index
    # Current track filtered out (just assigned): land on the first forward
    # survivor so the next skip is the natural successor, not the start.
    updated_ids = {t["id"] for t in updated_queue}
    forward = [t["id"] for t in state.queue[state.queue_index + 1 :]]
    target_id = next((tid for tid in forward if tid in updated_ids), None)
    new_index = (
        len(updated_queue)
        if target_id is None
        else find_track_index(updated_queue, target_id)
    )
    logger.info(
        f"Current track {current_id} assigned; new queue_index={new_index} "
        f"(target forward={target_id})"
    )
    return new_index


def _bound_to_session(context: PlayContext | None, session_id: str) -> bool:
    """True when live playback is organizer context for this session."""
    return (
        context is not None
        and context.type == "organizer"
        and context.session_id == session_id
    )


def _rebound_queue(
    current_track: dict | None, pool: list[dict]
) -> tuple[tuple[dict, ...], int]:
    """Queue after a session rebind: current track stays at the cursor, the new
    session's pool follows it. Pure — no state access."""
    if current_track is None:
        return tuple(pool), 0
    rest = [t for t in pool if t["id"] != current_track["id"]]
    return (current_track, *rest), 0


async def rebind_organizer_session(
    from_session_id: str, to_session_id: str, db
) -> bool:
    """Move live organizer playback from one session to another WITHOUT
    restarting the current track.

    Swaps context.session_id (and clears bucket_id: the old bucket belongs to
    the old session), rebuilds the upcoming queue from the new session's
    unassigned pool, persists it, and broadcasts. No-op (False) unless live
    playback is bound to from_session_id and the target is an active session
    of the same playlist.
    """
    from ..queries.buckets import get_session_with_data
    from ..queries.tracks import batch_fetch_tracks_with_metadata

    if not _bound_to_session(get_state().current_context, from_session_id):
        return False
    target = get_session_with_data(to_session_id)
    if not target or target["status"] != "active":
        return False

    async with _player_lock:
        state = get_state()
        context = state.current_context
        if not _bound_to_session(context, from_session_id):
            return False  # playback moved on while we looked up the target
        if context.playlist_id != target["playlist_id"]:
            return False

        new_context = context.model_copy(
            update={"session_id": to_session_id, "bucket_id": None}
        )
        pool_ids = initialize_queue(
            new_context, db, shuffle=state.shuffle_enabled, sort_spec=state.sort_spec
        )
        pool = batch_fetch_tracks_with_metadata(pool_ids, db) if pool_ids else []
        queue, queue_index = _rebound_queue(state.current_track, pool)

        await update_state(
            {"current_context": new_context, "queue": queue, "queue_index": queue_index}
        )
        save_queue_state(
            context=new_context,
            queue_ids=[t["id"] for t in queue],
            queue_index=queue_index,
            shuffle=state.shuffle_enabled,
            sort_spec=state.sort_spec,
            db_conn=db,
        )

    logger.info(
        f"Rebound organizer playback {from_session_id} -> {to_session_id}: "
        f"{len(queue)} tracks queued"
    )
    return True


async def prune_track_from_live_queue(track_id: int) -> None:
    """Remove a now-dead track from the live playback queue and broadcast.

    Called when a track is marked unavailable mid-session (e.g. stream returns 410) so
    it stops resurfacing as the "next" track. If it's still the current track, advance
    past it first (advance_queue skips further dead ids); if the client already advanced
    off it, just drop it from the queue WITHOUT advancing again (idempotent — prevents
    the server+client double-advance skipping a good track). A second call for the same
    track is a no-op (track no longer in queue).

    The single broadcast for this mutation carries a top-level `pruned_track_id` hint
    so clients that also auto-advance on stream errors can suppress their own skip
    (additive field — clients ignore unknown keys).
    """
    from music_minion.core.database import get_db_connection

    # Track went dead — cached resolved context ids may still contain it.
    invalidate_context_cache()

    async with _player_lock:
        state = get_state()
        if not state.queue or not any(t["id"] == track_id for t in state.queue):
            return

        def _prune(s: PlaybackState, conn) -> PlaybackState:
            is_current = (
                s.current_track is not None and s.current_track["id"] == track_id
            )
            # Only advance if the dead track is STILL current; otherwise the
            # client (or a racing /next) already moved on — just drop it.
            ns = advance_queue(s, conn) if is_current else s

            new_queue = tuple(t for t in ns.queue if t["id"] != track_id)
            current_id = ns.current_track["id"] if ns.current_track else None
            new_index = min(ns.queue_index, len(new_queue))
            if current_id is not None:
                try:
                    new_index = next(
                        i for i, t in enumerate(new_queue) if t["id"] == current_id
                    )
                except StopIteration:
                    pass

            return ns.model_copy(update={"queue": new_queue, "queue_index": new_index})

        with get_db_connection() as conn:
            await update_state(
                lambda s: _prune(s, conn),
                broadcast_extra={"pruned_track_id": track_id},
            )

    logger.info(f"Pruned unavailable track {track_id} from live queue")


def _upcoming_start(s: PlaybackState) -> int:
    """Index of the track that plays after the current one.

    Mirrors advance_queue: when the current track was displaced from the queue
    (organizer assignment), queue_index already points at the next track.
    """
    current_in_queue = (
        s.queue_index < len(s.queue)
        and s.current_track is not None
        and s.queue[s.queue_index]["id"] == s.current_track["id"]
    )
    return s.queue_index + 1 if current_in_queue else s.queue_index


def anchor_current(s: PlaybackState) -> tuple[tuple[dict, ...], int]:
    """Queue and cursor with a displaced current track put back at the cursor.

    _upcoming_start tells "cursor holds the current track" from "cursor holds
    the next track" by track id, so inserting another copy of the current
    track into a displaced queue would read as the one already playing.
    Re-anchoring first removes that ambiguity. Pure.
    """
    index = min(s.queue_index, len(s.queue))
    if s.current_track is None or _upcoming_start(s) != s.queue_index:
        return s.queue, index
    return s.queue[:index] + (s.current_track,) + s.queue[index:], index


def insert_track(
    queue: tuple[dict, ...], start: int, track: dict, position: str
) -> tuple[tuple[dict, ...], int]:
    """Queue with `track` placed among the upcoming tracks (index >= start).

    position 'next' puts it first in line, 'last' at the end of the window.
    Upcoming copies of the track are dropped so it plays once. Pure: returns
    (new_queue, index the track landed at).
    """
    upcoming = [t for t in queue[start:] if t["id"] != track["id"]]
    at = 0 if position == "next" else len(upcoming)
    new_queue = (*queue[:start], *upcoming[:at], track, *upcoming[at:])
    return new_queue, start + at


def with_sc_liked(
    s: PlaybackState, soundcloud_id: str, liked: bool
) -> PlaybackState | None:
    """State with sc_liked set on every live copy of a SoundCloud track.

    None when no queued or current track has that soundcloud_id, so callers
    skip the write (and the queue_version bump it would cause).
    """

    def patch(track: dict) -> dict:
        if str(track.get("soundcloud_id")) != soundcloud_id:
            return track
        return {**track, "sc_liked": liked}

    queue = tuple(patch(t) for t in s.queue)
    current = patch(s.current_track) if s.current_track else None
    if queue == s.queue and current == s.current_track:
        return None
    return s.model_copy(update={"queue": queue, "current_track": current})


async def set_live_sc_liked(soundcloud_id: str, liked: bool) -> None:
    """Reflect a like/unlike request in the live player and broadcast it.

    The heart in every connected player flips right away; the SoundCloud call
    itself happens later on the SC push worker.
    """
    async with _player_lock:
        patched = with_sc_liked(get_state(), soundcloud_id, liked)
        if patched is None:
            return
        await update_state(lambda s: with_sc_liked(s, soundcloud_id, liked) or s)


class QueueInsertRequest(BaseModel):
    """Insert a track into the live queue without restarting playback."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)

    track_id: int
    position: Literal["next", "last"] = "next"


class JumpRequest(BaseModel):
    """Jump to a queue position. track_id guards against a stale index."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)

    index: int
    track_id: int


def _fetch_queueable_track(track_id: int, db) -> dict:
    """Track row for a queue insert; 404 when missing, 400 when its source is dead."""
    from ..queries.tracks import batch_fetch_tracks_with_metadata

    tracks = batch_fetch_tracks_with_metadata([track_id], db)
    if not tracks:
        raise HTTPException(404, f"Track {track_id} not found")
    if tracks[0].get("unavailable_at"):
        raise HTTPException(400, f"Track {track_id} is unavailable upstream")
    return tracks[0]


def _persist_queue(db) -> None:
    """Save the full live queue (ids, cursor, mode) after a content change."""
    state = get_state()
    if state.current_context is None:
        return
    save_queue_state(
        context=state.current_context,
        queue_ids=[t["id"] for t in state.queue],
        queue_index=state.queue_index,
        shuffle=state.shuffle_enabled,
        sort_spec=state.sort_spec,
        position_in_playlist=None
        if state.shuffle_enabled
        else state.position_in_playlist,
        db_conn=db,
    )


@router.post("/queue")
async def insert_into_queue(request: QueueInsertRequest, db=Depends(get_db)) -> dict:
    """Play next / add to queue: insert a track without touching playback.

    'next' lands right after the current track; 'last' at the end of the
    loaded window (rolling contexts keep refilling after it). The change
    bumps queue_version, so every device refetches the queue.
    """
    track = _fetch_queueable_track(request.track_id, db)
    async with _player_lock:
        state = get_state()
        # Only current_track matters: organizer playback can empty the queue
        # (last track assigned) while that track keeps playing.
        if state.current_track is None:
            raise HTTPException(400, "Nothing is playing; start playback first")
        queue, cursor = anchor_current(state)
        new_queue, at = insert_track(queue, cursor + 1, track, request.position)
        await update_state({"queue": new_queue, "queue_index": cursor})
        _persist_queue(db)
    logger.info(f"Queued track {request.track_id} ({request.position}) at index {at}")
    return {"index": at, "queue_size": len(new_queue)}


def _jump_updates(state: PlaybackState, index: int) -> dict:
    """State changes for a jump; closes the current history row, opens a new one."""
    from music_minion.domain.radio.history import end_play

    if state.current_history_id:
        end_play(state.current_history_id, _calculate_final_duration(), reason="skip")
    target = state.queue[index]
    history_id = _start_live_play(target, state.current_context)
    return {
        "queue_index": index,
        "current_track": target,
        "position_ms": 0,
        "track_started_at": time.time() if state.is_playing else None,
        "duration_ms": 0,
        "current_history_id": history_id,
    }


@router.post("/jump")
async def jump_to_queue_index(request: JumpRequest, db=Depends(get_db)) -> dict:
    """Jump to a queue position (tap an up-next row). Play/pause is preserved.

    409 when queue[index] is no longer request.track_id: the client's queue
    was stale, and it should refetch rather than play the wrong track.
    """
    async with _player_lock:
        state = get_state()
        if not 0 <= request.index < len(state.queue):
            raise HTTPException(400, f"Queue index {request.index} out of range")
        if state.queue[request.index]["id"] != request.track_id:
            raise HTTPException(
                409, f"Queue changed: index {request.index} is no longer track {request.track_id}"
            )
        await update_state(_jump_updates(state, request.index))
        state = get_state()
        update_queue_position(
            state.queue_index,
            None if state.shuffle_enabled else state.position_in_playlist,
            db,
        )
    return {"queue_index": request.index}


@router.post("/organizer/rebind")
async def rebind_organizer(request: RebindOrganizerRequest, db=Depends(get_db)) -> dict:
    """Rebind live organizer playback after the loaded session changed.

    Returns {"rebound": false} when playback isn't bound to from_session_id
    (nothing to do), so clients can call it unconditionally.
    """
    rebound = await rebind_organizer_session(
        request.from_session_id, request.to_session_id, db
    )
    return {"rebound": rebound}


@router.post("/play")
async def play(request: PlayRequest, db=Depends(get_db)):
    """Initialize queue and start playback."""
    from ..queries.tracks import batch_fetch_tracks_with_metadata
    from ..sync_manager import sync_manager

    logger.info(f"Play request: track_id={request.track_id}, context={request.context}")

    # Validate organizer session exists and is active
    if request.context.type == "organizer":
        from ..queries.buckets import get_session_with_data

        session = get_session_with_data(request.context.session_id)
        if not session:
            raise HTTPException(
                404, f"Organizer session {request.context.session_id} not found"
            )
        if session["status"] != "active":
            raise HTTPException(
                400, f"Organizer session is {session['status']}, cannot play"
            )

    shuffle = request.context.shuffle

    # 1. Initialize queue using queue_manager (not resolve_queue)
    queue_ids = initialize_queue(
        context=request.context,
        db_conn=db,
        window_size=WINDOW_SIZE,
        shuffle=shuffle,
        sort_spec=None,
    )
    if shuffle and queue_ids:
        queue_ids = pin_track_first(queue_ids, request.track_id, WINDOW_SIZE)

    # 2. Fetch full track metadata
    queue_tracks = batch_fetch_tracks_with_metadata(queue_ids, db, preserve_order=True)

    # 3. Find requested track in queue
    queue_index = find_track_index(queue_tracks, request.track_id)
    if queue_index is None and request.require_exact_track:
        _raise_track_not_playable(request.track_id, len(queue_tracks))
    if not queue_tracks:
        raise HTTPException(400, "No tracks in queue")
    queue_index = queue_index or 0

    active_device_id = resolve_active_device(
        request.target_device_id, request.source_device_id, sync_manager.devices
    )

    async with _player_lock:
        # 4. End previous history entry (at the handback time, if given)
        ended_at, position_ms = _handback_close(request)
        _close_open_play("new_play", ended_at=ended_at, position_ms=position_ms)
        if request.context.type == "organizer":
            _dirty_organizer_sessions.discard(request.context.session_id)

        # 5. Start new history entry
        history_id = _start_live_play(queue_tracks[queue_index], request.context)

        # 6. Update global state
        # Sorted mode: the initial window materializes the first
        # len(queue_ids) rows of the context order, so position_in_playlist
        # (= next refill offset, see get_next_tracks invariant) starts there.
        now = time.time()
        position_in_playlist = 0 if shuffle else len(queue_ids)
        await update_state(
            {
                "current_track": queue_tracks[queue_index],
                "queue": tuple(queue_tracks),
                "queue_index": queue_index,
                "position_ms": request.start_position_ms,
                "track_started_at": now,
                "is_playing": True,
                "active_device_id": active_device_id,
                "current_context": request.context,
                "shuffle_enabled": shuffle,
                "sort_spec": None,
                "position_in_playlist": position_in_playlist,
                "duration_ms": 0,
                "current_history_id": history_id,
            }
        )

        # 7. Persist queue state
        save_queue_state(
            context=request.context,
            queue_ids=queue_ids,
            queue_index=queue_index,
            shuffle=shuffle,
            sort_spec=None,
            position_in_playlist=None if shuffle else position_in_playlist,
            db_conn=db,
        )

    return {
        "queue": queue_tracks,
        "queue_index": queue_index,
        "active_device_id": active_device_id,
        "current_track_id": queue_tracks[queue_index]["id"],
        "position_ms": request.start_position_ms,
        "history_id": history_id,
    }


def find_track_index(queue_tracks: list[dict], track_id: int) -> int | None:
    """Index of track_id in the queue, or None. Pure."""
    return next((i for i, t in enumerate(queue_tracks) if t["id"] == track_id), None)


def _raise_track_not_playable(track_id: int, window_len: int) -> None:
    """409 for requireExactTrack: nothing changed; report what IS playing."""
    state = get_state()
    current_id = state.current_track["id"] if state.current_track else None
    raise HTTPException(
        409,
        {
            "error": "track_not_in_queue",
            "message": (
                f"track {track_id} is not in the rebuilt queue window "
                f"({window_len} tracks): unavailable, filtered out, or past the "
                "window. Playback was not changed."
            ),
            "track_id": track_id,
            "current_track_id": current_id,
            "position_ms": _live_position_ms(state),
        },
    )


class PauseRequest(BaseModel):
    """Optional pause precondition."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)

    # Pause only while this radio_history row is the open play: the phone
    # undoing its own abandoned handback must never pause a newer play.
    if_history_id: int | None = None


@router.post("/pause")
async def pause(request: PauseRequest | None = None):
    """Pause playback on active device (if `ifHistoryId` still names the open play)."""
    async with _player_lock:
        state = get_state()

        expected = request.if_history_id if request else None
        if expected is not None and expected != state.current_history_id:
            return {"message": "Not paused: playback moved on", "paused": False}
        if not state.is_playing:
            return {"message": "Already paused", "paused": False}

        # Accumulate listening time and update position
        elapsed_ms = 0
        if state.track_started_at:
            elapsed_ms = int((time.time() - state.track_started_at) * 1000)

        await update_state(
            {
                "duration_ms": state.duration_ms + elapsed_ms,
                "position_ms": state.position_ms + elapsed_ms,
                "is_playing": False,
                "track_started_at": None,
            }
        )

    return {"message": "Paused", "paused": True}


class ResumeRequest(BaseModel):
    """Resume playback request."""

    target_device_id: str | None = None
    source_device_id: str | None = None


@router.post("/resume")
async def resume(request: ResumeRequest | None = None):
    """Resume playback on specified or active device."""
    from ..sync_manager import sync_manager

    async with _player_lock:
        await _heal_dirty_organizer_queue()
        state = get_state()

        if state.is_playing:
            return {"message": "Already playing"}

        if not state.current_track:
            raise HTTPException(400, "No track to resume")

        # Use specified device or keep current — see resolve_active_device().
        target = (request and request.target_device_id) or state.active_device_id
        source = request.source_device_id if request else None
        active_device_id = resolve_active_device(target, source, sync_manager.devices)

        await update_state(
            {
                "is_playing": True,
                "track_started_at": time.time(),
                "active_device_id": active_device_id,
            }
        )

    return {"message": "Resumed", "active_device_id": active_device_id}


async def _restart_organizer_loop(db) -> None:
    """Re-initialize the organizer pool once it has been fully walked.

    Organizer plays a finite pool of unassigned tracks. When advance_queue runs off the
    end it clears current_track; we rebuild the whole pool fresh (dead tracks already
    filtered by initialize_queue) and start over from the top. Called ONLY at the true
    end of the queue — never mid-queue, which previously snapped playback back to
    queue[0] on every skip.

    Caller must hold _player_lock (asyncio.Lock is not reentrant — do NOT
    acquire it here).
    """
    from ..queries.tracks import batch_fetch_tracks_with_metadata

    state = get_state()
    new_queue_ids = initialize_queue(
        state.current_context,
        db,
        shuffle=state.shuffle_enabled,
        sort_spec=state.sort_spec,
    )
    if not new_queue_ids:
        logger.info("Organizer loop restart: no available tracks")
        return

    new_tracks = batch_fetch_tracks_with_metadata(new_queue_ids, db)
    history_id = _start_live_play(new_tracks[0], state.current_context)
    await update_state(
        {
            "queue": tuple(new_tracks),
            "queue_index": 0,
            "current_track": new_tracks[0],
            "position_ms": 0,
            "track_started_at": time.time(),
            "is_playing": True,
            "current_history_id": history_id,
        }
    )
    save_queue_state(
        context=state.current_context,
        queue_ids=new_queue_ids,
        queue_index=0,
        shuffle=state.shuffle_enabled,
        sort_spec=state.sort_spec,
        db_conn=db,
    )
    logger.info(f"Organizer loop restarted: {len(new_tracks)} tracks")


@router.post("/next")
async def next_track(reason: str = "skip", db=Depends(get_db)):
    """Skip to next track.

    Args:
        reason: Why playback ended - 'skip' (default) or 'completed'
    """
    async with _player_lock:
        from ..queries.tracks import batch_fetch_tracks_with_metadata

        await _heal_dirty_organizer_queue()
        state = get_state()
        if not state.queue:
            raise HTTPException(400, "No queue")

        # Close current history entry
        _close_open_play(reason)

        # Reuse the request-scoped conn for the dead-track check inside advance.
        await update_state(lambda s: advance_queue(s, db))

        # Refetch state after advancement
        state = get_state()

        queue_saved = False  # whether the full queue JSON was persisted below

        # Refill / loop depending on context.
        if state.current_context and state.current_context.type == "organizer":
            # Organizer plays a fixed pool of unassigned tracks. Walk it positionally;
            # advance_queue clears current_track only when we run off the end. Rebuild a
            # fresh loop ONLY there — never mid-queue, which used to snap playback back to
            # queue[0] on every skip (the "same song over and over" bug).
            if state.current_track is None and state.queue:
                await _restart_organizer_loop(db)
                queue_saved = True
        elif state.current_track:
            # Rolling-window contexts: once fewer than REFILL_THRESHOLD tracks
            # remain ahead of the cursor, top the window back up to WINDOW_SIZE
            # in ONE batched call (instead of paying a full refill cycle of
            # queries on every single skip).
            tracks_ahead = len(state.queue) - state.queue_index
            if tracks_ahead < REFILL_THRESHOLD:
                exclusion_ids = [t["id"] for t in state.queue[state.queue_index :]]
                new_track_ids, new_position = get_next_tracks(
                    context=state.current_context,
                    count=WINDOW_SIZE - tracks_ahead,
                    exclusion_ids=exclusion_ids,
                    db_conn=db,
                    shuffle=state.shuffle_enabled,
                    sort_spec=state.sort_spec,
                    position_in_sorted=state.position_in_playlist,
                )

                new_tracks = (
                    batch_fetch_tracks_with_metadata(
                        new_track_ids, db, preserve_order=True
                    )
                    if new_track_ids
                    else []
                )

                updates: dict = {}
                if new_tracks:
                    updates["queue"] = state.queue + tuple(new_tracks)
                # Sorted mode: always advance the cursor by rows fetched (even
                # if every fetched row was excluded) so it can't stall.
                if (
                    new_position is not None
                    and new_position != state.position_in_playlist
                ):
                    updates["position_in_playlist"] = new_position

                if updates:
                    await update_state(updates)
                    state = get_state()

                if new_tracks:
                    save_queue_state(
                        context=state.current_context,
                        queue_ids=[t["id"] for t in state.queue],
                        queue_index=state.queue_index,
                        shuffle=state.shuffle_enabled,
                        sort_spec=state.sort_spec,
                        position_in_playlist=None
                        if state.shuffle_enabled
                        else state.position_in_playlist,
                        db_conn=db,
                    )
                    queue_saved = True

        if not queue_saved:
            # Queue contents unchanged — persist just the cursor (cheap UPDATE,
            # no full queue-ID JSON reserialize) so a restart resumes in place.
            state = get_state()
            update_queue_position(
                state.queue_index,
                None if state.shuffle_enabled else state.position_in_playlist,
                db,
            )

        return {"status": "next"}


@router.post("/prev")
async def prev_track():
    """Go to previous track."""
    async with _player_lock:
        await _heal_dirty_organizer_queue()
        state = get_state()

        if not state.queue:
            raise HTTPException(400, "No queue")

        # If more than 3 seconds in, restart current track
        if state.position_ms > 3000:
            await update_state(
                {
                    "position_ms": 0,
                    "track_started_at": time.time() if state.is_playing else None,
                }
            )
        else:
            # Go to previous track
            new_index = max(0, state.queue_index - 1)

            # Only update history if actually changing tracks
            if new_index != state.queue_index:
                # Close current history entry
                _close_open_play("prev")

                # Start new history entry
                history_id = _start_live_play(
                    state.queue[new_index], state.current_context
                )

                await update_state(
                    {
                        "queue_index": new_index,
                        "current_track": state.queue[new_index],
                        "position_ms": 0,
                        "track_started_at": time.time() if state.is_playing else None,
                        "duration_ms": 0,
                        "current_history_id": history_id,
                    }
                )
            else:
                # At start of queue, just restart current track
                await update_state(
                    {
                        "position_ms": 0,
                        "track_started_at": time.time() if state.is_playing else None,
                    }
                )

    return {"message": "Previous track"}


@router.post("/seek")
async def seek(request: SeekRequest):
    """Seek to position in current track."""
    async with _player_lock:
        state = get_state()

        if not state.current_track:
            raise HTTPException(400, "No track playing")

        # Accumulate listening time before seeking
        elapsed_ms = 0
        if state.track_started_at:
            elapsed_ms = int((time.time() - state.track_started_at) * 1000)

        await update_state(
            {
                "duration_ms": state.duration_ms + elapsed_ms,
                "position_ms": request.position_ms,
                "track_started_at": time.time() if state.is_playing else None,
            }
        )

    return {"message": "Seeked"}


@router.post("/toggle-shuffle")
async def toggle_shuffle(db=Depends(get_db)):
    """Toggle shuffle without interrupting playback."""
    from ..queries.tracks import batch_fetch_tracks_with_metadata

    async with _player_lock:
        state = get_state()
        if not state.current_track:
            raise HTTPException(400, "No active playback")

        # Toggle shuffle state
        new_shuffle = not state.shuffle_enabled

        # Clear sort spec if enabling shuffle
        sort_spec = None if new_shuffle else state.sort_spec

        # Rebuild queue preserving current track
        queue_ids = [t["id"] for t in state.queue]
        new_queue_ids = rebuild_queue(
            context=state.current_context,
            current_track_id=state.current_track["id"],
            queue=queue_ids,
            queue_index=state.queue_index,
            db_conn=db,
            shuffle=new_shuffle,
            sort_spec=sort_spec,
        )

        # Fetch full track metadata
        new_queue = batch_fetch_tracks_with_metadata(
            new_queue_ids, db, preserve_order=True
        )

        # Sorted mode: the rebuilt window consumed roughly the first
        # len(new_queue_ids) rows of the sorted order (see get_next_tracks
        # invariant); the next refill reads from there.
        position_in_playlist = 0 if new_shuffle else len(new_queue_ids)

        await update_state(
            {
                "queue": tuple(new_queue),
                "shuffle_enabled": new_shuffle,
                "sort_spec": sort_spec,
                "position_in_playlist": position_in_playlist,
            }
        )

        # Persist state
        save_queue_state(
            context=state.current_context,
            queue_ids=new_queue_ids,
            queue_index=state.queue_index,
            shuffle=new_shuffle,
            sort_spec=sort_spec,
            position_in_playlist=None if new_shuffle else position_in_playlist,
            db_conn=db,
        )

    return {"shuffle_enabled": new_shuffle, "queue_size": len(new_queue)}


@router.post("/set-sort")
async def set_sort(request: SetSortRequest, db=Depends(get_db)):
    """Apply manual table sort (disables shuffle)."""
    from ..queries.tracks import batch_fetch_tracks_with_metadata

    async with _player_lock:
        state = get_state()
        if not state.current_track:
            raise HTTPException(400, "No active playback")

        sort_spec = {"field": request.field, "direction": request.direction}

        # Rebuild queue with new sort
        queue_ids = [t["id"] for t in state.queue]
        new_queue_ids = rebuild_queue(
            context=state.current_context,
            current_track_id=state.current_track["id"],
            queue=queue_ids,
            queue_index=state.queue_index,
            db_conn=db,
            shuffle=False,
            sort_spec=sort_spec,
        )

        new_queue = batch_fetch_tracks_with_metadata(
            new_queue_ids, db, preserve_order=True
        )

        await update_state(
            {
                "shuffle_enabled": False,
                "sort_spec": sort_spec,
                # Next refill offset = rows of the sorted order materialized in
                # the rebuilt window (was hardcoded 100 regardless of size).
                "position_in_playlist": len(new_queue_ids),
                "queue": tuple(new_queue),
            }
        )

        # Refetch state for persistence
        state = get_state()

        # Persist state
        save_queue_state(
            context=state.current_context,
            queue_ids=new_queue_ids,
            queue_index=state.queue_index,
            shuffle=False,
            sort_spec=sort_spec,
            position_in_playlist=state.position_in_playlist,
            db_conn=db,
        )

    return {"queue_size": len(new_queue), "sort": sort_spec}


class TransferRequest(BaseModel):
    """Request to transfer playback to a different device."""

    device_id: str


@router.post("/transfer")
async def transfer_playback(request: TransferRequest):
    """Transfer playback to a different device."""
    from ..sync_manager import sync_manager

    async with _player_lock:
        # Verify device exists
        if request.device_id not in sync_manager.devices:
            raise HTTPException(400, f"Device {request.device_id} not connected")

        await update_state({"active_device_id": request.device_id})

    return {"active_device_id": request.device_id}


@router.get("/state")
async def get_player_state():
    """Get current playback state."""
    return get_playback_state()


@router.get("/queue")
async def get_player_queue(offset: int = 0, limit: int = 100):
    """Get one page of the live queue.

    playback:state broadcasts are slim (no queue array); clients call this
    when the broadcast queueVersion moves past the version they hold.
    Returns {version, total, offset, tracks}.
    """
    return get_queue_page(offset=offset, limit=limit)


@router.get("/devices")
async def get_devices():
    """List connected devices."""
    from ..sync_manager import sync_manager

    devices = [
        {
            "id": device_id,
            "name": device_info["name"],
            "connected_at": device_info["connected_at"],
            "is_active": device_id == get_state().active_device_id,
        }
        for device_id, device_info in sync_manager.devices.items()
    ]

    return devices


async def restore_player_queue_state():
    """Restore queue state from database. Called by main app startup handler."""
    from music_minion.core.database import get_db_connection

    from ..queries.tracks import batch_fetch_tracks_with_metadata

    try:
        with get_db_connection() as db:
            state = load_queue_state(db)

            if not state:
                logger.info("No saved queue state found")
                return

            # Validate context still exists
            try:
                context = state["context"]
                # Check if playlist/builder still exists
                if context.type == "playlist":
                    cursor = db.execute(
                        "SELECT id FROM playlists WHERE id = ?", (context.playlist_id,)
                    )
                    if not cursor.fetchone():
                        logger.warning(
                            f"Saved queue referenced deleted playlist {context.playlist_id}, clearing queue"
                        )
                        return
                # Add similar checks for other context types
            except Exception as e:
                logger.warning(f"Failed to validate saved context: {e}")
                return

            logger.info(f"Restoring queue state: {len(state['queue_ids'])} tracks")

            # Fetch full track metadata
            queue_tracks = batch_fetch_tracks_with_metadata(
                state["queue_ids"], db, preserve_order=True
            )

            if not queue_tracks:
                logger.warning("No tracks found for saved queue IDs")
                return

            # Single atomic update instead of multiple mutations
            current_track = None
            if state["queue_index"] < len(queue_tracks):
                current_track = queue_tracks[state["queue_index"]]

            await update_state(
                {
                    "queue": tuple(queue_tracks),
                    "queue_index": state["queue_index"],
                    "shuffle_enabled": state["shuffle_enabled"],
                    "sort_spec": state.get("sort_spec"),
                    "position_in_playlist": state.get("position_in_playlist", 0),
                    "current_context": state["context"],
                    "current_track": current_track,
                    "is_playing": False,  # Don't auto-resume
                },
                broadcast=False,
            )  # No clients connected at startup

            logger.info("Queue state restored successfully")
    except Exception:
        logger.exception("Failed to restore queue state, starting with clean state")
