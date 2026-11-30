"""Database operations for Elo rating system.

Pure functions for rating storage and retrieval.
All operations use connection context managers and single transactions.
"""

from dataclasses import dataclass
from datetime import datetime
from typing import NamedTuple, Optional, TypedDict

from loguru import logger

from music_minion.core.database import get_db_connection
from music_minion.domain.playlists.crud import get_playlist_track_count
from music_minion.domain.rating.elo import rate_pair


@dataclass
class EloRating:
    """Immutable Elo rating data."""

    track_id: int
    rating: float
    comparison_count: int
    wins: int
    last_compared: Optional[datetime]


class RatingCoverageStats(TypedDict):
    """Aggregated coverage metrics for Elo comparisons."""

    tracks_with_comparisons: int
    total_tracks: int
    total_comparisons: int
    coverage_percent: float
    average_comparisons_per_track: float
    average_comparisons_per_compared_track: float


class RatingCoverageFilters(TypedDict, total=False):
    """Filters applied when computing rating coverage."""

    source_filter: str
    genre_filter: str
    year_filter: int
    playlist_id: int


# Global rating functions removed - all comparisons now use playlist context


# Coverage and filtering functions removed - use playlist-scoped queries instead


# Playlist-specific rating functions


def read_playlist_rating(conn, track_id: int, playlist_id: int) -> float:
    """A track's playlist rating on `conn` (1500.0 if it has no rating row)."""
    row = conn.execute(
        "SELECT rating FROM playlist_elo_ratings WHERE track_id = ? AND playlist_id = ?",
        (track_id, playlist_id),
    ).fetchone()
    return row["rating"] if row else 1500.0


def get_playlist_elo_rating(track_id: int, playlist_id: int) -> float:
    """Get playlist-specific ELO rating for a track (1500.0 if none exists)."""
    with get_db_connection() as conn:
        return read_playlist_rating(conn, track_id, playlist_id)


def get_or_create_playlist_rating(track_id: int, playlist_id: int) -> EloRating:
    """Get playlist-specific ELO rating for a track, creating default if needed.

    Args:
        track_id: Track ID
        playlist_id: Playlist ID

    Returns:
        EloRating with current rating and comparison stats
    """
    with get_db_connection() as conn:
        cursor = conn.execute(
            """
            SELECT rating, comparison_count, wins, last_compared
            FROM playlist_elo_ratings
            WHERE track_id = ? AND playlist_id = ?
            """,
            (track_id, playlist_id),
        )
        row = cursor.fetchone()
        if row:
            return EloRating(
                track_id=track_id,
                rating=row["rating"],
                comparison_count=row["comparison_count"],
                wins=row["wins"],
                last_compared=row["last_compared"],
            )
        return EloRating(
            track_id=track_id,
            rating=1500.0,
            comparison_count=0,
            wins=0,
            last_compared=None,
        )


def get_contextual_track_stats(track_id: int, playlist_id: int) -> tuple[int, int]:
    """Calculate wins/losses for a track against opponents in this playlist.

    Counts comparisons from the global history where the opponent is also
    a current member of the given playlist. This is the "contextual view"
    of a track's performance — same comparison graph, filtered by context.

    Args:
        track_id: Track to get stats for
        playlist_id: Playlist context (only count opponents in this playlist)

    Returns:
        Tuple of (wins, losses)
    """
    with get_db_connection() as conn:
        cursor = conn.execute(
            """
            SELECT
                SUM(CASE WHEN pch.winner_id = ? THEN 1 ELSE 0 END) as wins,
                SUM(CASE WHEN pch.winner_id != ? THEN 1 ELSE 0 END) as losses
            FROM playlist_comparison_history pch
            WHERE (pch.track_a_id = ? OR pch.track_b_id = ?)
              AND EXISTS (
                  SELECT 1 FROM playlist_tracks pt
                  WHERE pt.playlist_id = ?
                    AND pt.track_id = CASE
                        WHEN pch.track_a_id = ? THEN pch.track_b_id
                        ELSE pch.track_a_id
                    END
              )
            """,
            (track_id, track_id, track_id, track_id, playlist_id, track_id),
        )
        row = cursor.fetchone()
        wins = row["wins"] or 0
        losses = row["losses"] or 0
        logger.debug(
            f"Contextual stats track={track_id} playlist={playlist_id}: "
            f"{wins}W / {losses}L"
        )
        return (wins, losses)



def _update_playlist_rating(
    conn,
    track_id: int,
    playlist_id: int,
    new_rating: float,
    is_winner: bool,
) -> None:
    """Update a single track's rating in a playlist (internal helper).

    Uses INSERT ... ON CONFLICT for upsert semantics.
    Also updates last_compared timestamp.

    Note: The `wins` and `losses` columns track comparisons recorded IN this
    specific playlist context (i.e., when this playlist was active during
    record_playlist_comparison). They are NOT contextual wins — use
    get_contextual_track_stats() for wins against opponents in this playlist.
    """
    conn.execute(
        """
        INSERT INTO playlist_elo_ratings (track_id, playlist_id, rating, comparison_count, wins, losses, last_compared)
        VALUES (?, ?, ?, 1, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT (track_id, playlist_id) DO UPDATE SET
            rating = ?,
            comparison_count = comparison_count + 1,
            wins = wins + ?,
            losses = losses + ?,
            last_compared = CURRENT_TIMESTAMP
        """,
        (
            track_id,
            playlist_id,
            new_rating,
            1 if is_winner else 0,
            0 if is_winner else 1,
            new_rating,
            1 if is_winner else 0,
            0 if is_winner else 1,
        ),
    )


class ComparisonRatings(NamedTuple):
    """Ratings around one comparison, by (track_a, track_b) as the caller passed them."""

    track_a_before: float
    track_b_before: float
    track_a_after: float
    track_b_after: float


class RecordedComparison(NamedTuple):
    comparison_id: int
    track_a_rating: float
    track_b_rating: float
    rating_delta: float


def insert_playlist_comparison(
    conn,
    playlist_id: int,
    track_a_id: int,
    track_b_id: int,
    winner_id: int,
    ratings: ComparisonRatings,
    session_id: str = "",
    compared_at: str | None = None,
) -> int:
    """Write one comparison + both rating rows on `conn`; caller commits.

    Ids are stored with track_a_id < track_b_id; winner_id is not positional.
    `compared_at` ('YYYY-MM-DD HH:MM:SS' UTC) defaults to now.
    """
    if track_a_id > track_b_id:
        track_a_id, track_b_id = track_b_id, track_a_id
        ratings = ComparisonRatings(
            ratings.track_b_before, ratings.track_a_before,
            ratings.track_b_after, ratings.track_a_after,
        )
    cursor = conn.execute(
        """
        INSERT INTO playlist_comparison_history (
            playlist_id, track_a_id, track_b_id, winner_id,
            track_a_playlist_rating_before, track_b_playlist_rating_before,
            track_a_playlist_rating_after, track_b_playlist_rating_after,
            session_id, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP))
        """,
        (playlist_id, track_a_id, track_b_id, winner_id, *ratings, session_id, compared_at),
    )
    _update_playlist_rating(conn, track_a_id, playlist_id, ratings.track_a_after, winner_id == track_a_id)
    _update_playlist_rating(conn, track_b_id, playlist_id, ratings.track_b_after, winner_id == track_b_id)
    return cursor.lastrowid


def record_playlist_comparison(
    playlist_id: int,
    track_a_id: int,
    track_b_id: int,
    winner_id: int,
    track_a_rating_before: float,
    track_b_rating_before: float,
    track_a_rating_after: float,
    track_b_rating_after: float,
    session_id: str = "",
) -> int:
    """Record a playlist comparison with ELO updates; returns the history row id.

    Records the comparison to the global history and updates playlist-specific
    ratings. No propagation to other playlists — the global comparison graph
    handles cross-playlist visibility via get_contextual_track_stats().
    """
    ratings = ComparisonRatings(
        track_a_rating_before, track_b_rating_before,
        track_a_rating_after, track_b_rating_after,
    )
    with get_db_connection() as conn:
        try:
            comparison_id = insert_playlist_comparison(
                conn, playlist_id, track_a_id, track_b_id, winner_id, ratings, session_id
            )
            conn.commit()
            return comparison_id
        except Exception:
            logger.exception("Failed to record playlist comparison")
            conn.rollback()
            raise


def record_rated_comparison(
    conn,
    playlist_id: int,
    track_a_id: int,
    track_b_id: int,
    winner_id: int,
    compared_at: str | None = None,
) -> RecordedComparison:
    """Rate one comparison from the ratings stored now, and write it; caller commits."""
    a_before = read_playlist_rating(conn, track_a_id, playlist_id)
    b_before = read_playlist_rating(conn, track_b_id, playlist_id)
    a_after, b_after, delta = rate_pair(a_before, b_before, winner_id == track_a_id)
    ratings = ComparisonRatings(a_before, b_before, a_after, b_after)
    comparison_id = insert_playlist_comparison(
        conn, playlist_id, track_a_id, track_b_id, winner_id, ratings,
        compared_at=compared_at,
    )
    return RecordedComparison(comparison_id, a_after, b_after, delta)


def record_comparison_now(
    playlist_id: int, track_a_id: int, track_b_id: int, winner_id: int
) -> RecordedComparison:
    """record_rated_comparison in its own transaction (the online endpoint)."""
    with get_db_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            recorded = record_rated_comparison(conn, playlist_id, track_a_id, track_b_id, winner_id)
        except Exception:
            logger.exception(f"Failed to record comparison in playlist {playlist_id}")
            conn.rollback()
            raise
        conn.commit()
    return recorded


def _revert_playlist_rating(
    conn, track_id: int, playlist_id: int, rating_before: float, was_winner: bool
) -> None:
    """Undo one _update_playlist_rating call.

    The row is kept even at zero comparisons: the organizer writes ratings
    without comparisons, so "no comparisons" doesn't mean "no rating".
    """
    conn.execute(
        """
        UPDATE playlist_elo_ratings SET
            rating = ?,
            comparison_count = MAX(comparison_count - 1, 0),
            wins = MAX(wins - ?, 0),
            losses = MAX(losses - ?, 0)
        WHERE track_id = ? AND playlist_id = ?
        """,
        (rating_before, int(was_winner), int(not was_winner), track_id, playlist_id),
    )


_RATING_MATCH_TOLERANCE = 1e-6


def _ratings_unchanged_since(conn, playlist_id: int, row) -> bool:
    """Both tracks still hold the ratings this comparison wrote.

    Catches any later write the history table doesn't record (organizer
    "Apply rating", a later comparison), so undo never clobbers newer data.
    """
    expected = (
        (row["track_a_id"], row["track_a_playlist_rating_after"]),
        (row["track_b_id"], row["track_b_playlist_rating_after"]),
    )
    for track_id, rating_after in expected:
        current = conn.execute(
            "SELECT rating FROM playlist_elo_ratings WHERE track_id = ? AND playlist_id = ?",
            (int(track_id), playlist_id),
        ).fetchone()
        if current is None or abs(current["rating"] - rating_after) > _RATING_MATCH_TOLERANCE:
            return False
    return True


def _has_later_comparison(conn, playlist_id: int, row) -> bool:
    ids = (row["track_a_id"], row["track_b_id"])
    later = conn.execute(
        """
        SELECT 1 FROM playlist_comparison_history
        WHERE playlist_id = ? AND id > ?
          AND (track_a_id IN (?, ?) OR track_b_id IN (?, ?))
        LIMIT 1
        """,
        (playlist_id, row["id"], *ids, *ids),
    ).fetchone()
    return later is not None


def undo_comparison_on(conn, playlist_id: int, comparison_id: int) -> tuple[int, int] | None:
    """Delete one comparison and restore both ratings on `conn`; caller commits.

    Returns the pair's track ids, or None (nothing written) when refused: no
    such comparison in this playlist, a later comparison involves either
    track, or either rating changed since. History stores ids as TEXT.
    """
    row = conn.execute(
        """
        SELECT id, track_a_id, track_b_id, winner_id,
               track_a_playlist_rating_before, track_b_playlist_rating_before,
               track_a_playlist_rating_after, track_b_playlist_rating_after
        FROM playlist_comparison_history
        WHERE id = ? AND playlist_id = ?
        """,
        (comparison_id, playlist_id),
    ).fetchone()
    if not row or _has_later_comparison(conn, playlist_id, row) or not _ratings_unchanged_since(conn, playlist_id, row):
        return None
    winner = str(row["winner_id"])
    for side in ("a", "b"):
        track_id = int(row[f"track_{side}_id"])
        before = row[f"track_{side}_playlist_rating_before"]
        _revert_playlist_rating(conn, track_id, playlist_id, before, winner == str(track_id))
    conn.execute("DELETE FROM playlist_comparison_history WHERE id = ?", (comparison_id,))
    return int(row["track_a_id"]), int(row["track_b_id"])


def undo_playlist_comparison(playlist_id: int, comparison_id: int) -> tuple[int, int] | None:
    """undo_comparison_on under BEGIN IMMEDIATE, so no writer slips in between
    the checks and the restore."""
    with get_db_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            undone = undo_comparison_on(conn, playlist_id, comparison_id)
        except Exception:
            logger.exception(f"Failed to undo comparison {comparison_id} in playlist {playlist_id}")
            conn.rollback()
            raise
        conn.commit()
    return undone


class RankingComplete(Exception):
    """Raised when all pairs in playlist have been compared."""

    pass


def get_next_playlist_pair(playlist_id: int) -> tuple[dict, dict]:
    """Get next uncompared track pair for playlist ranking (stateless).

    Uses strategic pairing with randomization:
    - Finds top 10 tracks with fewest comparisons
    - Picks random track from that set
    - Pairs it with another low-comparison-count track it hasn't faced

    Args:
        playlist_id: Playlist to get pair from

    Returns:
        Tuple of (track_a, track_b) dicts

    Raises:
        RankingComplete: When all possible pairs have been compared
    """
    import random

    with get_db_connection() as conn:
        # Check playlist has enough tracks
        cursor = conn.execute(
            "SELECT COUNT(*) as count FROM playlist_tracks WHERE playlist_id = ?",
            (playlist_id,),
        )
        track_count = cursor.fetchone()["count"]
        if track_count < 2:
            raise ValueError(
                f"Playlist {playlist_id} has {track_count} tracks - need at least 2"
            )

        # Step 1: Find top 10 tracks with fewest comparisons
        # Uses stored comparison_count from playlist_elo_ratings (updated on each comparison)
        # with idx_playlist_elo_comparison_count index for fast sorting
        cursor = conn.execute(
            """
            SELECT t.id as track_id,
                   COALESCE(per.comparison_count, 0) as comp_count
            FROM tracks t
            INNER JOIN playlist_tracks pt ON t.id = pt.track_id AND pt.playlist_id = ?
            LEFT JOIN playlist_elo_ratings per ON t.id = per.track_id AND per.playlist_id = ?
            ORDER BY comp_count ASC
            LIMIT 10
            """,
            (playlist_id, playlist_id),
        )
        candidates = cursor.fetchall()

        if not candidates:
            raise RankingComplete(
                f"All pairs in playlist {playlist_id} have been compared"
            )

        track_a_id = random.choice(candidates)["track_id"]

        # Step 2: Find another track it hasn't been compared to (globally).
        # NOT IN checks global history without playlist_id filter — a pair compared
        # in any playlist is considered done and won't be offered again.
        cursor = conn.execute(
            """
            SELECT t.*,
                   COALESCE(per.rating, 1500.0) as rating,
                   COALESCE(per.comparison_count, 0) as comparison_count,
                   COALESCE(per.wins, 0) as wins
            FROM tracks t
            INNER JOIN playlist_tracks pt ON t.id = pt.track_id AND pt.playlist_id = ?
            LEFT JOIN playlist_elo_ratings per ON t.id = per.track_id AND per.playlist_id = ?
            WHERE t.id != ?
              AND t.id NOT IN (
                  SELECT track_b_id FROM playlist_comparison_history WHERE track_a_id = ?
                  UNION
                  SELECT track_a_id FROM playlist_comparison_history WHERE track_b_id = ?
              )
            ORDER BY per.comparison_count ASC, RANDOM()
            LIMIT 1
            """,
            (playlist_id, playlist_id, track_a_id, track_a_id, track_a_id),
        )
        track_b_row = cursor.fetchone()

        if not track_b_row:
            raise RankingComplete(
                f"Track {track_a_id} has been compared to all other tracks"
            )

        track_a = _fetch_playlist_track(conn, playlist_id, track_a_id)
        track_b = _with_contextual_stats(dict(track_b_row), playlist_id)
        return (track_a, track_b)


def _with_contextual_stats(track: dict, playlist_id: int) -> dict:
    """Wins/losses against opponents in this playlist, not raw rating-row counts."""
    wins, losses = get_contextual_track_stats(track["id"], playlist_id)
    return {**track, "wins": wins, "comparison_count": wins + losses}


def _fetch_playlist_track(conn, playlist_id: int, track_id: int) -> dict:
    """A track row plus its playlist rating, shaped like get_next_playlist_pair's."""
    row = conn.execute(
        """
        SELECT t.*,
               COALESCE(per.rating, 1500.0) as rating,
               COALESCE(per.comparison_count, 0) as comparison_count,
               COALESCE(per.wins, 0) as wins
        FROM tracks t
        LEFT JOIN playlist_elo_ratings per ON t.id = per.track_id AND per.playlist_id = ?
        WHERE t.id = ?
        """,
        (playlist_id, track_id),
    ).fetchone()
    if row is None:
        raise ValueError(f"Track {track_id} not found (playlist {playlist_id})")
    return _with_contextual_stats(dict(row), playlist_id)


def get_playlist_pair(playlist_id: int, track_a_id: int, track_b_id: int) -> tuple[dict, dict] | None:
    """A specific pair, shaped like get_next_playlist_pair (used to restore after undo).

    None when either track has left the playlist since.
    """
    with get_db_connection() as conn:
        members = conn.execute(
            "SELECT COUNT(*) FROM playlist_tracks WHERE playlist_id = ? AND track_id IN (?, ?)",
            (playlist_id, track_a_id, track_b_id),
        ).fetchone()[0]
        if members < 2:
            return None
        return (
            _fetch_playlist_track(conn, playlist_id, track_a_id),
            _fetch_playlist_track(conn, playlist_id, track_b_id),
        )


def get_playlist_comparison_progress(playlist_id: int) -> dict:
    """Calculate playlist ranking progress based on relevant comparisons.

    Counts distinct pairs compared where BOTH tracks are current members of
    this playlist, regardless of which playlist the comparison was originally
    recorded in. This reflects the global comparison graph model — work done
    in any playlist counts toward progress here.

    Args:
        playlist_id: Playlist to check progress for

    Returns:
        {
            "compared": int,      # Distinct pairs compared (both tracks in playlist)
            "total": int,         # Total possible pairs: N*(N-1)/2
            "percentage": float   # Progress percentage
        }
    """
    # Get track count - works for both manual and smart playlists
    track_count = get_playlist_track_count(playlist_id)

    if track_count < 2:
        return {"compared": 0, "total": 0, "percentage": 0.0}

    # Calculate total possible pairs
    total_possible = (track_count * (track_count - 1)) // 2

    with get_db_connection() as conn:
        # Count distinct pairs where both tracks are in this playlist.
        # DISTINCT on the normalized pair key prevents double-counting if the
        # same pair was somehow recorded more than once (e.g., from old data).
        cursor = conn.execute(
            """
            SELECT COUNT(DISTINCT
                CAST(pch.track_a_id AS TEXT) || '-' || CAST(pch.track_b_id AS TEXT)
            ) as count
            FROM playlist_comparison_history pch
            WHERE EXISTS (
                SELECT 1 FROM playlist_tracks pt1
                WHERE pt1.track_id = pch.track_a_id AND pt1.playlist_id = ?
            )
            AND EXISTS (
                SELECT 1 FROM playlist_tracks pt2
                WHERE pt2.track_id = pch.track_b_id AND pt2.playlist_id = ?
            )
            """,
            (playlist_id, playlist_id),
        )
        compared = cursor.fetchone()["count"]

        percentage = (
            (compared / total_possible * 100) if total_possible > 0 else 0.0
        )

        return {
            "compared": compared,
            "total": total_possible,
            "percentage": round(percentage, 2),
        }


def get_playlist_comparison_history(playlist_id: int, limit: int = 50) -> list[dict]:
    """Get recent comparisons for a specific playlist.

    Args:
        playlist_id: Playlist ID
        limit: Maximum number of comparisons to return

    Returns:
        List of dicts with comparison history
    """
    with get_db_connection() as conn:
        cursor = conn.execute(
            """
            SELECT
                pch.id,
                pch.track_a_id,
                pch.track_b_id,
                pch.winner_id,
                pch.session_id,
                pch.timestamp,
                ta.title as track_a_title,
                ta.artist as track_a_artist,
                tb.title as track_b_title,
                tb.artist as track_b_artist
            FROM playlist_comparison_history pch
            JOIN tracks ta ON pch.track_a_id = ta.id
            JOIN tracks tb ON pch.track_b_id = tb.id
            WHERE pch.playlist_id = ?
            ORDER BY pch.timestamp DESC
            LIMIT ?
            """,
            (playlist_id, limit),
        )

        return [dict(row) for row in cursor.fetchall()]


