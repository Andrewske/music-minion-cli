"""Library-relative paths for local tracks (offline mobile playback).

The phone holds a Syncthing copy of the music library and indexes it by path
relative to the library root. `library_relpath` is the join key: the pi's
absolute `local_path` minus the configured root it sits under.

Matching is exact and case-sensitive on purpose. The phone's index is
case-sensitive too, and a path that only matches with a different case (the
`/home/kevin/music/youtube/...` outliers) is not inside the synced folder.
"""

from collections.abc import Iterable, Iterator
from functools import lru_cache

from loguru import logger


def _normalize_root(root: str) -> str:
    """Strip trailing slashes; '/' stays '/'."""
    stripped = root.rstrip("/")
    return stripped or "/"


def _relpath_under(local_path: str, root: str) -> str | None:
    """Relative path of `local_path` under `root`, or None if not inside it."""
    prefix = "/" if root == "/" else root + "/"
    if not local_path.startswith(prefix):
        return None
    rel = local_path[len(prefix) :]
    segments = rel.split("/")
    if not rel or any(seg in ("", ".", "..") for seg in segments):
        return None
    return rel


def compute_library_relpath(local_path: str | None, roots: Iterable[str]) -> str | None:
    """Path of a track relative to the outermost library root that holds it.

    Returns None for empty paths, relative paths, paths outside every root,
    and paths with empty/`.`/`..` segments. The outermost (shortest) root wins
    so nested roots still agree with a phone that picked the top folder.
    """
    if not local_path or not local_path.strip() or not local_path.startswith("/"):
        return None
    normalized = sorted({_normalize_root(r) for r in roots if r}, key=len)
    for root in normalized:
        rel = _relpath_under(local_path, root)
        if rel is not None:
            return rel
    return None


@lru_cache(maxsize=1)
def configured_library_roots() -> tuple[str, ...]:
    """Library roots from config (`music.library_paths`), loaded once per process."""
    from music_minion.core.config import load_config

    roots = tuple(load_config().music.library_paths)
    logger.debug(f"library_relpath roots: {roots}")
    return roots


def with_library_relpath(track: dict, roots: Iterable[str] | None = None) -> dict:
    """Copy of `track` with `library_relpath` set from its `local_path`."""
    resolved = configured_library_roots() if roots is None else tuple(roots)
    return {
        **track,
        "library_relpath": compute_library_relpath(track.get("local_path"), resolved),
    }


def iter_with_library_relpath(
    tracks: Iterable[dict], roots: Iterable[str] | None = None
) -> Iterator[dict]:
    """`with_library_relpath` over many tracks, reading config once."""
    resolved = configured_library_roots() if roots is None else tuple(roots)
    return (with_library_relpath(t, resolved) for t in tracks)
