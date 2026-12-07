"""Round-3 review fixes: play import idempotent by play id (v82), handback
close scoped to the history row the phone took over, conditional pause, and
the phone's wall-clock-corrected play times against the validator.

Runs against the per-test migrated SQLite DB from the root conftest.
"""

import time
from asyncio import Lock
from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from music_minion.core.database import SCHEMA_VERSION, get_db_connection
from music_minion.domain.radio.history import start_play
from web.backend.offline.play import parse_payload
from web.backend.player_state import PlaybackState
from web.backend.routers import offline as offline_router
from web.backend.routers import player
from web.backend.routers.player import PauseRequest, PlayRequest


def _insert_track(duration: float | None = 300.0) -> int:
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


# ---------------------------------------------------------------------------
# play.record idempotent by play id
# ---------------------------------------------------------------------------


@pytest.fixture
def client() -> TestClient:
    app = FastAPI()
    app.include_router(offline_router.router, prefix="/api")
    return TestClient(app)


def _play(track_id: int, play_id: str | None = "play-abc") -> dict[str, Any]:
    payload = {
        "trackId": track_id,
        "startedAtUtc": "2026-11-30T10:00:00Z",
        "endedAtUtc": "2026-11-30T10:03:00Z",
        "listenedMs": 170_000,
        "endReason": "completed",
        "sourceType": "local_file",
        "playlistId": None,
    }
    return payload if play_id is None else {**payload, "playId": play_id}


def _post(client: TestClient, cid: str, payload: dict[str, Any]) -> dict:
    response = client.post(
        "/api/offline/commands",
        json={"commands": [{"id": cid, "kind": "play.record", "payload": payload}]},
    )
    assert response.status_code == 200, response.text
    return response.json()["results"][0]


def _history_count(track_id: int) -> int:
    with get_db_connection() as conn:
        return conn.execute(
            "SELECT COUNT(*) FROM radio_history WHERE track_id = ?", (track_id,)
        ).fetchone()[0]


def test_migration_v82_adds_unique_client_play_id() -> None:
    with get_db_connection() as conn:
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(radio_history)")}
        indexes = {
            r["name"]: r["unique"]
            for r in conn.execute("PRAGMA index_list(radio_history)")
        }
    assert SCHEMA_VERSION >= 82
    assert "client_play_id" in cols
    assert indexes.get("idx_radio_history_client_play_id") == 1


def test_same_play_id_imports_once_even_after_the_receipt_is_gone(
    client: TestClient,
) -> None:
    track_id = _insert_track()
    first = _post(client, "play-abc", _play(track_id))
    with get_db_connection() as conn:  # receipt pruned after 90 days
        conn.execute("DELETE FROM offline_command_receipts")
        conn.commit()
    again = _post(client, "play-abc", _play(track_id))
    assert first["status"] == again["status"] == "applied"
    assert again["result"]["historyId"] == first["result"]["historyId"]
    assert _history_count(track_id) == 1


def test_different_play_ids_import_separately(client: TestClient) -> None:
    track_id = _insert_track()
    _post(client, "p1", _play(track_id, "p1"))
    _post(client, "p2", _play(track_id, "p2"))
    assert _history_count(track_id) == 2


def test_play_without_play_id_still_imports(client: TestClient) -> None:
    track_id = _insert_track()
    assert _post(client, "legacy", _play(track_id, None))["status"] == "applied"
    assert _history_count(track_id) == 1


# ---------------------------------------------------------------------------
# wall-clock correction (phone derives endedAt from start + monotonic elapsed)
# ---------------------------------------------------------------------------


def test_phone_payload_after_backwards_clock_jump_is_accepted() -> None:
    # Produced by the phone's recorder: 30 s of listening, then the wall clock
    # jumped back an hour before the play ended (playRecorder.test.ts mirrors it).
    payload = {
        "trackId": 1,
        "startedAtUtc": "2026-11-30T10:00:00.000Z",
        "endedAtUtc": "2026-11-30T10:00:30.000Z",
        "listenedMs": 30_000,
        "endReason": "skip",
        "sourceType": "local_file",
        "playlistId": None,
        "playId": "play-1",
    }
    assert parse_payload(payload).listened_ms == 30_000


# ---------------------------------------------------------------------------
# handback close scoped to the taken-over history row
# ---------------------------------------------------------------------------


async def _call_play(
    request: PlayRequest, state: PlaybackState, queue_ids: list[int]
) -> Any:
    with (
        patch("web.backend.routers.player.get_state", return_value=state),
        patch("web.backend.routers.player.initialize_queue", return_value=queue_ids),
        patch(
            "web.backend.queries.tracks.batch_fetch_tracks_with_metadata",
            side_effect=lambda ids, _db, preserve_order=True: [
                {"id": i, "source": "local"} for i in ids
            ],
        ),
        patch("web.backend.routers.player.update_state", new_callable=AsyncMock),
        patch("web.backend.routers.player.save_queue_state"),
        patch("web.backend.routers.player._player_lock", Lock()),
    ):
        return await player.play(request, db=MagicMock())


def _open_row(track_id: int, minutes_ago: int) -> int:
    with get_db_connection() as conn:
        hid = conn.execute(
            "INSERT INTO radio_history (track_id, source_type, started_at)"
            " VALUES (?, 'local', datetime('now', ?))",
            (track_id, f"-{minutes_ago} minutes"),
        ).lastrowid
        conn.commit()
    assert hid is not None
    return hid


def _handback(new_track: int, took_over: datetime, history_id: int) -> PlayRequest:
    return PlayRequest.model_validate(
        {
            "trackId": new_track,
            "context": {"type": "playlist", "playlist_id": 1, "shuffle": False},
            "previousPlayEndedAtUtc": took_over.isoformat(),
            "previousPlayPositionMs": 30_000,
            "previousPlayHistoryId": history_id,
        }
    )


def _server_state(track_id: int, open_id: int, segment_start: float) -> PlaybackState:
    return PlaybackState(
        current_track={"id": track_id, "duration": 300.0},
        current_history_id=open_id,
        track_started_at=segment_start,
        is_playing=True,
    )


@pytest.mark.asyncio
async def test_handback_close_applies_to_the_matching_row() -> None:
    old_track, new_track = _insert_track(), _insert_track()
    open_id = _open_row(old_track, 60)
    took_over = datetime.now(UTC).replace(microsecond=0) - timedelta(minutes=58)
    state = _server_state(old_track, open_id, took_over.timestamp() - 120)

    await _call_play(_handback(new_track, took_over, open_id), state, [new_track])

    closed = _row(open_id)
    assert closed["ended_at"] == took_over.strftime("%Y-%m-%d %H:%M:%S")
    assert closed["position_ms"] == 30_000


@pytest.mark.asyncio
async def test_handback_close_is_ignored_for_another_open_row() -> None:
    # Someone else started a new play after the phone took over: the open row
    # is theirs, so it closes normally (now, own elapsed time), not at the
    # phone's takeover time with the phone's position cap.
    other_track, new_track = _insert_track(), _insert_track()
    open_id = _open_row(other_track, 1)
    took_over = datetime.now(UTC).replace(microsecond=0) - timedelta(minutes=58)
    state = _server_state(other_track, open_id, time.time() - 50)

    await _call_play(
        _handback(new_track, took_over, open_id + 1000), state, [new_track]
    )

    closed = _row(open_id)
    ended = datetime.strptime(closed["ended_at"], "%Y-%m-%d %H:%M:%S")
    assert abs((datetime.now(UTC).replace(tzinfo=None) - ended).total_seconds()) < 5
    assert 49_000 <= closed["position_ms"] <= 55_000


@pytest.mark.asyncio
async def test_previous_fields_without_history_id_are_ignored() -> None:
    old_track, new_track = _insert_track(), _insert_track()
    open_id = start_play(old_track)
    took_over = datetime.now(UTC).replace(microsecond=0) - timedelta(minutes=10)
    state = _server_state(old_track, open_id, time.time() - 20)
    request = PlayRequest.model_validate(
        {
            "trackId": new_track,
            "context": {"type": "playlist", "playlist_id": 1, "shuffle": False},
            "previousPlayEndedAtUtc": took_over.isoformat(),
            "previousPlayPositionMs": 1_000,
        }
    )
    await _call_play(request, state, [new_track])
    assert _row(open_id)["position_ms"] >= 19_000  # no 1 s position cap


@pytest.mark.asyncio
async def test_play_reply_names_the_new_history_row() -> None:
    new_track = _insert_track()
    request = PlayRequest.model_validate(
        {"trackId": new_track, "context": {"type": "playlist", "playlist_id": 1}}
    )
    result = await _call_play(request, PlaybackState(), [new_track])
    assert _row(result["history_id"])["track_id"] == new_track


# ---------------------------------------------------------------------------
# conditional pause (the phone cancelling its own abandoned handback)
# ---------------------------------------------------------------------------


async def _call_pause(request: PauseRequest | None, state: PlaybackState) -> Any:
    update = AsyncMock()
    with (
        patch("web.backend.routers.player.get_state", return_value=state),
        patch("web.backend.routers.player.update_state", update),
        patch("web.backend.routers.player._player_lock", Lock()),
    ):
        result = await player.pause(request)
    return result, update


@pytest.mark.asyncio
async def test_pause_if_history_id_mismatch_leaves_playback_alone() -> None:
    state = PlaybackState(current_history_id=7, is_playing=True)
    result, update = await _call_pause(PauseRequest(if_history_id=6), state)
    assert result["paused"] is False
    update.assert_not_called()


@pytest.mark.asyncio
async def test_pause_if_history_id_match_pauses() -> None:
    state = PlaybackState(
        current_history_id=7, is_playing=True, track_started_at=time.time()
    )
    result, update = await _call_pause(
        PauseRequest.model_validate({"ifHistoryId": 7}), state
    )
    assert result["paused"] is True
    update.assert_awaited_once()


@pytest.mark.asyncio
async def test_unconditional_pause_unchanged() -> None:
    state = PlaybackState(
        current_history_id=7, is_playing=True, track_started_at=time.time()
    )
    result, update = await _call_pause(None, state)
    assert result["paused"] is True
    update.assert_awaited_once()
