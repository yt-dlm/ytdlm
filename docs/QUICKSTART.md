# Quick Start Guide

Copy-paste recipes to get audio streaming, livestream listening, auto-queues, multi-profile auth, and lossless video downloads running in minutes.

All examples below use Creative Commons 3.0 benchmark media (Blender Foundation's *Big Buck Bunny*, `aqz-KE-bpKQ`) or generic placeholders.

---

## 1. Install

Requires **Node.js >= 18.0.0** (zero npm dependencies, zero FFmpeg required for muxing or streaming).

```bash
# Global CLI + HTTP gateway
npm install -g @ytdlm/ytdlm

# Or as a local Node.js library
npm install @ytdlm/ytdlm
```

Optional language SDKs (use the local CLI or `ytdlm serve` HTTP gateway):

```bash
# Python
pip install ytdlm

# Rust
cargo add ytdlm-rs
```

---

## 2. CLI Recipes

### Stream audio with smooth packet pacing (`--smooth`)

```bash
# Pipe WebM/Opus audio straight to ffplay or mpv (~300ms startup)
ytdlm stream "https://www.youtube.com/watch?v=aqz-KE-bpKQ" --smooth | ffplay -i pipe:0 -nodisp

# Drop-in yt-dlp style syntax (also streams live audio to stdout)
ytdlm "ytsearch:Big Buck Bunny Blender Foundation" -f 251 --smooth -o - -q | mpv -

# Change playback speed (0.10x to 4.00x; comma or dot decimals) + tape mode
ytdlm stream "aqz-KE-bpKQ" --speed 0.85 --tape --smooth | ffplay -i pipe:0 -nodisp

# Tune pacer headroom/maxSpeed and enable Guest fallback + transient retry count
ytdlm stream "aqz-KE-bpKQ" --user user_alice --guest-fallback --max-retries 12 \
  --smooth --smooth-headroom 1.5 --smooth-max-speed 2.0 | ffplay -i pipe:0 -nodisp

# Stream raw length-prefixed 20ms Opus frames ([uint16 BE][Opus]) with a 180s cache
ytdlm stream "aqz-KE-bpKQ" --opus-frames --max-buffer-sec 180 > frames.bin
```

### Listen to a live broadcast (`watchlive`)

```bash
# Pure-JS fMP4 live audio splicing (~200ms TTFB, O(1) RAM)
ytdlm watchlive "<live_video_id_or_url>" --smooth | ffplay -i pipe:0 -nodisp

# Record a live audio broadcast to a playable .m4a file
ytdlm watchlive "<live_video_id_or_url>" -o ./live-capture.m4a
```

### Download highest-quality video + audio (zero FFmpeg)

```bash
# Inspect all available resolutions, Premium flags, audio tracks, and captions
ytdlm formats "aqz-KE-bpKQ"

# Download highest available resolution & fps + best audio (pure-JS lossless mux)
ytdlm video "aqz-KE-bpKQ" -o "./downloads/%(title)s [%(resolution)s].%(ext)s"

# Cap at 1080p MP4 (H.264 + AAC) with English SRT subtitles & metadata JSON
ytdlm video "aqz-KE-bpKQ" -Q 1080p --container mp4 \
  --write-subs --sub-langs en --sub-format srt --write-info-json

# Extract RFC 7845 Ogg Opus audio with embedded Vorbis tags
ytdlm audio "aqz-KE-bpKQ" --ogg-opus -o ./music/
```

### Auto-queue & related tracks from the CLI

```bash
# Inspect related tracks (anonymous Guest mode by default)
ytdlm queue related "aqz-KE-bpKQ" -n 5

# Stream a continuous auto-queue capped at 20 tracks with smooth pacing
ytdlm queue stream "aqz-KE-bpKQ" --max-size 20 --smooth | ffplay -i pipe:0 -nodisp
```

### Set up an encrypted multi-profile login & user mapping

```bash
# 1. Start device-code login (prints youtube.com/activate + google.com/device and code)
ytdlm profile login --label "Studio Account"

# 2. List stored profiles (safe metadata only — tokens are never printed)
ytdlm profile list

# 3. Map an application user ID to that profile
ytdlm map set user_alice <profile_id>

# 4. Stream using the mapped user (unlocks 774/141 HQ audio when Premium)
ytdlm stream "aqz-KE-bpKQ" --user user_alice --smooth | ffplay -i pipe:0 -nodisp

# 5. Delete profile (= logout + remote OAuth revoke + cascade unmap)
ytdlm profile delete <profile_id>
```

---

## 3. Node.js Recipes

### Real-time audio stream with smooth pacing, retry backoff & Guest fallback

`ytdlm` handles Node 22/24 large YouTube response headers automatically (`fetchTextLargeHeaders`, 64 KB cap) and retries transient network/HTTP drops with capped exponential backoff (`0.5s -> 1s -> 2s -> 4s -> 8s`):

```javascript
const { streamAudio, setPoTokenProvider } = require('@ytdlm/ytdlm');

// Optional: attach a Proof-of-Origin token generator to mitigate Guest LOGIN_REQUIRED checks
// setPoTokenProvider(async ({ visitorData, videoId }) => generatePoToken(visitorData, videoId));

const stream = streamAudio('aqz-KE-bpKQ', {
  userId: 'user_alice',
  fallbackToGuestOnProfileError: true, // missing/revoked profile -> automatic Guest (251) fallback
  guestFallbackProfileId: null,        // optional rescue profile ID(s) if Guest hits LOGIN_REQUIRED
  maxTransientRetries: 12,             // default: 12 (clamped 1..30)
  maxRetryBackoffMs: 8000,             // default: 8000ms (clamped 500..30000)
  maxRefreshCount: 8,                  // default: 8 (clamped 1..20)
  smooth: { headroom: 1.5, maxSpeed: 2.0 },
  startTimeMs: 0,
  speed: 1.0,
});

stream.on('info', info => {
  console.log(`Playing [${info.mode}] ${info.title} (${info.bitrate} bps)`);
  if (info.authFallback) {
    console.warn(`Auth fallback: ${info.authFallback} (${info.authFallbackReason})`);
  }
});

stream.on('retry', evt => {
  console.warn(`Transient retry #${evt.attempt} in ${evt.delayMs}ms: ${evt.reason}`);
});

stream.on('error', err => {
  console.error('Stream failed:', err.code || err.message);
});

// Pipe to an HTTP response, file, decoder, or audio output sink
stream.pipe(process.stdout);
```

### Raw 20ms Opus frames with `OpusFrameStream` + `OpusFrameCache` (`0ms` seek)

Use `createOpusFrameStream()` when your player consumes raw 20ms Opus packets directly without FFmpeg. It buffers up to 180s of frames in `OpusFrameCache`, re-stitches seamlessly across network drops (`restitch`), and supports instant `0ms` seeking within cached audio (`seekInCache`):

```javascript
const { createOpusFrameStream } = require('@ytdlm/ytdlm');

const opus = createOpusFrameStream('aqz-KE-bpKQ', {
  maxBufferSec: 180,     // default: 180s lookahead (clamped 5..600)
  keepHistorySec: 30,    // retain 30s of played frames for instant rewind
  paced: false,          // pull mode (set true for monotonic 20ms hrtime pacing)
  fallbackToGuestOnProfileError: true,
});

opus.on('restitch', evt => {
  console.log(`Seamless re-stitch at ${evt.resumeMs}ms (refresh #${evt.refreshCount})`);
});

(async () => {
  const info = await opus.getInfo();
  console.log(`Opus frames ready: ${info.title} (itag ${info.itag})`);

  let count = 0;
  for await (const item of opus) {
    // item = { frame: Buffer, timestampMs, durationMs, byteLength, isSilence }
    if (count === 0) {
      console.log(`First frame: ${item.byteLength}B @ ${item.timestampMs}ms`);
    }
    count++;
    if (count === 50) {
      const rewound = opus.seekInCache(0); // 0ms seek inside cache
      console.log('Rewound to 0ms in cache:', rewound, opus.getCacheStats());
      opus.destroy();
      break;
    }
  }
})();
```

### Continuous `AudioQueue` with auto-skip & personalization toggle

```javascript
const { AudioQueue, streamQueue } = require('@ytdlm/ytdlm');

const queue = new AudioQueue({
  autoQueue: true,     // fetch related tracks when the queue runs dry
  maxSize: 25,         // FIFO cap (set 0 or Infinity for unlimited)
  personalized: false, // toggleable anytime via queue.setPersonalized(true)
  skipLive: true,
  prefetchNext: true,  // warms next track metadata on trackStart (0 audio bytes)
});

queue.enqueue(['aqz-KE-bpKQ']);

const stream = streamQueue(queue, { smooth: true });

stream.on('trackStart', info => {
  console.log(`Now playing: ${info.title} [${info.mode}]`);
});

stream.on('trackSkipped', evt => {
  // Automatically skips age-restricted, members-only, private, or geo-blocked tracks
  console.warn(`Skipped ${evt.videoId} (${evt.code}): ${evt.reason}`);
});

stream.pipe(process.stdout);
```

### Listen to a livestream (`watchLive`)

```javascript
const { watchLive } = require('@ytdlm/ytdlm');

const live = watchLive('<live_video_id_or_url>', {
  smooth: true,
});

live.on('info', info => {
  console.log(`Live audio: ${info.title} (itag ${info.itag})`);
});

live.on('liveSegment', seg => {
  console.log(`Segment #${seg.seq} (${seg.bytes} bytes)`);
});

live.pipe(process.stdout);
```

### Multi-profile store & lossless video download

```javascript
const { ProfileStore, downloadVideo } = require('@ytdlm/ytdlm');

async function main() {
  const store = new ProfileStore({ singleProfilePerUser: false });

  // Device-code login
  const pending = await store.startProfileLogin({
    label: 'Primary Account',
    ownerUserId: 'user_alice',
  });
  console.log(`Open ${pending.activateUrl} (or ${pending.verificationUrl}) and enter: ${pending.userCode}`);
  const profile = await store.completeProfileLogin(pending);
  console.log('Stored encrypted profile:', profile.id);

  // Download highest available video + audio using that user's mapped profile
  const res = await downloadVideo(
    'aqz-KE-bpKQ',
    './downloads/%(title)s [%(resolution)s].%(ext)s',
    { quality: '1080p', container: 'mp4', userId: 'user_alice' }
  );
  console.log(`Saved ${res.qualityLabel} -> ${res.outputPath}`);

  // Self-service logout/deletion (only succeeds for the profile's owner)
  await store.deleteOwnProfile('user_alice', profile.id);
  store.close();
}

main();
```

See [`sdks/javascript/audio-player.js`](../sdks/javascript/audio-player.js) for a full runnable Node.js example.

---

## 4. HTTP Gateway Recipes (`ytdlm serve`)

Start the read-only HTTP streaming and metadata server:

```bash
ytdlm serve --port 8787 --host 127.0.0.1
```

Test the read-only endpoints with `curl`:

```bash
# Health check (includes activeStreams, uptimeSec, memoryRssBytes, cacheStats) & lazy metrics
curl http://127.0.0.1:8787/health
curl http://127.0.0.1:8787/metrics

# Stream paced audio with custom headroom/maxSpeed (returns audio/webm or audio/mp4)
curl -o sample.webm "http://127.0.0.1:8787/stream?v=aqz-KE-bpKQ&smooth=1&smoothHeadroom=1.5&smoothMaxSpeed=2.0"

# Stream raw 20ms Opus frames ([uint16 BE][Opus], Content-Type: application/vnd.ytdlm.opus-frames)
curl -o frames.bin "http://127.0.0.1:8787/stream?v=aqz-KE-bpKQ&format=opus-frames&maxBufferSec=180"

# Enable per-request Guest fallback on missing/revoked profile (check X-Auth-Fallback headers)
curl -i "http://127.0.0.1:8787/info?v=aqz-KE-bpKQ&profile=missing_prof&guestFallback=1"

# Stream a live broadcast (returns audio/mp4)
curl -o live.m4a "http://127.0.0.1:8787/watchlive?v=<live_video_id_or_url>&smooth=1"

# Fetch related videos
curl "http://127.0.0.1:8787/related?v=aqz-KE-bpKQ&limit=10"

# Inspect all adaptive video/audio formats and chapters
curl "http://127.0.0.1:8787/formats?v=aqz-KE-bpKQ"
```

### Opting into mutating profile, mapping, and queue routes

Mutating HTTP routes (`POST` / `DELETE`, plus `/profiles`, `/users/:userId/profile`, `/mappings`, `/queues`) are **disabled by default** and fail closed unless you provide **both** `YTDLM_ALLOW_MUTATIONS=1` (or `--allow-mutations`) and a non-empty `YTDLM_API_KEY`:

```bash
# PowerShell
$env:YTDLM_ALLOW_MUTATIONS = "1"
$env:YTDLM_API_KEY = "replace-with-a-strong-random-secret"
ytdlm serve --port 8787 --host 127.0.0.1 --allow-mutations
```

```bash
# Start TV device-code login (returns loginId, userCode, verificationUrl, activateUrl)
curl -X POST http://127.0.0.1:8787/profiles/login/start \
  -H "X-API-Key: replace-with-a-strong-random-secret" \
  -H "Content-Type: application/json" \
  -d '{"label":"Studio Account","ownerUserId":"user_alice"}'

# Inspect a user's mapped profile metadata or check a profile's OAuth health
curl -H "X-API-Key: replace-with-a-strong-random-secret" \
  "http://127.0.0.1:8787/users/user_alice/profile"
curl -H "X-API-Key: replace-with-a-strong-random-secret" \
  "http://127.0.0.1:8787/profiles/<profile_id>/health"

# Create a managed queue and stream it with smooth pacing
curl -X POST http://127.0.0.1:8787/queues/room-1 \
  -H "X-API-Key: replace-with-a-strong-random-secret" \
  -H "Content-Type: application/json" \
  -d '{"autoQueue": true, "maxSize": 25, "tracks": ["aqz-KE-bpKQ"]}'

curl -H "X-API-Key: replace-with-a-strong-random-secret" \
  "http://127.0.0.1:8787/queues/room-1/stream?smooth=1" -o room-1.webm
```

---

## 5. Python Recipe (`sdks/python/ytdlm.py`)

```python
from ytdlm import YtdlmClient, YtdlmPlayabilityError

# Launch a managed local HTTP daemon (ephemeral port + session API key via env)
with YtdlmClient.start_daemon() as client:
    # 1. Parsed HTTP byte stream with header metadata
    with client.open_http_stream(
        "aqz-KE-bpKQ",
        smooth=True,
        smooth_headroom=1.5,
        smooth_max_speed=2.0,
        guest_fallback=True,
    ) as stream:
        print(f"Streaming itag={stream.itag} mode={stream.mode} fallback={stream.auth_fallback}")
        first_bytes = stream.read(8192)

    # 2. Raw 20ms Opus frames over HTTP (no FFmpeg)
    for i, frame in enumerate(client.iter_opus_frames("aqz-KE-bpKQ", max_buffer_sec=180)):
        if i >= 20:
            break

    # 3. Livestream URL, related tracks & lazy metrics
    live_url = client.get_watchlive_url("<live_video_id_or_url>", smooth=True)
    related = client.get_related("aqz-KE-bpKQ", limit=5, personalized=False)
    print([item["title"] for item in related.get("items", [])])
    print("Active streams:", client.get_metrics()["activeStreams"])

    # 4. Lossless video download
    client.download_video("aqz-KE-bpKQ", output_path="./downloads", quality="1080p")
```

See [`sdks/python/audio_player.py`](../sdks/python/audio_player.py) and [`sdks/python/README.md`](../sdks/python/README.md).

---

## 6. Java Recipe (`sdks/java/YtdlmClient.java`)

```java
import dev.ytdlm.YtdlmClient;
import java.io.InputStream;

public class QuickStart {
    public static void main(String[] args) throws Exception {
        YtdlmClient client = new YtdlmClient("ytdlm", "http://127.0.0.1:8787", 251, true);

        // HTTP stream URLs for any Java HTTP audio player
        String audioUrl = client.getStreamUrl("aqz-KE-bpKQ", 251, 0L, 1.0);
        String liveUrl = client.getWatchLiveUrl("<live_video_id_or_url>", true);

        // Direct binary stdout pipes
        try (InputStream audioIn = client.openStreamPipe("aqz-KE-bpKQ")) {
            byte[] buf = audioIn.readNBytes(4096);
            System.out.println("Read audio bytes: " + buf.length);
        }

        Process liveProc = client.openWatchLiveProcess("<live_video_id_or_url>", true);
        liveProc.destroyForcibly();

        // Related tracks, profiles, and lossless video download
        String relatedJson = client.getRelatedJsonViaHttp("aqz-KE-bpKQ", 10, false);
        String profilesJson = client.listProfilesJsonViaCli();
        client.downloadVideoViaCli("aqz-KE-bpKQ", "./downloads", "highest", true);
    }
}
```

---

## 7. Rust Recipe (`sdks/rust/src/lib.rs`)

```rust
use tokio::io::AsyncReadExt;
use ytdlm_rs::YtdlmClient;

pub async fn run_demo() -> std::io::Result<()> {
    let client = YtdlmClient::default().try_with_server_url("http://127.0.0.1:8787")?;

    // 1. Spawn a live WebM/Opus audio stream pipe
    let mut child = client.spawn_stream("aqz-KE-bpKQ", 0)?;
    if let Some(mut stdout) = child.stdout.take() {
        let mut buf = [0u8; 4096];
        let n = stdout.read(&mut buf).await?;
        println!("Audio pipe bytes: {n}");
    }
    let _ = child.kill().await;

    // 2. Livestream URL & subprocess pipe with smooth pacing
    let live_url = client.get_watchlive_url("<live_video_id_or_url>", true);
    println!("Live URL: {live_url}");
    let mut live_child = client.spawn_watchlive("<live_video_id_or_url>", true)?;
    let _ = live_child.kill().await;

    // 3. Profiles & lossless video download
    let profiles = client.list_profiles_json().await?;
    println!("Profiles: {profiles}");
    client.download_video("aqz-KE-bpKQ", "./downloads", "highest", true).await?;
    Ok(())
}
```

---

## 8. Running the Test Suite

```bash
# Deterministic offline unit & security tests (zero network calls)
npm run test:offline
# Equivalent: node test/verify.js --offline

# Full offline + CI-aware live integration suite
npm test

# Live verification using a stored OAuth profile (useful on Guest-restricted networks)
node test/verify.js --live --profile-id <profile_id>
```

---

## Next Steps

- Multi-profile encryption, user mapping, locks, Guest fallback, and HTTP security: **[Profiles & Security Guide](./PROFILES_AND_SECURITY.md)**
- Auto-queue, playability skipping, livestream splicing, smooth pacing, `OpusFrameStream`, and RAM profile: **[Queue, WatchLive & Smooth Streaming Guide](./QUEUE_WATCHLIVE_SMOOTH.md)**
