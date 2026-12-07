"""Replays get their own history row; comparisons merge only their own rows.

Runs against the per-test migrated SQLite DB from the root conftest.
"""

from typing import Any

import pytest

from music_minion.core.database import get_db_connection
from music_minion.domain.radio.history import end_play
from web.backend.routers import player
from web.backend.schemas import PlayContext


def _insert_track() -> int:
    with get_db_connection() as conn:
        tid = conn.execute(
            "INSERT INTO tracks (title, artist, source, duration)"
            " VALUES ('t', 'a', 'local', 180.0)"
        ).lastrowid
        conn.commit()
    assert tid is not None
    return tid


def _row(history_id: int) -> dict[str, Any]:
    with get_db_connection() as conn:
        return dict(
            conn.execute(
                "SELECT * FROM radio_history WHERE id = ?", (history_id,)
            ).fetchone()
        )


@pytest.fixture(autouse=True)
def _fresh_comparison() -> None:
    player._comparison.pair, player._comparison.rows = None, {}


def _comparison(a: int, b: int) -> PlayContext:
    return PlayContext(type="comparison", track_ids=[a, b])


def test_replay_after_ended_listen_gets_new_row() -> None:
    track = {"id": _insert_track(), "source": "local"}
    feed = PlayContext(type="feed", track_ids=[track["id"]])
    first = player._start_live_play(track, feed)
    end_play(first, 112_000, reason="completed")

    second = player._start_live_play(track, feed)

    assert second != first
    assert _row(first)["position_ms"] == 112_000


def test_comparison_preview_never_reuses_a_regular_listen() -> None:
    a, b = _insert_track(), _insert_track()
    track_a = {"id": a, "source": "local"}
    regular = player._start_live_play(track_a, PlayContext(type="feed", track_ids=[a]))
    end_play(regular, 112_000, reason="completed")

    preview = player._start_live_play(track_a, _comparison(a, b))
    end_play(preview, 2_400, reason="new_play")

    assert preview != regular
    assert _row(regular)["position_ms"] == 112_000
    assert _row(regular)["end_reason"] == "completed"


def test_comparison_switching_merges_into_its_own_rows() -> None:
    a, b = _insert_track(), _insert_track()
    ctx = _comparison(a, b)
    first_a = player._start_live_play({"id": a}, ctx)
    end_play(first_a, 5_000, reason="new_play")
    first_b = player._start_live_play({"id": b}, ctx)
    end_play(first_b, 5_000, reason="new_play")

    assert player._start_live_play({"id": a}, ctx) == first_a
    assert player._start_live_play({"id": b}, _comparison(b, a)) == first_b


def test_new_pair_starts_fresh_rows() -> None:
    a, b, c = _insert_track(), _insert_track(), _insert_track()
    first_a = player._start_live_play({"id": a}, _comparison(a, b))
    end_play(first_a, 5_000, reason="new_play")

    assert player._start_live_play({"id": a}, _comparison(a, c)) != first_a
