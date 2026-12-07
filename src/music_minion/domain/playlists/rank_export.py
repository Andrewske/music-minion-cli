"""Sort a playlist by its comparison ELO, then export it for Serato and PowerAmp.

One action for set prep: after ranking a playlist in comparison mode, order it
best-first and write both the Serato crate (laptop) and the phone M3U8.
"""

from pathlib import Path
from typing import Any

from loguru import logger

from music_minion.core.config import Config
from music_minion.domain.playlists.crud import (
    get_playlist_by_id,
    reorder_playlist_by_elo,
)
from music_minion.domain.playlists.exporters import (
    export_phone_m3u8,
    export_serato_crate,
)


def _require_local_manual(playlist_id: int) -> dict[str, Any]:
    """Fetch the playlist, rejecting ones that can't be reordered or exported."""
    pl = get_playlist_by_id(playlist_id)
    if not pl:
        raise LookupError(f"Playlist {playlist_id} not found")
    if pl["type"] != "manual" or pl.get("library") != "local":
        raise ValueError(
            f"Playlist '{pl['name']}' is {pl.get('library')}/{pl['type']}; "
            "sort + export needs a local manual playlist"
        )
    return pl


def rank_and_export(playlist_id: int, cfg: Config) -> dict[str, Any]:
    """Reorder by playlist ELO (best first), then write crate + phone M3U8.

    Raises:
        LookupError: Playlist not found
        ValueError: Wrong playlist kind, or nothing exportable
    """
    pl = _require_local_manual(playlist_id)
    if not reorder_playlist_by_elo(playlist_id):
        raise ValueError(f"Could not reorder playlist '{pl['name']}'")
    music_root = Path(cfg.syncthing.linux_music_root).expanduser()
    crate_count = export_serato_crate(
        playlist_id, music_root, music_root, syncthing_config=cfg.syncthing
    )
    phone = export_phone_m3u8(playlist_id, music_root)
    crate_path = music_root / "_Serato_" / "Subcrates" / f"{pl['name']}.crate"
    logger.info(
        f"rank_and_export: playlist {playlist_id} '{pl['name']}' -> "
        f"crate {crate_path} ({crate_count}), phone {phone.path} ({phone.exported}, "
        f"{len(phone.skipped)} skipped)"
    )
    return {
        "playlist_id": playlist_id,
        "crate": {"path": str(crate_path), "tracks": crate_count},
        "phone": {
            "path": str(phone.path),
            "tracks": phone.exported,
            "skipped": phone.skipped,
        },
    }
