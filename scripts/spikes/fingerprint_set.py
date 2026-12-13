"""Spike (#127): can audfprint recover a set's tracklist from its recording?

Indexes the set's known tracks plus era-matched decoys, queries the recording
in overlapping windows, and reports recall/precision against the playlist.
Gate: recall > 70% -> build a "suggested hits" lane; < 50% -> drop it.

Runs on the laptop against a DB snapshot and the local library:
    git clone https://github.com/dpwe/audfprint <dir>   # once
    MUSIC_MINION_DB_PATH=<snapshot> uv run --with docopt --with joblib \\
        scripts/spikes/fingerprint_set.py --set-id 428 --audfprint <dir> [--decoys 2000]
    ... --dry-run   # only print what would be indexed
"""

import argparse
import random
import re
import subprocess
import sys
import tempfile
from pathlib import Path

from music_minion.core.database import get_db_connection
from music_minion.domain.playlists.set_codes import is_candidate_date_ok
from music_minion.domain.playlists.set_rebuild import get_set

WINDOW_S = 15
HOP_S = 5
MATCH_RE = re.compile(
    r"Matched\s+(.+?)\s+.*?as\s+(.+?)\s+at\s+(-?[\d.]+)\s+s.*?with\s+(\d+)\s+of"
)


def load_set(set_id: int) -> tuple[dict, dict[str, int]]:
    """The set row and its tracks as {local_path: track_id}."""
    with get_db_connection() as conn:
        set_row = get_set(set_id, conn)
        if set_row is None:
            sys.exit(f"Playlist {set_id} is not a set")
        rows = conn.execute(
            "SELECT t.id, t.local_path FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id"
            " WHERE pt.playlist_id = ? AND t.local_path IS NOT NULL",
            (set_id,),
        ).fetchall()
        set_row["recording_path"] = conn.execute(
            "SELECT local_path FROM tracks WHERE id = ?",
            (set_row["recording_track_id"],),
        ).fetchone()[0]
    return set_row, {r["local_path"]: r["id"] for r in rows}


def pick_decoys(set_row: dict, truth: dict[str, int], count: int) -> dict[str, int]:
    """Random local tracks the set could have used, excluding its own tracks."""
    from datetime import date

    recorded = (
        date.fromisoformat(set_row["recorded_on"]) if set_row["recorded_on"] else None
    )
    with get_db_connection() as conn:
        rows = conn.execute(
            "SELECT id, local_path, year FROM tracks WHERE local_path LIKE '%/EDM/%'"
            " AND local_path NOT LIKE '%/kevinbigfoot/%'"
        ).fetchall()
    pool = [
        r for r in rows
        if r["local_path"] not in truth and Path(r["local_path"]).exists()
        and is_candidate_date_ok(r["local_path"], r["year"], recorded)
    ]  # fmt: skip
    chosen = random.Random(127).sample(pool, min(count, len(pool)))
    return {r["local_path"]: r["id"] for r in chosen}


def cut_windows(recording: str, duration_s: float, out_dir: Path) -> list[Path]:
    """Mono 11 kHz WAV windows of WINDOW_S every HOP_S."""
    windows = []
    for start in range(0, int(duration_s) - WINDOW_S, HOP_S):
        path = out_dir / f"w{start:05d}.wav"
        subprocess.run(
            ["ffmpeg", "-loglevel", "error", "-ss", str(start), "-t", str(WINDOW_S),
             "-i", recording, "-ac", "1", "-ar", "11025", str(path)],
            check=True,
        )  # fmt: skip
        windows.append(path)
    return windows


def audfprint(tool: Path, *args: str) -> str:
    result = subprocess.run(
        [sys.executable, str(tool / "audfprint.py"), *args],
        check=True,
        capture_output=True,
        text=True,
    )
    return result.stdout


def match_windows(
    tool: Path, dbase: Path, windows: list[Path]
) -> list[tuple[int, str, int]]:
    """(window start s, matched ref path, common hashes) per matched window."""
    out = audfprint(
        tool, "match", "--dbase", str(dbase), "--min-count", "10", *map(str, windows)
    )
    hits = []
    for match in MATCH_RE.finditer(out):
        start = int(Path(match.group(1)).stem[1:])
        hits.append((start, match.group(2), int(match.group(4))))
    return hits


def report(hits: list[tuple[int, str, int]], truth: dict[str, int]) -> None:
    matched = {ref for _, ref, _ in hits}
    true_hits = matched & set(truth)
    recall = len(true_hits) / len(truth) if truth else 0.0
    precision = len(true_hits) / len(matched) if matched else 0.0
    print(f"\nrecall {recall:.0%} ({len(true_hits)}/{len(truth)} set tracks found)")
    print(f"precision {precision:.0%} ({len(matched) - len(true_hits)} false refs)")
    for start, ref, count in sorted(hits):
        mark = "  " if ref in truth else "XX"
        print(f"{mark} {start // 60:3d}:{start % 60:02d}  {count:4d}  {Path(ref).name}")
    print(
        "\nmissed:", *sorted(Path(p).name for p in set(truth) - true_hits), sep="\n  "
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--set-id", type=int, required=True)
    parser.add_argument("--audfprint", type=Path, required=True)
    parser.add_argument("--decoys", type=int, default=2000)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    set_row, truth = load_set(args.set_id)
    decoys = pick_decoys(set_row, truth, args.decoys)
    print(f"{set_row['set_code']}: {len(truth)} set tracks + {len(decoys)} decoys")
    if args.dry_run:
        return
    with tempfile.TemporaryDirectory() as tmp:
        dbase = Path(tmp) / "set.pklz"
        audfprint(args.audfprint, "new", "--dbase", str(dbase), *truth, *decoys)
        windows = cut_windows(
            set_row["recording_path"], set_row["recording_duration"], Path(tmp)
        )
        report(match_windows(args.audfprint, dbase, windows), truth)


if __name__ == "__main__":
    main()
