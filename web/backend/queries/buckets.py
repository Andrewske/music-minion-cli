"""Bucket session query functions for playlist organization.

Session lifecycle (one ``active`` session per playlist, enforced by the
partial unique index ``idx_active_session_playlist``)::

    active --new/activate other--> parked --activate--> active
    active --finalize--> applied --activate--> active
    active --discard--> discarded (hidden, terminal)

Bucket membership is reconciled at read time: ``bucket_tracks`` rows whose
track has left the session's playlist are kept but hidden, so a track that
returns to the playlist reappears in its bucket.
"""

import random
import sqlite3
import uuid
from typing import Any

from loguru import logger

from music_minion.core.database import get_db_connection
from web.backend.sc_push_worker import (
    enqueue_sc_push_add,
    enqueue_sc_push_bulk_sync,
    enqueue_sc_push_remove,
)

from .emojis import (
    add_emoji_to_track_mutation,
    remove_emoji_from_track_mutation,
)

# Millisecond precision so sessions opened within the same second still order.
_NOW_MS = "strftime('%Y-%m-%d %H:%M:%f', 'now')"


def get_or_create_session(playlist_id: int) -> dict[str, Any]:
    """Get active session for playlist or create new one.

    Idempotent: partial unique index guarantees single active session.
    Used by mobile and the web page load; it never parks anything. Tracks that
    left the playlist are hidden at read time (see ``get_session_with_data``),
    not deleted, so a resumed session keeps assignments for returning tracks.

    Args:
        playlist_id: ID of the playlist

    Returns:
        Session dict with id, playlist_id, status, name, created_at, buckets,
        unassigned_track_ids
    """
    with get_db_connection() as conn:
        _begin_immediate(conn)  # concurrent creates would trip the unique index
        session = conn.execute(
            """
            SELECT id FROM bucket_sessions
            WHERE playlist_id = ? AND status = 'active'
            """,
            (playlist_id,),
        ).fetchone()

        if session:
            session_id = session["id"]
            conn.rollback()
            logger.info(f"Resuming existing bucket session {session_id}")
        else:
            session_id = _insert_active_session(conn, playlist_id, None)
            conn.commit()
            logger.info(
                f"Created new bucket session {session_id} for playlist {playlist_id}"
            )

    result = get_session_with_data(session_id)
    assert result is not None, f"Session {session_id} vanished after get-or-create"
    return result


def _begin_immediate(conn: sqlite3.Connection) -> None:
    """Take the write lock before reading state a transition depends on.

    get_db_connection() uses the default deferred mode, where a read-then-write
    can act on a stale read; BEGIN IMMEDIATE serializes session transitions.
    The connection's context manager rolls back if the caller never commits.
    """
    conn.execute("BEGIN IMMEDIATE")


def _insert_active_session(
    conn: sqlite3.Connection, playlist_id: int, name: str | None
) -> str:
    """Insert a new active session (caller parks/commits). Returns its id."""
    session_id = uuid.uuid4().hex
    conn.execute(
        f"""
        INSERT INTO bucket_sessions (id, playlist_id, status, name, last_opened_at)
        VALUES (?, ?, 'active', ?, {_NOW_MS})
        """,
        (session_id, playlist_id, name),
    )
    return session_id


def _normalize_name(name: str | None) -> str | None:
    """Trim a session name; blank becomes None (UI falls back to the date)."""
    if name is None:
        return None
    return name.strip() or None


def _park_active_session(conn: sqlite3.Connection, playlist_id: int) -> None:
    """Move the playlist's active session (if any) to 'parked'.

    No side effects beyond the status change: emojis, links and assignments
    stay, and discovery feedback does NOT run (that is finalize-only).
    Runs inside the caller's transaction.
    """
    conn.execute(
        """
        UPDATE bucket_sessions SET status = 'parked'
        WHERE playlist_id = ? AND status = 'active'
        """,
        (playlist_id,),
    )


def list_sessions(playlist_id: int) -> list[dict[str, Any]]:
    """List non-discarded sessions for a playlist, most recently opened first.

    ``assigned_count`` counts distinct tracks in this session's buckets that
    are still in the playlist (same visibility rule as get_session_with_data).
    """
    with get_db_connection() as conn:
        rows = conn.execute(
            """
            SELECT s.id, s.playlist_id, s.name, s.status, s.created_at,
                   s.last_opened_at,
                   (SELECT COUNT(*) FROM buckets b WHERE b.session_id = s.id)
                       AS bucket_count,
                   (SELECT COUNT(DISTINCT bt.track_id)
                    FROM bucket_tracks bt
                    JOIN buckets b ON bt.bucket_id = b.id
                    JOIN playlist_tracks pt
                      ON pt.track_id = bt.track_id AND pt.playlist_id = s.playlist_id
                    WHERE b.session_id = s.id) AS assigned_count
            FROM bucket_sessions s
            WHERE s.playlist_id = ? AND s.status != 'discarded'
            ORDER BY s.last_opened_at DESC, s.rowid DESC
            """,
            (playlist_id,),
        ).fetchall()
    return [dict(row) for row in rows]


def list_active_sessions() -> list[dict[str, Any]]:
    """Every playlist's active session with its playlist name, newest-opened first.

    Read-only: feeds the mobile "Prepare offline" list (offline assign only
    applies to active sessions). Counts follow list_sessions.
    """
    with get_db_connection() as conn:
        rows = conn.execute(
            """
            SELECT s.id, s.playlist_id, p.name AS playlist_name, s.name,
                   s.last_opened_at,
                   (SELECT COUNT(*) FROM buckets b WHERE b.session_id = s.id)
                       AS bucket_count,
                   (SELECT COUNT(DISTINCT bt.track_id)
                    FROM bucket_tracks bt
                    JOIN buckets b ON bt.bucket_id = b.id
                    JOIN playlist_tracks pt
                      ON pt.track_id = bt.track_id AND pt.playlist_id = s.playlist_id
                    WHERE b.session_id = s.id) AS assigned_count
            FROM bucket_sessions s
            JOIN playlists p ON p.id = s.playlist_id
            WHERE s.status = 'active'
            ORDER BY s.last_opened_at DESC, s.rowid DESC
            """
        ).fetchall()
    return [dict(row) for row in rows]


def create_new_session(playlist_id: int, name: str | None) -> dict[str, Any]:
    """Park the current active session and start an empty one.

    Args:
        playlist_id: ID of the playlist
        name: Optional display name (blank -> None)

    Returns:
        The new session (no buckets, every playlist track unassigned)
    """
    with get_db_connection() as conn:
        _begin_immediate(conn)
        _park_active_session(conn, playlist_id)
        session_id = _insert_active_session(conn, playlist_id, _normalize_name(name))
        conn.commit()

    logger.info(f"Started new bucket session {session_id} for playlist {playlist_id}")
    result = get_session_with_data(session_id)
    assert result is not None, f"Session {session_id} vanished after create"
    return result


def activate_session(session_id: str) -> dict[str, Any] | None:
    """Make a parked/applied/active session the playlist's active one.

    Parks the current active session FIRST, otherwise the partial unique index
    rejects the update. Discarded sessions cannot be reopened: the check runs
    under the write lock and the final UPDATE re-checks status, so a concurrent
    discard can never be flipped back to active.

    Returns:
        The activated session, or None if missing or discarded
    """
    with get_db_connection() as conn:
        _begin_immediate(conn)
        row = conn.execute(
            "SELECT playlist_id, status FROM bucket_sessions WHERE id = ?",
            (session_id,),
        ).fetchone()
        if not row or row["status"] == "discarded":
            conn.rollback()
            return None

        _park_active_session(conn, row["playlist_id"])
        cursor = conn.execute(
            f"""
            UPDATE bucket_sessions
            SET status = 'active', last_opened_at = {_NOW_MS}
            WHERE id = ? AND status != 'discarded'
            """,
            (session_id,),
        )
        if cursor.rowcount == 0:
            conn.rollback()  # un-park the previous active session too
            logger.warning(f"Session {session_id} was discarded during activation")
            return None
        conn.commit()

    logger.info(f"Activated bucket session {session_id} (was {row['status']})")
    return get_session_with_data(session_id)


def rename_session(session_id: str, name: str | None) -> bool:
    """Rename a session (blank/None clears it). Returns False if not found."""
    with get_db_connection() as conn:
        cursor = conn.execute(
            "UPDATE bucket_sessions SET name = ? WHERE id = ?",
            (_normalize_name(name), session_id),
        )
        conn.commit()
        return cursor.rowcount > 0


def get_session_with_data(session_id: str) -> dict[str, Any] | None:
    """Get session with all buckets and track assignments.

    Bucket track_ids only include tracks currently in the session's playlist.

    Args:
        session_id: UUID of the session

    Returns:
        Session dict with id, playlist_id, status, name, created_at, buckets,
        unassigned_track_ids, or None if not found
    """
    with get_db_connection() as conn:
        session = conn.execute(
            """
            SELECT id, playlist_id, status, name, created_at
            FROM bucket_sessions
            WHERE id = ?
            """,
            (session_id,),
        ).fetchone()

        if not session:
            return None

        playlist_id = session["playlist_id"]

        # Get all buckets with their track IDs
        buckets_cursor = conn.execute(
            """
            SELECT b.id, b.name, b.emoji_id, b.position,
                   bpl.playlist_id as linked_playlist_id,
                   p.name as linked_playlist_name,
                   p.soundcloud_playlist_id as linked_playlist_soundcloud_id
            FROM buckets b
            LEFT JOIN bucket_playlist_links bpl ON b.id = bpl.bucket_id
            LEFT JOIN playlists p ON bpl.playlist_id = p.id
            WHERE b.session_id = ?
            ORDER BY b.position ASC
            """,
            (session_id,),
        )
        buckets = [
            {
                "id": bucket_row["id"],
                "name": bucket_row["name"],
                "emoji_id": bucket_row["emoji_id"],
                "position": bucket_row["position"],
                "track_ids": _visible_bucket_track_ids(
                    conn, bucket_row["id"], playlist_id
                ),
                "linked_playlist_id": bucket_row["linked_playlist_id"],
                "linked_playlist_name": bucket_row["linked_playlist_name"],
                "linked_playlist_soundcloud_id": bucket_row[
                    "linked_playlist_soundcloud_id"
                ],
            }
            for bucket_row in buckets_cursor.fetchall()
        ]

        return {
            "id": session_id,
            "playlist_id": playlist_id,
            "status": session["status"],
            "name": session["name"],
            "created_at": session["created_at"],
            "buckets": buckets,
            "unassigned_track_ids": _get_unassigned_track_ids(
                conn, session_id, playlist_id
            ),
        }


def _visible_bucket_track_ids(
    conn: sqlite3.Connection, bucket_id: str, playlist_id: int
) -> list[int]:
    """Bucket track IDs (bucket order) that are still in the session playlist."""
    cursor = conn.execute(
        """
        SELECT bt.track_id
        FROM bucket_tracks bt
        JOIN playlist_tracks pt
          ON pt.track_id = bt.track_id AND pt.playlist_id = ?
        WHERE bt.bucket_id = ?
        ORDER BY bt.position ASC
        """,
        (playlist_id, bucket_id),
    )
    return [row["track_id"] for row in cursor.fetchall()]


def _get_unassigned_track_ids(conn, session_id: str, playlist_id: int) -> list[int]:
    """Get track IDs from playlist that are not in any bucket.

    Args:
        conn: Database connection
        session_id: UUID of the session
        playlist_id: ID of the playlist

    Returns:
        List of track IDs not assigned to any bucket
    """
    cursor = conn.execute(
        """
        SELECT pt.track_id
        FROM playlist_tracks pt
        WHERE pt.playlist_id = ?
        AND pt.track_id NOT IN (
            SELECT bt.track_id
            FROM bucket_tracks bt
            JOIN buckets b ON bt.bucket_id = b.id
            WHERE b.session_id = ?
        )
        ORDER BY pt.position ASC
        """,
        (playlist_id, session_id),
    )
    return [row["track_id"] for row in cursor.fetchall()]


def create_bucket(
    session_id: str, name: str, emoji_id: str | None, position: int
) -> dict[str, Any]:
    """Create a new bucket in the session.

    Args:
        session_id: UUID of the session
        name: Display name for the bucket
        emoji_id: Optional emoji to auto-add to tracks
        position: Order position in the bucket list

    Returns:
        Bucket dict with id, name, emoji_id, position, track_ids
    """
    with get_db_connection() as conn:
        bucket_id = uuid.uuid4().hex
        conn.execute(
            """
            INSERT INTO buckets (id, session_id, name, emoji_id, position)
            VALUES (?, ?, ?, ?, ?)
            """,
            (bucket_id, session_id, name, emoji_id, position),
        )
        conn.commit()

        logger.info(f"Created bucket {bucket_id} '{name}' in session {session_id}")

        return {
            "id": bucket_id,
            "name": name,
            "emoji_id": emoji_id,
            "position": position,
            "track_ids": [],
            "linked_playlist_id": None,
            "linked_playlist_name": None,
            "linked_playlist_soundcloud_id": None,
        }


def update_bucket(
    bucket_id: str, name: str | None, emoji_id: str | None
) -> dict[str, Any] | None:
    """Update bucket name/emoji.

    Emoji change propagation:
      1. If old emoji exists: remove from all bucket tracks (by source_id=bucket_id)
      2. If new emoji set: add to all bucket tracks with source_type='bucket', source_id=bucket_id
      3. Batch operations with executemany() for efficiency

    Args:
        bucket_id: UUID of the bucket
        name: New name (or None to keep existing)
        emoji_id: New emoji (or None to keep existing, or empty string to clear)

    Returns:
        Updated bucket dict or None if not found
    """
    with get_db_connection() as conn:
        # Get current bucket state
        cursor = conn.execute(
            """
            SELECT id, session_id, name, emoji_id, position
            FROM buckets
            WHERE id = ?
            """,
            (bucket_id,),
        )
        bucket = cursor.fetchone()

        if not bucket:
            return None

        old_emoji_id = bucket["emoji_id"]
        new_name = name if name is not None else bucket["name"]
        new_emoji_id = emoji_id if emoji_id is not None else old_emoji_id

        # Handle emoji change propagation
        if emoji_id is not None and old_emoji_id != new_emoji_id:
            # Get all tracks in this bucket
            tracks_cursor = conn.execute(
                """
                SELECT track_id FROM bucket_tracks WHERE bucket_id = ?
                """,
                (bucket_id,),
            )
            track_ids = [row["track_id"] for row in tracks_cursor.fetchall()]

            # Remove old emoji from all tracks (if exists)
            if old_emoji_id and track_ids:
                logger.info(
                    f"Removing emoji {old_emoji_id} from {len(track_ids)} tracks"
                )
                for track_id in track_ids:
                    remove_emoji_from_track_mutation(
                        track_id, old_emoji_id, conn, source_id=bucket_id, force=True
                    )

            # Add new emoji to all tracks (if set)
            if new_emoji_id and track_ids:
                logger.info(f"Adding emoji {new_emoji_id} to {len(track_ids)} tracks")
                for track_id in track_ids:
                    add_emoji_to_track_mutation(
                        track_id,
                        new_emoji_id,
                        conn,
                        source_type="bucket",
                        source_id=bucket_id,
                    )

        # Update bucket record
        conn.execute(
            """
            UPDATE buckets
            SET name = ?, emoji_id = ?
            WHERE id = ?
            """,
            (new_name, new_emoji_id, bucket_id),
        )
        conn.commit()

        # Get updated (visible) track IDs
        playlist_row = conn.execute(
            "SELECT playlist_id FROM bucket_sessions WHERE id = ?",
            (bucket["session_id"],),
        ).fetchone()
        track_ids = _visible_bucket_track_ids(
            conn, bucket_id, playlist_row["playlist_id"]
        )

        # Get link information
        link_cursor = conn.execute(
            """
            SELECT bpl.playlist_id, p.name, p.soundcloud_playlist_id
            FROM bucket_playlist_links bpl
            LEFT JOIN playlists p ON bpl.playlist_id = p.id
            WHERE bpl.bucket_id = ?
            """,
            (bucket_id,),
        )
        link_row = link_cursor.fetchone()

        return {
            "id": bucket_id,
            "name": new_name,
            "emoji_id": new_emoji_id,
            "position": bucket["position"],
            "track_ids": track_ids,
            "linked_playlist_id": link_row["playlist_id"] if link_row else None,
            "linked_playlist_name": link_row["name"] if link_row else None,
            "linked_playlist_soundcloud_id": link_row["soundcloud_playlist_id"]
            if link_row
            else None,
        }


def delete_bucket(bucket_id: str) -> bool:
    """Delete bucket, remove its emojis from tracks, return tracks to unassigned.

    Args:
        bucket_id: UUID of the bucket

    Returns:
        True if deleted, False if not found
    """
    with get_db_connection() as conn:
        # Get bucket info
        cursor = conn.execute(
            """
            SELECT id, emoji_id, session_id
            FROM buckets
            WHERE id = ?
            """,
            (bucket_id,),
        )
        bucket = cursor.fetchone()

        if not bucket:
            return False

        emoji_id = bucket["emoji_id"]

        # Get all tracks in this bucket
        tracks_cursor = conn.execute(
            """
            SELECT track_id FROM bucket_tracks WHERE bucket_id = ?
            """,
            (bucket_id,),
        )
        track_ids = [row["track_id"] for row in tracks_cursor.fetchall()]

        # Remove bucket's emoji from all tracks (if exists)
        if emoji_id and track_ids:
            logger.info(
                f"Removing bucket emoji {emoji_id} from {len(track_ids)} tracks"
            )
            for track_id in track_ids:
                remove_emoji_from_track_mutation(
                    track_id, emoji_id, conn, source_id=bucket_id, force=True
                )

        # Delete bucket (cascade will delete bucket_tracks)
        conn.execute("DELETE FROM buckets WHERE id = ?", (bucket_id,))
        conn.commit()

        logger.info(f"Deleted bucket {bucket_id}")
        return True


def move_bucket(bucket_id: str, direction: str) -> bool:
    """Swap bucket position with neighbor.

    Args:
        bucket_id: UUID of the bucket
        direction: 'up' or 'down'

    Returns:
        True if moved, False if not possible or not found
    """
    if direction not in ("up", "down"):
        return False

    with get_db_connection() as conn:
        # Get current bucket
        cursor = conn.execute(
            """
            SELECT id, session_id, position
            FROM buckets
            WHERE id = ?
            """,
            (bucket_id,),
        )
        bucket = cursor.fetchone()

        if not bucket:
            return False

        session_id = bucket["session_id"]
        current_position = bucket["position"]

        # Find neighbor based on direction
        if direction == "up":
            neighbor_cursor = conn.execute(
                """
                SELECT id, position FROM buckets
                WHERE session_id = ? AND position < ?
                ORDER BY position DESC
                LIMIT 1
                """,
                (session_id, current_position),
            )
        else:
            neighbor_cursor = conn.execute(
                """
                SELECT id, position FROM buckets
                WHERE session_id = ? AND position > ?
                ORDER BY position ASC
                LIMIT 1
                """,
                (session_id, current_position),
            )

        neighbor = neighbor_cursor.fetchone()
        if not neighbor:
            return False  # No neighbor to swap with

        # Swap positions
        conn.execute(
            "UPDATE buckets SET position = ? WHERE id = ?",
            (neighbor["position"], bucket_id),
        )
        conn.execute(
            "UPDATE buckets SET position = ? WHERE id = ?",
            (current_position, neighbor["id"]),
        )
        conn.commit()

        logger.info(f"Moved bucket {bucket_id} {direction}")
        return True


def shuffle_bucket_tracks(bucket_id: str) -> list[int]:
    """Randomize track order within bucket, return new order.

    Args:
        bucket_id: UUID of the bucket

    Only visible tracks (still in the session playlist) are shuffled and
    returned; hidden rows are renumbered after them.

    Returns:
        New list of track IDs in shuffled order (empty if bucket not found)
    """
    with get_db_connection() as conn:
        playlist_id = _session_playlist_id(conn, bucket_id)
        if playlist_id is None:
            return []
        cursor = conn.execute(
            """
            SELECT bt.id, bt.track_id FROM bucket_tracks bt
            JOIN playlist_tracks pt
              ON pt.track_id = bt.track_id AND pt.playlist_id = ?
            WHERE bt.bucket_id = ?
            ORDER BY bt.position ASC
            """,
            (playlist_id, bucket_id),
        )
        tracks = cursor.fetchall()

        if not tracks:
            return []

        # Shuffle track IDs
        track_entries = [(row["id"], row["track_id"]) for row in tracks]
        random.shuffle(track_entries)

        # Update positions
        for new_position, (track_entry_id, _) in enumerate(track_entries):
            conn.execute(
                """
                UPDATE bucket_tracks SET position = ? WHERE id = ?
                """,
                (new_position, track_entry_id),
            )
        _move_hidden_rows_to_end(conn, bucket_id, playlist_id, len(track_entries))
        conn.commit()

        new_order = [track_id for _, track_id in track_entries]
        logger.info(f"Shuffled {len(new_order)} tracks in bucket {bucket_id}")
        return new_order


def insert_bucket_track(
    conn: sqlite3.Connection, bucket_id: str, track_id: int
) -> tuple[int, bool]:
    """Add track at the end of the bucket. Caller commits.

    Returns (position, inserted). An existing membership is left untouched;
    ``position`` is then the slot a new row would have taken (online callers
    have always reported it this way).
    """
    next_position = conn.execute(
        """
        SELECT COALESCE(MAX(position), -1) + 1 as next_position
        FROM bucket_tracks
        WHERE bucket_id = ?
        """,
        (bucket_id,),
    ).fetchone()["next_position"]
    inserted = conn.execute(
        """
        INSERT INTO bucket_tracks (id, bucket_id, track_id, position)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(bucket_id, track_id) DO NOTHING
        """,
        (uuid.uuid4().hex, bucket_id, track_id, next_position),
    ).rowcount
    return next_position, bool(inserted)


def add_bucket_emoji(
    conn: sqlite3.Connection, bucket_id: str, emoji_id: str | None, track_id: int
) -> None:
    """Tag the track with the bucket's emoji (no-op without one). Caller commits."""
    if emoji_id:
        add_emoji_to_track_mutation(
            track_id, emoji_id, conn, source_type="bucket", source_id=bucket_id
        )


def remove_bucket_track(
    conn: sqlite3.Connection, bucket_id: str, emoji_id: str | None, track_id: int
) -> bool:
    """Remove track from bucket plus the bucket's emoji. Caller commits.

    Returns False (and changes nothing) when the track is not in the bucket.
    """
    present = conn.execute(
        "SELECT 1 FROM bucket_tracks WHERE bucket_id = ? AND track_id = ?",
        (bucket_id, track_id),
    ).fetchone()
    if not present:
        return False
    if emoji_id:
        remove_emoji_from_track_mutation(
            track_id, emoji_id, conn, source_id=bucket_id, force=True
        )
    conn.execute(
        "DELETE FROM bucket_tracks WHERE bucket_id = ? AND track_id = ?",
        (bucket_id, track_id),
    )
    return True


def _bucket_emoji_row(conn: sqlite3.Connection, bucket_id: str) -> sqlite3.Row | None:
    return conn.execute(
        "SELECT id, session_id, emoji_id FROM buckets WHERE id = ?", (bucket_id,)
    ).fetchone()


def assign_track_to_bucket(bucket_id: str, track_id: int) -> dict[str, Any] | None:
    """Assign track to bucket, tag it with the bucket's emoji, then sync the
    linked playlist (separate commit).

    Returns:
        Dict with bucket_id, track_id, position, or None if bucket not found
    """
    with get_db_connection() as conn:
        bucket = _bucket_emoji_row(conn, bucket_id)
        if not bucket:
            return None
        next_position, _ = insert_bucket_track(conn, bucket_id, track_id)
        # Online path re-applies the emoji even when already a member.
        add_bucket_emoji(conn, bucket_id, bucket["emoji_id"], track_id)
        conn.commit()

        sync_track_to_linked_playlist(bucket_id, track_id)

        logger.info(f"Assigned track {track_id} to bucket {bucket_id}")
        return {
            "bucket_id": bucket_id,
            "track_id": track_id,
            "position": next_position,
        }


def unassign_track(bucket_id: str, track_id: int) -> bool:
    """Remove track from bucket and the bucket's emoji, then unsync the linked
    playlist (separate commit).

    Returns:
        True if unassigned, False if bucket or membership not found
    """
    with get_db_connection() as conn:
        bucket = _bucket_emoji_row(conn, bucket_id)
        if not bucket:
            return False
        if not remove_bucket_track(conn, bucket_id, bucket["emoji_id"], track_id):
            return False
        conn.commit()

        unsync_track_from_linked_playlist(bucket_id, track_id)

        logger.info(f"Unassigned track {track_id} from bucket {bucket_id}")
        return True


def reorder_bucket_tracks(bucket_id: str, track_ids: list[int]) -> bool:
    """Update position values for tracks in bucket.

    Args:
        bucket_id: UUID of the bucket
        track_ids: List of track IDs in new order

    ``track_ids`` is the visible order; hidden rows (track left the session
    playlist) are renumbered after it so positions never collide.

    Returns:
        True if reordered, False if bucket not found
    """
    with get_db_connection() as conn:
        playlist_id = _session_playlist_id(conn, bucket_id)
        if playlist_id is None:
            return False

        # Update positions using executemany
        position_data = [
            (position, bucket_id, track_id)
            for position, track_id in enumerate(track_ids)
        ]
        conn.executemany(
            """
            UPDATE bucket_tracks
            SET position = ?
            WHERE bucket_id = ? AND track_id = ?
            """,
            position_data,
        )
        _move_hidden_rows_to_end(conn, bucket_id, playlist_id, len(track_ids))
        conn.commit()

        logger.info(f"Reordered {len(track_ids)} tracks in bucket {bucket_id}")
        return True


def apply_session(session_id: str) -> bool:
    """Apply bucket order to playlist.

    Steps:
    1. Get all tracks from buckets in order (bucket position, then track position)
    2. Get unassigned tracks in their original relative order
    3. Update playlist_tracks positions: bucket tracks first, then unassigned appended
    4. Mark session as 'applied'

    Unassigned tracks are NOT removed - they are appended after all bucket tracks.

    Args:
        session_id: UUID of the session

    Returns:
        True if applied, False if session not found
    """
    with get_db_connection() as conn:
        # Get session
        cursor = conn.execute(
            """
            SELECT id, playlist_id, status
            FROM bucket_sessions
            WHERE id = ?
            """,
            (session_id,),
        )
        session = cursor.fetchone()

        if not session:
            return False

        if session["status"] != "active":
            logger.warning(
                f"Cannot apply session {session_id}: status is {session['status']}"
            )
            return False

        playlist_id = session["playlist_id"]

        # Get all tracks from buckets in order
        bucket_tracks_cursor = conn.execute(
            """
            SELECT bt.track_id
            FROM buckets b
            JOIN bucket_tracks bt ON b.id = bt.bucket_id
            JOIN playlist_tracks pt
              ON pt.track_id = bt.track_id AND pt.playlist_id = ?
            WHERE b.session_id = ?
            ORDER BY b.position ASC, bt.position ASC
            """,
            (playlist_id, session_id),
        )

        # Deduplicate: track appears at position of first bucket it's in
        seen = set()
        ordered_track_ids = []
        for row in bucket_tracks_cursor.fetchall():
            if row["track_id"] not in seen:
                ordered_track_ids.append(row["track_id"])
                seen.add(row["track_id"])

        # Get unassigned tracks in their original order
        unassigned_cursor = conn.execute(
            """
            SELECT pt.track_id
            FROM playlist_tracks pt
            WHERE pt.playlist_id = ?
            AND pt.track_id NOT IN (
                SELECT bt.track_id
                FROM bucket_tracks bt
                JOIN buckets b ON bt.bucket_id = b.id
                WHERE b.session_id = ?
            )
            ORDER BY pt.position ASC
            """,
            (playlist_id, session_id),
        )
        unassigned_track_ids = [row["track_id"] for row in unassigned_cursor.fetchall()]

        # Combine: bucket tracks first, then unassigned
        all_track_ids = ordered_track_ids + unassigned_track_ids

        # Update playlist_tracks positions
        position_data = [
            (position, playlist_id, track_id)
            for position, track_id in enumerate(all_track_ids)
        ]
        conn.executemany(
            """
            UPDATE playlist_tracks
            SET position = ?
            WHERE playlist_id = ? AND track_id = ?
            """,
            position_data,
        )

        conn.commit()

        logger.info(
            f"Applied order for session {session_id}: "
            f"{len(ordered_track_ids)} bucket tracks, "
            f"{len(unassigned_track_ids)} unassigned tracks"
        )
        return True


def finalize_session(session_id: str) -> bool:
    """Finalize session - mark as applied and clear bucket data.

    This closes out the organizing session. The playlist order has already
    been applied, this just marks the session as done.

    Args:
        session_id: UUID of the session

    Returns:
        True if finalized, False if session not found or not active
    """
    with get_db_connection() as conn:
        # Get session
        cursor = conn.execute(
            """
            SELECT id, status FROM bucket_sessions WHERE id = ?
            """,
            (session_id,),
        )
        session = cursor.fetchone()

        if not session:
            return False

        if session["status"] != "active":
            logger.warning(
                f"Cannot finalize session {session_id}: status is {session['status']}"
            )
            return False

        # Mark session as applied
        conn.execute(
            """
            UPDATE bucket_sessions SET status = 'applied' WHERE id = ?
            """,
            (session_id,),
        )
        conn.commit()

        logger.info(f"Finalized session {session_id}")
        return True


def discard_session(session_id: str) -> bool:
    """Discard session.

    Steps:
    1. Remove all bucket emojis from tracks
    2. Mark session as 'discarded'

    Args:
        session_id: UUID of the session

    Returns:
        True if discarded, False if session not found
    """
    with get_db_connection() as conn:
        # Get session
        cursor = conn.execute(
            """
            SELECT id, status FROM bucket_sessions WHERE id = ?
            """,
            (session_id,),
        )
        session = cursor.fetchone()

        if not session:
            return False

        # Get all buckets with emojis
        buckets_cursor = conn.execute(
            """
            SELECT id, emoji_id FROM buckets
            WHERE session_id = ? AND emoji_id IS NOT NULL
            """,
            (session_id,),
        )

        for bucket in buckets_cursor.fetchall():
            bucket_id = bucket["id"]
            emoji_id = bucket["emoji_id"]

            # Get all tracks in this bucket
            tracks_cursor = conn.execute(
                """
                SELECT track_id FROM bucket_tracks WHERE bucket_id = ?
                """,
                (bucket_id,),
            )

            for track_row in tracks_cursor.fetchall():
                remove_emoji_from_track_mutation(
                    track_row["track_id"],
                    emoji_id,
                    conn,
                    source_id=bucket_id,
                    force=True,
                )

        # Mark session as discarded
        conn.execute(
            """
            UPDATE bucket_sessions SET status = 'discarded' WHERE id = ?
            """,
            (session_id,),
        )
        conn.commit()

        logger.info(f"Discarded session {session_id}")
        return True


def _is_smart_playlist(conn, playlist_id: int) -> bool:
    """True if the playlist's membership is owned by its smart filters."""
    row = conn.execute(
        "SELECT type FROM playlists WHERE id = ?", (playlist_id,)
    ).fetchone()
    return bool(row and row["type"] == "smart")


def link_bucket_to_playlist(bucket_id: str, playlist_id: int) -> bool:
    """Link bucket to playlist. Returns False if bucket not found.

    Args:
        bucket_id: UUID of the bucket
        playlist_id: ID of the playlist to link to

    Returns:
        True if linked successfully, False if bucket not found

    Raises:
        ValueError: playlist is smart (its filters own membership)
    """
    with get_db_connection() as conn:
        if _is_smart_playlist(conn, playlist_id):
            raise ValueError(
                f"Playlist {playlist_id} is a smart playlist; its filters own "
                f"its tracks, so buckets can't link to it (bucket {bucket_id})"
            )
        # Verify bucket exists
        cursor = conn.execute(
            "SELECT id FROM buckets WHERE id = ?",
            (bucket_id,),
        )
        if not cursor.fetchone():
            return False

        # Insert or replace link
        link_id = uuid.uuid4().hex
        conn.execute(
            """
            INSERT OR REPLACE INTO bucket_playlist_links (id, bucket_id, playlist_id)
            VALUES (?, ?, ?)
            """,
            (link_id, bucket_id, playlist_id),
        )
        conn.commit()

    # Sync existing bucket tracks to the linked playlist (outside transaction)
    synced_count = sync_existing_bucket_tracks_to_playlist(bucket_id, playlist_id)
    logger.info(
        f"Linked bucket {bucket_id} to playlist {playlist_id}, synced {synced_count} existing tracks"
    )
    return True


def unlink_bucket(bucket_id: str) -> bool:
    """Remove playlist link from bucket.

    Args:
        bucket_id: UUID of the bucket

    Returns:
        True if unlinked (or already unlinked), False if bucket not found
    """
    with get_db_connection() as conn:
        # Verify bucket exists
        cursor = conn.execute(
            "SELECT id FROM buckets WHERE id = ?",
            (bucket_id,),
        )
        if not cursor.fetchone():
            return False

        # Remove link if exists
        conn.execute(
            "DELETE FROM bucket_playlist_links WHERE bucket_id = ?",
            (bucket_id,),
        )
        conn.commit()

        logger.info(f"Unlinked bucket {bucket_id}")
        return True


def get_bucket_link(bucket_id: str) -> int | None:
    """Get linked playlist_id for bucket, or None if unlinked.

    Args:
        bucket_id: UUID of the bucket

    Returns:
        Playlist ID if linked, None if unlinked
    """
    with get_db_connection() as conn:
        cursor = conn.execute(
            """
            SELECT playlist_id FROM bucket_playlist_links
            WHERE bucket_id = ?
            """,
            (bucket_id,),
        )
        result = cursor.fetchone()
        return result["playlist_id"] if result else None


def _pullable_track_ids(conn: sqlite3.Connection, bucket_id: str) -> list[int]:
    """Tracks in the bucket's linked playlist AND its session's playlist that
    sit in no bucket of that session, in session-playlist order.

    Empty when the bucket is missing or unlinked.
    """
    cursor = conn.execute(
        """
        SELECT pt.track_id
        FROM buckets b
        JOIN bucket_sessions s ON s.id = b.session_id
        JOIN bucket_playlist_links bpl ON bpl.bucket_id = b.id
        JOIN playlist_tracks pt ON pt.playlist_id = s.playlist_id
        WHERE b.id = ?
        AND pt.track_id IN (
            SELECT lpt.track_id FROM playlist_tracks lpt
            WHERE lpt.playlist_id = bpl.playlist_id
        )
        AND pt.track_id NOT IN (
            SELECT bt.track_id
            FROM bucket_tracks bt
            JOIN buckets sb ON bt.bucket_id = sb.id
            WHERE sb.session_id = b.session_id
        )
        ORDER BY pt.position ASC
        """,
        (bucket_id,),
    )
    return [row["track_id"] for row in cursor.fetchall()]


def get_pullable_track_ids(bucket_id: str) -> list[int]:
    """Public wrapper for ``_pullable_track_ids`` (own connection)."""
    with get_db_connection() as conn:
        return _pullable_track_ids(conn, bucket_id)


def pull_linked_tracks(bucket_id: str) -> int | None:
    """Assign every pullable track (see ``_pullable_track_ids``) to the bucket.

    Same effect as ``assign_track_to_bucket`` per track, batched in one
    transaction: appended in session-playlist order, bucket emoji applied.
    Linked-playlist sync is skipped since the tracks are already there.

    Returns:
        Number of tracks assigned, or None if the bucket does not exist
    """
    with get_db_connection() as conn:
        bucket = conn.execute(
            "SELECT emoji_id FROM buckets WHERE id = ?", (bucket_id,)
        ).fetchone()
        if not bucket:
            return None

        track_ids = _pullable_track_ids(conn, bucket_id)
        if not track_ids:
            return 0

        next_position = conn.execute(
            """
            SELECT COALESCE(MAX(position), -1) + 1 AS next_position
            FROM bucket_tracks WHERE bucket_id = ?
            """,
            (bucket_id,),
        ).fetchone()["next_position"]
        conn.executemany(
            """
            INSERT INTO bucket_tracks (id, bucket_id, track_id, position)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(bucket_id, track_id) DO NOTHING
            """,
            [
                (uuid.uuid4().hex, bucket_id, track_id, next_position + i)
                for i, track_id in enumerate(track_ids)
            ],
        )
        _apply_bucket_emoji(conn, bucket_id, bucket["emoji_id"], track_ids)
        conn.commit()

    logger.info(
        f"Pulled {len(track_ids)} linked-playlist tracks into bucket {bucket_id}"
    )
    return len(track_ids)


def _apply_bucket_emoji(
    conn: sqlite3.Connection, bucket_id: str, emoji_id: str | None, track_ids: list[int]
) -> None:
    """Tag tracks with the bucket's emoji (source=bucket), if it has one."""
    if not emoji_id:
        return
    for track_id in track_ids:
        add_emoji_to_track_mutation(
            track_id, emoji_id, conn, source_type="bucket", source_id=bucket_id
        )


def sync_existing_bucket_tracks_to_playlist(bucket_id: str, playlist_id: int) -> int:
    """Sync all existing bucket tracks to linked playlist. Called when link is established.

    Args:
        bucket_id: UUID of the bucket
        playlist_id: ID of the playlist to sync to

    Returns:
        Number of tracks added to playlist
    """
    with get_db_connection() as conn:
        # Only visible tracks: hidden rows (track left the session playlist)
        # must not be pushed into the linked playlist / SoundCloud.
        session_playlist_id = _session_playlist_id(conn, bucket_id)
        if session_playlist_id is None:
            return 0
        bucket_track_ids = _visible_bucket_track_ids(
            conn, bucket_id, session_playlist_id
        )

        if not bucket_track_ids:
            return 0

        # Get tracks already in playlist
        existing_cursor = conn.execute(
            f"""
            SELECT track_id FROM playlist_tracks
            WHERE playlist_id = ? AND track_id IN ({",".join("?" * len(bucket_track_ids))})
            """,
            (playlist_id, *bucket_track_ids),
        )
        existing_ids = {row["track_id"] for row in existing_cursor.fetchall()}

        # Filter to new tracks only
        new_track_ids = [tid for tid in bucket_track_ids if tid not in existing_ids]

        if not new_track_ids:
            return 0

        # Get next position in playlist
        position_cursor = conn.execute(
            "SELECT COALESCE(MAX(position), -1) + 1 as next_position FROM playlist_tracks WHERE playlist_id = ?",
            (playlist_id,),
        )
        next_position = position_cursor.fetchone()["next_position"]

        # Batch insert all new tracks
        conn.executemany(
            "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)",
            [
                (playlist_id, tid, next_position + i)
                for i, tid in enumerate(new_track_ids)
            ],
        )
        conn.commit()

        logger.info(
            f"Bulk synced {len(new_track_ids)} tracks from bucket {bucket_id} to playlist {playlist_id}"
        )
        enqueue_sc_push_bulk_sync(playlist_id)
        return len(new_track_ids)


def sync_track_to_linked_playlist(bucket_id: str, track_id: int) -> bool:
    """Add track to bucket's linked playlist (if linked). Called on bucket assignment.

    Args:
        bucket_id: UUID of the bucket
        track_id: ID of the track to sync

    Returns:
        True if synced (or no link exists), False on error
    """
    with get_db_connection() as conn:
        # Get linked playlist_id
        cursor = conn.execute(
            """
            SELECT l.playlist_id FROM bucket_playlist_links l
            JOIN playlists p ON p.id = l.playlist_id
            WHERE l.bucket_id = ? AND p.type != 'smart'
            """,
            (bucket_id,),
        )
        result = cursor.fetchone()

        if not result:
            # No link, nothing to sync
            return True

        playlist_id = result["playlist_id"]

        # Check if track already in playlist
        existing_cursor = conn.execute(
            """
            SELECT track_id FROM playlist_tracks
            WHERE playlist_id = ? AND track_id = ?
            """,
            (playlist_id, track_id),
        )
        if existing_cursor.fetchone():
            # Already present, nothing to do
            return True

        # Get next position
        position_cursor = conn.execute(
            """
            SELECT COALESCE(MAX(position), -1) + 1 as next_position
            FROM playlist_tracks
            WHERE playlist_id = ?
            """,
            (playlist_id,),
        )
        next_position = position_cursor.fetchone()["next_position"]

        # Add track to playlist
        conn.execute(
            """
            INSERT INTO playlist_tracks (playlist_id, track_id, position)
            VALUES (?, ?, ?)
            """,
            (playlist_id, track_id, next_position),
        )
        conn.commit()

        logger.info(
            f"Synced track {track_id} to linked playlist {playlist_id} (bucket {bucket_id})"
        )
        enqueue_sc_push_add(playlist_id, track_id)
        return True


def unsync_track_from_linked_playlist(bucket_id: str, track_id: int) -> bool:
    """Remove track from bucket's linked playlist (if linked). Called on bucket unassignment.

    Args:
        bucket_id: UUID of the bucket
        track_id: ID of the track to unsync

    Returns:
        True if unsynced (or no link exists), False on error
    """
    with get_db_connection() as conn:
        # Get linked playlist_id
        cursor = conn.execute(
            """
            SELECT l.playlist_id FROM bucket_playlist_links l
            JOIN playlists p ON p.id = l.playlist_id
            WHERE l.bucket_id = ? AND p.type != 'smart'
            """,
            (bucket_id,),
        )
        result = cursor.fetchone()

        if not result:
            # No link, nothing to unsync
            return True

        playlist_id = result["playlist_id"]

        if _held_by_other_linked_bucket(conn, bucket_id, playlist_id, track_id):
            logger.info(
                f"Kept track {track_id} in linked playlist {playlist_id}: another "
                f"bucket linked to it still holds the track (bucket {bucket_id})"
            )
            return True

        # Remove track from playlist
        conn.execute(
            """
            DELETE FROM playlist_tracks
            WHERE playlist_id = ? AND track_id = ?
            """,
            (playlist_id, track_id),
        )
        conn.commit()

        logger.info(
            f"Unsynced track {track_id} from linked playlist {playlist_id} (bucket {bucket_id})"
        )
        enqueue_sc_push_remove(playlist_id, track_id)
        return True


def _held_by_other_linked_bucket(
    conn: sqlite3.Connection, bucket_id: str, playlist_id: int, track_id: int
) -> bool:
    """True if a different bucket (any non-discarded session, parked included)
    that is linked to ``playlist_id`` still holds ``track_id``.

    Hidden rows count too: that bucket would show the track again if it
    returned to its session's playlist, so its membership must survive.
    """
    row = conn.execute(
        """
        SELECT 1
        FROM bucket_tracks bt
        JOIN buckets b ON b.id = bt.bucket_id
        JOIN bucket_sessions s ON s.id = b.session_id
        JOIN bucket_playlist_links bpl ON bpl.bucket_id = b.id
        WHERE bt.track_id = ? AND bpl.playlist_id = ? AND b.id != ?
        AND s.status != 'discarded'
        LIMIT 1
        """,
        (track_id, playlist_id, bucket_id),
    ).fetchone()
    return row is not None


def _session_playlist_id(conn: sqlite3.Connection, bucket_id: str) -> int | None:
    """Playlist being organized by the bucket's session (None if no bucket)."""
    row = conn.execute(
        """
        SELECT s.playlist_id FROM buckets b
        JOIN bucket_sessions s ON s.id = b.session_id
        WHERE b.id = ?
        """,
        (bucket_id,),
    ).fetchone()
    return row["playlist_id"] if row else None


def _hidden_bucket_track_rows(
    conn: sqlite3.Connection, bucket_id: str, playlist_id: int
) -> list[str]:
    """bucket_tracks row ids (bucket order) whose track left the session playlist."""
    rows = conn.execute(
        """
        SELECT bt.id FROM bucket_tracks bt
        WHERE bt.bucket_id = ?
        AND bt.track_id NOT IN (
            SELECT track_id FROM playlist_tracks WHERE playlist_id = ?
        )
        ORDER BY bt.position ASC
        """,
        (bucket_id, playlist_id),
    ).fetchall()
    return [row["id"] for row in rows]


def _move_hidden_rows_to_end(
    conn: sqlite3.Connection, bucket_id: str, playlist_id: int, start: int
) -> None:
    """Renumber hidden rows after the visible ones (keeping their relative
    order) so they never collide with visible positions. Caller commits."""
    hidden = _hidden_bucket_track_rows(conn, bucket_id, playlist_id)
    conn.executemany(
        "UPDATE bucket_tracks SET position = ? WHERE id = ?",
        [(start + i, row_id) for i, row_id in enumerate(hidden)],
    )
