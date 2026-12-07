"""
Radio playback history queries and analytics.

Provides functions for querying radio_history table with filtering,
pagination, and aggregation for stats and analytics.
"""

import sqlite3
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Optional

from loguru import logger

from music_minion.core.database import get_db_connection
from music_minion.domain.library.models import Track

# Default dedup window: consecutive plays of the same track within this many
# minutes count as a single play. Chosen in the 10-30 min acceptance range to
# absorb back-and-forth comparison and forgotten loops without merging genuine
# re-listens later in a session.
DEFAULT_DEDUP_WINDOW_MINUTES = 15


def should_skip_duplicate_play(
    last_started_at: Optional[datetime],
    now: datetime,
    window_minutes: int = DEFAULT_DEDUP_WINDOW_MINUTES,
) -> bool:
    """Decide whether a new play of a track is a duplicate within the dedup window.

    Pure function (no I/O) so it can be unit-tested with mocked timestamps.

    Args:
        last_started_at: started_at of the most recent play of the same track,
            or None if the track has never been played.
        now: timestamp of the incoming play.
        window_minutes: dedup window length. Non-positive disables dedup.

    Returns:
        True if the incoming play falls within `window_minutes` of the last play
        (and should therefore be skipped), False otherwise.

    Examples:
        >>> from datetime import datetime
        >>> last = datetime(2026, 1, 1, 12, 0, 0)
        >>> should_skip_duplicate_play(last, datetime(2026, 1, 1, 12, 5, 0), 15)
        True
        >>> should_skip_duplicate_play(last, datetime(2026, 1, 1, 12, 20, 0), 15)
        False
        >>> should_skip_duplicate_play(None, datetime(2026, 1, 1, 12, 0, 0), 15)
        False
    """
    if last_started_at is None or window_minutes <= 0:
        return False
    elapsed = now - last_started_at
    return timedelta(0) <= elapsed < timedelta(minutes=window_minutes)


def _get_last_play(conn, track_id: int) -> tuple[int, datetime, bool] | None:
    """(history_id, started_at, is_open) of the track's most recent LIVE play, or None.

    Imported plays (recorded on the phone) are skipped: reusing one as a live
    history id would let end_play() overwrite its real end time and duration.
    """
    cursor = conn.execute(
        """
        SELECT id, started_at, ended_at IS NULL AS is_open
        FROM radio_history
        WHERE track_id = ? AND imported = 0
        ORDER BY started_at DESC, id DESC
        LIMIT 1
        """,
        (track_id,),
    )
    row = cursor.fetchone()
    if row is None:
        return None
    return row["id"], _parse_timestamp(row["started_at"]), bool(row["is_open"])


def should_reuse_play(
    last_play: tuple[int, datetime, bool] | None,
    now: datetime,
    window_minutes: int,
    reuse_id: int | None = None,
) -> bool:
    """Whether start_play reuses the track's last live row instead of inserting.

    Only inside the dedup window, and only while that row is still open or it
    is `reuse_id` (the row this comparison already wrote for the track: A/B
    switching closes the row on every switch). A replay after an earlier
    listen ended is a new listen: reusing its row let end_play() overwrite the
    first listen's end time and duration.
    """
    if last_play is None:
        return False
    last_id, started_at, is_open = last_play
    if not (is_open or last_id == reuse_id):
        return False
    return should_skip_duplicate_play(started_at, now, window_minutes)


def start_play(
    track_id: int,
    source_type: str = "local",
    window_minutes: int = DEFAULT_DEDUP_WINDOW_MINUTES,
    now: Optional[datetime] = None,
    reuse_id: int | None = None,
) -> int:
    """Insert a new history entry when a track starts playing. Returns history_id.

    Deduplicates at write time: if the same track's last live row is still
    open and started within `window_minutes`, no new row is inserted and that
    history_id is returned. A replay after that row ended gets a new row,
    unless it is `reuse_id` (comparison A/B switching). Existing rows are
    never modified here.

    Args:
        track_id: Track being played.
        source_type: Playback source ('local', 'soundcloud', etc.).
        window_minutes: Dedup window. Non-positive disables dedup.
        now: Override for the current time (testing). Defaults to naive UTC now,
            matching the naive UTC text SQLite stores in started_at.
        reuse_id: A row to reuse even though it ended: the one this comparison
            session wrote for the track.
    """
    now = now or _utc_now()
    with get_db_connection() as conn:
        last_play = _get_last_play(conn, track_id)
        if last_play is not None and should_reuse_play(
            last_play, now, window_minutes, reuse_id
        ):
            logger.debug(
                f"Skipping duplicate play of track {track_id} "
                f"within {window_minutes}min window (reusing history {last_play[0]})"
            )
            return last_play[0]

        # end_reason NULL: the column defaults to 'skip' (v38), which made an
        # open play read as a skipped one until end_play() closed it.
        cursor = conn.execute(
            """
            INSERT INTO radio_history (track_id, source_type, started_at, end_reason)
            VALUES (?, ?, datetime('now'), NULL)
            """,
            (track_id, source_type),
        )
        conn.commit()
        return cursor.lastrowid


def end_play(
    history_id: int,
    duration_ms: int,
    reason: str = "skip",
    ended_at: datetime | None = None,
) -> None:
    """Close a live history entry with end time, listening duration and reason.

    Args:
        history_id: ID of the history entry to close
        duration_ms: Total time spent listening in milliseconds (accounts for seeking)
        reason: Why playback ended - 'skip', 'completed', 'new_play', ...
        ended_at: When it ended (another device took over earlier). Defaults to
            now. Never earlier than the row's started_at.

    Imported rows are never touched, even if a stale id points at one.
    """
    end_text = to_history_timestamp(ended_at or _utc_now())
    with get_db_connection() as conn:
        conn.execute(
            """
            UPDATE radio_history
            SET ended_at = MAX(?, started_at), position_ms = ?, end_reason = ?
            WHERE id = ? AND imported = 0
            """,
            (end_text, duration_ms, reason, history_id),
        )
        conn.commit()


def to_history_timestamp(dt: datetime) -> str:
    """Render a datetime as radio_history's naive-UTC text ('YYYY-MM-DD HH:MM:SS').

    Same shape SQLite's datetime('now') writes for live plays, so imported and
    live rows sort and filter together. Naive input is taken as UTC.
    """
    utc = dt if dt.tzinfo is None else dt.astimezone(UTC).replace(tzinfo=None)
    return utc.strftime("%Y-%m-%d %H:%M:%S")


def import_play(
    conn: sqlite3.Connection,
    track_id: int,
    started_at: datetime,
    ended_at: datetime,
    listened_ms: int,
    reason: str,
    source_type: str,
    client_play_id: str | None = None,
) -> int:
    """Insert one completed play with explicit times. Returns the history id.

    For plays recorded elsewhere (the phone offline). Unlike start_play/end_play
    it skips the 15-minute dedup and does not commit: it runs inside the
    caller's transaction. The row is flagged `imported`, so live
    start_play()/end_play() never reuse or rewrite it. With `client_play_id`
    (the phone's play id, unique) a play already imported returns its
    existing row instead of a second one.
    """
    if client_play_id is not None:
        existing = conn.execute(
            "SELECT id FROM radio_history WHERE client_play_id = ?", (client_play_id,)
        ).fetchone()
        if existing is not None:
            return int(existing[0])
    cursor = conn.execute(
        """
        INSERT INTO radio_history
            (track_id, source_type, started_at, ended_at, position_ms, end_reason,
             imported, client_play_id)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?)
        """,
        (
            track_id,
            source_type,
            to_history_timestamp(started_at),
            to_history_timestamp(ended_at),
            listened_ms,
            reason,
            client_play_id,
        ),
    )
    assert cursor.lastrowid is not None
    return cursor.lastrowid


# NOTE: position_ms column stores DURATION (actual listening time), not position.
# Name kept for backwards compatibility with existing data.


@dataclass(frozen=True)
class HistoryEntry:
    """A single playback history entry."""

    id: int
    track: Track
    source_type: str  # 'local' | 'youtube' | 'spotify' | 'soundcloud'
    started_at: datetime
    ended_at: Optional[datetime]
    duration_ms: int  # Renamed from position_ms for clarity
    end_reason: Optional[str] = None  # 'skip', 'completed', 'new_play'


@dataclass(frozen=True)
class TrackPlayStats:
    """Statistics for a specific track's playback."""

    track: Track
    play_count: int
    total_duration_seconds: int  # Total time spent listening


@dataclass(frozen=True)
class Stats:
    """Aggregated statistics for radio playback history."""

    total_plays: int
    total_minutes: int  # Actual listening time
    unique_tracks: int
    days_queried: int


# Legacy alias for backwards compatibility
StationStats = Stats


def get_history_entries(
    limit: int = 50,
    offset: int = 0,
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
) -> list[HistoryEntry]:
    """Get playback history entries with filtering and pagination.

    Args:
        limit: Maximum number of entries to return
        offset: Number of entries to skip (for pagination)
        start_date: Filter entries on or after this date (YYYY-MM-DD)
        end_date: Filter entries before this date (YYYY-MM-DD)

    Returns:
        List of HistoryEntry objects, ordered by started_at DESC
    """
    with get_db_connection() as conn:
        query = """
            SELECT
                rh.id,
                rh.track_id,
                t.local_path,
                t.title,
                t.artist,
                t.album,
                t.duration,
                rh.source_type,
                rh.started_at,
                rh.ended_at,
                rh.position_ms,
                rh.end_reason
            FROM radio_history rh
            LEFT JOIN tracks t ON rh.track_id = t.id
            WHERE 1=1
        """
        params = []

        if start_date:
            query += " AND DATE(rh.started_at) >= ?"
            params.append(start_date)

        if end_date:
            query += " AND DATE(rh.started_at) <= ?"
            params.append(end_date)

        query += " ORDER BY rh.started_at DESC LIMIT ? OFFSET ?"
        params.extend([limit, offset])

        cursor = conn.execute(query, params)
        rows = cursor.fetchall()

        entries = []
        for row in rows:
            # Create Track object (handle missing tracks gracefully)
            track = Track(
                id=row["track_id"],
                local_path=row["local_path"],
                title=row["title"] or "Unknown Track",
                artist=row["artist"] or "Unknown Artist",
                album=row["album"],
                duration=row["duration"],
            )

            entry = HistoryEntry(
                id=row["id"],
                track=track,
                source_type=row["source_type"],
                started_at=_parse_timestamp(row["started_at"]),
                ended_at=_parse_timestamp(row["ended_at"]) if row["ended_at"] else None,
                duration_ms=row["position_ms"],
                end_reason=row["end_reason"] if "end_reason" in row.keys() else None,
            )
            entries.append(entry)

        logger.debug(
            f"Retrieved {len(entries)} history entries (limit={limit}, offset={offset})"
        )
        return entries


def get_stats(days: int = 30) -> Stats:
    """Get aggregated statistics for radio playback history.

    Args:
        days: Number of days to include (default 30)

    Returns:
        Stats object with aggregated playback statistics
    """
    with get_db_connection() as conn:
        start_date = (_utc_now() - timedelta(days=days)).date()
        cursor = conn.execute(
            """
            SELECT
                COUNT(*) as total_plays,
                COALESCE(SUM(position_ms) / 60000, 0) as total_minutes,
                COUNT(DISTINCT track_id) as unique_tracks
            FROM radio_history
            WHERE DATE(started_at) >= ?
            """,
            (start_date.isoformat(),),
        )
        row = cursor.fetchone()
        return Stats(
            total_plays=row["total_plays"] or 0,
            total_minutes=row["total_minutes"] or 0,
            unique_tracks=row["unique_tracks"] or 0,
            days_queried=days,
        )


# Legacy alias for backwards compatibility
def get_station_stats(station_id: int, days: int = 30) -> Optional[Stats]:
    """DEPRECATED: Use get_stats() instead.

    Get aggregated statistics (ignores station_id for backwards compatibility).
    """
    logger.warning("get_station_stats() is deprecated, use get_stats() instead")
    return get_stats(days)


def get_most_played_tracks(
    limit: int = 10,
    days: int = 30,
) -> list[TrackPlayStats]:
    """Get most played tracks with play counts.

    Args:
        limit: Maximum number of tracks to return
        days: Number of days to include (default 30)

    Returns:
        List of TrackPlayStats, ordered by play_count DESC
    """
    with get_db_connection() as conn:
        start_date = (_utc_now() - timedelta(days=days)).date()

        query = """
            SELECT
                t.id,
                t.local_path,
                t.title,
                t.artist,
                t.album,
                t.duration,
                COUNT(*) as play_count,
                SUM(rh.position_ms) / 1000 as total_duration_seconds
            FROM radio_history rh
            JOIN tracks t ON rh.track_id = t.id
            WHERE DATE(rh.started_at) >= ?
            GROUP BY t.id, t.local_path, t.title, t.artist, t.album, t.duration
            ORDER BY play_count DESC
            LIMIT ?
        """
        params = [start_date.isoformat(), limit]

        cursor = conn.execute(query, params)
        rows = cursor.fetchall()

        stats = []
        for row in rows:
            track = Track(
                id=row["id"],
                local_path=row["local_path"],
                title=row["title"] or "Unknown Track",
                artist=row["artist"] or "Unknown Artist",
                album=row["album"],
                duration=row["duration"],
            )

            stat = TrackPlayStats(
                track=track,
                play_count=row["play_count"],
                total_duration_seconds=row["total_duration_seconds"] or 0,
            )
            stats.append(stat)

        logger.debug(f"Retrieved {len(stats)} top tracks (days={days}, limit={limit})")
        return stats


def _parse_timestamp(ts) -> datetime:
    """Parse timestamp from string or return datetime as-is."""
    if isinstance(ts, datetime):
        return ts
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except (ValueError, AttributeError):
        return _utc_now()


def _utc_now() -> datetime:
    """Naive UTC now. radio_history stores naive UTC text (datetime('now'))."""
    return datetime.now(UTC).replace(tzinfo=None)
