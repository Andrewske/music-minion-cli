"""Offline `bucket.assign` / `bucket.unassign` commands.

Runs against the per-test migrated SQLite DB provided by the root conftest.
The offline router is a sync def, so TestClient runs handlers in an AnyIO
worker thread exactly like the server does (needed for the queue refresh).
"""

from collections.abc import Iterator
from typing import Any
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from music_minion.core.database import get_db_connection
from web.backend import player_state
from web.backend.offline import organizer
from web.backend.queries import buckets as bq
from web.backend.routers import offline as offline_router
from web.backend.schemas import PlayContext

EMOJI = "🔥"


@pytest.fixture(autouse=True)
def _no_sc_push(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("enqueue_sc_push_add", "enqueue_sc_push_remove"):
        monkeypatch.setattr(bq, name, lambda *a, **k: None)


@pytest.fixture
def client() -> TestClient:
    app = FastAPI()
    app.include_router(offline_router.router, prefix="/api")
    return TestClient(app)


@pytest.fixture
def refresh(monkeypatch: pytest.MonkeyPatch) -> AsyncMock:
    mock = AsyncMock()
    monkeypatch.setattr(organizer, "update_organizer_queue", mock)
    return mock


def _make_playlist(name: str, track_ids: list[int]) -> int:
    with get_db_connection() as conn:
        pid = conn.execute(
            "INSERT INTO playlists (name, type) VALUES (?, 'manual')", (name,)
        ).lastrowid
        conn.executemany(
            "INSERT INTO playlist_tracks (playlist_id, track_id, position)"
            " VALUES (?, ?, ?)",
            [(pid, tid, pos) for pos, tid in enumerate(track_ids)],
        )
        conn.commit()
    assert pid is not None
    return pid


@pytest.fixture
def tracks() -> list[int]:
    with get_db_connection() as conn:
        ids = [
            conn.execute(
                "INSERT INTO tracks (title, artist, source) VALUES (?, 'a', 'local')",
                (f"t{i}",),
            ).lastrowid
            for i in range(4)
        ]
        conn.commit()
    return [i for i in ids if i is not None]


@pytest.fixture
def session(tracks: list[int]) -> dict[str, Any]:
    """Active session over tracks[0:3]; tracks[3] is outside the playlist."""
    playlist = _make_playlist("Organize", tracks[:3])
    created = bq.get_or_create_session(playlist)
    bucket = bq.create_bucket(created["id"], "Keep", EMOJI, 0)
    return {"id": created["id"], "playlist_id": playlist, "bucket": bucket["id"]}


def _payload(session: dict, track_id: int, **overrides: Any) -> dict[str, Any]:
    base = {
        "sessionId": session["id"],
        "bucketId": session["bucket"],
        "trackId": track_id,
    }
    return {**base, **overrides}


def _cmd(cid: str, kind: str, payload: dict, *keys: str) -> dict:
    return {"id": cid, "kind": kind, "payload": payload, "entityKeys": list(keys)}


def _post(client: TestClient, *commands: dict) -> list[dict]:
    response = client.post("/api/offline/commands", json={"commands": list(commands)})
    assert response.status_code == 200, response.text
    return response.json()["results"]


def _members(bucket_id: str) -> list[int]:
    with get_db_connection() as conn:
        rows = conn.execute(
            "SELECT track_id FROM bucket_tracks WHERE bucket_id = ? ORDER BY position",
            (bucket_id,),
        ).fetchall()
    return [r["track_id"] for r in rows]


def _emoji_state(track_id: int) -> tuple[bool, int]:
    """(track has the bucket emoji, emoji use_count)."""
    with get_db_connection() as conn:
        tagged = conn.execute(
            "SELECT 1 FROM track_emojis WHERE track_id = ? AND emoji_id = ?",
            (track_id, EMOJI),
        ).fetchone()
        meta = conn.execute(
            "SELECT use_count FROM emoji_metadata WHERE emoji_id = ?", (EMOJI,)
        ).fetchone()
    return tagged is not None, meta["use_count"] if meta else 0


def _set_session_status(session_id: str, status: str) -> None:
    with get_db_connection() as conn:
        conn.execute(
            "UPDATE bucket_sessions SET status = ? WHERE id = ?", (status, session_id)
        )
        conn.commit()


def test_assign_then_unassign(
    client: TestClient, session: dict, tracks: list[int], refresh: AsyncMock
) -> None:
    [added] = _post(client, _cmd("a1", "bucket.assign", _payload(session, tracks[0])))
    assert added["status"] == "applied"
    assert added["result"] == {"membership": "present", "changed": True}
    assert _members(session["bucket"]) == [tracks[0]]
    assert _emoji_state(tracks[0]) == (True, 1)
    refresh.assert_awaited_once_with(session["id"])

    [gone] = _post(client, _cmd("u1", "bucket.unassign", _payload(session, tracks[0])))
    assert gone["status"] == "applied"
    assert gone["result"] == {"membership": "absent", "changed": True}
    assert _members(session["bucket"]) == []
    assert _emoji_state(tracks[0])[0] is False
    assert refresh.await_count == 2


def test_duplicate_command_id(
    client: TestClient, session: dict, tracks: list[int], refresh: AsyncMock
) -> None:
    command = _cmd("d1", "bucket.assign", _payload(session, tracks[0]))
    _post(client, command)
    [again] = _post(client, command)
    assert again["status"] == "duplicate"
    assert again["result"] == {"membership": "present", "changed": True}
    assert _emoji_state(tracks[0]) == (True, 1)
    refresh.assert_awaited_once()


def test_desired_state_is_idempotent_across_ids(
    client: TestClient, session: dict, tracks: list[int], refresh: AsyncMock
) -> None:
    payload = _payload(session, tracks[1])
    first, second = _post(
        client,
        _cmd("i1", "bucket.assign", payload),
        _cmd("i2", "bucket.assign", payload),
    )
    assert first["result"]["changed"] is True
    assert second["status"] == "applied"
    assert second["result"] == {"membership": "present", "changed": False}
    assert _members(session["bucket"]) == [tracks[1]]
    assert _emoji_state(tracks[1]) == (True, 1)
    refresh.assert_awaited_once()


def test_unassign_absent_is_applied_unchanged(
    client: TestClient, session: dict, tracks: list[int], refresh: AsyncMock
) -> None:
    [result] = _post(
        client, _cmd("x1", "bucket.unassign", _payload(session, tracks[2]))
    )
    assert result["status"] == "applied"
    assert result["result"] == {"membership": "absent", "changed": False}
    refresh.assert_not_awaited()


def test_wrong_session_is_conflict(
    client: TestClient, session: dict, tracks: list[int]
) -> None:
    other = bq.get_or_create_session(_make_playlist("Other", tracks[:1]))
    payload = _payload(session, tracks[0], sessionId=other["id"])
    [result] = _post(client, _cmd("w1", "bucket.assign", payload))
    assert result["status"] == "conflict"
    assert "belongs to session" in result["error"]
    assert _members(session["bucket"]) == []


@pytest.mark.parametrize("status", ["parked", "applied", "discarded"])
def test_inactive_session_is_conflict(
    client: TestClient, session: dict, tracks: list[int], status: str
) -> None:
    _set_session_status(session["id"], status)
    for kind in ("bucket.assign", "bucket.unassign"):
        [result] = _post(client, _cmd(f"s-{kind}", kind, _payload(session, tracks[0])))
        assert result["status"] == "conflict"
        assert f"session is {status}" in result["error"]


def test_track_not_in_playlist_is_conflict(
    client: TestClient, session: dict, tracks: list[int]
) -> None:
    [result] = _post(client, _cmd("t1", "bucket.assign", _payload(session, tracks[3])))
    assert result["status"] == "conflict"
    assert "not in the session's playlist" in result["error"]
    assert _emoji_state(tracks[3]) == (False, 0)


def test_missing_bucket_is_conflict(
    client: TestClient, session: dict, tracks: list[int]
) -> None:
    payload = _payload(session, tracks[0], bucketId="nope")
    [result] = _post(client, _cmd("m1", "bucket.assign", payload))
    assert result["status"] == "conflict"
    assert "does not exist" in result["error"]


def test_linked_bucket_is_conflict(
    client: TestClient, session: dict, tracks: list[int]
) -> None:
    assert bq.link_bucket_to_playlist(session["bucket"], _make_playlist("L", []))
    for kind in ("bucket.assign", "bucket.unassign"):
        [result] = _post(client, _cmd(f"l-{kind}", kind, _payload(session, tracks[0])))
        assert result["status"] == "conflict"
        assert "online-only" in result["error"]
    assert _members(session["bucket"]) == []


@pytest.mark.parametrize(
    "payload",
    [
        {"sessionId": "s", "bucketId": "b"},
        {"sessionId": "s", "bucketId": "b", "trackId": "1"},
        {"sessionId": "s", "bucketId": "b", "trackId": 0},
        {"sessionId": "s", "bucketId": "b", "trackId": 1, "extra": 1},
    ],
)
def test_malformed_payload_is_invalid(client: TestClient, payload: dict) -> None:
    [result] = _post(client, _cmd("v1", "bucket.assign", payload))
    assert result["status"] == "invalid"


def test_conflict_blocks_dependent_on_same_bucket(
    client: TestClient, session: dict, tracks: list[int], refresh: AsyncMock
) -> None:
    keys = (f"session:{session['id']}", f"bucket:{session['bucket']}")
    bad = _cmd("b1", "bucket.assign", _payload(session, tracks[3]), *keys)
    dependent = _cmd("b2", "bucket.assign", _payload(session, tracks[0]), *keys)
    results = _post(client, bad, dependent)
    assert [r["status"] for r in results] == ["conflict", "blocked"]
    assert _members(session["bucket"]) == []
    [resent] = _post(client, dependent)
    assert resent["status"] == "applied"


def test_assigning_current_track_keeps_it_playing(
    client: TestClient, session: dict, tracks: list[int]
) -> None:
    """Real queue refresh on the app loop: current track stays, cursor moves on."""
    queue = tuple({"id": tid, "title": f"t{i}"} for i, tid in enumerate(tracks[:3]))
    context = PlayContext(
        type="organizer", playlist_id=session["playlist_id"], session_id=session["id"]
    )
    player_state._state = player_state.PlaybackState(
        queue=queue, current_track=queue[0], queue_index=0, current_context=context
    )
    try:
        _post(client, _cmd("p1", "bucket.assign", _payload(session, tracks[0])))
        state = player_state.get_state()
        assert state.current_track == queue[0]
        assert [t["id"] for t in state.queue] == tracks[1:3]
        assert state.queue[state.queue_index]["id"] == tracks[1]
    finally:
        player_state.reset_state()


def test_refresh_without_event_loop_is_skipped(refresh: AsyncMock) -> None:
    organizer.refresh_live_queue("sid")
    refresh.assert_not_awaited()


@pytest.fixture
def online(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    from web.backend.routers import buckets as buckets_router

    monkeypatch.setattr(buckets_router, "update_organizer_queue", AsyncMock())
    app = FastAPI()
    app.include_router(buckets_router.router)
    with TestClient(app) as c:
        yield c


def test_online_assign_unassign_unchanged(
    online: TestClient, session: dict, tracks: list[int]
) -> None:
    bucket = session["bucket"]
    first = online.post(f"/api/buckets/{bucket}/tracks/{tracks[0]}")
    assert first.status_code == 200
    assert first.json() == {"bucket_id": bucket, "track_id": tracks[0], "position": 0}
    again = online.post(f"/api/buckets/{bucket}/tracks/{tracks[0]}")
    assert again.json()["position"] == 1  # online reports the next slot, as before
    assert _members(bucket) == [tracks[0]]
    assert _emoji_state(tracks[0])[0] is True
    assert online.delete(f"/api/buckets/{bucket}/tracks/{tracks[0]}").json() == {
        "unassigned": True
    }
    assert online.delete(f"/api/buckets/{bucket}/tracks/{tracks[0]}").status_code == 404
    assert online.post(f"/api/buckets/nope/tracks/{tracks[0]}").status_code == 404
