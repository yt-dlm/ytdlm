"""
Example: Generic Python Audio Player & Profile Helper using `ytdlm`
===================================================================
Demonstrates:
  1. Managed local daemon startup (`YtdlmClient.start_daemon()`).
  2. Binary Opus frame streaming (`iter_opus_frames`) with control-frame handling.
  3. HTTP stream inspection (`open_http_stream`) with `X-Audio-*` and
     `X-Auth-Fallback*` headers plus structured `YtdlmPlayabilityError` handling.
  4. Smooth subprocess pipe streaming (`open_stream_pipe` / `watch_live_pipe`).
  5. Multi-profile management (`list_profiles`, `get_user_profile`,
     `check_profile_health`, `start_profile_login`, `complete_profile_login`,
     `map_user_profile`, `lock_user_profile`, `delete_own_profile`) and metrics.

Usage:
  python sdks/python/audio_player.py opus-frames aqz-KE-bpKQ --max-frames 50
  python sdks/python/audio_player.py http-stream aqz-KE-bpKQ --output out.webm
  python sdks/python/audio_player.py stream aqz-KE-bpKQ [--speed 1.0] [--output out.webm]
  python sdks/python/audio_player.py watchlive <live_url_or_query> [--output live.m4a]
  python sdks/python/audio_player.py related aqz-KE-bpKQ [--limit 10] [--personalized]
  python sdks/python/audio_player.py profiles [--user alice] [--health prof1]
  python sdks/python/audio_player.py metrics
"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import subprocess
import sys
from typing import Any, Dict, Iterator, Optional

from ytdlm import (
    YtdlmClient,
    YtdlmGatewayError,
    YtdlmPlayabilityError,
    YtdlmProfileError,
)


@contextlib.contextmanager
def resolve_client(
    *,
    server_url: Optional[str] = None,
    api_key: Optional[str] = None,
    use_daemon: bool = False,
    guest_fallback: bool = False,
) -> Iterator[YtdlmClient]:
    """Yields a configured `YtdlmClient`, spawning a managed daemon when requested."""
    if server_url:
        yield YtdlmClient(
            server_url=server_url,
            api_key=api_key,
            default_itag=251,
            force_guest=True,
        )
        return
    if use_daemon:
        with YtdlmClient.start_daemon(guest_fallback=guest_fallback) as client:
            print(f"[daemon] Started local gateway at {client.server_url}", file=sys.stderr)
            yield client
        return
    yield YtdlmClient(default_itag=251, force_guest=True)


def stream_audio_pipe(
    client: YtdlmClient,
    url_or_query: str,
    *,
    output_path: Optional[str] = None,
    speed: float = 1.0,
    smooth: bool = True,
    profile_id: Optional[str] = None,
    user_id: Optional[str] = None,
    guest_fallback: bool = False,
) -> int:
    """Streams live WebM/Opus (or fMP4/AAC) audio bytes via `open_stream_pipe`."""
    track = client.get_info(
        url_or_query,
        speed=speed,
        smooth=smooth,
        profile_id=profile_id,
        user_id=user_id,
        guest_fallback=guest_fallback,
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
        guest_fallback=guest_fallback,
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
        print("[player] Stream interrupted.", file=sys.stderr)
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


def stream_http_audio(
    client: YtdlmClient,
    url_or_query: str,
    *,
    output_path: Optional[str] = None,
    speed: float = 1.0,
    smooth: bool = False,
    profile_id: Optional[str] = None,
    user_id: Optional[str] = None,
    guest_fallback: bool = False,
    max_bytes: int = 0,
) -> int:
    """Opens `/stream` over HTTP, inspects parsed headers, and writes audio bytes."""
    total_bytes = 0
    try:
        with client.open_http_stream(
            url_or_query,
            speed=speed,
            smooth=smooth,
            profile_id=profile_id,
            user_id=user_id,
            guest_fallback=guest_fallback,
        ) as stream:
            print(
                f"[http] video={stream.video_id} itag={stream.itag} mode={stream.mode} "
                f"bitrate={stream.bitrate} duration_ms={stream.duration_ms} "
                f"content_type={stream.content_type!r}",
                file=sys.stderr,
            )
            if stream.auth_fallback:
                print(
                    f"[http] Auth fallback active: {stream.auth_fallback} "
                    f"(reason={stream.auth_fallback_reason})",
                    file=sys.stderr,
                )
            sink = open(output_path, "wb") if output_path else sys.stdout.buffer
            try:
                while True:
                    chunk = stream.read(16 * 1024)
                    if not chunk:
                        break
                    sink.write(chunk)
                    sink.flush()
                    total_bytes += len(chunk)
                    if max_bytes > 0 and total_bytes >= max_bytes:
                        break
            except KeyboardInterrupt:
                print("[http] Stream interrupted.", file=sys.stderr)
            finally:
                if output_path:
                    sink.close()
    except YtdlmPlayabilityError as exc:
        print(
            f"[playability] Skipped track: code={exc.code} "
            f"requires_login={exc.requires_login} skip_recommended={exc.skip_recommended}",
            file=sys.stderr,
        )
        return 0

    print(f"[http] Received {total_bytes} bytes.", file=sys.stderr)
    return total_bytes


def stream_opus_frames(
    client: YtdlmClient,
    url_or_query: str,
    *,
    max_frames: int = 0,
    max_buffer_sec: Optional[int] = None,
    profile_id: Optional[str] = None,
    user_id: Optional[str] = None,
    guest_fallback: bool = False,
) -> int:
    """Consumes binary `[uint16 BE][Opus]` frames via `iter_opus_frames`."""
    frame_count = 0
    total_bytes = 0

    def on_control(msg: Dict[str, Any]) -> None:
        print(f"[opus-frames] control: {json.dumps(msg)}", file=sys.stderr)

    try:
        for frame in client.iter_opus_frames(
            url_or_query,
            max_buffer_sec=max_buffer_sec,
            profile_id=profile_id,
            user_id=user_id,
            guest_fallback=guest_fallback,
            on_control=on_control,
        ):
            frame_count += 1
            total_bytes += len(frame)
            if max_frames > 0 and frame_count >= max_frames:
                break
    except KeyboardInterrupt:
        print("[opus-frames] Interrupted.", file=sys.stderr)
    except YtdlmPlayabilityError as exc:
        print(
            f"[playability] Unplayable ({exc.code}): requires_login={exc.requires_login}",
            file=sys.stderr,
        )
        return 0

    print(
        f"[opus-frames] Received {frame_count} Opus packets ({total_bytes} bytes).",
        file=sys.stderr,
    )
    return frame_count


def listen_live_pipe(
    client: YtdlmClient,
    url_or_query: str,
    *,
    output_path: Optional[str] = None,
    max_bytes: int = 0,
    smooth: bool = True,
    profile_id: Optional[str] = None,
    user_id: Optional[str] = None,
    guest_fallback: bool = False,
) -> int:
    """Listens to a live stream via `watch_live_pipe` with optional smooth pacing."""
    proc = client.watch_live_pipe(
        url_or_query,
        smooth=smooth,
        profile_id=profile_id,
        user_id=user_id,
        guest_fallback=guest_fallback,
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
        print("[watchlive] Interrupted.", file=sys.stderr)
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
    guest_fallback: bool = False,
) -> None:
    """Fetches and prints related / up-next tracks."""
    result = client.get_related(
        url_or_query,
        limit=limit,
        personalized=personalized,
        profile_id=profile_id,
        user_id=user_id,
        guest_fallback=guest_fallback,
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
    lookup_user: Optional[str] = None,
    profile_id: Optional[str] = None,
    health_profile_id: Optional[str] = None,
    lock: bool = False,
    delete_own_user: Optional[str] = None,
    start_login: bool = False,
    label: Optional[str] = None,
) -> None:
    """Demonstrates multi-profile listing, lookup, health check, device login, and mapping."""
    try:
        if start_login:
            session = client.start_profile_login(
                profile_id=profile_id,
                label=label,
                owner_user_id=lookup_user,
            )
            print(
                f"[login] Open {session.get('activateUrl') or session.get('verificationUrl')} "
                f"and enter code: {session.get('userCode')}",
                file=sys.stderr,
            )
            completed = client.complete_profile_login(session["loginId"])
            print(json.dumps(completed, indent=2))
            return

        if map_user and profile_id:
            client.map_user_profile(map_user, profile_id)
            if lock:
                client.lock_user_profile(map_user, profile_id)
            print(f"[profiles] Mapped {map_user} -> {profile_id} (locked={lock})")

        if delete_own_user:
            client.delete_own_profile(delete_own_user, profile_id=profile_id)
            print(f"[profiles] Deleted profile owned by {delete_own_user}")

        if lookup_user:
            mapped = client.get_user_profile(lookup_user)
            print(json.dumps({"userId": lookup_user, "profile": mapped}, indent=2))
            return

        if health_profile_id:
            health = client.check_profile_health(health_profile_id)
            print(json.dumps(health, indent=2))
            return

        profiles = client.list_profiles()
        print(json.dumps(profiles, indent=2))
    except YtdlmProfileError as exc:
        print(f"[profiles] Error [{exc.status_code}] {exc.code}: {exc.message}", file=sys.stderr)
        sys.exit(1)


def show_metrics(client: YtdlmClient) -> None:
    """Prints gateway runtime and cache metrics from `GET /metrics`."""
    print(json.dumps(client.get_metrics(), indent=2))


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Generic Python audio player example for ytdlm.")
    parser.add_argument(
        "--server",
        default=None,
        help="Optional ytdlm HTTP gateway URL (e.g. http://127.0.0.1:8787)",
    )
    parser.add_argument(
        "--daemon",
        action="store_true",
        help="Spawn a managed local `ytdlm serve` daemon via YtdlmClient.start_daemon()",
    )
    parser.add_argument("--profile", default=None, help="Optional stored profile ID")
    parser.add_argument("--user", default=None, help="Optional mapped user ID")
    parser.add_argument(
        "--guest-fallback",
        action="store_true",
        help="Fall back to Guest 251 audio when a profile fails or is missing",
    )
    parser.add_argument("--no-smooth", action="store_true", help="Disable smooth stream pacing")

    sub = parser.add_subparsers(dest="command", required=True)

    p_stream = sub.add_parser("stream", help="Stream a track through a live subprocess pipe")
    p_stream.add_argument("target", help="YouTube URL, video ID, or search query")
    p_stream.add_argument("--speed", type=float, default=1.0, help="Playback speed (0.10 to 4.00)")
    p_stream.add_argument("--output", default=None, help="Optional output file path (defaults to stdout)")

    p_http = sub.add_parser("http-stream", help="Stream over HTTP and inspect X-Audio-* headers")
    p_http.add_argument("target", help="YouTube URL, video ID, or search query")
    p_http.add_argument("--speed", type=float, default=1.0, help="Playback speed (0.10 to 4.00)")
    p_http.add_argument("--output", default=None, help="Optional output file path (defaults to stdout)")
    p_http.add_argument("--max-bytes", type=int, default=0, help="Optional byte cap for sampling")

    p_opus = sub.add_parser("opus-frames", help="Iterate binary Opus frames via /stream?format=opus-frames")
    p_opus.add_argument("target", help="YouTube URL, video ID, or search query")
    p_opus.add_argument("--max-frames", type=int, default=0, help="Stop after N Opus frames (0 = until EOF)")
    p_opus.add_argument("--max-buffer-sec", type=int, default=None, help="Server frame cache cap (5..600s)")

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
    p_prof.add_argument("--lookup-user", default=None, help="Look up the profile mapped to this user ID")
    p_prof.add_argument("--health", default=None, help="Check token health for this profile ID")
    p_prof.add_argument("--lock", action="store_true", help="Lock the mapped user to a single profile")
    p_prof.add_argument("--delete-own-user", default=None, help="Delete the profile owned by this user ID")
    p_prof.add_argument("--login", action="store_true", help="Start and complete a device-code login")
    p_prof.add_argument("--label", default=None, help="Optional display label when using --login")

    sub.add_parser("metrics", help="Fetch runtime and cache metrics from GET /metrics")

    return parser


def main() -> None:
    args = build_parser().parse_args()
    smooth = not args.no_smooth
    api_key = os.environ.get("YTDLM_API_KEY")
    needs_http = args.command in ("http-stream", "opus-frames", "metrics") or (
        args.command == "profiles" and getattr(args, "login", False)
    )
    use_daemon = bool(args.daemon or (needs_http and not args.server))

    try:
        with resolve_client(
            server_url=args.server,
            api_key=api_key,
            use_daemon=use_daemon,
            guest_fallback=args.guest_fallback,
        ) as client:
            if args.command == "stream":
                stream_audio_pipe(
                    client,
                    args.target,
                    output_path=args.output,
                    speed=args.speed,
                    smooth=smooth,
                    profile_id=args.profile,
                    user_id=args.user,
                    guest_fallback=args.guest_fallback,
                )
            elif args.command == "http-stream":
                stream_http_audio(
                    client,
                    args.target,
                    output_path=args.output,
                    speed=args.speed,
                    smooth=smooth,
                    profile_id=args.profile,
                    user_id=args.user,
                    guest_fallback=args.guest_fallback,
                    max_bytes=args.max_bytes,
                )
            elif args.command == "opus-frames":
                stream_opus_frames(
                    client,
                    args.target,
                    max_frames=args.max_frames,
                    max_buffer_sec=args.max_buffer_sec,
                    profile_id=args.profile,
                    user_id=args.user,
                    guest_fallback=args.guest_fallback,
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
                    guest_fallback=args.guest_fallback,
                )
            elif args.command == "related":
                show_related(
                    client,
                    args.target,
                    limit=args.limit,
                    personalized=args.personalized,
                    profile_id=args.profile,
                    user_id=args.user,
                    guest_fallback=args.guest_fallback,
                )
            elif args.command == "profiles":
                manage_profiles_example(
                    client,
                    map_user=args.map_user,
                    lookup_user=args.lookup_user or args.user,
                    profile_id=args.profile,
                    health_profile_id=args.health,
                    lock=args.lock,
                    delete_own_user=args.delete_own_user,
                    start_login=args.login,
                    label=args.label,
                )
            elif args.command == "metrics":
                show_metrics(client)
    except YtdlmGatewayError as exc:
        print(f"[ytdlm error] [{exc.status_code}] {exc.code}: {exc.message}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
