# ytdlm (Python SDK)

Python client for **[ytdlm](https://github.com/yt-dlm/ytdlm)** — a pure-JavaScript media streaming, audio player, and video downloading engine built on YouTube's SABR UMP transport.

It gives Python apps two low-latency ways to consume audio, livestreams, related tracks, profiles, and downloads:
- **Subprocess pipe mode**: spawns the local `ytdlm` CLI and hands you a live `stdout` byte stream (starts in ~200–350ms).
- **HTTP gateway mode**: talks to a running `ytdlm serve` instance (supports optional `X-API-Key` authentication).

## Installation

```bash
pip install ytdlm
```

You also need the Node.js `ytdlm` CLI or HTTP gateway (`Node.js >= 18`):

```bash
npm install -g @ytdlm/ytdlm
```

## Quick Start

### 1. Stream Audio (Subprocess Pipe or HTTP Gateway)

Use `smooth=True` whenever you feed a real-time player, voice sink, or socket that prefers steady packet pacing over bursty downloads.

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

If you run `ytdlm serve --port 8787`, pass `server_url` (or `gateway_url`) and optional `api_key`:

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
)
print(stream_url)
```

### 2. Listen to a Livestream (`watch_live_pipe` / `get_watchlive_url`)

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

### 3. Fetch Related Tracks (`get_related`)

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

### 4. Multi-Profile & User Mapping Helpers

Manage encrypted OAuth profiles and N:1 user-to-profile mappings directly from Python (tokens stay encrypted inside the `ytdlm` profile store and are never printed):

```python
from ytdlm import YtdlmClient

client = YtdlmClient(force_guest=False)

# List stored profiles (safe metadata only — never returns raw tokens)
profiles = client.list_profiles()
print(profiles)

# Map an app user to a stored profile and optionally lock them to it
client.map_user_profile("user_alice", "prof_shared")
client.lock_user_profile("user_alice", "prof_shared")

# Stream or fetch info using that user's mapped profile
info = client.get_info("aqz-KE-bpKQ", user_id="user_alice")
proc = client.open_stream_pipe("aqz-KE-bpKQ", smooth=True, user_id="user_alice")
proc.terminate()

# Unlock or unmap a user
client.unlock_user_profile("user_alice")
client.unmap_user_profile("user_alice")

# Self-service deletion: only succeeds if user_alice owns that profile
client.delete_own_profile("user_alice", "prof_alice")

# Admin deletion: deletes profile, revokes OAuth token remotely, and cascades unmaps
client.delete_profile("prof_shared")
```

### 5. Download Video, Audio, Formats & Playlists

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
