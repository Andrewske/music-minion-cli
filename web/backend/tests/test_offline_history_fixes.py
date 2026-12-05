"""Backend fixes from the offline build review: history continuity, exact play,
organizer refresh recovery, comparison writes off the event loop.

Runs against the per-test migrated SQLite DB from the root conftest.
"""

import asyncio
import time
from asyncio import Lock
from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError

from music_minion.core.database import get_db_connection
from music_minion.domain.radio.history import end_play, import_play, start_play
from web.backend.player_state import PlaybackState
from web.backend.routers import player
from web.backend.routers.player import (
    LISTEN_CAP_SLACK_MS,
    PlayRequest,
    cap_listened_ms,
)
from web.backend.schemas import PlayContext

# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


def _insert_track(duration: float | None = 180.0) -> int:
    with get_db_connection() as conn:
        tid = conn.execute(
            "INSERT INTO tracks (title, artist, source, duration)"
            " VALUES ('t', 'a', 'local', ?)",
            (duration,),
        ).lastrowid
        conn.commit()
    assert tid is not None
    return tid


def _row(history_id: int) -> dict[str, Any]:
    with get_db_connection() as conn:
        row = conn.execute(
            "SELECT * FROM radio_history WHERE id = ?", (history_id,)
        ).fetchone()
    return dict(row)


def _utc_naive(minutes_ago: float) -> datetime:
    return datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=minutes_ago)


def _import(track_id: int, minutes_ago: float = 5) -> int:
    with get_db_connection() as conn:
        hid = import_play(
            conn,
            track_id=track_id,
            started_at=_utc_naive(minutes_ago),
            ended_at=_utc_naive(minutes_ago - 3),
            listened_ms=180_000,
            reason="completed",
            source_type="local",
        )
        conn.commit()
    return hid


# ---------------------------------------------------------------------------
# 1. imported plays are never reused as live history ids
# ---------------------------------------------------------------------------


def test_online_play_after_import_leaves_imported_row_untouched() -> None:
    track_id = _insert_track()
    imported_id = _import(track_id, minutes_ago=5)
    before = _row(imported_id)

    live_id = start_play(track_id)
    end_play(live_id, 1234, reason="skip")

    assert live_id != imported_id
    assert _row(imported_id) == before
    assert before["imported"] == 1
    live = _row(live_id)
    assert (live["imported"], live["position_ms"], live["end_reason"]) == (
        0,
        1234,
        "skip",
    )


def test_live_dedup_still_reuses_a_recent_live_play() -> None:
    track_id = _insert_track()
    first = start_play(track_id)
    _import(track_id, minutes_ago=1)  # newer imported row must not shadow it
    assert start_play(track_id) == first


def test_end_play_refuses_a_stale_id_pointing_at_an_import() -> None:
    track_id = _insert_track()
    imported_id = _import(track_id)
    before = _row(imported_id)
    end_play(imported_id, 1, reason="new_play")
    assert _row(imported_id) == before


# ---------------------------------------------------------------------------
# 2a. live duration is capped at the track's length (+ slack)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("duration_ms", "track", "expected"),
    [
        (3_600_000, {"duration": 180.0}, 180_000 + LISTEN_CAP_SLACK_MS),
        (60_000, {"duration": 180.0}, 60_000),
        (3_600_000, {"duration": None}, 3_600_000),
        (3_600_000, None, 3_600_000),
        (-5, {"duration": 180.0}, 0),
    ],
)
def test_cap_listened_ms(duration_ms: int, track: dict | None, expected: int) -> None:
    assert cap_listened_ms(duration_ms, track) == expected


def test_open_play_spanning_an_hour_is_capped() -> None:
    state = PlaybackState(
        current_track={"id": 1, "duration": 200.0},
        track_started_at=time.time() - 3600,
        is_playing=True,
    )
    with patch("web.backend.routers.player.get_state", return_value=state):
        assert player._calculate_final_duration() == 200_000 + LISTEN_CAP_SLACK_MS


# ---------------------------------------------------------------------------
# 2b / 3. /player/play: handback close time, requireExactTrack
# ---------------------------------------------------------------------------


def test_play_request_parses_handback_fields() -> None:
    req = PlayRequest.model_validate(
        {
            "trackId": 1,
            "context": {"type": "playlist", "playlist_id": 1},
            "previousPlayEndedAtUtc": "2026-11-30T10:00:00Z",
            "previousPlayPositionMs": 90_000,
            "requireExactTrack": True,
        }
    )
    assert req.previous_play_ended_at_utc == datetime(2026, 11, 30, 10, tzinfo=UTC)
    assert req.previous_play_position_ms == 90_000
    assert req.require_exact_track is True


@pytest.mark.parametrize("bad", ["2026-11-30T10:00:00", "2026-11-30T10:00:00+02:00"])
def test_play_request_rejects_non_utc_handback_time(bad: str) -> None:
    with pytest.raises(ValidationError):
        PlayRequest.model_validate(
            {
                "trackId": 1,
                "context": {"type": "playlist", "playlist_id": 1},
                "previousPlayEndedAtUtc": bad,
            }
        )


async def _call_play(
    request: PlayRequest, state: PlaybackState, queue_ids: list[int]
) -> tuple[Any, AsyncMock, MagicMock]:
    with (
        patch("web.backend.routers.player.get_state", return_value=state),
        patch("web.backend.routers.player.initialize_queue", return_value=queue_ids),
        patch(
            "web.backend.queries.tracks.batch_fetch_tracks_with_metadata",
            side_effect=lambda ids, _db, preserve_order=True: [
                {"id": i, "source": "local"} for i in ids
            ],
        ),
        patch(
            "web.backend.routers.player.update_state", new_callable=AsyncMock
        ) as update,
        patch("web.backend.routers.player.save_queue_state") as save,
        patch("web.backend.routers.player._player_lock", Lock()),
    ):
        result = await player.play(request, db=MagicMock())
    return result, update, save


def _play_request(track_id: int, **extra: Any) -> PlayRequest:
    return PlayRequest.model_validate(
        {
            "trackId": track_id,
            "context": {"type": "playlist", "playlist_id": 1, "shuffle": False},
            **extra,
        }
    )


@pytest.mark.asyncio
async def test_handback_caps_by_position_and_never_ends_before_start() -> None:
    old_track, new_track = _insert_track(300.0), _insert_track()
    open_id = start_play(old_track)
    took_over = datetime.now(UTC).replace(microsecond=0) - timedelta(minutes=50)
    state = PlaybackState(
        current_track={"id": old_track, "duration": 300.0},
        current_history_id=open_id,
        # server thinks it has been playing for an hour
        track_started_at=took_over.timestamp() - 60,
        is_playing=True,
    )
    request = _play_request(
        new_track,
        previousPlayEndedAtUtc=took_over.isoformat().replace("+00:00", "Z"),
        previousPlayPositionMs=45_000,
        previousPlayHistoryId=open_id,
    )

    result, _, _ = await _call_play(request, state, [new_track])

    closed = _row(open_id)
    # the row was (re)started after the handback time: clamp to started_at
    assert closed["ended_at"] == closed["started_at"]
    assert closed["position_ms"] == 45_000  # 60 s elapsed, capped by position
    assert closed["end_reason"] == "new_play"
    assert result["current_track_id"] == new_track


@pytest.mark.asyncio
async def test_handback_end_time_is_kept_when_after_start() -> None:
    old_track, new_track = _insert_track(300.0), _insert_track()
    with get_db_connection() as conn:
        open_id = conn.execute(
            "INSERT INTO radio_history (track_id, source_type, started_at)"
            " VALUES (?, 'local', datetime('now', '-60 minutes'))",
            (old_track,),
        ).lastrowid
        conn.commit()
    took_over = datetime.now(UTC).replace(microsecond=0) - timedelta(minutes=58)
    state = PlaybackState(
        current_track={"id": old_track, "duration": 300.0},
        current_history_id=open_id,
        track_started_at=took_over.timestamp() - 120,
        is_playing=True,
    )
    request = _play_request(
        new_track,
        previousPlayEndedAtUtc=took_over.isoformat(),
        previousPlayHistoryId=open_id,
    )

    await _call_play(request, state, [new_track])

    closed = _row(open_id)
    assert closed["ended_at"] == took_over.strftime("%Y-%m-%d %H:%M:%S")
    assert closed["position_ms"] == 120_000  # 2 minutes, under the cap


@pytest.mark.asyncio
async def test_require_exact_track_409_changes_nothing() -> None:
    playing, wanted, other = _insert_track(), _insert_track(), _insert_track()
    open_id = start_play(playing)
    before = _row(open_id)
    state = PlaybackState(
        current_track={"id": playing},
        current_history_id=open_id,
        position_ms=12_000,
        is_playing=False,
    )
    request = _play_request(wanted, requireExactTrack=True)

    with pytest.raises(HTTPException) as exc:
        await _call_play(request, state, [other])

    assert exc.value.status_code == 409
    assert exc.value.detail["error"] == "track_not_in_queue"
    assert exc.value.detail["current_track_id"] == playing
    assert exc.value.detail["position_ms"] == 12_000
    assert _row(open_id) == before  # history untouched


@pytest.mark.asyncio
async def test_require_exact_track_409_on_empty_window() -> None:
    request = _play_request(_insert_track(), requireExactTrack=True)
    with pytest.raises(HTTPException) as exc:
        await _call_play(request, PlaybackState(), [])
    assert exc.value.status_code == 409


@pytest.mark.asyncio
async def test_require_exact_track_state_untouched() -> None:
    wanted, other = _insert_track(), _insert_track()
    request = _play_request(wanted, requireExactTrack=True)
    update = AsyncMock()
    with (
        patch("web.backend.routers.player.update_state", update),
        pytest.raises(HTTPException),
    ):
        await _call_play(request, PlaybackState(), [other])
    update.assert_not_called()


@pytest.mark.asyncio
async def test_without_require_exact_falls_back_and_reports_actual_track() -> None:
    wanted, other = _insert_track(), _insert_track()
    result, update, _ = await _call_play(
        _play_request(wanted, startPositionMs=5000), PlaybackState(), [other]
    )
    assert result["current_track_id"] == other
    assert result["position_ms"] == 5000
    update.assert_awaited_once()


# ---------------------------------------------------------------------------
# 4. organizer queue refresh: under the lock, recoverable on failure
# ---------------------------------------------------------------------------


def _organizer_state(session_id: str) -> PlaybackState:
    return PlaybackState(
        queue=({"id": 1}, {"id": 2}, {"id": 3}),
        current_track={"id": 1},
        queue_index=0,
        current_context=PlayContext(
            type="organizer", playlist_id=1, session_id=session_id
        ),
    )


def _session(session_id: str, unassigned: list[int]) -> dict:
    return {
        "id": session_id,
        "playlist_id": 1,
        "status": "active",
        "unassigned_track_ids": unassigned,
    }


@pytest.fixture(autouse=True)
def _clean_dirty() -> Any:
    player._dirty_organizer_sessions.clear()
    yield
    player._dirty_organizer_sessions.clear()


@pytest.mark.asyncio
async def test_context_switch_while_waiting_for_lock_skips_refresh() -> None:
    holder = {"state": _organizer_state("s1")}
    lock = Lock()
    get_session = MagicMock(return_value=_session("s1", [1, 3]))
    update = AsyncMock()
    with (
        patch("web.backend.routers.player.get_state", lambda: holder["state"]),
        patch("web.backend.queries.buckets.get_session_with_data", get_session),
        patch("web.backend.routers.player.update_state", update),
        patch("web.backend.routers.player._player_lock", lock),
    ):
        await lock.acquire()
        task = asyncio.create_task(player.update_organizer_queue("s1"))
        await asyncio.sleep(0)  # task now waits on the lock
        holder["state"] = _organizer_state("s2")  # /play switched sessions
        lock.release()
        await task

    get_session.assert_not_called()  # pool read happens under the lock
    update.assert_not_called()


@pytest.mark.asyncio
async def test_refresh_failure_marks_dirty_and_next_action_heals() -> None:
    state = _organizer_state("s1")
    update = AsyncMock()
    failing = MagicMock(side_effect=RuntimeError("db locked"))
    with (
        patch("web.backend.routers.player.get_state", return_value=state),
        patch("web.backend.queries.buckets.get_session_with_data", failing),
        patch("web.backend.routers.player.update_state", update),
        patch("web.backend.routers.player._player_lock", Lock()),
    ):
        await player.update_organizer_queue("s1")  # must not raise
    assert "s1" in player._dirty_organizer_sessions
    update.assert_not_called()

    healthy = MagicMock(return_value=_session("s1", [1, 3]))
    with (
        patch("web.backend.routers.player.get_state", return_value=state),
        patch("web.backend.queries.buckets.get_session_with_data", healthy),
        patch("web.backend.routers.player.update_state", update),
        patch("web.backend.routers.player.get_unavailable_ids", return_value=set()),
    ):
        await player._heal_dirty_organizer_queue()
    assert "s1" not in player._dirty_organizer_sessions
    queue = update.call_args[0][0]["queue"]
    assert [t["id"] for t in queue] == [1, 3]


@pytest.mark.asyncio
async def test_heal_ignores_dirty_session_no_longer_bound() -> None:
    player.mark_organizer_queue_dirty("s1")
    get_session = MagicMock()
    with (
        patch(
            "web.backend.routers.player.get_state",
            return_value=_organizer_state("s2"),
        ),
        patch("web.backend.queries.buckets.get_session_with_data", get_session),
    ):
        await player._heal_dirty_organizer_queue()
    get_session.assert_not_called()


def test_offline_refresh_scheduling_failure_marks_dirty() -> None:
    from web.backend.offline import organizer

    with patch.object(
        organizer.from_thread, "run", side_effect=RuntimeError("loop closing")
    ):
        organizer.refresh_live_queue("s9")
    assert "s9" in player._dirty_organizer_sessions


# ---------------------------------------------------------------------------
# 5. online comparison record/undo run their DB work in the threadpool
# ---------------------------------------------------------------------------

PLAYLIST_ID = 515


def _seed_playlist() -> list[int]:
    with get_db_connection() as conn:
        conn.execute(
            "INSERT INTO playlists (id, name, type) VALUES (?, 'p', 'manual')",
            (PLAYLIST_ID,),
        )
        ids = []
        for i in range(3):
            tid = conn.execute(
                "INSERT INTO tracks (title, artist, local_path, source)"
                " VALUES (?, 'a', ?, 'local')",
                (f"t{i}", f"/music/c-{i}.mp3"),
            ).lastrowid
            conn.execute(
                "INSERT INTO playlist_tracks (playlist_id, track_id, position)"
                " VALUES (?, ?, ?)",
                (PLAYLIST_ID, tid, i),
            )
            ids.append(tid)
        conn.commit()
    return ids


def test_comparison_record_and_undo_use_threadpool() -> None:
    from fastapi.concurrency import run_in_threadpool

    from web.backend.main import app
    from web.backend.routers import comparisons

    a, b, _ = _seed_playlist()
    calls: list[str] = []

    async def spy(fn: Any, *args: Any) -> Any:
        calls.append(fn.__name__)
        return await run_in_threadpool(fn, *args)

    client = TestClient(app)
    with patch.object(comparisons, "run_in_threadpool", spy):
        record = client.post(
            "/api/comparisons/record",
            json={
                "playlist_id": PLAYLIST_ID,
                "track_a_id": a,
                "track_b_id": b,
                "winner_id": a,
            },
        )
        assert record.status_code == 200, record.text
        undo = client.post(
            "/api/comparisons/undo",
            json={
                "playlist_id": PLAYLIST_ID,
                "comparison_id": record.json()["comparison_id"],
            },
        )
        assert undo.status_code == 200, undo.text
        missing = client.post(
            "/api/comparisons/undo",
            json={"playlist_id": PLAYLIST_ID, "comparison_id": 999_999},
        )
    assert missing.status_code == 409
    assert calls == ["_record_sync", "_undo_sync", "_undo_sync"]
