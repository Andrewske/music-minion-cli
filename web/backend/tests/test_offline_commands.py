"""Offline outbox command endpoint: receipts, ordering, play.record import.

Runs against the per-test migrated SQLite DB provided by the root conftest.
"""

import threading
from collections.abc import Mapping
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from music_minion.core.database import SCHEMA_VERSION, get_db_connection
from web.backend.offline import engine
from web.backend.offline.command_types import HandlerResult
from web.backend.offline.registry import HANDLERS
from web.backend.routers import offline as offline_router

STARTED = "2026-11-30T10:00:00Z"
ENDED = "2026-11-30T10:03:00.500Z"


@pytest.fixture
def client() -> TestClient:
    app = FastAPI()
    app.include_router(offline_router.router, prefix="/api")
    return TestClient(app)


@pytest.fixture
def track_id() -> int:
    with get_db_connection() as conn:
        tid = conn.execute(
            "INSERT INTO tracks (title, artist, source) VALUES ('t', 'a', 'local')"
        ).lastrowid
        conn.commit()
    assert tid is not None
    return tid


def _play(track_id: int, **overrides: Any) -> dict[str, Any]:
    payload = {
        "trackId": track_id,
        "startedAtUtc": STARTED,
        "endedAtUtc": ENDED,
        "listenedMs": 170_000,
        "endReason": "completed",
        "sourceType": "local_file",
        "playlistId": None,
    }
    return {**payload, **overrides}


def _cmd(cid: str, payload: Mapping[str, Any], kind: str = "play.record") -> dict:
    return {"id": cid, "kind": kind, "payload": payload}


def _post(client: TestClient, *commands: dict) -> list[dict]:
    response = client.post("/api/offline/commands", json={"commands": list(commands)})
    assert response.status_code == 200, response.text
    return response.json()["results"]


def _history_rows() -> list[dict]:
    with get_db_connection() as conn:
        rows = conn.execute(
            "SELECT track_id, source_type, started_at, ended_at, position_ms, end_reason"
            " FROM radio_history ORDER BY id"
        ).fetchall()
    return [dict(r) for r in rows]


def _receipt(cid: str) -> dict | None:
    with get_db_connection() as conn:
        row = conn.execute(
            "SELECT * FROM offline_command_receipts WHERE command_id = ?", (cid,)
        ).fetchone()
    return dict(row) if row else None


def test_migration_creates_receipts_table() -> None:
    with get_db_connection() as conn:
        version = conn.execute("SELECT MAX(version) FROM schema_version").fetchone()[0]
        cols = {
            r["name"]
            for r in conn.execute("PRAGMA table_info(offline_command_receipts)")
        }
        indexes = {
            r["name"]
            for r in conn.execute("PRAGMA index_list(offline_command_receipts)")
        }
    assert version == SCHEMA_VERSION == 79
    assert cols == {
        "command_id",
        "kind",
        "payload_hash",
        "status",
        "result_json",
        "created_at",
        "applied_at",
    }
    assert "idx_offline_command_receipts_created" in indexes


def test_play_record_writes_exact_timestamps(client: TestClient, track_id: int) -> None:
    [result] = _post(client, _cmd("c1", _play(track_id)))
    assert result["status"] == "applied"
    assert isinstance(result["result"]["historyId"], int)
    assert _history_rows() == [
        {
            "track_id": track_id,
            "source_type": "local",
            "started_at": "2026-11-30 10:00:00",
            "ended_at": "2026-11-30 10:03:00",
            "position_ms": 170_000,
            "end_reason": "completed",
        }
    ]
    assert _receipt("c1")["status"] == "applied"


def test_offset_timestamps_rejected_but_plus_zero_accepted(
    client: TestClient, track_id: int
) -> None:
    results = _post(
        client,
        _cmd("tz-ok", _play(track_id, startedAtUtc="2026-11-30T10:00:00+00:00")),
        _cmd("tz-bad", _play(track_id, startedAtUtc="2026-11-30T03:00:00-07:00")),
    )
    assert [r["status"] for r in results] == ["applied", "invalid"]


def test_duplicate_id_writes_one_row(client: TestClient, track_id: int) -> None:
    first = _post(client, _cmd("dup", _play(track_id)))[0]
    second = _post(client, _cmd("dup", _play(track_id)))[0]
    assert second["status"] == "duplicate"
    assert second["result"] == first["result"]
    assert len(_history_rows()) == 1


def test_same_id_different_payload_is_mismatch(
    client: TestClient, track_id: int
) -> None:
    _post(client, _cmd("m", _play(track_id)))
    [result] = _post(client, _cmd("m", _play(track_id, listenedMs=1000)))
    assert result["status"] == "mismatch"
    assert len(_history_rows()) == 1
    assert _receipt("m")["status"] == "applied"


@pytest.mark.parametrize(
    "overrides",
    [
        {"endedAtUtc": "2026-11-30T09:59:59Z"},  # ends before it starts
        {"listenedMs": -1},
        {"listenedMs": 180_500 + 2001},  # over span + slack
        {"startedAtUtc": "2026-11-30T10:00:00"},  # naive, not UTC
        {"startedAtUtc": "yesterday"},
        {"trackId": "1"},  # strict types
        {"trackId": True},
        {"endReason": ""},
        {"extra": 1},
    ],
)
def test_invalid_payloads(client: TestClient, track_id: int, overrides: dict) -> None:
    [result] = _post(client, _cmd("bad", _play(track_id, **overrides)))
    assert result["status"] == "invalid"
    assert result["error"]
    assert _history_rows() == []
    assert _receipt("bad")["status"] == "invalid"


def test_listened_within_slack_is_accepted(client: TestClient, track_id: int) -> None:
    [result] = _post(client, _cmd("slack", _play(track_id, listenedMs=180_500 + 2000)))
    assert result["status"] == "applied"


def test_missing_track_is_conflict(client: TestClient) -> None:
    [result] = _post(client, _cmd("ghost", _play(999_999)))
    assert result["status"] == "conflict"
    assert _history_rows() == []


def test_unknown_kind_is_unsupported_and_leaves_no_receipt(client: TestClient) -> None:
    [result] = _post(client, _cmd("u", {}, kind="bucket.teleport"))
    assert result["status"] == "unsupported"
    assert "unknown command kind" in result["error"]
    with get_db_connection() as conn:
        row = conn.execute(
            "SELECT 1 FROM offline_command_receipts WHERE command_id = 'u'"
        ).fetchone()
    assert row is None


def test_replayed_invalid_returns_stored_outcome(
    client: TestClient, track_id: int
) -> None:
    command = _cmd("inv", _play(track_id, listenedMs=-5))
    first = _post(client, command)[0]
    second = _post(client, command)[0]
    assert first["status"] == second["status"] == "invalid"
    assert second["error"] == first["error"]


def test_batch_applies_in_order(client: TestClient, track_id: int) -> None:
    starts = ["2026-11-30T12:00:00Z", "2026-11-30T08:00:00Z", "2026-11-30T10:00:00Z"]
    commands = [
        _cmd(f"o{i}", _play(track_id, startedAtUtc=s, endedAtUtc=s, listenedMs=0))
        for i, s in enumerate(starts)
    ]
    results = _post(client, *commands)
    assert [r["id"] for r in results] == ["o0", "o1", "o2"]
    history_ids = [r["result"]["historyId"] for r in results]
    assert history_ids == sorted(history_ids)
    assert [r["started_at"][11:13] for r in _history_rows()] == ["12", "08", "10"]


def test_bad_command_does_not_roll_back_earlier(
    client: TestClient, track_id: int
) -> None:
    results = _post(
        client,
        _cmd("a", _play(track_id)),
        _cmd("b", _play(track_id, listenedMs=-1)),
        _cmd("c", _play(track_id)),
    )
    assert [r["status"] for r in results] == ["applied", "invalid", "applied"]
    assert len(_history_rows()) == 2


def test_typed_failure_rolls_back_partial_handler_writes(track_id: int) -> None:
    def half_then_conflict(conn, payload) -> HandlerResult:
        conn.execute(
            "INSERT INTO radio_history (track_id, source_type) VALUES (?, 'local')",
            (track_id,),
        )
        raise engine.CommandConflict("changed my mind")

    handlers = {"test.half": half_then_conflict}
    [outcome] = engine.apply_batch([engine.Command("h", "test.half", {})], handlers)
    assert outcome.status == "conflict"
    assert _history_rows() == []
    assert _receipt("h")["status"] == "conflict"


def test_unexpected_error_leaves_no_receipt_and_keeps_earlier(track_id: int) -> None:
    def boom(conn, payload) -> HandlerResult:
        raise RuntimeError("bug")

    handlers = {**HANDLERS, "test.boom": boom}
    commands = [
        engine.Command("ok", "play.record", _play(track_id)),
        engine.Command("x", "test.boom", {}),
    ]
    with pytest.raises(RuntimeError):
        engine.apply_batch(commands, handlers)
    assert _receipt("ok")["status"] == "applied"
    assert _receipt("x") is None


def test_side_effects_run_after_commit_and_failures_are_swallowed(
    track_id: int,
) -> None:
    seen: list[int] = []

    def count_rows() -> None:
        with get_db_connection() as conn:  # separate connection: sees committed data
            seen.append(
                conn.execute("SELECT COUNT(*) FROM radio_history").fetchone()[0]
            )

    def fail() -> None:
        raise OSError("SC down")

    def handler(conn, payload) -> HandlerResult:
        applied = HANDLERS["play.record"](conn, payload)
        return HandlerResult(applied.result, side_effects=(fail, count_rows))

    [outcome] = engine.apply_batch(
        [engine.Command("se", "play.record", _play(track_id))], {"play.record": handler}
    )
    assert outcome.status == "applied"
    assert seen == [1]


def test_concurrent_duplicates_serialize(track_id: int) -> None:
    barrier = threading.Barrier(2)
    outcomes: list[str] = []

    def submit() -> None:
        barrier.wait()
        [outcome] = engine.apply_batch(
            [engine.Command("race", "play.record", _play(track_id))], HANDLERS
        )
        outcomes.append(outcome.status)

    threads = [threading.Thread(target=submit) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=30)
    assert sorted(outcomes) == ["applied", "duplicate"]
    assert len(_history_rows()) == 1


def test_payload_hash_ignores_key_order() -> None:
    assert engine.payload_hash("k", {"a": 1, "b": 2}) == engine.payload_hash(
        "k", {"b": 2, "a": 1}
    )
    assert engine.payload_hash("k", {"a": 1}) != engine.payload_hash("j", {"a": 1})


def test_prune_receipts_drops_only_old(client: TestClient, track_id: int) -> None:
    _post(client, _cmd("old", _play(track_id)), _cmd("new", _play(track_id)))
    with get_db_connection() as conn:
        conn.execute(
            "UPDATE offline_command_receipts SET created_at = datetime('now', '-91 days')"
            " WHERE command_id = 'old'"
        )
        conn.commit()
        pruned = engine.prune_receipts(conn)
        conn.commit()
    assert pruned == 1
    assert _receipt("old") is None
    assert _receipt("new") is not None


def test_imported_play_counts_as_listened_for_stories(
    client: TestClient, track_id: int
) -> None:
    """stories.py treats a track as played when a history row has >= 5s listened."""
    _post(client, _cmd("s", _play(track_id, listenedMs=6000)))
    with get_db_connection() as conn:
        played = conn.execute(
            "SELECT EXISTS (SELECT 1 FROM radio_history rh"
            " WHERE rh.track_id = ? AND rh.position_ms >= 5000)",
            (track_id,),
        ).fetchone()[0]
    assert played == 1


def _keyed(command: dict, *keys: str) -> dict:
    return {**command, "entityKeys": list(keys)}


def test_failed_command_blocks_later_commands_on_same_entity(
    client: TestClient, track_id: int
) -> None:
    bad = _keyed(_cmd("k1", _play(track_id, listenedMs=-5)), "playlist:1")
    dependent = _keyed(_cmd("k2", _play(track_id)), "playlist:1")
    unrelated = _keyed(
        _cmd(
            "k3",
            _play(
                track_id,
                startedAtUtc="2026-11-30T05:00:00Z",
                endedAtUtc="2026-11-30T05:03:00Z",
            ),
        ),
        "playlist:2",
    )
    results = _post(client, bad, dependent, unrelated)
    assert [r["status"] for r in results] == ["invalid", "blocked", "applied"]
    with get_db_connection() as conn:
        row = conn.execute(
            "SELECT 1 FROM offline_command_receipts WHERE command_id = 'k2'"
        ).fetchone()
    assert row is None


def test_blocked_command_applies_when_resent_alone(
    client: TestClient, track_id: int
) -> None:
    bad = _keyed(_cmd("b1", _play(track_id, listenedMs=-5)), "playlist:1")
    dependent = _keyed(_cmd("b2", _play(track_id)), "playlist:1")
    _post(client, bad, dependent)
    [result] = _post(client, dependent)
    assert result["status"] == "applied"


# --- expectedServerId -------------------------------------------------------


def test_server_mismatch_rejects_whole_batch_before_any_write(
    client: TestClient, track_id: int
) -> None:
    from web.backend.server_identity import get_server_id

    own_id = get_server_id()
    body = {
        "expectedServerId": "some-other-server",
        "commands": [_cmd("mm-1", _play(track_id)), _cmd("mm-2", _play(track_id))],
    }
    response = client.post("/api/offline/commands", json=body)
    assert response.status_code == 409, response.text
    assert response.json()["error"] == "server_mismatch"
    assert response.json()["serverId"] == own_id
    assert response.json()["detail"] == f"server_mismatch: {own_id}"
    assert _history_rows() == []
    assert _receipt("mm-1") is None and _receipt("mm-2") is None


def test_matching_expected_server_id_applies(client: TestClient, track_id: int) -> None:
    from web.backend.server_identity import get_server_id

    body = {
        "expectedServerId": get_server_id(),
        "commands": [_cmd("ok-1", _play(track_id))],
    }
    response = client.post("/api/offline/commands", json=body)
    assert response.status_code == 200, response.text
    assert [r["status"] for r in response.json()["results"]] == ["applied"]
    assert len(_history_rows()) == 1
