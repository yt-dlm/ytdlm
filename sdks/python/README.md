# ytdlm (Python SDK)

Python client for **[ytdlm](https://github.com/yt-dlm/ytdlm)** — a pure-JavaScript media streaming, audio player, and video downloading engine built on YouTube's SABR UMP transport.

It gives Python apps two low-latency ways to consume audio, raw 20ms Opus frames, livestreams, related tracks, profiles, and downloads with **zero third-party Python dependencies** (standard library only):
- **HTTP gateway & managed daemon mode**: connect to an existing `ytdlm serve` instance, or spawn a local managed daemon in one line with `YtdlmClient.start_daemon()` (supports parsed HTTP byte streams, raw Opus frame streams, profile management, metrics, and timing-safe `X-API-Key` auth).
- **Subprocess pipe mode**: spawns the local `ytdlm` CLI directly and hands you a live `stdout` byte stream (starts in ~200–350ms, no background server required).

## Installation

```bash
pip install ytdlm
```

You also need the Node.js `ytdlm` CLI or HTTP gateway (`Node.js >= 18`):

```bash
npm install -g @ytdlm/ytdlm
```

## Quick Start

### 1. Managed Local Daemon (`YtdlmClient.start_daemon()`)

`YtdlmClient.start_daemon()` launches a local `ytdlm serve --allow-mutations` sidecar bound to an ephemeral port (`port=0`), generates a per-session `YTDLM_API_KEY` passed strictly via process environment variables (never CLI arguments), waits for `GET /health` to pass, and tears the process down automatically when the `with` block exits:

```python
from ytdlm import (
    YtdlmClient,
    YtdlmGatewayError,
    YtdlmPlayabilityError,
    YtdlmProfileError,
)

with YtdlmClient.start_daemon() as client:
    info = client.get_info("aqz-KE-bpKQ", guest_fallback=True)
    print(info.title, info.mode, info.abr_kbps)

    metrics = client.get_metrics()
    print("Active streams:", metrics["activeStreams"], "RSS bytes:", metrics["memoryRssBytes"])
```

If you want manual lifecycle control instead of a context manager, hold the returned `YtdlmDaemon` object (`.client`, `.server_url`, `.api_key`, `.port`) and call `daemon.close()` when finished.

### 2. Parsed HTTP Streams (`open_http_stream`) & Raw Opus Frames (`iter_opus_frames`)

Use `open_http_stream()` when you want a container byte stream (`audio/webm` or `audio/mp4`) together with parsed response headers (`bitrate`, `itag`, `mode`, `duration_ms`, `video_id`, `content_type`, `auth_fallback`, `auth_fallback_reason`):

```python
from ytdlm import YtdlmClient

with YtdlmClient.start_daemon() as client:
    with client.open_http_stream(
        "aqz-KE-bpKQ",
        smooth=True,
        smooth_headroom=1.5,
        smooth_max_speed=2.0,
        guest_fallback=True,
    ) as stream:
        print(
            f"itag={stream.itag} mode={stream.mode} "
            f"bitrate={stream.bitrate} fallback={stream.auth_fallback}"
        )
        first_chunk = stream.read(16384)
        print(f"Read {len(first_chunk)} bytes")
```

Use `iter_opus_frames()` when your audio pipeline consumes raw 20ms Opus packets directly without FFmpeg. It streams from `GET /stream?format=opus-frames` (`application/vnd.ytdlm.opus-frames`), decodes length-prefixed `[uint16 BE][Opus]` frames, skips `0x0000` keepalive markers by default (set `yield_keepalive=True` to receive `b""`), forwards `0xFFFF` JSON control frames (`<= 16 KB`) to `on_control`, stops cleanly on `{"type": "eof"}`, and closes the socket in a `finally` block:

```python
from ytdlm import YtdlmClient

def on_control(msg):
    print("Control frame:", msg)

with YtdlmClient.start_daemon() as client:
    for idx, opus_packet in enumerate(
        client.iter_opus_frames(
            "aqz-KE-bpKQ",
            max_buffer_sec=180,
            guest_fallback=True,
            on_control=on_control,
        )
    ):
        # opus_packet is raw 20ms Opus frame bytes ready for an Opus decoder or RTP sender
        if idx < 3:
            print(f"Frame {idx}: {len(opus_packet)} bytes")
        if idx >= 50:
            break
```

### 3. Subprocess Pipe Mode or External HTTP Gateway

Use `smooth=True` whenever you feed a real-time player or socket that prefers steady packet pacing over bursty downloads. `get_info()`, `get_stream_url()`, and `open_stream_pipe()` also accept optional `webm_only`, `preserve_pitch`, `guest_fallback`, `smooth_headroom`, and `smooth_max_speed` parameters.

```python
from ytdlm import YtdlmClient

# Subprocess pipe mode (no background server needed)
client = YtdlmClient(default_itag=251, force_guest=True)

info = client.get_info("aqz-KE-bpKQ", speed="1,25")
print(info.title, info.duration_sec, info.speed, info.atempo_filter)

proc = client.open_stream_pipe(
    "aqz-KE-bpKQ",
    start_ms=0,
    loop=False,
    speed=1.0,
    smooth=True,
)

# Read paced WebM/Opus chunks directly (e.g., feed into mpv, ffplay, or an audio pipeline)
try:
    chunk = proc.stdout.read(16384)
    print(f"First chunk: {len(chunk)} bytes")
finally:
    proc.terminate()
    proc.wait(timeout=5)
```

If you run `ytdlm serve --port 8787` separately, pass `server_url` (or `gateway_url`) and optional `api_key`:

```python
from ytdlm import YtdlmClient

client = YtdlmClient(
    server_url="http://127.0.0.1:8787",
    api_key=None,  # set if YTDLM_API_KEY is enabled on the gateway
)

# Direct HTTP stream URL (supports seek, speed 0.10..4.00, loop, smooth pacing, and profile/user)
stream_url = client.get_stream_url(
    "aqz-KE-bpKQ",
    start_ms=30000,
    loop=False,
    speed=1.25,
    smooth=True,
    guest_fallback=True,
)
print(stream_url)
```

### 4. Structured Exception Handling

HTTP gateway errors are parsed into typed exceptions inheriting from `YtdlmError`:

- **`YtdlmGatewayError(YtdlmError)`**: base class for HTTP 4xx/5xx gateway responses (`status_code`, `code`, `message`, `payload`).
- **`YtdlmPlayabilityError(YtdlmGatewayError)`**: raised for unplayable tracks (`AGE_RESTRICTED_LOGIN_REQUIRED`, `LOGIN_REQUIRED`, `MEMBERS_ONLY`, `PRIVATE_VIDEO`, `REGION_BLOCKED`, `UNAVAILABLE`, `LIVE_OFFLINE`, `UNPLAYABLE`); exposes `requires_login` and `skip_recommended`.
- **`YtdlmProfileError(YtdlmGatewayError)`**: raised for profile store errors (`PROFILE_NOT_FOUND`, `PROFILE_TOKEN_REVOKED`, `FORBIDDEN_PROFILE_ACCESS`, `USER_MAPPING_LOCKED`, `PROFILE_LIMIT_LOCKED`, `INVALID_PROFILE_ID`, `INVALID_USER_ID`, `AUTH_POLL_TIMEOUT`).

```python
from ytdlm import (
    YtdlmClient,
    YtdlmGatewayError,
    YtdlmPlayabilityError,
    YtdlmProfileError,
)

with YtdlmClient.start_daemon() as client:
    try:
        info = client.get_info("00000000000")
    except YtdlmPlayabilityError as err:
        print(f"Skip track [{err.code}] (requires_login={err.requires_login}): {err.message}")
    except YtdlmProfileError as err:
        print(f"Profile error [{err.code}] HTTP {err.status_code}: {err.message}")
    except YtdlmGatewayError as err:
        print(f"Gateway error HTTP {err.status_code}: {err.message}")
```

### 5. Listen to a Livestream (`watch_live_pipe` / `get_watchlive_url`)

Stream audio from active live broadcasts as continuous spliced fMP4 (`audio/mp4`) with ~200ms startup and constant `O(1)` memory:

```python
from ytdlm import YtdlmClient

client = YtdlmClient(server_url="http://127.0.0.1:8787")

# Option A: live binary stdout pipe
live_proc = client.watch_live_pipe("<live_video_id_or_url>", smooth=True)
try:
    header = live_proc.stdout.read(4096)
    print(f"Received {len(header)} bytes of live fMP4 audio")
finally:
    live_proc.terminate()
    live_proc.wait(timeout=5)

# Option B: HTTP gateway URL for players that accept HTTP streams
live_url = client.get_watchlive_url("<live_video_id_or_url>", smooth=True)
print(live_url)
```

### 6. Fetch Related Tracks (`get_related`)

Build your own radio or auto-queue logic using YouTube recommendations (anonymous Guest mode by default, or opt into personalized results when a profile/user is mapped):

```python
from ytdlm import YtdlmClient

client = YtdlmClient(force_guest=False)

related = client.get_related(
    "aqz-KE-bpKQ",
    limit=10,
    personalized=False,  # set True with profile_id or user_id for personalized mix
)
for item in related.get("items", []):
    print(item["videoId"], "-", item["title"])
```

### 7. Multi-Profile, User Mapping & Metrics Helpers

Manage encrypted OAuth profiles, N:1 user-to-profile mappings, health checks, and gateway metrics directly from Python. Tokens stay encrypted inside the `ytdlm` profile store and are never returned.

When `server_url` is configured (or inside `YtdlmClient.start_daemon()`), profile and mapping helpers call the HTTP gateway directly; otherwise `list_profiles`, `delete_profile`, `delete_own_profile`, `map_user_profile`, `unmap_user_profile`, `lock_user_profile`, and `unlock_user_profile` fall back to the local CLI.

```python
from ytdlm import YtdlmClient

with YtdlmClient.start_daemon() as client:
    # 1. Start TV device-code login over HTTP (returns loginId, userCode, verificationUrl, activateUrl)
    pending = client.start_profile_login(
        label="Studio Account",
        owner_user_id="user_alice",
    )
    print(f"Open {pending['activateUrl']} (or {pending['verificationUrl']}) and enter {pending['userCode']}")

    # After the user authorizes in their browser:
    # completed = client.complete_profile_login(pending["loginId"], max_wait_sec=300)

    # 2. List stored profiles (safe metadata only — never returns raw tokens)
    profiles = client.list_profiles()
    print(profiles)

    # 3. Look up a user's mapped profile (returns None if unmapped / 404 PROFILE_NOT_FOUND)
    mapped = client.get_user_profile("user_alice")
    print("Mapped profile:", mapped)

    # 4. Check OAuth token health for a stored profile
    # health = client.check_profile_health("prof_shared")
    # print(health["ok"], health["status"], health["expiresAt"])

    # 5. Map and lock an app user to a stored profile
    # client.map_user_profile("user_alice", "prof_shared")
    # client.lock_user_profile("user_alice", "prof_shared")
    # client.unlock_user_profile("user_alice")
    # client.unmap_user_profile("user_alice")

    # 6. Self-service deletion: only succeeds if user_alice owns that profile
    # client.delete_own_profile("user_alice", "prof_alice")

    # 7. Admin deletion: revokes OAuth token remotely and cascades unmaps
    # client.delete_profile("prof_shared")

    # 8. Inspect lazy runtime metrics (activeStreams, memoryRssBytes, cacheStats, profiles, activeQueues)
    print(client.get_metrics())
```

### 8. Download Video, Audio, Formats & Playlists

`ytdlm` muxes adaptive video + audio losslessly in pure JavaScript without FFmpeg:

```python
from ytdlm import YtdlmClient

client = YtdlmClient(default_itag=251, force_guest=True)

# Inspect available video/audio formats and quality presets
formats = client.list_formats("aqz-KE-bpKQ")
print([q["label"] for q in formats.get("qualityOptions", [])])

# Fetch playlist metadata and entries
playlist = client.get_playlist("PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf", limit=10)
print(playlist["title"], playlist["count"])

# Download highest-quality video + audio (or cap at 1080p) with subtitles
client.download_video(
    "aqz-KE-bpKQ",
    output_path="./downloads",
    quality="1080p",
    container="auto",
    include_audio=True,
    write_subs=True,
    sub_langs="en",
)

# Download seekable audio file
client.download("aqz-KE-bpKQ", output_path="./downloads/bunny.opus")
```

See [`audio_player.py`](./audio_player.py) for a complete runnable Python example combining audio pipes, livestreaming, related tracks, and multi-profile helpers.

## License & Disclaimer

Released into the public domain under [The Unlicense](https://github.com/yt-dlm/ytdlm/blob/main/LICENSE) ([unlicense.org](https://unlicense.org/)). See [`DISCLAIMER.md`](https://github.com/yt-dlm/ytdlm/blob/main/DISCLAIMER.md) for the full Universal Zero-Responsibility & Zero-Liability Notice.
