"""Read-only comparison snapshot the phone runs its pair picker over (Phase 4c).

Two queries regardless of playlist size: member tracks with their playlist
ratings, then every compared pair touching a member (from ANY playlist, the
server picker's "compared anywhere counts" rule).
"""

import hashlib
import json
import sqlite3
from datetime import UTC, datetime
from typing import Any

from web.backend.library_relpath import (
    compute_library_relpath,
    configured_library_roots,
)

_TRACKS_SQL = """
SELECT t.id, t.title, t.artist, t.duration, t.local_path,
       COALESCE(per.rating, 1500.0) AS rating,
       COALESCE(per.comparison_count, 0) AS comparison_count,
       COALESCE(per.wins, 0) AS wins,
       COALESCE(per.losses, 0) AS losses,
       per.track_id IS NOT NULL AS has_rating
FROM playlist_tracks pt
JOIN tracks t ON t.id = pt.track_id
LEFT JOIN playlist_elo_ratings per
       ON per.track_id = pt.track_id AND per.playlist_id = pt.playlist_id
WHERE pt.playlist_id = ?
ORDER BY pt.position, pt.track_id
"""

# History stores ids as TEXT; CAST so pairs match integer member ids exactly.
_PAIRS_SQL = """
WITH members AS (SELECT track_id FROM playlist_tracks WHERE playlist_id = ?),
     pairs AS (
         SELECT CAST(track_a_id AS INTEGER) AS a, CAST(track_b_id AS INTEGER) AS b
         FROM playlist_comparison_history
     )
SELECT DISTINCT MIN(a, b) AS lo, MAX(a, b) AS hi
FROM pairs
WHERE a IN members OR b IN members
ORDER BY lo, hi
"""


def _track(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "title": row["title"],
        "artist": row["artist"],
        "duration": row["duration"],
        "libraryRelpath": compute_library_relpath(
            row["local_path"], configured_library_roots()
        ),
        "rating": row["rating"],
        "comparisonCount": row["comparison_count"],
        "wins": row["wins"],
        "losses": row["losses"],
        "hasRating": bool(row["has_rating"]),
    }


def _revision(tracks: list[dict[str, Any]], pairs: list[list[int]]) -> str:
    """Content hash: equal revisions mean the phone's copy is still current."""
    body = json.dumps({"tracks": tracks, "pairs": pairs}, sort_keys=True)
    return hashlib.sha256(body.encode()).hexdigest()[:16]


def build_comparison_snapshot(
    conn: sqlite3.Connection, playlist_id: int
) -> dict[str, Any]:
    """Tracks (playlist order) with ratings, compared pairs, revision, generatedAt.

    `hasRating` is false when the track has no playlist_elo_ratings row: the
    server's partner pick sorts by the raw column, where NULL sorts before 0.
    """
    tracks = [_track(r) for r in conn.execute(_TRACKS_SQL, (playlist_id,))]
    pairs = [[r["lo"], r["hi"]] for r in conn.execute(_PAIRS_SQL, (playlist_id,))]
    return {
        "playlistId": playlist_id,
        "revision": _revision(tracks, pairs),
        "generatedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "tracks": tracks,
        "comparedPairs": pairs,
    }
