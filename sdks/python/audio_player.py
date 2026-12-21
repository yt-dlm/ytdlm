"""
Example: Generic Python Audio Player & Profile Helper using `ytdlm`
===================================================================
Demonstrates:
  1. Smooth live audio streaming pipe (`open_stream_pipe(..., smooth=True)`)
     that can feed FFmpeg, a local audio device, or a file sink.
  2. Live stream audio listening (`watch_live_pipe(..., smooth=True)`).
  3. Fetching related / up-next recommendations (`get_related`).
  4. Multi-profile management (`list_profiles`, `map_user_profile`,
     `lock_user_profile`, `unlock_user_profile`, `unmap_user_profile`,
     `delete_own_profile`, `delete_profile`).

Usage:
  python sdks/python/audio_player.py stream <url_or_query> [--speed 1.0] [--output out.webm]
  python sdks/python/audio_player.py watchlive <live_url_or_query> [--output live.m4a]
  python sdks/python/audio_player.py related <url_or_query> [--limit 10] [--personalized]
  python sdks/python/audio_player.py profiles
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from typing import Optional

from ytdlm import YtdlmClient


def stream_audio_pipe(
    client: YtdlmClient,
    url_or_query: str,
    *,
    output_path: Optional[str] = None,
    speed: float = 1.0,
    smooth: bool = True,
    profile_id: Optional[str] = None,
    user_id: Optional[str] = None,
) -> int:
    """Streams live WebM/Opus (or fMP4/AAC) audio bytes via `open_stream_pipe`."""
    track = client.get_info(
        url_or_query,
        speed=speed,
        smooth=smooth,
        profile_id=profile_id,
        user_id=user_id,
    )
    print(
        f"[player] Streaming {track.title} - {track.author or 'Unknown'} "
        f"({track.mode}, {track.abr_kbps}kbps, speed={track.speed}x)",
        file=sys.stderr,
    )

    proc = client.open_stream_pipe(
        track.video_id,
        itag=track.itag,
        speed=speed,
        smooth=smooth,
        profile_id=profile_id,
        user_id=user_id,
    )

    total_bytes = 0
    if proc.stdout is None:
        proc.terminate()
        raise RuntimeError("Stream process stdout pipe is unavailable")
    sink = open(output_path, "wb") if output_path else sys.stdout.buffer
    try:
        while True:
            chunk = proc.stdout.read(16 * 1024)
            if not chunk:
                break
            sink.write(chunk)
            sink.flush()
            total_bytes += len(chunk)
    except KeyboardInterrupt:
        pass
    finally:
        if output_path:
            sink.close()
        proc.stdout.close()
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()

    print(f"[player] Streamed {total_bytes} bytes.", file=sys.stderr)
    return total_bytes


def listen_live_pipe(
    client: YtdlmClient,
    url_or_query: str,
    *,
    output_path: Optional[str] = None,
    max_bytes: int = 0,
    smooth: bool = True,
    profile_id: Optional[str] = None,
    user_id: Optional[str] = None,
) -> int:
    """Listens to a live stream via `watch_live_pipe` with optional smooth pacing."""
    proc = client.watch_live_pipe(
        url_or_query,
        smooth=smooth,
        profile_id=profile_id,
        user_id=user_id,
    )

    total_bytes = 0
    if proc.stdout is None:
        proc.terminate()
        raise RuntimeError("Watchlive process stdout pipe is unavailable")
    sink = open(output_path, "wb") if output_path else sys.stdout.buffer
    try:
        while True:
            chunk = proc.stdout.read(16 * 1024)
            if not chunk:
                break
            sink.write(chunk)
            sink.flush()
            total_bytes += len(chunk)
            if max_bytes > 0 and total_bytes >= max_bytes:
                break
    except KeyboardInterrupt:
        pass
    finally:
        if output_path:
            sink.close()
        proc.stdout.close()
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()

    print(f"[watchlive] Received {total_bytes} bytes.", file=sys.stderr)
    return total_bytes


def show_related(
    client: YtdlmClient,
    url_or_query: str,
    *,
    limit: int = 10,
    personalized: bool = False,
    profile_id: Optional[str] = None,
    user_id: Optional[str] = None,
) -> None:
    """Fetches and prints related / up-next tracks."""
    result = client.get_related(
        url_or_query,
        limit=limit,
        personalized=personalized,
        profile_id=profile_id,
        user_id=user_id,
    )
    items = result.get("items", [])
    print(
        f"Seed: {result.get('seedVideoId', url_or_query)} "
        f"(personalized={result.get('personalized', False)}, count={len(items)})"
    )
    for idx, item in enumerate(items, start=1):
        title = item.get("title", "Unknown")
        author = item.get("author", "")
        vid = item.get("videoId", "")
        print(f"  {idx:2d}. {title} - {author} [{vid}]")


def manage_profiles_example(
    client: YtdlmClient,
    *,
    map_user: Optional[str] = None,
    profile_id: Optional[str] = None,
    lock: bool = False,
    delete_own_user: Optional[str] = None,
) -> None:
    """Demonstrates multi-profile listing, user mapping, locking, and scoped deletion."""
    if map_user and profile_id:
        client.map_user_profile(map_user, profile_id)
        if lock:
            client.lock_user_profile(map_user, profile_id)
        print(f"[profiles] Mapped {map_user} -> {profile_id} (locked={lock})")

    if delete_own_user:
        client.delete_own_profile(delete_own_user, profile_id=profile_id)
        print(f"[profiles] Deleted profile owned by {delete_own_user}")

    profiles = client.list_profiles()
    print(json.dumps(profiles, indent=2))


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Generic Python audio player example for ytdlm.")
    parser.add_argument("--server", default=None, help="Optional ytdlm HTTP gateway URL (e.g. http://127.0.0.1:8787)")
    parser.add_argument("--profile", default=None, help="Optional stored profile ID")
    parser.add_argument("--user", default=None, help="Optional mapped user ID")
    parser.add_argument("--no-smooth", action="store_true", help="Disable smooth stream pacing")

    sub = parser.add_subparsers(dest="command", required=True)

    p_stream = sub.add_parser("stream", help="Stream a track through a live subprocess pipe")
    p_stream.add_argument("target", help="YouTube URL, video ID, or search query")
    p_stream.add_argument("--speed", type=float, default=1.0, help="Playback speed (0.10 to 4.00)")
    p_stream.add_argument("--output", default=None, help="Optional output file path (defaults to stdout)")

    p_live = sub.add_parser("watchlive", help="Listen to a live stream through a live pipe")
    p_live.add_argument("target", help="Live stream URL, video ID, or search query")
    p_live.add_argument("--output", default=None, help="Optional output file path (defaults to stdout)")
    p_live.add_argument("--max-bytes", type=int, default=0, help="Optional byte cap for sampling")

    p_rel = sub.add_parser("related", help="Fetch related / up-next recommendations")
    p_rel.add_argument("target", help="Seed YouTube URL, video ID, or search query")
    p_rel.add_argument("--limit", type=int, default=10, help="Max related tracks (1..50)")
    p_rel.add_argument("--personalized", action="store_true", help="Use authenticated recommendations when available")

    p_prof = sub.add_parser("profiles", help="List or manage stored profiles and user mappings")
    p_prof.add_argument("--map-user", default=None, help="Map this user ID to --profile")
    p_prof.add_argument("--lock", action="store_true", help="Lock the mapped user to a single profile")
    p_prof.add_argument("--delete-own-user", default=None, help="Delete the profile owned by this user ID")

    return parser


def main() -> None:
    args = build_parser().parse_args()
    client = YtdlmClient(server_url=args.server, default_itag=251, force_guest=True)
    smooth = not args.no_smooth

    if args.command == "stream":
        stream_audio_pipe(
            client,
            args.target,
            output_path=args.output,
            speed=args.speed,
            smooth=smooth,
            profile_id=args.profile,
            user_id=args.user,
        )
    elif args.command == "watchlive":
        listen_live_pipe(
            client,
            args.target,
            output_path=args.output,
            max_bytes=args.max_bytes,
            smooth=smooth,
            profile_id=args.profile,
            user_id=args.user,
        )
    elif args.command == "related":
        show_related(
            client,
            args.target,
            limit=args.limit,
            personalized=args.personalized,
            profile_id=args.profile,
            user_id=args.user,
        )
    elif args.command == "profiles":
        manage_profiles_example(
            client,
            map_user=args.map_user,
            profile_id=args.profile,
            lock=args.lock,
            delete_own_user=args.delete_own_user,
        )


if __name__ == "__main__":
    main()
