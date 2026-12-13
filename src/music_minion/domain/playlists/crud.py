"""
Playlist management for Music Minion CLI
Functional approach with explicit state passing
"""

import json
from sqlite3 import Connection
from typing import Any, Optional

from loguru import logger

from music_minion.core.database import get_db_connection

from . import sync


def _insert_playlist(
    conn: Connection, name: str, playlist_type: str, description: Optional[str], library: str
) -> int:
    """Insert a playlist row and return its id (raises ValueError on duplicate)."""
    try:
        cursor = conn.execute(
            "INSERT INTO playlists (name, type, description, library) VALUES (?, ?, ?, ?)",
            (name, playlist_type, description, library),
        )
        conn.commit()
        return cursor.lastrowid
    except Exception as e:
        if "UNIQUE constraint failed" in str(e):
            raise ValueError(f"Playlist '{name}' already exists in {library} library")
        raise


def create_playlist(
    name: str,
    playlist_type: str,
    description: Optional[str] = None,
    conn: Optional[Connection] = None,
    library: Optional[str] = None,
) -> int:
    """
    Create a new playlist in `library`, or the current active library when omitted.

    If active library is SoundCloud/Spotify, automatically creates a remote playlist
    and links it to the local playlist.

    Args:
        name: Playlist name (must be unique within library)
        playlist_type: 'manual' or 'smart'
        description: Optional description
        conn: Optional shared connection for the insert. If None, opens its own.
        library: Target library; defaults to the active library.

    Returns:
        Playlist ID

    Raises:
        ValueError: If playlist name already exists in this library or type is invalid
    """
    if playlist_type not in ["manual", "smart"]:
        raise ValueError(
            f"Invalid playlist type: {playlist_type}. Must be 'manual' or 'smart'"
        )

    active_library = library or sync.get_active_library()

    if conn is not None:
        playlist_id = _insert_playlist(conn, name, playlist_type, description, active_library)
    else:
        with get_db_connection() as c:
            playlist_id = _insert_playlist(c, name, playlist_type, description, active_library)

    # If active library is SoundCloud, create remote playlist and link it
    if active_library == "soundcloud":
        logger.info(
            f"Active library is SoundCloud, creating remote playlist for '{name}'"
        )
        success, soundcloud_id, error = sync._ensure_soundcloud_playlist_linked(
            playlist_id, name
        )
        if not success:
            logger.warning(f"Failed to create SoundCloud playlist: {error}")
            # Don't fail - local playlist was created successfully

    return playlist_id


def update_playlist_track_count(playlist_id: int) -> None:
    """Update the track_count field for a playlist (works for both types).

    NOTE: playlists.track_count is NOT authoritative for display. All listing
    queries (get_all_playlists, get_playlists_sorted_by_recent) compute the
    count live from playlist_tracks. This column is kept only for SoundCloud
    change-detection and incremental add/remove bookkeeping; it may drift and
    that is intentionally tolerated.
    """
    with get_db_connection() as conn:
        cursor = conn.execute(
            "SELECT COUNT(*) as count FROM playlist_tracks WHERE playlist_id = ?",
            (playlist_id,),
        )
        count = cursor.fetchone()["count"]

        conn.execute(
            """
            UPDATE playlists
            SET track_count = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            """,
            (count, playlist_id),
        )
        conn.commit()


def delete_playlist(playlist_id: int, conn: Optional[Connection] = None) -> bool:
    """
    Delete a playlist and all associated data.

    Args:
        playlist_id: ID of playlist to delete
        conn: Optional shared connection. If None, opens its own.

    Returns:
        True if playlist was deleted, False if not found
    """
    def _delete(c: Connection) -> bool:
        # Begin explicit transaction for atomicity
        c.execute("BEGIN")
        try:
            # Delete playlist (CASCADE handles playlist_tracks, filters, active_playlist)
            cursor = c.execute("DELETE FROM playlists WHERE id = ?", (playlist_id,))
            deleted = cursor.rowcount > 0
            c.commit()
            return deleted
        except Exception:
            c.rollback()
            raise

    if conn is not None:
        return _delete(conn)
    with get_db_connection() as c:
        return _delete(c)


def rename_playlist(playlist_id: int, new_name: str) -> bool:
    """
    Rename a playlist.

    Args:
        playlist_id: ID of playlist to rename
        new_name: New name for the playlist

    Returns:
        True if renamed successfully, False if playlist not found

    Raises:
        ValueError: If new name already exists
    """
    with get_db_connection() as conn:
        try:
            cursor = conn.execute(
                """
                UPDATE playlists
                SET name = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
            """,
                (new_name, playlist_id),
            )
            conn.commit()
            return cursor.rowcount > 0
        except Exception as e:
            if "UNIQUE constraint failed" in str(e):
                raise ValueError(f"Playlist '{new_name}' already exists")
            raise


SET_METADATA_FIELDS = (
    "soundcloud_url",
    "recording_track_id",
    "emoji_id",
    "set_code",
    "recorded_on",
)


def update_playlist_set_metadata(
    playlist_id: int, fields: dict[str, Any]
) -> dict[str, Any] | None:
    """Set DJ-set metadata (SET_METADATA_FIELDS).

    Only keys present in ``fields`` are written; None clears a column.
    Returns the updated playlist row, or None if the playlist doesn't exist.

    Raises:
        ValueError: On an unknown field name, or a set_code change on a set
            that already has entries (their COMMENTs carry the old code).
        sqlite3.IntegrityError: If recording_track_id names no track, or
            set_code is already another playlist's.
    """
    unknown = set(fields) - set(SET_METADATA_FIELDS)
    if unknown:
        raise ValueError(f"Unknown playlist set metadata fields: {sorted(unknown)}")
    with get_db_connection() as conn:
        if "set_code" in fields:
            _guard_set_code_change(conn, playlist_id, fields["set_code"])
        if fields:
            assignments = ", ".join(f"{name} = ?" for name in fields)
            conn.execute(
                f"UPDATE playlists SET {assignments}, updated_at = CURRENT_TIMESTAMP"
                " WHERE id = ?",
                (*fields.values(), playlist_id),
            )
            conn.commit()
        return get_playlist_by_id(playlist_id, conn=conn)


def _guard_set_code_change(conn: Connection, playlist_id: int, new_code: Any) -> None:
    row = conn.execute(
        "SELECT set_code, (SELECT COUNT(*) FROM playlist_tracks WHERE playlist_id = ?)"
        " AS entries FROM playlists WHERE id = ?",
        (playlist_id, playlist_id),
    ).fetchone()
    if row and row["set_code"] and row["set_code"] != new_code and row["entries"]:
        raise ValueError(
            f"Playlist {playlist_id} has {row['entries']} entries tagged "
            f"{row['set_code']}; remove them before changing the set code"
        )


def reorder_playlist_by_elo(playlist_id: int) -> bool:
    """
    Reorder tracks in a playlist by their playlist-specific ELO ratings.

    Highest rated tracks get lowest position numbers (appear first).
    Only works for manual playlists.

    Args:
        playlist_id: Playlist ID to reorder

    Returns:
        True if reordering was successful, False if playlist not found or not manual

    Raises:
        Exception: If database operation fails
    """
    with get_db_connection() as conn:
        # Check if playlist exists and is manual
        cursor = conn.execute(
            "SELECT type FROM playlists WHERE id = ?",
            (playlist_id,),
        )
        row = cursor.fetchone()
        if not row or row["type"] != "manual":
            logger.warning(f"Playlist {playlist_id} not found or not a manual playlist")
            return False

        # Get tracks with their playlist ratings, ordered by rating descending
        cursor = conn.execute(
            """
            SELECT pt.track_id, COALESCE(per.rating, 1500.0) as playlist_rating
            FROM playlist_tracks pt
            LEFT JOIN playlist_elo_ratings per ON pt.track_id = per.track_id
                AND per.playlist_id = ?
            WHERE pt.playlist_id = ?
            ORDER BY playlist_rating DESC, per.comparison_count DESC
        """,
            (playlist_id, playlist_id),
        )

        tracks = cursor.fetchall()
        if not tracks:
            logger.info(f"No tracks found in playlist {playlist_id}")
            return True

        # Update positions based on rating order
        for position, track in enumerate(tracks, 1):
            conn.execute(
                """
                UPDATE playlist_tracks
                SET position = ?
                WHERE playlist_id = ? AND track_id = ?
            """,
                (position, playlist_id, track["track_id"]),
            )

        conn.commit()
        logger.info(
            f"Reordered {len(tracks)} tracks in playlist {playlist_id} by ELO rating"
        )
        return True


def get_all_playlists(
    library: Optional[str] = None, conn: Optional[Connection] = None
) -> list[dict[str, Any]]:
    """
    Get all playlists with metadata for the active library.

    Args:
        library: Library to filter by. If None, uses active library from database.
        conn: Optional shared connection. If None, opens its own.

    Returns:
        List of playlist dicts with id, name, type, description, created_at, updated_at, track_count
    """
    lib = library if library is not None else sync.get_active_library()

    def _query(c: Connection) -> list[dict[str, Any]]:
        cursor = c.execute(
            """
            SELECT
                id,
                name,
                type,
                description,
                (SELECT COUNT(*) FROM playlist_tracks WHERE playlist_id = playlists.id) AS track_count,
                created_at,
                updated_at,
                last_played_at,
                library,
                pin_order,
                soundcloud_playlist_id,
                discovery_source,
                soundcloud_url,
                recording_track_id,
                emoji_id,
                set_code
            FROM playlists
            WHERE library = ?
            ORDER BY (pin_order IS NULL), pin_order, name
        """,
            (lib,),
        )
        return [dict(row) for row in cursor.fetchall()]

    if conn is not None:
        return _query(conn)
    with get_db_connection() as c:
        return _query(c)


def get_playlists_sorted_by_recent(
    library: Optional[str] = None,
) -> list[dict[str, Any]]:
    """
    Get all playlists sorted by recently played/added, filtered by library.

    Sorting logic:
    - For provider playlists (soundcloud, spotify, etc.): Sort by provider_created_at DESC (newest first)
    - For local playlists: Sort by last_played_at DESC, then updated_at DESC

    Args:
        library: Library to filter by. If None, uses active library from database.

    Returns:
        List of playlist dicts with id, name, type, description, track_count, created_at, updated_at, last_played_at
    """
    with get_db_connection() as conn:
        # Get active library if not specified
        if library is None:
            library = sync.get_active_library()

        # Choose sort order based on library type
        if library == "local":
            # Local playlists: Sort by play history
            order_clause = """
                ORDER BY
                    CASE WHEN last_played_at IS NULL THEN 1 ELSE 0 END,
                    last_played_at DESC,
                    updated_at DESC
            """
        else:
            # Provider playlists: Sort by creation date on the provider
            order_clause = """
                ORDER BY
                    CASE WHEN provider_created_at IS NULL THEN 1 ELSE 0 END,
                    provider_created_at DESC
            """

        # Handle 'all' library case - no filtering
        if library == "all":
            where_clause = ""
            params = ()
        else:
            where_clause = "WHERE library = ?"
            params = (library,)

        cursor = conn.execute(
            f"""
            SELECT
                id,
                name,
                type,
                description,
                (SELECT COUNT(*) FROM playlist_tracks WHERE playlist_id = playlists.id) AS track_count,
                created_at,
                updated_at,
                last_played_at,
                provider_created_at,
                library
            FROM playlists
            {where_clause}
            {order_clause}
        """,
            params,
        )
        return [dict(row) for row in cursor.fetchall()]


def get_playlist_by_name(
    name: str, library: Optional[str] = None, conn: Optional[Connection] = None
) -> Optional[dict[str, Any]]:
    """
    Get playlist by name, filtered by library.

    Args:
        name: Playlist name
        library: Library to filter by. If None, uses active library from database.
        conn: Optional shared connection. If None, opens its own.

    Returns:
        Playlist dict or None if not found (includes all columns)
    """
    lib = library if library is not None else sync.get_active_library()

    def _query(c: Connection) -> Optional[dict[str, Any]]:
        cursor = c.execute(
            "SELECT * FROM playlists WHERE name = ? AND library = ?",
            (name, lib),
        )
        row = cursor.fetchone()
        return dict(row) if row else None

    if conn is not None:
        return _query(conn)
    with get_db_connection() as c:
        return _query(c)


def get_playlist_by_id(
    playlist_id: int, conn: Optional[Connection] = None
) -> Optional[dict[str, Any]]:
    """
    Get playlist by ID.

    Args:
        playlist_id: Playlist ID
        conn: Optional shared connection. If None, opens its own.

    Returns:
        Playlist dict or None if not found (includes all columns including provider IDs)
    """
    def _query(c: Connection) -> Optional[dict[str, Any]]:
        cursor = c.execute("SELECT * FROM playlists WHERE id = ?", (playlist_id,))
        row = cursor.fetchone()
        return dict(row) if row else None

    if conn is not None:
        return _query(conn)
    with get_db_connection() as c:
        return _query(c)


def get_playlist_tracks(
    playlist_id: int, conn: Optional[Connection] = None
) -> list[dict[str, Any]]:
    """Get all tracks in a playlist (works for both manual and smart).

    A stale smart playlist is refreshed first, unless the caller passes its
    own connection (it may hold a transaction the refresh would wait on).

    Args:
        playlist_id: Playlist ID
        conn: Optional shared connection. If None, opens its own.
    """
    def _query(c: Connection) -> list[dict[str, Any]]:
        cursor = c.execute(
            """
            SELECT
                t.*,
                pt.position,
                pt.position_ms,
                pt.added_at,
                COALESCE(per.rating, 1500.0) as playlist_elo_rating,
                COALESCE(per.comparison_count, 0) as playlist_elo_comparison_count,
                COALESCE(per.wins, 0) as playlist_elo_wins
            FROM tracks t
            JOIN playlist_tracks pt ON t.id = pt.track_id
            LEFT JOIN playlist_elo_ratings per ON t.id = per.track_id AND per.playlist_id = ?
            WHERE pt.playlist_id = ?
            ORDER BY pt.position
            """,
            (playlist_id, playlist_id),
        )
        return [dict(row) for row in cursor.fetchall()]

    if conn is not None:
        return _query(conn)
    from music_minion.domain.playlists.smart_refresh import refresh_playlist_if_stale

    refresh_playlist_if_stale(playlist_id)
    with get_db_connection() as c:
        return _query(c)


def get_playlist_track_count(playlist_id: int) -> int:
    """Get the number of tracks in a playlist (works for both types)."""
    with get_db_connection() as conn:
        cursor = conn.execute(
            "SELECT COUNT(*) as count FROM playlist_tracks WHERE playlist_id = ?",
            (playlist_id,),
        )
        row = cursor.fetchone()
        return row["count"] if row else 0


def _track_needs_add(c: Connection, playlist_id: int, track_id: int) -> Optional[bool]:
    """Return whether track has a soundcloud_id, or None if already present/missing."""
    cursor = c.execute(
        """
        SELECT soundcloud_id FROM tracks
        WHERE id = ? AND NOT EXISTS (
            SELECT 1 FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?
        )
        """,
        (track_id, playlist_id, track_id),
    )
    row = cursor.fetchone()
    return None if not row else row["soundcloud_id"] is not None


def _add_track_local(c: Connection, playlist_id: int, track_id: int) -> bool:
    """Insert a track into a playlist locally. Returns False if already present."""
    cursor = c.execute(
        "SELECT id FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?",
        (playlist_id, track_id),
    )
    if cursor.fetchone():
        return False  # Already in playlist

    cursor = c.execute(
        "SELECT COALESCE(MAX(position) + 1, 0) as next_position FROM playlist_tracks WHERE playlist_id = ?",
        (playlist_id,),
    )
    next_position = cursor.fetchone()["next_position"]
    c.execute(
        "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)",
        (playlist_id, track_id, next_position),
    )
    c.execute(
        "UPDATE playlists SET updated_at = CURRENT_TIMESTAMP, track_count = track_count + 1 WHERE id = ?",
        (playlist_id,),
    )
    c.commit()
    logger.info(f"Successfully added track {track_id} to local database")
    return True


def add_track_to_playlist(
    playlist_id: int, track_id: int, conn: Optional[Connection] = None
) -> bool:
    """
    Add a track to a manual playlist.

    Args:
        playlist_id: Playlist ID
        track_id: Track ID to add
        conn: Optional shared connection for the local DB path. If None, opens its own.
            The SoundCloud sync path manages its own connections regardless.

    Returns:
        True if added successfully, False if already in playlist or playlist not found

    Raises:
        ValueError: If trying to add to a smart playlist
    """
    playlist = get_playlist_by_id(playlist_id, conn=conn)
    if not playlist:
        return False
    if playlist["type"] != "manual":
        raise ValueError("Cannot manually add tracks to smart playlists")

    if conn is not None:
        has_soundcloud_id = _track_needs_add(conn, playlist_id, track_id)
    else:
        with get_db_connection() as c:
            has_soundcloud_id = _track_needs_add(c, playlist_id, track_id)
    if has_soundcloud_id is None:
        return False  # Already in playlist or track doesn't exist

    # If this needs SoundCloud sync and track is on SoundCloud, sync FIRST
    if sync.should_sync_to_soundcloud(playlist_id) and has_soundcloud_id:
        logger.info(f"Adding track {track_id} to SoundCloud playlist {playlist_id}")
        success, error = sync.add_track_to_soundcloud_playlist(playlist_id, track_id)
        if not success:
            logger.error(f"Failed to add track to SoundCloud: {error}")
            return False
        logger.info(f"Successfully added track {track_id} to SoundCloud and database")
        return True

    # Local-only playlist or local-only track: update database only
    if conn is not None:
        return _add_track_local(conn, playlist_id, track_id)
    with get_db_connection() as c:
        return _add_track_local(c, playlist_id, track_id)


def _track_in_playlist_has_sc(c: Connection, playlist_id: int, track_id: int) -> Optional[bool]:
    """Return whether an in-playlist track has a soundcloud_id, or None if not present."""
    cursor = c.execute(
        """
        SELECT soundcloud_id FROM tracks
        WHERE id = ? AND EXISTS (
            SELECT 1 FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?
        )
        """,
        (track_id, playlist_id, track_id),
    )
    row = cursor.fetchone()
    return None if not row else row["soundcloud_id"] is not None


def _remove_track_local(c: Connection, playlist_id: int, track_id: int) -> bool:
    """Delete a track from a playlist locally and resequence positions."""
    c.execute("BEGIN")
    try:
        cursor = c.execute(
            "DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?",
            (playlist_id, track_id),
        )
        if cursor.rowcount == 0:
            c.rollback()
            return False  # Track wasn't in playlist

        # Reorder remaining tracks to fill gap (O(n) instead of O(n²))
        cursor = c.execute(
            "SELECT id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position",
            (playlist_id,),
        )
        remaining_track_ids = [row["id"] for row in cursor.fetchall()]
        for new_position, playlist_track_id in enumerate(remaining_track_ids):
            c.execute(
                "UPDATE playlist_tracks SET position = ? WHERE id = ?",
                (new_position, playlist_track_id),
            )
        c.execute(
            "UPDATE playlists SET updated_at = CURRENT_TIMESTAMP, track_count = track_count - 1 WHERE id = ?",
            (playlist_id,),
        )
        c.commit()
        logger.info(f"Successfully removed track {track_id} from local database")
        return True
    except Exception:
        c.rollback()
        raise


def remove_track_from_playlist(
    playlist_id: int, track_id: int, conn: Optional[Connection] = None
) -> bool:
    """
    Remove a track from a manual playlist.

    Args:
        playlist_id: Playlist ID
        track_id: Track ID to remove
        conn: Optional shared connection for the local DB path. If None, opens its own.
            The SoundCloud sync path manages its own connections regardless.

    Returns:
        True if removed successfully, False if not in playlist

    Raises:
        ValueError: If trying to remove from a smart playlist
    """
    playlist = get_playlist_by_id(playlist_id, conn=conn)
    if not playlist:
        return False
    if playlist["type"] != "manual":
        raise ValueError("Cannot manually remove tracks from smart playlists")

    logger.info(f"Removing track {track_id} from playlist {playlist_id}")

    # Check if this needs SoundCloud sync (SoundCloud-first approach)
    if sync.should_sync_to_soundcloud(playlist_id):
        if conn is not None:
            has_soundcloud_id = _track_in_playlist_has_sc(conn, playlist_id, track_id)
        else:
            with get_db_connection() as c:
                has_soundcloud_id = _track_in_playlist_has_sc(c, playlist_id, track_id)
        if has_soundcloud_id is None:
            return False  # Track not in playlist

        # If track is on SoundCloud, sync there FIRST
        if has_soundcloud_id:
            logger.info(f"Removing track {track_id} from SoundCloud playlist {playlist_id}")
            success, error = sync.remove_track_from_soundcloud_playlist(playlist_id, track_id)
            if not success:
                logger.error(f"Failed to remove track from SoundCloud: {error}")
                return False
            logger.info(f"Successfully removed track {track_id} from SoundCloud and database")
            return True

    # Local-only playlist or local-only track: update database only
    if conn is not None:
        return _remove_track_local(conn, playlist_id, track_id)
    with get_db_connection() as c:
        return _remove_track_local(c, playlist_id, track_id)


def reorder_playlist_track(playlist_id: int, from_pos: int, to_pos: int) -> bool:
    """
    Reorder a track within a playlist.

    Args:
        playlist_id: Playlist ID
        from_pos: Current position (0-indexed)
        to_pos: Target position (0-indexed)

    Returns:
        True if reordered successfully, False if positions invalid
    """
    with get_db_connection() as conn:
        # Begin explicit transaction for atomicity
        conn.execute("BEGIN")
        try:
            # Get all tracks in order
            cursor = conn.execute(
                """
                SELECT id, position FROM playlist_tracks
                WHERE playlist_id = ?
                ORDER BY position
            """,
                (playlist_id,),
            )
            tracks = [dict(row) for row in cursor.fetchall()]

            if not tracks or from_pos >= len(tracks) or to_pos >= len(tracks):
                conn.rollback()
                return False

            # Move track from from_pos to to_pos
            track_to_move = tracks.pop(from_pos)
            tracks.insert(to_pos, track_to_move)

            # Update all positions
            for i, track in enumerate(tracks):
                conn.execute(
                    """
                    UPDATE playlist_tracks
                    SET position = ?
                    WHERE id = ?
                """,
                    (i, track["id"]),
                )

            # Update playlist updated_at
            conn.execute(
                """
                UPDATE playlists
                SET updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
            """,
                (playlist_id,),
            )

            conn.commit()
            return True
        except Exception:
            conn.rollback()
            raise


def set_active_playlist(playlist_id: int, conn: Optional[Connection] = None) -> bool:
    """
    Set a playlist as the active playlist for the current library.
    Also updates last_played_at timestamp on the playlist.

    Args:
        playlist_id: Playlist ID to activate
        conn: Optional shared connection. If None, opens its own.

    Returns:
        True if set successfully, False if playlist not found
    """
    # Verify playlist exists and get its library
    playlist = get_playlist_by_id(playlist_id, conn=conn)
    if not playlist:
        return False
    library = playlist["library"]

    def _activate(c: Connection) -> bool:
        c.execute(
            "UPDATE playlists SET last_played_at = CURRENT_TIMESTAMP WHERE id = ?",
            (playlist_id,),
        )
        c.execute(
            """
            INSERT INTO active_playlist (library, playlist_id, activated_at)
            VALUES (?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(library) DO UPDATE SET
                playlist_id = excluded.playlist_id,
                activated_at = excluded.activated_at
        """,
            (library, playlist_id),
        )
        c.commit()
        return True

    if conn is not None:
        return _activate(conn)
    with get_db_connection() as c:
        return _activate(c)


def get_active_playlist(library: Optional[str] = None) -> Optional[dict[str, Any]]:
    """
    Get the currently active playlist for the specified library.

    Args:
        library: Library to get active playlist for. If None, uses active library from database.

    Returns:
        Playlist dict or None if no active playlist
    """
    with get_db_connection() as conn:
        # Get active library if not specified
        if library is None:
            library = sync.get_active_library()

        cursor = conn.execute(
            """
            SELECT p.id, p.name, p.type, p.description, p.created_at, p.updated_at, p.library
            FROM playlists p
            JOIN active_playlist ap ON p.id = ap.playlist_id
            WHERE ap.library = ?
        """,
            (library,),
        )
        row = cursor.fetchone()
        return dict(row) if row else None


def clear_active_playlist(library: Optional[str] = None) -> bool:
    """
    Clear the active playlist for the current library (return to playing all tracks).

    Args:
        library: Library to clear active playlist for. If None, uses active library from database.

    Returns:
        True if cleared, False if no active playlist was set
    """
    with get_db_connection() as conn:
        # Get active library if not specified
        if library is None:
            library = sync.get_active_library()

        cursor = conn.execute(
            "DELETE FROM active_playlist WHERE library = ?", (library,)
        )
        conn.commit()
        return cursor.rowcount > 0


def get_available_playlist_tracks(playlist_id: int) -> list[str]:
    """Get file paths of tracks in a playlist (for playback integration).
    Excludes archived tracks. Works for both manual and smart playlists.
    """
    with get_db_connection() as conn:
        cursor = conn.execute(
            """
            SELECT DISTINCT t.local_path
            FROM tracks t
            JOIN playlist_tracks pt ON t.id = pt.track_id
            LEFT JOIN ratings r ON t.id = r.track_id AND r.rating_type = 'archive'
            WHERE pt.playlist_id = ? AND r.id IS NULL
            ORDER BY pt.position
            """,
            (playlist_id,),
        )
        return [row["local_path"] for row in cursor.fetchall()]


# Playlist Pinning Functions


def pin_playlist(
    playlist_id: int, position: int | None = None, conn: Optional[Connection] = None
) -> bool:
    """
    Pin a playlist to the top of the list.

    Args:
        playlist_id: ID of playlist to pin
        position: Optional position (1-indexed). If None, appends to end of pinned list.
        conn: Optional shared connection. If None, opens its own.

    Returns:
        True if successful
    """
    def _pin(c: Connection) -> bool:
        pos = position
        if pos is None:
            cursor = c.execute(
                "SELECT COALESCE(MAX(pin_order), 0) + 1 FROM playlists WHERE pin_order IS NOT NULL"
            )
            pos = cursor.fetchone()[0]
        c.execute(
            "UPDATE playlists SET pin_order = ? WHERE id = ?", (pos, playlist_id)
        )
        c.commit()
        return True

    if conn is not None:
        return _pin(conn)
    with get_db_connection() as c:
        return _pin(c)


def unpin_playlist(playlist_id: int, conn: Optional[Connection] = None) -> bool:
    """
    Unpin a playlist and reorder remaining pinned playlists.

    Args:
        playlist_id: ID of playlist to unpin
        conn: Optional shared connection. If None, opens its own.

    Returns:
        True if successful
    """
    def _unpin(c: Connection) -> bool:
        cursor = c.execute(
            "SELECT pin_order FROM playlists WHERE id = ?", (playlist_id,)
        )
        row = cursor.fetchone()
        if not row or row[0] is None:
            return False  # Already unpinned

        old_position = row[0]
        c.execute("UPDATE playlists SET pin_order = NULL WHERE id = ?", (playlist_id,))
        c.execute(
            "UPDATE playlists SET pin_order = pin_order - 1 WHERE pin_order > ?",
            (old_position,),
        )
        c.commit()
        return True

    if conn is not None:
        return _unpin(conn)
    with get_db_connection() as c:
        return _unpin(c)


def reorder_pinned_playlist(
    playlist_id: int, new_position: int, conn: Optional[Connection] = None
) -> bool:
    """
    Move a pinned playlist to a new position.

    Args:
        playlist_id: ID of playlist to move
        new_position: New 1-indexed position
        conn: Optional shared connection. If None, opens its own.

    Returns:
        True if successful
    """
    def _reorder(c: Connection) -> bool:
        cursor = c.execute(
            "SELECT pin_order FROM playlists WHERE id = ?", (playlist_id,)
        )
        row = cursor.fetchone()
        if not row or row[0] is None:
            return False  # Not pinned

        old_position = row[0]
        if old_position == new_position:
            return True  # No change needed

        if new_position > old_position:
            c.execute(
                "UPDATE playlists SET pin_order = pin_order - 1 WHERE pin_order > ? AND pin_order <= ?",
                (old_position, new_position),
            )
        else:
            c.execute(
                "UPDATE playlists SET pin_order = pin_order + 1 WHERE pin_order >= ? AND pin_order < ?",
                (new_position, old_position),
            )
        c.execute(
            "UPDATE playlists SET pin_order = ? WHERE id = ?", (new_position, playlist_id)
        )
        c.commit()
        return True

    if conn is not None:
        return _reorder(conn)
    with get_db_connection() as c:
        return _reorder(c)


# Playlist Builder State Functions


def get_playlist_builder_state(playlist_id: int) -> Optional[dict[str, Any]]:
    """Get saved builder state for a playlist.

    Args:
        playlist_id: Playlist ID

    Returns:
        Dict with scroll_position, sort_field, sort_direction, active_filters (parsed JSON),
        and last_accessed_at, or None if no state exists
    """
    with get_db_connection() as conn:
        cursor = conn.execute(
            "SELECT * FROM playlist_builder_state WHERE playlist_id = ?",
            (playlist_id,),
        )
        row = cursor.fetchone()
        if row:
            result = dict(row)
            # Parse JSON filters
            result["active_filters"] = json.loads(result.get("active_filters", "[]"))
            return result
        return None


def save_playlist_builder_state(
    playlist_id: int,
    scroll_position: int,
    sort_field: str,
    sort_direction: str,
    active_filters: list[dict[str, Any]],
) -> None:
    """Save or update builder state for a playlist (upsert).

    Args:
        playlist_id: Playlist ID
        scroll_position: Current scroll position in the track list
        sort_field: Field to sort by (e.g., 'artist', 'title', 'bpm')
        sort_direction: Sort direction ('asc' or 'desc')
        active_filters: List of active filter dicts
    """
    filters_json = json.dumps(active_filters)
    with get_db_connection() as conn:
        conn.execute(
            """
            INSERT INTO playlist_builder_state
                (playlist_id, scroll_position, sort_field, sort_direction, active_filters, last_accessed_at)
            VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(playlist_id) DO UPDATE SET
                scroll_position = excluded.scroll_position,
                sort_field = excluded.sort_field,
                sort_direction = excluded.sort_direction,
                active_filters = excluded.active_filters,
                last_accessed_at = CURRENT_TIMESTAMP
        """,
            (playlist_id, scroll_position, sort_field, sort_direction, filters_json),
        )
        conn.commit()


def delete_playlist_builder_state(playlist_id: int) -> bool:
    """Delete builder state for a playlist.

    Note: This is automatically cleaned up when a playlist is deleted due to
    CASCADE constraint. This function is for manual cleanup if needed.

    Args:
        playlist_id: Playlist ID

    Returns:
        True if state was deleted, False if no state existed
    """
    with get_db_connection() as conn:
        cursor = conn.execute(
            "DELETE FROM playlist_builder_state WHERE playlist_id = ?",
            (playlist_id,),
        )
        conn.commit()
        return cursor.rowcount > 0
