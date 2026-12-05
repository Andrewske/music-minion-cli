"""An open live play has no end reason.

radio_history.end_reason was added (v38) with DEFAULT 'skip', so every row
start_play() inserted read as a skip with no ended_at and position_ms 0 until
end_play() closed it. The device run saw two of these: the server's current
track at first connect and the track the server started on a handback.
"""

import sqlite3

from music_minion.core.database import (
    _migrate_v82_open_history_end_reason,
    get_db_connection,
)
from music_minion.domain.radio.history import end_play, start_play


def _insert_track() -> int:
    with get_db_connection() as conn:
        tid = conn.execute(
            "INSERT INTO tracks (title, artist, source, duration)"
            " VALUES ('t', 'a', 'local', 180)"
        ).lastrowid
        conn.commit()
    assert tid is not None
    return tid


def _row(history_id: int) -> sqlite3.Row:
    with get_db_connection() as conn:
        return conn.execute(
            "SELECT ended_at, end_reason, position_ms FROM radio_history WHERE id = ?",
            (history_id,),
        ).fetchone()


def test_started_play_has_no_end_reason() -> None:
    history_id = start_play(_insert_track())
    row = _row(history_id)
    assert row["ended_at"] is None
    assert row["end_reason"] is None


def test_closed_play_gets_its_reason_and_end() -> None:
    history_id = start_play(_insert_track())
    end_play(history_id, 1200, reason="skip")
    row = _row(history_id)
    assert row["end_reason"] == "skip"
    assert row["ended_at"] is not None


def test_migration_clears_reason_on_open_live_rows_only() -> None:
    track_id = _insert_track()
    with get_db_connection() as conn:
        open_id = conn.execute(
            "INSERT INTO radio_history (track_id, source_type, started_at)"
            " VALUES (?, 'local', datetime('now'))",
            (track_id,),
        ).lastrowid
        closed_id = conn.execute(
            "INSERT INTO radio_history (track_id, source_type, started_at, ended_at,"
            " end_reason) VALUES (?, 'local', datetime('now'), datetime('now'), 'skip')",
            (track_id,),
        ).lastrowid
        conn.commit()
        assert (
            conn.execute(
                "SELECT end_reason FROM radio_history WHERE id = ?", (open_id,)
            ).fetchone()[0]
            == "skip"
        )
        _migrate_v82_open_history_end_reason(conn)
        conn.commit()
    assert _row(open_id)["end_reason"] is None
    assert _row(closed_id)["end_reason"] == "skip"
