"""Offline comparisons: snapshot endpoint and comparison.record / comparison.undo.

Runs against the per-test migrated SQLite DB provided by the root conftest.
"""

from collections.abc import Mapping
from typing import Any

import pytest
from fastapi.testclient import TestClient

from music_minion.core.database import get_db_connection
from web.backend.main import app
from web.backend.routers import playlists as playlists_router
from web.backend.sync_manager import sync_manager

ONLINE, OFFLINE, OTHER = 501, 502, 503
WHEN = "2026-11-30T10:00:00Z"

client = TestClient(app)


def _seed_tracks(n: int) -> list[int]:
    with get_db_connection() as conn:
        ids = [
            conn.execute(
                "INSERT INTO tracks (title, artist, duration, local_path, source)"
                " VALUES (?, 'Artist', 200.5, ?, 'local')",
                (f"Track {i}", f"/home/kevin/Music/EDM/2026/t{i}.mp3"),
            ).lastrowid
            for i in range(n)
        ]
        conn.commit()
    return ids


def _seed_playlist(playlist_id: int, track_ids: list[int]) -> None:
    with get_db_connection() as conn:
        conn.execute(
            "INSERT INTO playlists (id, name, type) VALUES (?, ?, 'manual')",
            (playlist_id, f"P{playlist_id}"),
        )
        conn.executemany(
            "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)",
            [(playlist_id, tid, pos) for pos, tid in enumerate(track_ids)],
        )
        conn.commit()


@pytest.fixture
def tracks() -> list[int]:
    ids = _seed_tracks(4)
    _seed_playlist(ONLINE, ids)
    _seed_playlist(OFFLINE, ids)
    return ids


def _record_payload(a: int, b: int, winner: int, **over: Any) -> dict[str, Any]:
    base = {
        "playlistId": OFFLINE,
        "trackAId": a,
        "trackBId": b,
        "winnerId": winner,
        "comparedAtUtc": WHEN,
    }
    return {**base, **over}


def _cmd(cid: str, kind: str, payload: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": cid,
        "kind": kind,
        "payload": payload,
        "entityKeys": [f"playlist:{OFFLINE}"],
    }


def _rec(cid: str, a: int, b: int, winner: int) -> dict[str, Any]:
    return _cmd(cid, "comparison.record", _record_payload(a, b, winner))


def _post(*commands: dict[str, Any]) -> list[dict[str, Any]]:
    response = client.post("/api/offline/commands", json={"commands": list(commands)})
    assert response.status_code == 200, response.text
    return response.json()["results"]


def _online_record(a: int, b: int, winner: int) -> dict[str, Any]:
    response = client.post(
        "/api/comparisons/record",
        json={
            "playlist_id": ONLINE,
            "track_a_id": a,
            "track_b_id": b,
            "winner_id": winner,
        },
    )
    assert response.status_code == 200, response.text
    return response.json()


def _ratings(playlist_id: int) -> dict[int, tuple]:
    with get_db_connection() as conn:
        rows = conn.execute(
            "SELECT track_id, rating, comparison_count, wins, losses"
            " FROM playlist_elo_ratings WHERE playlist_id = ?",
            (playlist_id,),
        ).fetchall()
    return {r["track_id"]: tuple(r)[1:] for r in rows}


def _history(playlist_id: int) -> list[dict[str, Any]]:
    with get_db_connection() as conn:
        rows = conn.execute(
            "SELECT id, track_a_id, track_b_id, winner_id, timestamp"
            " FROM playlist_comparison_history WHERE playlist_id = ? ORDER BY id",
            (playlist_id,),
        ).fetchall()
    return [dict(r) for r in rows]


SEQUENCE = [(0, 1, 0), (1, 2, 2), (0, 2, 0), (3, 0, 3), (1, 3, 1)]


# --- snapshot ---------------------------------------------------------------


def _seed_history(pairs: list[tuple[int, int]], playlist_id: int) -> None:
    with get_db_connection() as conn:
        conn.executemany(
            "INSERT INTO playlist_comparison_history"
            " (playlist_id, track_a_id, track_b_id, winner_id, session_id)"
            " VALUES (?, ?, ?, ?, '')",
            [(playlist_id, str(a), str(b), str(a)) for a, b in pairs],
        )
        conn.commit()


def test_snapshot_has_tracks_ratings_and_global_pairs() -> None:
    members = _seed_tracks(3)
    outsider, stranger = _seed_tracks(2)
    _seed_playlist(OFFLINE, members)
    _seed_playlist(OTHER, [outsider, stranger])
    # Compared in another playlist, stored high-id first, and a duplicate.
    _seed_history([(members[2], members[0]), (members[0], members[2])], OTHER)
    _seed_history([(outsider, members[1])], OTHER)
    _seed_history([(outsider, stranger)], OTHER)  # touches no member
    with get_db_connection() as conn:
        conn.execute(
            "INSERT INTO playlist_elo_ratings (track_id, playlist_id, rating, comparison_count, wins, losses)"
            " VALUES (?, ?, 1532.5, 3, 2, 1)",
            (members[1], OFFLINE),
        )
        conn.commit()

    response = client.get(f"/api/comparisons/offline-snapshot?playlist_id={OFFLINE}")
    assert response.status_code == 200, response.text
    body = response.json()

    assert body["playlistId"] == OFFLINE
    assert body["generatedAt"].endswith("Z") and len(body["revision"]) == 16
    assert [t["id"] for t in body["tracks"]] == members
    rated = body["tracks"][1]
    assert (
        rated["rating"],
        rated["comparisonCount"],
        rated["wins"],
        rated["losses"],
    ) == (1532.5, 3, 2, 1)
    assert rated["hasRating"] is True
    default = body["tracks"][0]
    assert (default["rating"], default["comparisonCount"], default["wins"]) == (
        1500.0,
        0,
        0,
    )
    assert default["hasRating"] is False
    assert default["localPath"].endswith("t0.mp3") and default["duration"] == 200.5
    assert body["comparedPairs"] == sorted(
        [[members[0], members[2]], sorted([outsider, members[1]])]
    )


def test_snapshot_revision_changes_with_content(tracks: list[int]) -> None:
    def revision() -> str:
        return client.get(
            f"/api/comparisons/offline-snapshot?playlist_id={OFFLINE}"
        ).json()["revision"]

    before = revision()
    assert revision() == before
    _post(_rec("r1", tracks[0], tracks[1], tracks[0]))
    assert revision() != before


def test_snapshot_unknown_playlist_is_404() -> None:
    assert (
        client.get("/api/comparisons/offline-snapshot?playlist_id=9999").status_code
        == 404
    )


# --- comparison.record --------------------------------------------------------


def test_batch_rates_exactly_like_sequential_online_calls(tracks: list[int]) -> None:
    for a, b, w in SEQUENCE:
        _online_record(tracks[a], tracks[b], tracks[w])
    commands = [
        _cmd(
            f"c{i}",
            "comparison.record",
            _record_payload(tracks[a], tracks[b], tracks[w]),
        )
        for i, (a, b, w) in enumerate(SEQUENCE)
    ]
    results = _post(*commands)

    assert [r["status"] for r in results] == ["applied"] * len(SEQUENCE)
    assert _ratings(OFFLINE) == _ratings(ONLINE)
    online_rows = [
        {k: v for k, v in r.items() if k not in ("id", "timestamp")}
        for r in _history(ONLINE)
    ]
    offline_rows = [
        {k: v for k, v in r.items() if k not in ("id", "timestamp")}
        for r in _history(OFFLINE)
    ]
    assert offline_rows == online_rows


def test_record_result_and_stored_timestamp(tracks: list[int]) -> None:
    online = _online_record(tracks[0], tracks[1], tracks[1])
    [result] = _post(_rec("c1", tracks[0], tracks[1], tracks[1]))

    assert result["status"] == "applied"
    body = result["result"]
    assert body["ratingDelta"] == pytest.approx(online["rating_delta"])
    [row] = _history(OFFLINE)
    assert body["comparisonId"] == row["id"]
    assert row["timestamp"] == "2026-11-30 10:00:00"
    stored = _ratings(OFFLINE)
    assert body["ratings"] == {str(t): stored[t][0] for t in tracks[:2]}


def test_record_uses_server_ratings_not_snapshot(tracks: list[int]) -> None:
    """Another device compared since the phone's snapshot: still applied, rated from now."""
    _post(_rec("c1", tracks[0], tracks[1], tracks[0]))
    [again] = _post(_rec("c2", tracks[0], tracks[1], tracks[1]))
    assert again["status"] == "applied"
    assert _ratings(OFFLINE)[tracks[0]][1:] == (2, 1, 1)


def test_duplicate_id_applies_once(tracks: list[int]) -> None:
    cmd = _rec("c1", tracks[0], tracks[1], tracks[0])
    first = _post(cmd)[0]
    second = _post(cmd)[0]

    assert (first["status"], second["status"]) == ("applied", "duplicate")
    assert second["result"] == first["result"]
    assert len(_history(OFFLINE)) == 1


def test_track_outside_playlist_conflicts_and_blocks_dependents(
    tracks: list[int],
) -> None:
    [stranger] = _seed_tracks(1)
    results = _post(
        _rec("c1", tracks[0], stranger, stranger),
        _rec("c2", tracks[0], tracks[1], tracks[0]),
    )

    assert [r["status"] for r in results] == ["conflict", "blocked"]
    assert str(stranger) in results[0]["error"]
    assert _history(OFFLINE) == [] and _ratings(OFFLINE) == {}


@pytest.mark.parametrize(
    "overrides",
    [
        {"winnerId": 999_999},
        {"trackBId": "same"},
        {"comparedAtUtc": "2026-11-30T10:00:00+02:00"},
        {"comparedAtUtc": "2026-11-30T10:00:00"},
        {"extra": 1},
    ],
)
def test_invalid_payloads(tracks: list[int], overrides: dict[str, Any]) -> None:
    if overrides.get("trackBId") == "same":
        overrides = {"trackBId": tracks[0]}
    payload = _record_payload(tracks[0], tracks[1], tracks[0], **overrides)
    [result] = _post(_cmd("c1", "comparison.record", payload))
    assert result["status"] == "invalid", result
    assert _history(OFFLINE) == []


def test_record_clears_tracks_cache_and_broadcasts(
    tracks: list[int], monkeypatch: pytest.MonkeyPatch
) -> None:
    sent: list[tuple[int, dict]] = []

    async def fake_broadcast(playlist_id: int, progress: dict) -> None:
        sent.append((playlist_id, progress))

    monkeypatch.setattr(sync_manager, "broadcast_comparison_update", fake_broadcast)
    playlists_router._playlist_tracks_cache["stale"] = (0.0, [])
    _post(_rec("c1", tracks[0], tracks[1], tracks[0]))

    assert playlists_router._playlist_tracks_cache == {}
    assert [pid for pid, _ in sent] == [OFFLINE]
    assert sent[0][1]["compared"] == 1


# --- comparison.undo ----------------------------------------------------------


def _undo(cid: str, target: str, playlist_id: int = OFFLINE) -> dict[str, Any]:
    payload = {"playlistId": playlist_id, "commandId": target}
    return _post(_cmd(cid, "comparison.undo", payload))[0]


def test_undo_by_command_id_restores_ratings(tracks: list[int]) -> None:
    _post(_rec("c1", tracks[0], tracks[1], tracks[0]))
    before = _ratings(OFFLINE)
    recorded = _post(_rec("c2", tracks[0], tracks[1], tracks[1]))[0]

    undone = _undo("u1", "c2")

    assert undone["status"] == "applied"
    assert undone["result"]["comparisonId"] == recorded["result"]["comparisonId"]
    assert _ratings(OFFLINE) == before
    assert len(_history(OFFLINE)) == 1
    assert _undo("u1", "c2")["status"] == "duplicate"


def test_undo_unknown_or_failed_command_conflicts(tracks: list[int]) -> None:
    [stranger] = _seed_tracks(1)
    _post(_rec("bad", tracks[0], stranger, stranger))

    assert _undo("u1", "never-sent")["status"] == "conflict"
    failed = _undo("u2", "bad")
    assert failed["status"] == "conflict" and "'conflict'" in failed["error"]


def test_undo_twice_or_after_later_comparison_conflicts(tracks: list[int]) -> None:
    _post(
        _rec("c1", tracks[0], tracks[1], tracks[0]),
        _rec("c2", tracks[1], tracks[2], tracks[2]),
    )
    assert _undo("u1", "c1")["status"] == "conflict"  # c2 used track 1's new rating
    assert _undo("u2", "c2")["status"] == "applied"
    assert _undo("u3", "c2")["status"] == "conflict"  # already undone
    assert (
        _undo("u4", "c1", playlist_id=ONLINE)["status"] == "conflict"
    )  # wrong playlist
