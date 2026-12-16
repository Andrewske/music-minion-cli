"""
Music Minion CLI - Entry point with IPC support

This module serves as the CLI entry point, supporting both interactive mode
and IPC commands for hotkey integration.
"""

import argparse
import os
import sys
from typing import TYPE_CHECKING

from music_minion import ipc

if TYPE_CHECKING:
    from music_minion.domain.library.providers.soundcloud.likes_reconcile import (
        ReconcileReport,
    )


def _format_reconcile_report(report: "ReconcileReport", apply: bool) -> list[str]:
    """Human-readable lines for a ReconcileReport."""
    mode = "APPLIED" if apply else "DRY RUN (pass --apply to write)"
    lines = [
        f"sc-likes-reconcile: {mode}",
        f"  fetched from SoundCloud: {report.fetched}",
        f"  complete: {report.complete} ({report.reason})",
        f"  current sc_likes rows: {report.current}",
        f"  to add: {report.to_add}",
        f"  to remove: {report.to_remove}",
        f"  protected (written mid-fetch): {report.protected}",
        f"  guard: {report.guard or 'none'}",
    ]
    if apply:
        lines.append(f"  added: {report.added}, removed: {report.removed}")
    if report.remove_sample:
        lines.append(f"  sample to remove ({len(report.remove_sample)}):")
        lines.extend(f"    - {name}" for name in report.remove_sample)
    return lines


def run_sc_likes_reconcile(apply: bool = False, force: bool = False) -> int:
    """Reconcile sc_likes with the full SoundCloud likes list. Dry run by default.

    Returns 0 on a complete fetch, 1 when SC isn't authenticated or the fetch
    was incomplete (nothing was deleted).
    """
    from music_minion.domain.library.provider import ProviderConfig
    from music_minion.domain.library.providers import soundcloud
    from music_minion.domain.library.providers.soundcloud.likes_reconcile import (
        reconcile_for_provider,
    )

    state = soundcloud.init_provider(ProviderConfig(name="soundcloud"))
    report = reconcile_for_provider(state, apply=apply, force=force)
    if report is None:
        print("SoundCloud not authenticated; nothing done.")
        return 1
    print("\n".join(_format_reconcile_report(report, apply)))
    return 0 if report.complete else 1


def _format_share_result(result: dict) -> list[str]:
    """Human-readable lines for an export_share() result."""
    lines = [
        f"share: '{result['playlists'][0]['name']}' -> {result['folder']}",
        f"  copied: {result['copied']}",
        *(f"  {p['name']}.m3u8: {p['tracks']} tracks" for p in result["playlists"]),
        *(f"  note: {s}" for s in result["skipped"]),
        *(f"  missing file: {m}" for m in result["missing"]),
    ]
    if result["orphans"]:
        lines.append(f"  {len(result['orphans'])} files no longer in any playlist (kept)")
    return lines


def run_share(target: str | None) -> int:
    """Export shared playlists ([share] in config.toml) into the shared folder.

    target: playlist id or exact name; None exports every configured playlist.
    Returns 0 on success, 1 on any failure.
    """
    from music_minion.core.config import load_config
    from music_minion.domain.playlists.share_export import (
        export_share,
        resolve_share_target,
        share_targets,
    )

    cfg = load_config()
    try:
        ids = [resolve_share_target(target)] if target else share_targets(cfg)
        if not ids:
            print("share: no playlists configured under [share] in config.toml")
            return 1
        for playlist_id in ids:
            print("\n".join(_format_share_result(export_share(playlist_id, cfg))))
    except (LookupError, ValueError, OSError) as e:
        print(f"share failed: {e}")
        return 1
    return 0


def run_locate_opus(folder: str, apply: bool = False) -> int:
    """Run the locate-opus utility to match opus files to MP3 records.

    Args:
        folder: Path to folder containing opus files
        apply: If True, update database; if False, dry run only

    Returns:
        Exit code (0 for success, 1 for failure)
    """
    from music_minion.domain.library.locate_opus import locate_opus_replacements

    dry_run = not apply

    print(f"{'DRY RUN - ' if dry_run else ''}Locating opus replacements in: {folder}")
    print()

    try:
        result = locate_opus_replacements(folder, dry_run=dry_run)

        # Print results
        if result.updated:
            print(
                f"{'Would update' if dry_run else 'Updated'}: {len(result.updated)} tracks"
            )
            for item in result.updated:
                tier = item.get("match_tier", "?")
                reason = item.get("match_reason", "unknown")
                score = item.get("match_score")
                score_str = f" ({score:.0%})" if score else ""
                print(f"  ✓ {item['opus_stem']}")
                print(
                    f"    → Track #{item['matched_track_id']}: {item.get('matched_title', 'Unknown')}"
                )
                print(f"    Match: Tier {tier} ({reason}){score_str}")
            print()

        if result.multiple_matches:
            print(
                f"Multiple matches (needs manual review): {len(result.multiple_matches)}"
            )
            for item in result.multiple_matches:
                tier = item.get("match_tier", "?")
                print(f"  ⚠ {item['opus_stem']}")
                print(f"    Opus title: {item.get('opus_title', 'Unknown')}")
                print(f"    Tier {tier} found {len(item.get('matches', []))} matches:")
                for match in item.get("matches", [])[:3]:
                    score = match.get("score")
                    score_str = f" ({score:.0%})" if score else ""
                    print(
                        f"      - #{match['id']}: {match.get('title', 'Unknown')}{score_str}"
                    )
            print()

        if result.no_match:
            print(f"No match found: {len(result.no_match)}")
            for item in result.no_match:
                print(f"  ✗ {item['opus_stem']}")
                print(f"    Title: {item.get('opus_title', 'Unknown')}")
                print(f"    Reason: {item.get('reason', 'unknown')}")
            print()

        # Summary
        total = (
            len(result.updated) + len(result.multiple_matches) + len(result.no_match)
        )
        print("=" * 50)
        print(f"Total opus files: {total}")
        print(f"  Matched:   {len(result.updated)}")
        print(f"  Ambiguous: {len(result.multiple_matches)}")
        print(f"  No match:  {len(result.no_match)}")

        if dry_run and result.updated:
            print()
            print("Run with --apply to update the database")

        return 0

    except ValueError as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1
    except Exception as e:
        print(f"Unexpected error: {e}", file=sys.stderr)
        import traceback

        traceback.print_exc()
        return 1


def send_web_broadcast_command(command: str) -> int:
    """Send a command via the web backend broadcast endpoint.

    Used for commands like play1/play2 that need to reach the frontend
    via WebSocket (sync_manager), not the IPC server.

    Args:
        command: Command name (without web- prefix)

    Returns:
        Exit code (0 for success, 1 for failure)
    """
    try:
        import requests

        response = requests.post(
            "http://localhost:8642/api/commands/broadcast",
            params={"command": command},
            timeout=5,
        )
        response.raise_for_status()
        print(f"Sent {command} command to web interface")
        return 0
    except Exception as e:
        print(f"Failed to broadcast command: {e}", file=sys.stderr)
        return 1


def send_ipc_command(command: str, args: list) -> int:
    """
    Send a command to running Music Minion instance via IPC.

    Args:
        command: Command name
        args: Command arguments

    Returns:
        Exit code (0 for success, 1 for failure)
    """
    success, message = ipc.send_command(command, args)

    # Server handles notifications - no client-side notifications to avoid duplicates

    # Print message to stdout/stderr
    if success:
        print(message)
        return 0
    else:
        print(message, file=sys.stderr)
        return 1


def main() -> None:
    """Main entry point for the music-minion command."""
    # Create main parser
    parser = argparse.ArgumentParser(
        description="Music Minion - Contextual Music Curation",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )

    # Add global options
    parser.add_argument(
        "--dev",
        action="store_true",
        help="Enable hot-reload for development (requires watchdog)",
    )
    parser.add_argument(
        "--web",
        action="store_true",
        help="Enable web UI (starts backend + frontend dev servers)",
    )

    # Create subparsers for IPC commands
    subparsers = parser.add_subparsers(dest="subcommand", help="Available commands")

    # IPC commands for playback
    subparsers.add_parser("like", help="Like current track")
    subparsers.add_parser("love", help="Love current track")
    subparsers.add_parser("skip", help="Skip current track")

    # IPC commands for web interface control
    subparsers.add_parser("web-playpause", help="Toggle play/pause in web interface")
    subparsers.add_parser(
        "web-winner", help="Select current track A as winner in web interface"
    )
    subparsers.add_parser("web-archive", help="Archive current track in web interface")
    subparsers.add_parser("web-play1", help="Play first track in web interface")
    subparsers.add_parser("web-play2", help="Play second track in web interface")
    subparsers.add_parser(
        "web-seek-pos", help="Seek forward 10 seconds in web interface"
    )
    subparsers.add_parser(
        "web-seek-neg", help="Seek backward 10 seconds in web interface"
    )

    # IPC commands for playlists
    add_parser = subparsers.add_parser("add", help="Add current track to playlist")
    add_parser.add_argument("playlist", nargs="+", help="Playlist name")

    # IPC composite actions (shortcuts)
    subparsers.add_parser(
        "la", help="Like and add to current month playlist (e.g., Nov 25)"
    )
    subparsers.add_parser("nq", help='Add to "Not Quite" playlist')
    subparsers.add_parser("ni", help='Add to "Not Interested" playlist and skip')

    # Utility commands (run directly, not via IPC)
    locate_parser = subparsers.add_parser(
        "locate-opus", help="Find opus files to replace existing MP3 track records"
    )
    locate_parser.add_argument("folder", help="Folder containing opus files to match")
    locate_parser.add_argument(
        "--apply",
        action="store_true",
        help="Actually update database (default: dry run)",
    )

    reconcile_parser = subparsers.add_parser(
        "sc-likes-reconcile",
        help="Drop likes undone on SoundCloud from sc_likes (default: dry run)",
    )
    reconcile_parser.add_argument(
        "--apply", action="store_true", help="Write changes (default: dry run)"
    )
    reconcile_parser.add_argument(
        "--force",
        action="store_true",
        help="Override the empty-fetch and mass-delete guards (never an incomplete fetch)",
    )

    share_parser = subparsers.add_parser(
        "share",
        help="Copy new audio + rewrite M3U8s for playlists under [share] in config.toml",
    )
    share_parser.add_argument(
        "playlist",
        nargs="?",
        help="Playlist id or exact name (default: every configured playlist)",
    )

    # Parse arguments
    args, unknown = parser.parse_known_args()

    # Handle IPC commands
    if args.subcommand:
        if args.subcommand == "like":
            sys.exit(send_ipc_command("like", []))

        elif args.subcommand == "love":
            sys.exit(send_ipc_command("love", []))

        elif args.subcommand == "skip":
            sys.exit(send_ipc_command("skip", []))

        elif args.subcommand == "web-playpause":
            sys.exit(send_ipc_command("web-playpause", []))

        elif args.subcommand == "web-winner":
            # Note: This needs session context to determine winner_id, track IDs, etc.
            # For now, just use IPC as remote comparison verdict needs full session state
            sys.exit(send_ipc_command("web-winner", []))

        elif args.subcommand == "web-archive":
            sys.exit(send_ipc_command("web-archive", []))

        elif args.subcommand == "web-play1":
            sys.exit(send_web_broadcast_command("play1"))

        elif args.subcommand == "web-play2":
            sys.exit(send_web_broadcast_command("play2"))

        elif args.subcommand == "web-seek-pos":
            sys.exit(send_ipc_command("web-seek-pos", []))

        elif args.subcommand == "web-seek-neg":
            sys.exit(send_ipc_command("web-seek-neg", []))

        elif args.subcommand == "add":
            playlist_name = " ".join(args.playlist)
            sys.exit(send_ipc_command("add", [playlist_name]))

        elif args.subcommand == "la":
            # Composite: like_and_add_dated
            sys.exit(send_ipc_command("composite", ["like_and_add_dated"]))

        elif args.subcommand == "nq":
            # Composite: add_not_quite
            sys.exit(send_ipc_command("composite", ["add_not_quite"]))

        elif args.subcommand == "ni":
            # Composite: add_not_interested_and_skip
            sys.exit(send_ipc_command("composite", ["add_not_interested_and_skip"]))

        elif args.subcommand == "locate-opus":
            # Run locate-opus utility directly
            sys.exit(run_locate_opus(args.folder, apply=args.apply))

        elif args.subcommand == "sc-likes-reconcile":
            sys.exit(run_sc_likes_reconcile(apply=args.apply, force=args.force))

        elif args.subcommand == "share":
            sys.exit(run_share(args.playlist))

    # No subcommand - start interactive mode
    if args.dev:
        os.environ["MUSIC_MINION_DEV_MODE"] = "1"
    if args.web:
        os.environ["MUSIC_MINION_WEB_MODE"] = "1"

    # Delegate to main interactive mode
    from .main import interactive_mode

    interactive_mode()


if __name__ == "__main__":
    main()
