# Auto-Queue, WatchLive, Smooth Streaming & RAM Guide

This guide covers the five playback subsystems built for long-running audio players, radio streams, real-time Opus pipelines, and concurrent media services:

1. **`AudioQueue` & `QueueManager`** — flexible auto-queueing with FIFO caps, personalization toggles, metadata prefetch, and snapshots.
2. **`PlayabilityError` & automatic track skipping** — keeping continuous playback alive when a track is age-restricted, private, members-only, or unavailable.
3. **`watchLive` / `watchlive`** — pure-JS fMP4 livestream audio splicing (~200ms startup, `O(1)` memory).
4. **`SmoothStreamPacer`** — steady byte-rate pacing for container players (`headroom`, `maxSpeed`, runtime retuning).
5. **`OpusFrameStream` + `OpusFrameCache` & RAM architecture** — raw 20ms Opus frame extraction, 180s frame cache, `0ms` seeking, binary wire framing, and predictable memory bounds at scale.

---

## 1. Auto-Queue (`AudioQueue` & `QueueManager`)

`AudioQueue` manages an ordered track list and optionally refills itself from YouTube related videos (`getRelatedVideos`) whenever the queue runs empty. Pair it with `streamQueue(queue, options)` for seamless continuous playback.

### Three Queue Modes

| Mode | Configuration | Behavior |
| :--- | :--- | :--- |
| **Unlimited Auto-Queue** *(default)* | `{ autoQueue: true, maxSize: 0 }` *(or `Infinity`)* | Refills automatically when empty and accepts any number of enqueued tracks. |
| **Bounded FIFO Cap** | `{ autoQueue: true, maxSize: 25 }` | Enforces a hard limit of `25` items. Calling `enqueue()` evicts oldest items from the front; calling `enqueueNext()` inserts at index `0` and evicts from the tail. Emits `'evicted'` for every dropped track. |
| **Manual / Auto-Queue Off** | `{ autoQueue: false }` | Never fetches related videos. Plays only the tracks you explicitly enqueue and ends cleanly when empty. |

You can switch modes dynamically at runtime:

```javascript
queue.setAutoQueue(false); // stop automatic refills
queue.setMaxSize(15);      // immediately trims excess front items (returns evicted array)
```

### Toggling Personalization Independently of Audio Quality

Personalization (`personalized`) controls **only** whether `getRelatedVideos()` sends the mapped user/profile OAuth token when fetching recommendations. It is completely separate from audio quality authentication (`profileId` / `userId`):

```javascript
const { AudioQueue, streamQueue } = require('@ytdlm/ytdlm');

// Shared Premium profile for 256kbps HQ audio, but anonymous (non-personalized) auto-queue:
const queue = new AudioQueue({
  profileId: 'prof_shared_hq',
  personalized: false,
  maxSize: 30,
});

// Flip personalization on or off at any time without restarting playback:
queue.setPersonalized(true);
console.log('Personalized:', queue.isPersonalized());
```

### Queue Options, Filters & Operations

```javascript
const queue = new AudioQueue({
  autoQueue: true,        // default: true
  maxSize: 0,             // 0 or Infinity = unlimited; >0 = FIFO cap
  personalized: false,    // defaults to true if userId or profileId is set
  userId: null,           // optional mapped user ID
  profileId: null,        // optional explicit profile ID
  profileStore: null,     // optional custom ProfileStore instance
  maxHistory: 200,        // dedup ring buffer size (clamped 10..2000)
  minDurationSec: 30,     // skip related tracks shorter than 30s (0 = no min)
  maxDurationSec: 900,    // skip related tracks longer than 15m (0 = no max)
  skipLive: true,         // skip active livestreams during auto-refill
  prefetchNext: true,     // warm next track metadata on trackStart
  useRadioMix: true,      // include YouTube RD radio mix fallback
  tracks: ['aqz-KE-bpKQ'],
});
```

Available methods:
- **Queue edits**: `enqueue(itemOrItems)`, `enqueueNext(itemOrItems)`, `remove(indexOrVideoId)`, `move(fromIdx, toIdx)`, `shuffle()`, `clear({ clearHistory: false })`
- **Inspection**: `peek()`, `size`, `getItems()`, `getHistory()`, `getState()`
- **Auth & toggles**: `setAutoQueue(bool)`, `isAutoQueueEnabled()`, `setPersonalized(bool)`, `isPersonalized()`, `setMaxSize(n)`, `setUser(userId)`, `setProfile(profileId)`
- **Refill & playback**: `await queue.refill(seedVideoId?)`, `await queue.next()`, `queue.prefetchNextTrack(streamOpts?)`
- **Persistence**: `const snap = queue.snapshot()` and `queue.restore(snap)` (defensive atomic restore — validates the entire snapshot before mutating queue state)

Events emitted by `AudioQueue`: `'enqueued'`, `'evicted'`, `'autoQueued'`, `'next'`, `'cleared'`, `'restored'`.

### Metadata-Only `prefetchNext`

When `prefetchNext: true` (default), `streamQueue()` calls `queue.prefetchNextTrack()` as soon as the current track emits `'trackStart'`. This resolves only the lightweight SABR context for the upcoming track and stores it in the 60-second context LRU cache—cutting the gap between tracks without buffering a single byte of audio early.

### Managing Many Concurrent Sessions (`QueueManager`)

If your server handles multiple rooms, channels, or listeners at once, `QueueManager` tracks queues by session ID and automatically reaps idle queues without leaking timers:

```javascript
const { QueueManager, streamQueue } = require('@ytdlm/ytdlm');

const manager = new QueueManager({
  maxQueues: 500,               // concurrent session cap
  idleTtlMs: 30 * 60 * 1000,    // reap queues inactive for 30 minutes
  defaultQueueOptions: {
    autoQueue: true,
    maxSize: 50,
    prefetchNext: true,
  },
});

const q = manager.getOrCreate('room-42');
q.enqueue('aqz-KE-bpKQ');

const stream = streamQueue(q, { smooth: true });

// Lifecycle helpers: manager.create, get, getOrCreate, has, delete, list, clear, close
manager.on('reaped', sessionId => console.log('Reaped idle queue:', sessionId));
```

`QueueManager`'s idle reaper timer is strictly **lazy** and `.unref()`'d: no interval runs while `manager.size === 0`, and the timer is cleared immediately when the last queue is deleted or `manager.close()` is called.

---

## 2. Automatic Unplayable & Age-Restricted Track Skipping

Real-world playlists and auto-queues frequently hit age-restricted, private, deleted, members-only, or region-blocked videos. `ytdlm` classifies YouTube's `playabilityStatus` into structured `PlayabilityError` instances with `skipRecommended: true`.

### `PLAYABILITY_CODES` Reference

| Code | Trigger | `requiresLogin` | HTTP Gateway Status |
| :--- | :--- | :---: | :---: |
| `AGE_RESTRICTED_LOGIN_REQUIRED` | Age-gated video without a verified logged-in profile | `true` | `403` |
| `LOGIN_REQUIRED` | Video requires an authenticated account | `true` | `403` |
| `MEMBERS_ONLY` | Channel membership paywall | `true` | `403` |
| `PRIVATE_VIDEO` | Video is private | `true` | `403` |
| `REGION_BLOCKED` | Geo-restricted in the server's region | `false` | `422` |
| `UNAVAILABLE` | Removed, deleted, or terminated video | `false` | `422` |
| `LIVE_OFFLINE` | Broadcast ended or target is a VOD passed to `watchLive` | `false` | `422` |
| `UNPLAYABLE` | Generic unplayable / missing streaming data | `false` | `422` |

### Handling `'trackSkipped'` in Continuous Streams

Both `streamContinuous()` and `streamQueue()` automatically catch `PlayabilityError` (or any error with `skipRecommended === true`), emit `'trackSkipped'`, and advance immediately to the next track without breaking the output audio stream:

```javascript
const { AudioQueue, streamQueue } = require('@ytdlm/ytdlm');

const queue = new AudioQueue({ autoQueue: false });
queue.enqueue(['<age_restricted_id>', '00000000000', 'aqz-KE-bpKQ']);

const stream = streamQueue(queue, {
  smooth: true,
  maxConsecutiveSkips: 15, // circuit breaker to prevent infinite skip loops
});

stream.on('trackSkipped', evt => {
  // evt = { target, videoId, code, reason, requiresLogin, playabilityStatus, index }
  console.log(`Auto-skipped ${evt.videoId}: [${evt.code}] ${evt.reason}`);
});

stream.on('trackStart', info => {
  console.log(`Recovered and playing: ${info.title}`);
});
```

Notes:
- If you have an existing `'trackError'` listener from older code, `streamContinuous` still notifies it for backward compatibility; otherwise `'trackSkipped'` handles it cleanly with zero unhandled errors.
- If `maxConsecutiveSkips` tracks fail in a row (default `15`), the stream destroys itself with the last `PlayabilityError` so a broken playlist cannot spin forever.

---

## 3. Livestream Audio (`watchLive` / `watchlive`)

Standard VOD SABR tracks have a fixed duration and WebM clusters. Active YouTube livestreams deliver sequential fragmented MP4 (`fMP4`) segments instead. `watchLive()` (also exported as `watchlive()`) handles live broadcasts in pure JavaScript with **~200ms time-to-first-byte** and **constant `O(1)` memory**.

### How Pure-JS Live fMP4 Splicing Works

1. **Stream resolution (`resolveLiveContext`)**: Resolves live audio via IOS Guest player (`itag 140` AAC ~128k > `139` > highest `audio/mp4`) with authenticated TVHTML5 fallback when a profile/user is provided. If the video is a regular VOD rather than an active broadcast, it throws `PlayabilityError('LIVE_OFFLINE')` unless `{ allowVod: true }` is set.
2. **Continuous ISO BMFF splicing (`parseLiveFmp4Segment`)**:
   - Safely parses 32-bit and 64-bit ISO BMFF boxes (`parseIsoBoxes`).
   - On **segment 0**, emits `ftyp + moov + moof + mdat` and retains only the ~632-byte `ftyp + moov` init header.
   - On **every following segment**, strips duplicate `ftyp`, `moov`, `emsg`, `styp`, and `sidx` boxes, emitting only `moof + mdat`.
   - Rewrites `mfhd.sequence_number` monotonically (`1, 2, 3, ...`) and rebases `traf/tfdt` decode timestamps (both 32-bit v0 and 64-bit BigInt v1) to start at `0n`.
   - The result is one clean, gapless `audio/mp4` stream that `ffplay`, `mpv`, browsers, and media pipelines decode continuously without glitches.
3. **24/7 Resilience**:
   - Classifies transient network and HTTP failures (`isTransientNetworkError` / `isTransientHttpStatus`) with capped exponential backoff (`0.5s -> 1s -> 2s -> 4s -> 8s` + jitter, up to `maxTransientRetries`, default `10`) and emits `'retry'` events.
   - Transparently refreshes expired CDN URLs on HTTP `403` / `410` or every 3 consecutive transient errors (up to `maxRefreshCount`, default `8`).
   - Handles temporary segment gaps (`404` / `204`) with backoff and head-sequence catch-up (`x-head-seqnum`), and forwards `fallbackToGuestOnProfileError`, `guestFallbackProfileId`, and `poTokenProvider`.
   - Ends cleanly (`EOF`) when the livestream finishes and YouTube marks it offline.
   - Caps every fetched segment at `16 MB` and enforces `isAllowedSabrRedirectUrl` on all requests.

> [!NOTE]
> **Why `watchLive` streams fMP4/AAC instead of WebM/Opus**
>
> Empirical probing across YouTube's live InnerTube clients (`TVHTML5`, `IOS`, `WEB`, `WEB_REMIX`, `MWEB`, and `ANDROID`) and live DASH MPDs on both standard 5-second and low-latency 2-second broadcasts confirms that YouTube serves **only fMP4/AAC audio (`itag 140` `mp4a.40.2` ~144kbps and `itag 139` `mp4a.40.5` ~64kbps)** for livestreams—even when VP9 `video/webm` tracks appear in the same response. No native live WebM/Opus audio stream exists from YouTube. Because `ytdlm` avoids FFmpeg and transcoding, `watchLive` splices and delivers this native fMP4/AAC directly in pure JavaScript.

### Usage

```javascript
const { watchLive } = require('@ytdlm/ytdlm');

const stream = watchLive('<live_video_id_or_url>', {
  smooth: true,                        // optional SmoothStreamPacer
  profileId: null,                     // optional for members/age-gated lives
  userId: null,
  fallbackToGuestOnProfileError: true, // optional fallback to Guest on profile error
  maxTransientRetries: 10,             // default: 10
  maxRefreshCount: 8,                  // default: 8
  timeoutMs: 25000,                    // per-segment fetch timeout (clamped 3s..120s)
});

stream.on('info', info => {
  console.log(`Live: ${info.title} (itag ${info.itag}, ${info.mimeType})`);
});

stream.on('liveSegment', ({ seq, bytes, totalBytes }) => {
  console.log(`Live seq ${seq}: +${bytes}B (total ${totalBytes}B)`);
});

stream.pipe(process.stdout);
```

CLI and HTTP equivalents:

```bash
ytdlm watchlive "<live_video_id_or_url>" --smooth | ffplay -i pipe:0 -nodisp
curl "http://127.0.0.1:8787/watchlive?v=<live_video_id_or_url>&smooth=1&smoothHeadroom=1.5" -o live.m4a
```

---

## 4. Smooth Streaming (`SmoothStreamPacer`)

Network transports like SABR UMP and live fMP4 deliver media in periodic bursts (often 64–256 KB at once, followed by a pause). File downloads love bursts, but real-time audio sinks, voice pipelines, and constrained buffers perform far better when packets arrive at a steady cadence.

`SmoothStreamPacer` (`src/smooth-stream.js`) is a zero-dependency Node.js `Transform` stream built on:
- **Monotonic `process.hrtime.bigint()` drift-compensated token bucket** (immune to wall-clock jumps, burst capped at `2 * chunkSize`).
- **Fast-start prebuffer** (`prebufferBytes`, default `24576` bytes) so initial container headers and the first audio frames reach your decoder immediately before steady pacing kicks in.
- **`O(1)` amortized zero-copy queue** (`Buffer[]` + `_headOffset`) with strict upstream backpressure (`maxBufferBytes` cap, resuming upstream once buffered bytes drop below `75%`).
- **Auto bitrate retuning in `pipeSmooth()`**: automatically calls `setBitrate(bitrate, speed)` whenever `'info'` or `'trackStart'` fires (unless `bytesPerSecond` was explicitly pinned), and forwards all stream events (`info`, `trackStart`, `trackEnd`, `trackSkipped`, `trackError`, `loop`, `liveSegment`) plus `.getInfo()` and clean bidirectional teardown.

### Enabling Smooth Streaming

Pass `smooth: true` (or a tuning object) anywhere you create a stream:

```javascript
const {
  streamAudio,
  streamQueue,
  watchLive,
  createSmoothStream,
  pipeSmooth,
} = require('@ytdlm/ytdlm');

// 1. One-line opt-in on any ytdlm stream
const s1 = streamAudio('aqz-KE-bpKQ', { smooth: true });
const s2 = watchLive('<live_id>', { smooth: { intervalMs: 20, prebufferBytes: 16384 } });

// 2. Or wrap any Readable stream manually and retune at runtime
const pacer = createSmoothStream({
  bitrate: 256000,
  intervalMs: 20,
  headroom: 1.5,
  maxSpeed: 2.0,
});
pacer.setSpeed(1.25);
pacer.setHeadroom(2.0);
console.log(pacer.getStats());
// { bufferedBytes, emittedBytes, packetsEmitted, underruns, bytesPerSecond, intervalMs, chunkSize, avgPacketBytes, speed, maxSpeed, effectiveSpeed, headroom }
```

CLI & HTTP opt-in:
- CLI: `--smooth` plus optional `--smooth-headroom <1.0..4.0>` and `--smooth-max-speed <0.1..4.0>` (supported on `stream`, `watchlive`, `queue stream`)
- HTTP: `?smooth=1` plus optional `&smoothHeadroom=<1.0..4.0>&smoothMaxSpeed=<0.1..4.0>` (supported on `/stream`, `/watchlive`, `/queues/:id/stream`)

```bash
# Example: serve an HTTP audio player that lets listeners ramp playback up to 2.0x dynamically
curl "http://127.0.0.1:8787/stream?v=aqz-KE-bpKQ&smooth=1&smoothMaxSpeed=2.0&smoothHeadroom=1.5" -o paced.webm
```

### Pacer Tuning Options

| Option | Default | Clamped Range | What It Controls |
| :--- | :---: | :---: | :--- |
| `bitrate` | `160000` | `> 0` | Target media bitrate in bits/sec (auto-retuned by `pipeSmooth` on `info`/`trackStart`) |
| `speed` | `1.0` | `0.10 .. 4.00` | Playback speed multiplier applied to byte pacing (update anytime with `setSpeed(speed)`) |
| `maxSpeed` | *unset* | `0.10 .. 4.00` | Minimum speed floor for pacing (`effectiveSpeed = Math.max(speed, maxSpeed || speed)`). Keeps downstream players fed if they change playback rate mid-stream without reconnecting |
| `headroom` | `1.20` | `1.0 .. 4.0` | Safety margin above nominal bitrate (`bytesPerSecond = (bitrate / 8) * effectiveSpeed * headroom`; update anytime with `setHeadroom(headroom)`) |
| `bytesPerSecond` | *computed* | `256 .. 200 MB/s` | Explicit byte rate override (disables auto-retuning in `pipeSmooth`) |
| `intervalMs` | `20` | `10 .. 250` | Pacing tick interval in milliseconds |
| `chunkSize` | *computed* | `256 .. 16384` *(auto)* | Packet size per tick (computed from `bytesPerSecond * intervalMs / 1000`) |
| `prebufferBytes` | `24576` | `>= 0` | Initial bytes emitted immediately for fast decoder startup (`0` disables prebuffer burst) |
| `maxBufferBytes` | `1048576` | `16 KB .. 8 MB` | Hard upstream memory cap; upstream resumes below `75%` of this threshold |
| `drainOnEnd` | `false` | `boolean` | If `true`, flushes remaining buffered bytes immediately on EOF instead of pacing the tail |

### Recommended Tuning Presets

- **Default / general audio player**: `{ smooth: true }` (20ms ticks, 24 KB fast-start, 1.2x headroom, 1 MB cap).
- **Dynamic-speed player over HTTP**: `?smooth=1&smoothMaxSpeed=2.0&smoothHeadroom=1.5` — paces at least fast enough for 2x playback so speeding up locally never starves the decoder.
- **Fast buffer refill / lossy WAN**: `{ smooth: { headroom: 2.5, maxBufferBytes: 2097152 } }` — keeps a healthy buffer cushion ahead of brief network jitter.
- **Low-latency interactive playback**: `{ intervalMs: 20, prebufferBytes: 12288, headroom: 1.15, maxBufferBytes: 262144 }`.
- **High-concurrency server (100+ simultaneous streams)**: `{ intervalMs: 40, prebufferBytes: 16384, maxBufferBytes: 131072 }` — cuts timer wakeups in half and caps per-stream pacer RAM at 128 KB.
- **High-bitrate Premium (`774` / `141` ~256kbps)**: `{ smooth: true }` works automatically because `pipeSmooth` retunes from the track's `info.bitrate`.

---

## 5. Raw Opus Frame Streaming (`OpusFrameStream` + `OpusFrameCache`) vs `SmoothStreamPacer`

`ytdlm` provides two distinct real-time streaming delivery mechanisms depending on what your consumer expects:

| Criterion | `SmoothStreamPacer` (`streamAudio(..., { smooth: true })`) | `OpusFrameStream` + `OpusFrameCache` (`createOpusFrameStream(...)`) |
| :--- | :--- | :--- |
| **Output format** | Container byte stream (`audio/webm` or `audio/mp4`) | Extracted raw 20ms Opus frames (`{ frame, timestampMs, durationMs, byteLength, isSilence }` or raw `Buffer`) |
| **Best suited for** | FFmpeg, `ffplay`, `mpv`, browsers, HTTP byte players, and AAC/fMP4 (`141`, `140`, `watchLive`) | Real-time Opus audio sinks, RTP/WebRTC senders, custom jitter buffers, and zero-FFmpeg Opus players |
| **Codec requirement** | Any audio container (WebM/Opus or fMP4/AAC) | WebM/Opus only (`webmOnly: true`, e.g., `774`, `251`, `250`, `249`) |
| **In-cache seeking** | Re-opens stream at `startTimeMs` | **`0ms` `seekInCache(targetMs)`** via binary search inside retained buffer/history |
| **Network drop recovery** | Resumes SABR chunks at byte/cluster level | Seamless frame-level **re-stitching** (`restitch` event) with timestamp deduplication so no audio repeats or drops |
| **HTTP endpoint** | `GET /stream?v=<id>&format=webm&smooth=1` | `GET /stream?v=<id>&format=opus-frames` (`Content-Type: application/vnd.ytdlm.opus-frames`) |

### How `OpusFrameStream` & `OpusFrameCache` Work

1. **Pure-JS WebM Cluster extraction (`extractOpusFramesFromCluster`)**:
   - Extracts raw Opus packets directly from `SimpleBlock` (`0xA3`) and `BlockGroup -> Block` (`0xA0 -> 0xA1`) elements across all four Matroska lacing modes (none, Xiph, fixed, EBML) without FFmpeg.
   - Reads packet duration from the Opus TOC header (`getOpusPacketSamples48k`) and flags DTX/silence frames (`OPUS_SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe])`).
2. **Bounded `OpusFrameCache` with 80% hysteresis**:
   - Holds up to `maxBufferSec` of decoded lookahead frames (default **`180` seconds**, clamped `5..600`), plus optional `keepHistorySec` of already-played frames (default `0`, clamped `0..180`) for backward seeking.
   - When the cache fills to 100%, the SABR producer pauses; it automatically resumes once consumption drops buffered audio below **80%** (`PRODUCER_RESUME_RATIO = 0.8`), avoiding request thrashing while keeping memory strictly bounded.
   - Consumed frames outside `keepHistorySec` are pruned in amortized `O(1)` time.
3. **Seamless network re-stitching (`restitch`)**:
   - Because the SABR producer and frame consumer are decoupled by `OpusFrameCache`, transient HTTP/network drops back off (`0.5s -> 1s -> 2s -> 4s -> 8s`, refreshing the SABR URL every 3 errors) while your player continues draining up to 180 seconds of cached Opus frames uninterrupted.
   - When the connection recovers, `createOpusFrameStream` resumes SABR from `lastCachedTimestampMs + 20`, deduplicates overlapping frames within a 10ms tolerance (scaled for shorter frames), and emits `'restitch'` (`{ resumeMs, refreshCount }`).
4. **Instant `0ms` seeking (`seekInCache`)**:
   - `stream.seekInCache(targetMs)` performs an `O(log N)` binary search across retained `[history .. buffered]` frames and repositions the read cursor immediately (returns `true` on hit, `false` if outside the cached window).
   - In `objectMode`, `OpusFrameStream` uses `highWaterMark: 0` by default so Node's internal Readable buffer never holds stale pre-seek frames.

### Pull Mode (`paced: false`) vs Paced Mode (`paced: true`) — and Why HTTP Enforces `paced: false`

- **Pull mode (`paced: false`, default)**: Your consumer pulls frames via `stream.read()`, `for await (const item of stream)`, or `.pipe(...)` at its own cadence with zero internal timers.
- **Paced mode (`paced: true`)**: An internal monotonic `process.hrtime.bigint()` drift-compensated scheduler releases each Opus frame according to `frame.durationMs / speed` (configurable dynamically via `stream.setSpeed(speed)` and `stream.setPaced(bool)`).
- **Why `paced: false` is enforced over HTTP/TCP (`/stream?format=opus-frames`)**:
  TCP sockets buffer, coalesce, and retransmit packets across network jitter, so server-side 20ms pacing over HTTP cannot preserve sub-20ms packet spacing at the receiver—instead, a single TCP retransmit would cause an immediate client underrun. Enforcing `paced: false` on `/stream?format=opus-frames` lets the HTTP client fill its local jitter buffer quickly and pace frames against its own local audio clock, while TCP backpressure naturally throttles the server producer once the client stops reading.

### Binary Wire Framing Specification (`application/vnd.ytdlm.opus-frames`)

When streaming over HTTP (`GET /stream?v=<id>&format=opus-frames`) or CLI (`ytdlm stream <id> --opus-frames`), `createOpusFramesWireTransform()` encodes frames into a compact big-endian length-prefixed binary protocol:

| First 2 Bytes (`uint16 BE`) | Frame Type | Following Bytes | Description |
| :--- | :--- | :--- | :--- |
| `0x0001 .. 0xFFFE` (`1..65534`) | **Opus audio frame** | `N` raw Opus bytes | One raw Opus packet (`encodeOpusWireFrame`) |
| `0x0000` (`OPUS_FRAME_KEEPALIVE`) | **Keepalive / silence** | *none* (2 bytes total) | Heartbeat / silence marker (`encodeOpusKeepalive`) |
| `0xFFFF` (`OPUS_FRAME_CONTROL`) | **JSON control frame** | `[uint16 BE jsonLen][UTF-8 JSON]` (`jsonLen <= 16384`) | Out-of-band control message (`encodeOpusControlFrame`). On clean stream end, emits `{"type":"eof"}` |

### Node.js & HTTP Examples

```javascript
const {
  createOpusFrameStream,
  createOpusFramesWireTransform,
  parseOpusWireFrames,
} = require('@ytdlm/ytdlm');

const stream = createOpusFrameStream('aqz-KE-bpKQ', {
  maxBufferSec: 180,     // default 180s lookahead (clamped 5..600)
  keepHistorySec: 30,    // retain 30s of played frames for instant rewind
  paced: false,          // pull mode (set true for 20ms hrtime pacing)
  rawBuffer: false,      // false -> { frame, timestampMs, durationMs, byteLength, isSilence }
  fallbackToGuestOnProfileError: true,
});

stream.on('info', info => {
  console.log(`Opus stream ready: ${info.title} (itag ${info.itag})`);
});

stream.on('restitch', evt => {
  console.log(`Re-stitched seamlessly at ${evt.resumeMs}ms (refresh #${evt.refreshCount})`);
});

// Pull frames on demand, or jump instantly within cached audio:
stream.once('readable', () => {
  const first = stream.read();
  if (first) {
    console.log(`Frame @ ${first.timestampMs}ms (${first.durationMs}ms, ${first.byteLength}B)`);
  }
  const hit = stream.seekInCache(0); // 0ms seek back to start if still in history/buffer
  console.log('seekInCache(0):', hit, stream.getCacheStats());
});
```

HTTP and CLI equivalents:

```bash
# HTTP binary Opus frame stream (Content-Type: application/vnd.ytdlm.opus-frames)
curl -D - "http://127.0.0.1:8787/stream?v=aqz-KE-bpKQ&format=opus-frames&maxBufferSec=180" -o frames.bin

# CLI binary Opus frame pipe
ytdlm stream "aqz-KE-bpKQ" --opus-frames --max-buffer-sec 180 > frames.bin
```

---

## 6. RAM Usage & Zero-Overhead Lazy Architecture

`ytdlm` is designed so unused subsystems cost **zero** memory, file handles, or timers, and active streams stay bounded in **`O(1)` RAM** regardless of track or livestream duration:

| Component | Idle Overhead | Active Memory Footprint | Hard Bound / Cleanup |
| :--- | :---: | :---: | :--- |
| **Core import (`require('@ytdlm/ytdlm')`)** | Pure JS modules only | No SQLite opened, no `.master.key` read, no timers | Lazy singletons for `ProfileStore`, `QueueManager`, `OpusFrameStream` |
| **`streamAudio()` (raw SABR WebM/fMP4)** | `0 B` | **~512 KB / stream** (`retainClusters: false`, `highWaterMark: 512 KB`) | Released immediately on `end` / `destroy()`; ~50 MB for 100 concurrent streams |
| **`watchLive()` (live fMP4 splicer)** | `0 B` | **~256 KB / stream** + **~632 B** retained `ftyp+moov` header | 16 MB max single-segment guard; timers/aborts cleared on `destroy()` |
| **`SmoothStreamPacer` (`smooth: true`)** | `0 B` (not created unless enabled) | Bounded by `maxBufferBytes` (default **1 MB**, tunable down to **16 KB**) | Upstream pauses at 100%, resumes at 75%; timer cleared on `destroy()` |
| **`OpusFrameStream` + `OpusFrameCache`** | `0 B` (lazy-loaded) | Bounded by `maxBufferSec + keepHistorySec` (~20 KB/s at 160kbps Opus -> **~3.6 MB** at full 180s lookahead, tunable down to 5s / ~100 KB) | Producer pauses at 100%, resumes at 80%; `cache.clear()` + timers cleared on `destroy()` |
| **`AudioQueue`** | `0 B` | ~20–50 KB metadata only (zero audio buffers) | `maxHistory` clamped `10..2000` (default `200`); optional FIFO `maxSize` |
| **`QueueManager`** | `0 B`, **0 timers** when empty | Only active session entries | `maxQueues` (default `500`) + lazy `unref()` idle reaper stopped when empty |
| **`ProfileStore`** | `0 B` until first profile/user call | SQLite WAL or encrypted JSON metadata | `close()` zeroes derived AES key buffer & closes DB handle |
| **Context & `n`-Token Caches** | `0 B` until first request | Small in-memory Maps | 64-entry 60s TTL context LRU + 512-entry `n`-token LRU; inspect via `getContextCacheStats()` / `getDecipherCacheStats()`, clear via `clearContextCache()` / `clearDecipherCache()` |
