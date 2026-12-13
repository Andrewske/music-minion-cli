"""One-off (#127): set up the old DJ sets that have a recording but no playlist.

For each set: a manual playlist named after the recording, set_code,
recording_track_id, soundcloud_url, recorded_on (SoundCloud upload date) and
a custom emoji from the SC artwork, tagged on the recording. Also backfills
recorded_on for existing sets that lack it (via their soundcloud_url).

Dry run by default:
    scripts/on-pi.sh scripts/setup_old_sets.py            # show the plan
    scripts/on-pi.sh scripts/setup_old_sets.py --apply    # write it
"""

import re
import sys
import uuid
from typing import Any

import requests

from music_minion.core.config import get_data_dir
from music_minion.core.database import get_db_connection
from music_minion.domain.library.providers.soundcloud.api import _ensure_valid_token
from music_minion.domain.playlists.crud import (
    create_playlist,
    update_playlist_set_metadata,
)
from music_minion.domain.playlists.set_rebuild import ensure_set_emoji
from web.backend.soundcloud_auth import get_web_provider_state

API = "https://api.soundcloud.com"
NEW_SETS = {  # set code -> recording track id (files in EDM/kevinbigfoot/)
    "BN01": 152672,
    "IOT01": 152673,
    "BHD01": 152674,
    "BHD02": 152675,
    "BHD03": 152676,
    "BHD05": 152678,
}


def user_token() -> str:
    """Kevin's SoundCloud OAuth token (app client credentials 401 since 2026-12)."""
    state = get_web_provider_state()
    token_data = _ensure_valid_token(state)[1] if state else None
    if not token_data:
        raise SystemExit("SoundCloud not authenticated; log in from the web app first")
    return token_data["access_token"]


def sc_get(path: str, token: str, **params: str) -> dict[str, Any]:
    response = requests.get(
        f"{API}{path}",
        params=params,
        headers={"Authorization": f"OAuth {token}"},
        timeout=30,
    )
    response.raise_for_status()
    return response.json()


def permalink(sc_track: dict[str, Any]) -> str:
    """The API's permalink_url carries utm_* tracking params; drop them."""
    return sc_track["permalink_url"].split("?")[0]


def upload_date(sc_track: dict[str, Any]) -> str:
    """'2021/12/10 18:00:00 +0000' or ISO -> '2021-12-10'."""
    return sc_track["created_at"][:10].replace("/", "-")


def recording(track_id: int) -> dict[str, Any]:
    with get_db_connection() as conn:
        row = conn.execute(
            "SELECT id, title, local_path FROM tracks WHERE id = ?", (track_id,)
        ).fetchone()
    if row is None:
        raise SystemExit(f"Recording track {track_id} not found")
    return dict(row)


def sc_id_from_path(local_path: str) -> str:
    match = re.search(r"\[(\d+)\]", local_path)
    if not match:
        raise SystemExit(f"No [soundcloud id] in recording filename: {local_path}")
    return match.group(1)


def save_artwork_emoji(code: str, title: str, artwork_url: str | None) -> str | None:
    """Download the SC artwork as a custom emoji; returns its emoji_id."""
    if not artwork_url:
        print(f"  {code}: no SC artwork, skipping emoji")
        return None
    emoji_id = str(uuid.uuid4())
    image = requests.get(artwork_url.replace("-large.", "-t500x500."), timeout=30)
    image.raise_for_status()
    (get_data_dir() / "custom_emojis" / f"{emoji_id}.jpeg").write_bytes(image.content)
    with get_db_connection() as conn:
        conn.execute(
            "INSERT INTO emoji_metadata (emoji_id, type, file_path, default_name, use_count)"
            " VALUES (?, 'custom', ?, ?, 0)",
            (emoji_id, f"{emoji_id}.jpeg", f"{code} {title}"),
        )
        conn.commit()
    return emoji_id


def existing_playlist(code: str, rec: dict[str, Any]) -> dict[str, Any] | None:
    """The set's playlist, matched by code, recording or name (a run that died
    right after creating it). Several different matches is a conflict to fix by hand."""
    with get_db_connection() as conn:
        rows = conn.execute(
            "SELECT id, name, emoji_id, recorded_on, soundcloud_url FROM playlists"
            " WHERE set_code = ? OR recording_track_id = ?"
            " OR (name = ? AND library = 'local')",
            (code, rec["id"], rec["title"]),
        ).fetchall()
    if len({r["id"] for r in rows}) > 1:
        raise SystemExit(f"{code}: conflicting playlists {[dict(r) for r in rows]}")
    return dict(rows[0]) if rows else None


def create_set_playlist(code: str, rec: dict[str, Any]) -> dict[str, Any]:
    """A local playlist (never a remote SoundCloud one) that is identifiable at once."""
    playlist_id = create_playlist(rec["title"], "manual", library="local")
    update_playlist_set_metadata(
        playlist_id, {"set_code": code, "recording_track_id": rec["id"]}
    )
    return {
        "id": playlist_id,
        "emoji_id": None,
        "recorded_on": None,
        "soundcloud_url": None,
    }


def missing_fields(
    playlist: dict[str, Any], code: str, sc: dict[str, Any]
) -> dict[str, Any]:
    """Only fill what's empty: a hand-corrected recorded_on (BHD01) must survive reruns."""
    fields: dict[str, Any] = {"set_code": code}
    if not playlist["recorded_on"]:
        fields["recorded_on"] = upload_date(sc)
    if not playlist["soundcloud_url"]:
        fields["soundcloud_url"] = permalink(sc)
    return fields


def setup_set(code: str, rec_id: int, token: str, apply: bool) -> None:
    rec = recording(rec_id)
    sc = sc_get(f"/tracks/{sc_id_from_path(rec['local_path'])}", token)
    playlist = existing_playlist(code, rec)
    print(
        f"{code}: '{rec['title']}' recorded {upload_date(sc)} {permalink(sc)}"
        f" -> {'playlist ' + str(playlist['id']) if playlist else 'new playlist'}"
    )
    if not apply:
        return
    playlist = playlist or create_set_playlist(code, rec)
    fields = {**missing_fields(playlist, code, sc), "recording_track_id": rec_id}
    emoji_id = playlist["emoji_id"] or save_artwork_emoji(
        code, rec["title"], sc.get("artwork_url")
    )
    update_playlist_set_metadata(playlist["id"], {**fields, "emoji_id": emoji_id})
    with get_db_connection() as conn:
        ensure_set_emoji(conn, rec_id, emoji_id, playlist["id"])
        conn.commit()


def backfill_recorded_on(token: str, apply: bool) -> None:
    """Existing sets with a soundcloud_url but no recorded_on."""
    with get_db_connection() as conn:
        rows = conn.execute(
            "SELECT id, set_code, soundcloud_url FROM playlists"
            " WHERE set_code IS NOT NULL AND recorded_on IS NULL"
            " AND soundcloud_url IS NOT NULL"
        ).fetchall()
    for row in rows:
        sc = sc_get("/resolve", token, url=row["soundcloud_url"])
        print(
            f"{row['set_code']}: recorded_on {upload_date(sc)} (playlist {row['id']})"
        )
        if apply:
            update_playlist_set_metadata(row["id"], {"recorded_on": upload_date(sc)})


def main() -> None:
    apply = "--apply" in sys.argv
    token = user_token()
    for code, rec_id in NEW_SETS.items():
        setup_set(code, rec_id, token, apply)
    backfill_recorded_on(token, apply)
    print("applied" if apply else "dry run; pass --apply to write")


if __name__ == "__main__":
    main()
