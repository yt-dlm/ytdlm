# ytdlm — Pure-JS SABR UMP Media Streaming, Audio Player & Video Downloader

[![License: Unlicense](https://img.shields.io/badge/License-Unlicense-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg)](./package.json)

`ytdlm` is a pure-JavaScript media streaming engine, audio player toolkit, `yt-dlp`-style CLI, and HTTP gateway built directly on YouTube's **SABR UMP** (*Server-side ABR Unified Media Protocol*) and live fMP4 transports. It ships with **zero npm dependencies** and **never spawns FFmpeg or `child_process`**.

Use it as a Node.js library, standalone CLI, or local HTTP gateway from **Node.js, Python, Java, Rust, Go, or C#** to stream real-time audio (~270–350ms startup, `O(1)` memory), listen to active livestreams (~200ms startup), drive auto-queuing players with automatic unplayable-track skipping, manage encrypted multi-profile accounts, and download lossless muxed video + audio up to 4K60 / 8K.

> [!CAUTION]
> **Legal Disclaimer — "AS IS" & Universal Zero Responsibility / Zero Liability**
>
> `ytdlm` is an independent open-source protocol research and container-muxing tool provided strictly **"AS IS"** and **"AS AVAILABLE"** with **no warranties of any kind**. This repository contains **source code only**: it does not host, cache, proxy, or distribute any media content, and it performs **no DRM circumvention**.
>
> **No person, entity, or party whatsoever assumes any legal, civil, criminal, administrative, statutory, or financial responsibility or liability of any kind** arising out of or relating to `ytdlm` or its use—neither original authors, creators, maintainers, contributors, package publishers, mirror operators, or distributors, nor end users, operators, or deployers. No party accepts any liability, assumption of risk, or indemnification obligation under this notice. See [`DISCLAIMER.md`](./DISCLAIMER.md) for the full text.

> [!IMPORTANT]
> **100% Audio Streaming Backward-Compatibility Guarantee**
>
> All existing real-time audio streaming APIs, CLI flags, and HTTP endpoints—`streamAudio()`, `createSabrAudioStream()`, `streamContinuous()`, `downloadAudio()`, `getInfo()`, `GET /stream`, `ytdlm stream`, `ytdlm <url> -o -`, `ytdlm download -f 251`, and the Python, Java, and Rust stream pipes—remain 100% backward compatible (`O(1)` memory at ~512 KB/stream, ~270–350ms TTFB, 0% transcode CPU, no FFmpeg, 24/7 session auto-healing). All new features (`smooth`, `watchLive`, `AudioQueue`, `ProfileStore`, mutating HTTP routes) are strictly additive and lazy-loaded.

---

## 5-Minute Quick Start

Requires **Node.js >= 18.0.0**.

```bash
# Install CLI + HTTP gateway globally, or add as a Node.js dependency
npm install -g @ytdlm/ytdlm
npm install @ytdlm/ytdlm
```

### 1. Stream audio with smooth packet pacing (`--smooth`)

```bash
# Pipe WebM/Opus audio directly to ffplay or mpv (~300ms startup, steady packet pacing)
ytdlm stream "https://www.youtube.com/watch?v=aqz-KE-bpKQ" --smooth | ffplay -i pipe:0 -nodisp
```

### 2. Listen to an active livestream (`watchlive`)

```bash
# Pure-JS fMP4 live splicing (~200ms TTFB, O(1) RAM)
ytdlm watchlive "<live_video_id_or_url>" --smooth | ffplay -i pipe:0 -nodisp
```

### 3. Download highest-quality video + audio (zero FFmpeg)

```bash
# Defaults to highest available resolution & fps + best audio, losslessly muxed in pure JS
ytdlm video "https://www.youtube.com/watch?v=aqz-KE-bpKQ" -o "%(title)s [%(resolution)s].%(ext)s"
```

### 4. Auto-queue + multi-profile streaming in Node.js

```javascript
const { AudioQueue, ProfileStore, streamQueue } = require('@ytdlm/ytdlm');

async function main() {
  // Optional: map an app user to an encrypted OAuth profile for Premium HQ audio (774/141)
  const store = new ProfileStore();
  // await store.mapUserToProfile('user_alice', 'prof_main');

  const queue = new AudioQueue({
    autoQueue: true,     // automatically refills from related tracks when empty
    maxSize: 25,         // FIFO cap (set 0 or Infinity for unlimited)
    personalized: false, // toggle anytime via queue.setPersonalized(true)
    userId: 'user_alice',
    profileStore: store,
    prefetchNext: true,  // warms next track metadata on trackStart (0 audio bytes)
  });

  queue.enqueue(['aqz-KE-bpKQ']);

  const stream = streamQueue(queue, { smooth: true });

  stream.on('trackStart', info => {
    console.log(`Now playing [${info.mode}]: ${info.title}`);
  });

  stream.on('trackSkipped', evt => {
    console.warn(`Auto-skipped ${evt.videoId} (${evt.code}): ${evt.reason}`);
  });

  stream.pipe(process.stdout);
}

main();
```

### Focused Guides

Want copy-paste recipes or deeper details? Jump straight to the guides in `./docs/`:

- **[`docs/QUICKSTART.md`](./docs/QUICKSTART.md)** — Hands-on recipes for CLI, Node.js, HTTP server, Python, Java, and Rust.
- **[`docs/PROFILES_AND_SECURITY.md`](./docs/PROFILES_AND_SECURITY.md)** — Multi-profile TV OAuth login, AES-256-GCM encryption & `rotateMasterKey`, custom `StorageAdapter`, N:1 user mapping, single-profile locks, IDOR-safe `deleteOwnProfile`, and fail-closed HTTP security.
- **[`docs/QUEUE_WATCHLIVE_SMOOTH.md`](./docs/QUEUE_WATCHLIVE_SMOOTH.md)** — `AudioQueue` & `QueueManager`, `PlayabilityError` auto-skipping, `watchLive` fMP4 splicing, `SmoothStreamPacer` tuning, and RAM breakdown.

---

## Table of Contents

1. [What `ytdlm` Does](#1-what-ytdlm-does)
2. [Core Features & Architecture](#2-core-features--architecture)
   - [2.1. Best-Effort Audio Quality Cascade & Guest Isolation](#21-best-effort-audio-quality-cascade--guest-isolation)
   - [2.2. Multi-Profile Encrypted Database (`ProfileStore`)](#22-multi-profile-encrypted-database-profilestore)
   - [2.3. Auto-Queue (`AudioQueue` & `QueueManager`)](#23-auto-queue-audioqueue--queuemanager)
   - [2.4. Automatic Unplayable & Age-Restricted Track Skipping](#24-automatic-unplayable--age-restricted-track-skipping)
   - [2.5. Live Stream Listening (`watchLive` / `watchlive`)](#25-live-stream-listening-watchlive--watchlive)
   - [2.6. Smooth Streaming (`SmoothStreamPacer`)](#26-smooth-streaming-smoothstreampacer)
   - [2.7. RAM Optimization & Zero-Overhead Lazy Architecture](#27-ram-optimization--zero-overhead-lazy-architecture)
   - [2.8. Lossless Video + Audio Muxing & Playback Speed Control](#28-lossless-video--audio-muxing--playback-speed-control)
   - [2.9. Security & Supply Chain Controls](#29-security--supply-chain-controls)
3. [Project Structure](#3-project-structure)
4. [CLI Reference (`bin/ytdlm.js`)](#4-cli-reference-binytdlmjs)
5. [Node.js API Reference (`src/index.js`)](#5-nodejs-api-reference-srcindexjs)
6. [HTTP Streaming & Metadata Gateway (`ytdlm serve`)](#6-http-streaming--metadata-gateway-ytdlm-serve)
7. [Multi-Language SDKs & Integration Examples](#7-multi-language-sdks--integration-examples)
8. [Testing & Verification](#8-testing--verification)
9. [Contributing](#9-contributing)
10. [License & Legal Disclaimer](#10-license--legal-disclaimer)

---

## 1. What `ytdlm` Does

| Capability | Traditional Downloaders | `ytdlm` (Pure-JS Engine) |
| :--- | :--- | :--- |
| **Runtime & Dependencies** | Requires Python + FFmpeg + external JS runtimes | **0 npm dependencies, 0 FFmpeg, 0 `child_process`** (Node.js >= 18) |
| **Audio Startup Latency (TTFB)** | Waits for subprocess spawn or buffering (1.5s – 5s+) | **~270–350ms** for SABR VOD audio; **~200ms** for `watchLive` livestreams |
| **Audio Quality Cascade** | Manual format strings or raw cookie dumps | Automatic cascade: **`774` Opus ~256k -> `141` AAC ~256k -> `251` Opus ~160k -> `250`/`249` -> `140`/`139`** |
| **Livestream Audio (`watchLive`)** | Requires FFmpeg HLS/DASH re-muxing | **Pure-JS fMP4 live splicing** (`ftyp+moov` + monotonic `mfhd` + rebased `tfdt`) in `O(1)` RAM |
| **Packet Delivery Smoothing** | Bursty chunk delivery causes jitter in real-time sinks | Opt-in **`SmoothStreamPacer`** (`smooth: true`, `--smooth`, `?smooth=1`) with monotonic `hrtime` token bucket |
| **Auto-Queue & Unplayable Skip** | Build custom glue code; crashes on age/private tracks | Built-in **`AudioQueue` / `QueueManager`** (unlimited, FIFO `maxSize`, or off), toggleable personalization, and automatic **`PlayabilityError`** skipping (`trackSkipped`) |
| **Multi-Profile Accounts** | Plaintext cookies on disk; single-account only | Encrypted **`ProfileStore`** (`node:sqlite` + file fallback + custom `StorageAdapter`), AES-256-GCM, N:1 user mapping, single-profile locks, IDOR-safe `deleteOwnProfile` |
| **Full Video + Audio Downloads** | Spawns FFmpeg to merge video & audio | **Pure-JS lossless muxing (`src/muxer.js`)** up to 4K60/8K into seekable `.webm`, `.mp4`, or RFC 7845 `.opus` |
| **Memory Footprint** | Grows with file size or spawns heavy subprocesses | **Constant `O(1)` RAM (~512 KB/stream)** + strictly lazy `ProfileStore` / `QueueManager` |
| **`yt-dlp`-Style Workflows** | External CLI only | Built-in `-F`, `-f`, `-o` templates, subtitles (`SRT`/`VTT`/`JSON3`), chapters, thumbnails, `.info.json`, playlists & download archive |

---

## 2. Core Features & Architecture

```mermaid
flowchart LR
    subgraph Client["App / Player (Node.js, CLI, HTTP, Python, Java, Rust, Go, C#)"]
        A["URL, Video ID, Playlist, Search, or AudioQueue"]
    end

    subgraph Control["1. InnerTube, Guest Pool & ProfileStore (src/innertube.js, src/profile-store.js)"]
        B["16-Session Anonymous Guest Pool / Encrypted TV OAuth Profiles"]
        C["Playability Classifier (PLAYABILITY_CODES) + 60s Context LRU + Related Videos"]
    end

    subgraph Decipher["2. Isolated V8 VM & n-LRU (src/decipher.js)"]
        D["In-Memory base.js Sandbox + 512-Entry n-Token LRU"]
    end

    subgraph Transport["3. Media Transports (src/protobuf.js, src/sabr-stream.js, src/watchlive.js)"]
        E["SABR UMP Audio (WebM 774/251/250/249 & fMP4 141/140/139)"]
        F["Pure-JS Live fMP4 Splicer (watchLive, ~200ms TTFB)"]
    end

    subgraph Delivery["4. Playback, Queueing & Lossless Muxing"]
        G["AudioQueue / QueueManager + Auto-Skip (trackSkipped)"]
        H["Opt-In SmoothStreamPacer (hrtime Token Bucket)"]
        I["Pure-JS Muxer (src/muxer.js): .webm, .mp4, Ogg .opus + Sidecars"]
    end

    A --> B --> C --> D
    D --> E & F
    C --> G --> E
    E & F --> H
    E --> I
```

### 2.1. Best-Effort Audio Quality Cascade & Guest Isolation

When resolving audio in [`src/innertube.js`](./src/innertube.js), `ytdlm` selects the highest clean, non-DRC original audio stream available:

1. **Authenticated Premium tier** *(when a profile/user token is available and `--guest` / `guest: true` is not set)*:
   - **`774`** (WebM/Opus ~256kbps) -> **`141`** (fMP4/AAC ~256kbps, skipped if `webmOnly: true` / `--webm-only`).
2. **Anonymous Guest tier** *(zero-config default, or automatic fallback when a video has no Premium audio)*:
   - **`251`** (WebM/Opus ~160kbps) -> **`250`** (~70kbps) -> **`249`** (~50kbps) -> **`140`** (fMP4/AAC ~128kbps) -> **`139`** (~48kbps).
   - If Premium audio isn't exposed for a track, `ytdlm` discards the authenticated context and fetches standard formats over a rotating 16-session **Anonymous Guest pool**—only falling back to authenticated `TV_AUTH_SABR_<itag>` if Guest mode hits an age or login gate.
3. **Original non-DRC track preference**:
   - Inspects `xtags` and `audioTrack` metadata so Original studio audio (`acont=original`) wins over AI auto-dubbed or Dynamic Range Compressed (`drc`) tracks. Pass `--audio-track <lang_or_id>` to pick a specific dub.

### 2.2. Multi-Profile Encrypted Database (`ProfileStore`)

[`src/profile-store.js`](./src/profile-store.js) manages multiple OAuth profiles and user mappings with zero third-party dependencies:

- **Storage backends**: Uses Node's built-in `node:sqlite` (`SqliteAdapter`, `PRAGMA foreign_keys = ON`, `WAL`, `0o600`) when available, automatically falls back to pure-JS `EncryptedFileAdapter` (`profiles.enc.json` with atomic write-temp-rename), or accepts any custom sync/async **`StorageAdapter`** (`options.adapter`) to persist in PostgreSQL, MySQL, Redis, etc.
- **AES-256-GCM at rest**: Keys are derived with `scrypt` (`N=16384, r=8, p=1`) + a persisted 16-byte `kdf_salt` from `options.masterKey`, `YTDLM_MASTER_KEY`, or an auto-generated 32-byte `.master.key` (`0o600`, never stored inside the DB). Every token blob uses a fresh 12-byte IV, 16-byte auth tag, and per-profile AAD (`ytdlm:v1:<profileId>`).
- **Atomic key rotation**: `rotateMasterKey(newKey)` (and `YTDLM_NEW_MASTER_KEY=... ytdlm profile rotate-key`) re-encrypts all profiles with a fresh salt inside a single transaction with full rollback safety.
- **Immutable profiles (no editing — delete = logout)**: Profiles cannot be edited in place. Deleting a profile sends a best-effort revocation to `oauth2.googleapis.com/revoke`, cascades removal of all `user_mappings`, and wipes the row.
- **N:1 User Mapping, Locks & IDOR-Safe Self-Delete**:
  - Map any number of users to a shared profile (`mapUserToProfile`), or give each user their own.
  - Lock users globally (`singleProfilePerUser` / `setSingleProfileMode(true)`) or individually (`lockUserProfile` / `unlockUserProfile`).
  - Call `deleteOwnProfile(userId, profileId)` for end-user logout—it enforces `owner_user_id === userId` and throws `FORBIDDEN_PROFILE_ACCESS` (HTTP `403`) on unauthorized targets.
  - Safe metadata views (`listProfiles`, `getProfile`, `GET /profiles`, `ytdlm profile list`) never expose tokens.

Full details & custom adapter contract: **[`docs/PROFILES_AND_SECURITY.md`](./docs/PROFILES_AND_SECURITY.md)**.

### 2.3. Auto-Queue (`AudioQueue` & `QueueManager`)

[`src/queue.js`](./src/queue.js) gives you production queue logic without boilerplate:

- **Three modes**:
  - **Unlimited** (`maxSize: 0` or `Infinity`, default)
  - **Bounded FIFO cap** (`maxSize: N` — evicts oldest items on `enqueue` and tail items on `enqueueNext`, emitting `'evicted'`)
  - **Manual / Off** (`autoQueue: false` — plays only explicitly enqueued tracks)
- **Toggleable personalization**: Call `queue.setPersonalized(true | false)` anytime—completely independent from the `profileId` / `userId` used for HQ audio playback.
- **Smart refill & warm-up**: Filters out live broadcasts (`skipLive: true`) and out-of-range durations (`minDurationSec`, `maxDurationSec`), deduplicates against a bounded FIFO history (`maxHistory`, default `200`, clamped `10..2000`), and runs metadata-only `prefetchNextTrack` on `'trackStart'` to warm the 60s context LRU with zero buffered audio bytes.
- **Full controls & persistence**: `enqueue`, `enqueueNext`, `remove`, `move`, `shuffle`, `clear`, `peek`, `getItems`, `getHistory`, `getState`, plus atomic `snapshot()` / `restore(snap)`.
- **Multi-session `QueueManager`**: Tracks concurrent queues (`maxQueues: 500`, `idleTtlMs: 30m`) with a lazy `unref()` reaper that stops immediately when empty.

### 2.4. Automatic Unplayable & Age-Restricted Track Skipping

[`src/innertube.js`](./src/innertube.js) classifies YouTube `playabilityStatus` responses into structured `PlayabilityError` instances using `PLAYABILITY_CODES`:

- `AGE_RESTRICTED_LOGIN_REQUIRED` *(requires login, HTTP 403)*
- `LOGIN_REQUIRED` *(requires login, HTTP 403)*
- `MEMBERS_ONLY` *(requires login, HTTP 403)*
- `PRIVATE_VIDEO` *(requires login, HTTP 403)*
- `REGION_BLOCKED` *(HTTP 422)*
- `UNAVAILABLE` *(HTTP 422)*
- `LIVE_OFFLINE` *(HTTP 422)*
- `UNPLAYABLE` *(HTTP 422)*

Inside `streamContinuous()` and `streamQueue()`, any `PlayabilityError` (or error with `skipRecommended === true`) automatically emits `'trackSkipped'` (`{ target, videoId, code, reason, requiresLogin, playabilityStatus, index }`) and moves immediately to the next track, protected by a `maxConsecutiveSkips` (default `15`) circuit breaker.

### 2.5. Live Stream Listening (`watchLive` / `watchlive`)

[`src/watchlive.js`](./src/watchlive.js) streams audio from active YouTube livestreams in pure JavaScript:

- **~200ms TTFB, `O(1)` RAM**: Emits `ftyp + moov + moof + mdat` on segment 0 (retaining only the ~632-byte init header) and gapless `moof + mdat` segments thereafter with sequential `mfhd` numbers and `tfdt` timestamps rebased to `0n`.
- **Resilient 24/7 delivery**: Uses IOS Guest (`itag 140` > `139`) with TV auth fallback, refreshes expired CDN URLs on HTTP `403`/`410`, retries temporary gaps (`404`/`204`), enforces a `16 MB` per-segment cap, and ends cleanly when the broadcast goes offline.

### 2.6. Smooth Streaming (`SmoothStreamPacer`)

[`src/smooth-stream.js`](./src/smooth-stream.js) smooths bursty network responses into evenly timed audio packets:

- Opt in via `smooth: true` (or an options object) in `streamAudio`, `streamContinuous`, `streamQueue`, or `watchLive`, via `--smooth` in CLI, or `?smooth=1` in HTTP.
- Built on a monotonic `process.hrtime.bigint()` drift-compensated token bucket, `24 KB` fast-start prebuffer, `O(1)` zero-copy queue, strict `maxBufferBytes` backpressure, and automatic bitrate retuning on `'info'` / `'trackStart'` via `pipeSmooth()`.

Full tuning guide & examples: **[`docs/QUEUE_WATCHLIVE_SMOOTH.md`](./docs/QUEUE_WATCHLIVE_SMOOTH.md)**.

### 2.7. RAM Optimization & Zero-Overhead Lazy Architecture

- **Constant `O(1)` memory per stream**: `WebmClusterAssembler` runs with `retainClusters: false` and `512 KB` backpressure (`~512 KB/stream`, so 100 concurrent streams use ~50 MB total). `watchLive` uses `~256 KB` + a ~632-byte init header.
- **Zero-cost idle subsystems**: `ProfileStore` and `QueueManager` are strictly lazy—importing `@ytdlm/ytdlm` or running `streamAudio()` never opens SQLite, never reads `.master.key`, and never creates background timers.
- **Bounded caches**: 64-entry 60-second context LRU (isolated per store/profile/user/`webmOnly`, never caching explicit raw `accessToken`) and 512-entry `n`-token decipher LRU.

### 2.8. Lossless Video + Audio Muxing & Playback Speed Control

- **Pure-JS lossless muxer (`src/muxer.js`)**: Muxes adaptive video + audio without FFmpeg into seekable `.webm` (VP9/AV1 + Opus `774`/`251`), `.mp4` (H.264/AV1 + AAC `141`/`140`), single-track `.webm`, and RFC 7845 Ogg Opus (`.opus`) with embedded Vorbis tags (`TITLE`, `ARTIST`, `ENCODER`).
- **Seekable WebM patching (`src/webm.js`)**: Patches `Duration`, injects a `56-byte SeekHead`, and computes multi-pass `Cues` for downloaded audio; rewrites indeterminate streaming Segment headers for live playback.
- **Speed control (`0.10x – 4.00x`, step `0.01`)**: Accepts dot (`1.25`) or comma (`"0,85"`) strings via `normalizePlaybackSpeed()`, supports pitch-preserving `atempoFilter` chains and zero-chopping analog tape resampling (`preservePitch: false` / `--tape` / `?tape=1`).

### 2.9. Security & Supply Chain Controls

- Zero `child_process` imports and zero external npm dependencies across `src/` and `bin/`.
- Pure-realm V8 VM sandbox (`codeGeneration: { strings: false }`, `microtaskMode: 'afterEvaluate'`) for in-memory `base.js` challenge deciphering.
- Strict HTTPS redirect-aware SSRF allowlists (`src/http-safe.js`, `src/protobuf.js`) blocking private, loopback, and link-local hosts.
- Output filename template sanitization (strips path separators, control chars, and `..`), CLI `--` flag-injection guards across all SDKs, timing-safe HTTP API key verification, and fail-closed HTTP mutation guards.
- See [`SECURITY.md`](./SECURITY.md) and [`docs/PROFILES_AND_SECURITY.md`](./docs/PROFILES_AND_SECURITY.md).

---

## 3. Project Structure

```text
ytdlm/
├── package.json                  # Package config (@ytdlm/ytdlm, CJS + ESM + CLI)
├── LICENSE                       # Canonical SPDX The Unlicense (Public Domain)
├── DISCLAIMER.md                 # Universal Zero-Responsibility & Zero-Liability Notice
├── SECURITY.md                   # Security Policy & Built-In Security Controls
├── CONTRIBUTING.md               # Contributor Guidelines & Benchmark Media Rules
├── README.md                     # Main Overview, Quick Start & Reference
├── docs/
│   ├── QUICKSTART.md             # Copy-Paste Recipes (CLI, Node.js, HTTP, Py, Java, Rust)
│   ├── PROFILES_AND_SECURITY.md  # Multi-Profile DB, AES-256-GCM, Locks & HTTP Security
│   └── QUEUE_WATCHLIVE_SMOOTH.md # Auto-Queue, Playability Skip, WatchLive, Pacer & RAM
├── bin/
│   └── ytdlm.js                  # CLI (stream, watchlive, queue, profile, map, video, audio, formats, playlist, subs, info, search, serve, auth)
├── src/
│   ├── index.js                  # CommonJS entrypoint (lazy-loaded new subsystems)
│   ├── index.mjs                 # ES Module entrypoint
│   ├── http-safe.js              # Redirect-aware SSRF fetch guard & bounded response readers
│   ├── profile-store.js          # Encrypted multi-profile DB (node:sqlite, file fallback, StorageAdapter, locks)
│   ├── innertube.js              # TVHTML5/IOS clients, Guest pool, quality cascade, PlayabilityError, related videos
│   ├── decipher.js               # In-memory isolated V8 VM n-challenge decipher & 512-entry LRU
│   ├── protobuf.js               # Pure-JS Protobuf wire codec, Track ABR encoder & SABR UMP demuxer
│   ├── sabr-stream.js            # O(1) Readable audio stream (WebM + fMP4), auto-heal, streamQueue & audio downloader
│   ├── watchlive.js              # Pure-JS fMP4 livestream splicer & resilient live audio streamer
│   ├── smooth-stream.js          # Monotonic hrtime token-bucket SmoothStreamPacer & pipeSmooth
│   ├── queue.js                  # AudioQueue (FIFO/unlimited/off, prefetch, snapshot) & QueueManager
│   ├── webm.js                   # EBML/WebM live patcher, SeekHead/Cues builder & 0.10x..4.00x speed engine
│   ├── muxer.js                  # Pure-JS lossless muxer (WebM, fMP4, Ogg Opus)
│   ├── video-downloader.js       # Adaptive video/audio engine, format picker, templates, subtitles, thumbnails & playlists
│   └── server.js                 # HTTP Streaming, Metadata & opt-in fail-closed Management Gateway
├── sdks/
│   ├── javascript/
│   │   └── audio-player.js       # Node.js example (AudioQueue, smooth stream, watchLive, ProfileStore)
│   ├── python/
│   │   ├── pyproject.toml        # PyPI package config (ytdlm)
│   │   ├── README.md             # Python SDK documentation
│   │   ├── ytdlm.py              # Python SDK (Pipes, HTTP Gateway, WatchLive, Related, Profiles, Video)
│   │   └── audio_player.py       # Python example (smooth pipe, watch_live_pipe, get_related, profiles)
│   ├── java/
│   │   ├── pom.xml               # Maven / JitPack build config (dev.ytdlm:ytdlm-java)
│   │   └── YtdlmClient.java      # Java 11+ SDK (HTTP/CLI streaming, WatchLive, Related, Profiles, Video)
│   └── rust/
│       ├── Cargo.toml            # Crates.io package config (ytdlm-rs)
│       └── src/lib.rs            # Rust async Tokio SDK (Streams, WatchLive, Profiles, Formats, Video)
└── test/
    └── verify.js                 # Offline unit, security & CI-aware live integration suite
```

---

## 4. CLI Reference ([`bin/ytdlm.js`](./bin/ytdlm.js))

### Commands

| Command | Description |
| :--- | :--- |
| `ytdlm stream <url_or_query>` | Stream live audio (WebM/Opus or fMP4/AAC) to `stdout` (or `-o <file>`). Supports `--smooth`, `--profile`, `--user`, `--webm-only`, `--start`, `--speed`, `--tape`, `--loop`. |
| `ytdlm <url_or_query> -o -` | `yt-dlp`-compatible drop-in syntax for piping live audio to `stdout`. |
| `ytdlm watchlive <url_or_query>` | Stream active livestream audio via pure-JS fMP4 splicing to `stdout` (or `-o <file>`). Supports `--smooth`, `--profile`, `--user`, `-q`. |
| `ytdlm queue <related\|stream> <url_or_query>` | Fetch related tracks (`related -n <limit> [-j]`) or stream a continuous auto-queue (`stream --auto-queue/--no-auto-queue --max-size <n> --personalized/--no-personalized --smooth`). |
| `ytdlm profile <login\|list\|delete\|health\|rotate-key>` | Manage encrypted OAuth profiles (immutable — no edit; `delete --owner <userId> [profileId]` enforces self-service ownership; `rotate-key` reads `YTDLM_NEW_MASTER_KEY` from env). |
| `ytdlm map <set\|get\|remove\|list\|lock\|unlock\|single-mode>` | Manage N:1 user-to-profile mappings, per-user locks, and global `single-mode on\|off`. |
| `ytdlm video <url> [options]` *(alias: `dl-video`)* | Download highest available video + audio, losslessly muxed in pure JS to `.webm` or `.mp4`. |
| `ytdlm download <url> [options]` *(or bare `ytdlm <url>`)* | Smart downloader: video + audio by default; audio-only when `-x` or an audio format (`-f 251`, `-f 774`, `-f bestaudio`) is passed. |
| `ytdlm audio <url> [-o path]` | Download seekable audio (`.opus` WebM/Opus, `.m4a` for AAC, or RFC 7845 Ogg Opus with `--ogg-opus`). |
| `ytdlm formats <url> [-j]` *(or `-F`)* | List all adaptive video/audio formats, Premium flags, audio tracks, and subtitles. |
| `ytdlm playlist <url> [options]` | Batch download a playlist (`--playlist-items`, `--max-downloads`, `--download-archive`, `-x`) or inspect with `-j`. |
| `ytdlm subs <url> [options]` | Download captions (`--sub-langs`, `--sub-format srt\|vtt\|json3`, `--write-auto-subs`). |
| `ytdlm info <url> [-j]` | Print audio metadata & SABR format info as `yt-dlp`-compatible JSON. |
| `ytdlm search <query> [-n 5] [-j]` | Search YouTube in anonymous Guest mode. |
| `ytdlm serve [-p 8787] [--host 127.0.0.1]` | Start the HTTP Streaming & Metadata Gateway. |
| `ytdlm auth <login\|status\|logout>` | Manage legacy single-account TV OAuth token. |

### Key Flags

| Flag | Description |
| :--- | :--- |
| `--smooth` | Enable `SmoothStreamPacer` steady packet pacing on `stream`, `watchlive`, or `queue stream`. |
| `--profile <id>`, `--user <id>` | Authenticate via a stored encrypted profile or mapped application user ID. |
| `--webm-only` | Restrict audio streaming cascade strictly to WebM/Opus (`774`/`251`/`250`/`249`). |
| `--auto-queue`, `--no-auto-queue`, `--max-size <n>` | Control auto-queue refill and FIFO queue capacity (`0` = unlimited). |
| `--personalized`, `--no-personalized` | Toggle personalized related-video recommendations independently of HQ audio auth. |
| `--owner <userId>`, `--label <text>`, `--id <profileId>` | Profile creation metadata and scoped `profile delete --owner <userId>` ownership checks. |
| `-F, --list-formats`, `-f <expr>`, `-Q <preset>` | Inspect formats or select video/audio quality (`highest`, `4k`, `1080p`, `248+251`, `bestvideo[height<=1080]+bestaudio`, etc.). |
| `--container <auto\|webm\|mp4>`, `--no-audio`, `-x`, `--ogg-opus`, `--audio-track <lang>` | Container selection, audio extraction, RFC 7845 Ogg Opus remux, and multi-track dub selection. |
| `--no-premium`, `--guest` | Opt out of Premium tracks or force anonymous Guest mode. |
| `-o <path_or_template>` | File path, directory, `-` (`stdout`), or sanitized `yt-dlp` template (`%(title)s`, `%(resolution)s`, `%(ext)s`, `%(playlist_index)s`, etc.). |
| `--write-subs`, `--write-auto-subs`, `--sub-langs`, `--sub-format`, `--write-thumbnail`, `--write-info-json`, `--write-description` | Subtitle and metadata sidecar controls. |
| `--playlist-items <spec>`, `-n <num>`, `--download-archive <file>`, `--yes-playlist`, `--no-playlist` | Playlist selection and archive tracking. |
| `--start <ms>`, `--speed <0.10..4.00>`, `--tape` / `--no-preserve-pitch`, `--loop` | Instant seek, fine-grained speed, zero-chopping tape mode, and 24/7 looping. |
| `-j, --dump-json`, `-q, --quiet`, `-v, --version`, `-h, --help`, `--` | JSON output, quiet mode, version/help, and `--` option terminator. |

---

## 5. Node.js API Reference ([`src/index.js`](./src/index.js) & [`src/index.mjs`](./src/index.mjs))

```javascript
// CommonJS (ESM `import { ... } from '@ytdlm/ytdlm'` exports the exact same symbols)
const {
  Ytdlm,
  // Real-Time Audio Streaming & Audio Download (100% backward compatible)
  streamAudio,
  createSabrAudioStream,
  streamContinuous,
  createContinuousAudioStream,
  streamQueue,
  downloadAudio,
  getInfo,
  searchVideos,
  getRelatedVideos,
  // Livestream Listening (Pure-JS fMP4 Splicer)
  watchLive,
  watchlive,
  resolveLiveContext,
  parseLiveFmp4Segment,
  // Auto-Queue & Multi-Session Queue Manager
  AudioQueue,
  QueueManager,
  createAudioQueue,
  createQueueManager,
  // Smooth Streaming Packet Pacer
  SmoothStreamPacer,
  createSmoothStream,
  pipeSmooth,
  // Playability Classification
  PlayabilityError,
  PLAYABILITY_CODES,
  classifyPlayability,
  // Multi-Profile Encrypted Database (Lazy)
  ProfileStore,
  SqliteAdapter,
  EncryptedFileAdapter,
  ProfileStoreError,
  PROFILE_ERROR_CODES,
  getDefaultProfileStore,
  resetDefaultProfileStore,
  isSqliteAvailable,
  // Pure-JS Video, Formats, Subtitles, Chapters, Playlists & Muxer
  downloadVideo,
  listFormats,
  formatFormatsTable,
  resolveMediaFormats,
  getSubtitles,
  downloadSubtitles,
  getPlaylist,
  downloadPlaylist,
  parseChapters,
  extractPlaylistId,
  renderOutputTemplate,
  parseFormatExpression,
  parsePlaylistItems,
  muxer,
  // Speed, Caches & HTTP Gateway
  normalizePlaybackSpeed,
  buildAtempoFilter,
  clearContextCache,
  clearDecipherCache,
  startServer,
} = require('@ytdlm/ytdlm');
```

### Quick API Overview

- **`streamAudio(target, options)`**: Returns a backpressure-aware `Readable` (or `SmoothStreamPacer` when `smooth: true`). Options: `itag`, `guest`, `profileId`, `userId`, `profileStore`, `webmOnly`, `smooth`, `startTimeMs`, `speed`, `preservePitch`, `forceRefresh`, `loop`, `highWaterMark`, `onProgress`. Emits `'info'`, `'loop'`; exposes `await stream.getInfo()`.
- **`streamContinuous(tracksOrProvider, options)`** & **`streamQueue(queue, options)`**: Continuous multi-track audio streams with automatic `PlayabilityError` skipping (`'trackSkipped'`, `maxConsecutiveSkips: 15`), `'trackStart'`, `'trackEnd'`, `'trackError'`, opt-in `smooth`, and `prefetchNextTrack` warm-up on `streamQueue`.
- **`watchLive(target, options)`** *(alias: `watchlive`)*: Streams spliced live `audio/mp4` with optional `smooth`, `profileId`, `userId`, `timeoutMs`, `allowVod`. Emits `'info'` and `'liveSegment'`; exposes `await stream.getInfo()`.
- **`AudioQueue` & `QueueManager`**: Full queue controls, FIFO `maxSize` or unlimited mode, toggleable `setPersonalized(bool)`, `snapshot()`/`restore()`, and multi-session lazy idle reaping. See [`docs/QUEUE_WATCHLIVE_SMOOTH.md`](./docs/QUEUE_WATCHLIVE_SMOOTH.md).
- **`ProfileStore`**: Encrypted multi-profile TV OAuth database, `startProfileLogin` / `completeProfileLogin`, `deleteProfile`, `deleteOwnProfile`, `mapUserToProfile`, `lockUserProfile`, `unlockUserProfile`, `setSingleProfileMode`, `rotateMasterKey`, `checkProfileHealth`, `resolveAccessToken`. See [`docs/PROFILES_AND_SECURITY.md`](./docs/PROFILES_AND_SECURITY.md).
- **`SmoothStreamPacer` / `createSmoothStream(opts)` / `pipeSmooth(stream, opts)`**: Monotonic token-bucket stream pacer with `setBitrate()`, `setBytesPerSecond()`, and `getStats()`.
- **`downloadAudio(target, outputPath, opts)`** & **`downloadVideo(target, outputPath, opts)`**: Seekable `.opus`/`.m4a` audio downloads and pure-JS lossless `.webm`/`.mp4` video + audio downloads with sidecars (`writeSubs`, `writeAutoSubs`, `subLangs`, `subFormat`, `writeThumbnail`, `writeInfoJson`, `writeDescription`).
- **`listFormats`**, **`getSubtitles`**, **`downloadSubtitles`**, **`getPlaylist`**, **`downloadPlaylist`**, **`getRelatedVideos`**, **`parseChapters`**, **`muxer`**: Metadata, recommendations, batch downloads, and low-level pure-JS container muxers.
- **`new Ytdlm(defaultOptions)`**: Convenience wrapper with `stream`, `streamContinuous`, `streamQueue`, `watchLive` / `watchlive`, `getRelated`, `createQueue`, `createSmoothStream`, `getProfileStore` (lazy), `download`, `downloadVideo`, `listFormats`, `getSubtitles`, `downloadSubtitles`, `getPlaylist`, `downloadPlaylist`, `getInfo`, `search`, `serve`, `normalizeSpeed`, `buildAtempoFilter`, and `clearCache`.

---

## 6. HTTP Streaming & Metadata Gateway (`ytdlm serve`)

Run `ytdlm` as a local or sidecar HTTP service for Python, Java, Rust, Go, C#, or browser backends:

```bash
ytdlm serve --port 8787 --host 127.0.0.1
```

### Read-Only Endpoints (Enabled by Default)

| Endpoint | Description |
| :--- | :--- |
| `GET /stream?v=<id_or_url>&itag=251&guest=1&start=0&loop=0&speed=1.0&tape=0&smooth=0&profile=&user=&webmOnly=0` | Streams live audio (`audio/webm; codecs="opus"` or `audio/mp4; codecs="mp4a.40.2"`) with `X-Video-Id`, `X-Audio-Itag`, `X-Audio-Mode`, `X-Audio-Container`, `X-Smooth-Streaming`, `X-Duration-Ms`, `X-Audio-Bitrate`, `X-Audio-Speed`, and `X-Audio-Atempo-Filter` headers. |
| `GET /watchlive?v=<id_or_url>&smooth=0&profile=&user=` | Streams active live broadcast audio (`audio/mp4; codecs="mp4a.40.2"`, `X-Live-Stream: true`, `X-Smooth-Streaming`). |
| `GET /related?v=<id_or_url>&limit=20&personalized=0&profile=&user=&includeLive=0` | Returns related video items as JSON (`limit` clamped `1..50`). |
| `GET /info?v=<id_or_url>&itag=251&speed=1.0&profile=&user=&webmOnly=0` | Returns track metadata and `streamUrl`. |
| `GET /search?q=<query>&limit=5` | Searches YouTube in anonymous Guest mode. |
| `GET /formats?v=<id_or_url>&guest=0\|1&profile=&user=` | Returns adaptive video/audio formats, quality presets, audio tracks, captions, and chapters. |
| `GET /playlist?list=<id_or_url>&limit=50` | Returns playlist title and items (`limit` clamped `1..100`). |
| `GET /subtitles?v=<id_or_url>&lang=en&format=srt\|vtt\|json3&auto=0\|1` | Returns subtitle text or JSON3 captions. |
| `GET /health` | Health check listing active routes. |

Unplayable tracks return structured JSON (`{ error, code, requiresLogin, skipRecommended: true }`) with HTTP `403` (login/age/private/members) or `422` (unavailable/geo/live-offline).

> [!TIP]
> **Authentication, CORS & Opt-In Mutating Routes**:
> - Set `YTDLM_API_KEY=<secret>` to require timing-safe `X-API-Key` or `Authorization: Bearer` auth on all routes.
> - **CORS is disabled by default**; opt in via `YTDLM_CORS_ORIGIN=https://your-app.example`.
> - **Profile, mapping, and queue management routes** (`/profiles`, `/mappings`, `/queues`, `POST`/`DELETE`) are disabled by default (`405`) and **fail closed** unless **both** `YTDLM_ALLOW_MUTATIONS=1` (`allowMutations: true`) and a non-empty `YTDLM_API_KEY` (`apiKey`) are configured. See [`docs/PROFILES_AND_SECURITY.md`](./docs/PROFILES_AND_SECURITY.md#7-http-gateway-mutation-security) for the full route list.

---

## 7. Multi-Language SDKs & Integration Examples

All examples below are generic media-streaming integrations ready for any web service, desktop player, CLI tool, or audio pipeline.

### 7.1. Node.js ([`sdks/javascript/audio-player.js`](./sdks/javascript/audio-player.js))

```javascript
const { AudioQueue, streamQueue, watchLive } = require('@ytdlm/ytdlm');

// Queue-backed audio player with smooth pacing and automatic unplayable-track skipping
const queue = new AudioQueue({ autoQueue: true, maxSize: 20, personalized: false });
queue.enqueue(['aqz-KE-bpKQ']);

const playerStream = streamQueue(queue, { smooth: true });
playerStream.on('trackStart', info => console.log('Playing:', info.title));
playerStream.on('trackSkipped', evt => console.log('Skipped:', evt.videoId, evt.code));
playerStream.pipe(process.stdout);

// Or listen directly to a live broadcast:
// watchLive('<live_video_id>', { smooth: true }).pipe(process.stdout);
```

See [`sdks/javascript/audio-player.js`](./sdks/javascript/audio-player.js) for a complete runnable script covering `AudioQueue`, `streamQueue`, `watchLive`, and `ProfileStore`.

### 7.2. Python ([`sdks/python/ytdlm.py`](./sdks/python/ytdlm.py) & [`sdks/python/audio_player.py`](./sdks/python/audio_player.py))

```python
from ytdlm import YtdlmClient

ytdlm = YtdlmClient(server_url="http://127.0.0.1:8787")

# 1. Paced audio pipe (zero transcoding — read WebM/Opus bytes straight from stdout)
proc = ytdlm.open_stream_pipe("aqz-KE-bpKQ", smooth=True, speed=1.0)
chunk = proc.stdout.read(8192)
proc.terminate()

# 2. Livestream audio pipe & related videos
live_proc = ytdlm.watch_live_pipe("<live_video_id_or_url>", smooth=True)
live_proc.terminate()

related = ytdlm.get_related("aqz-KE-bpKQ", limit=5, personalized=False)
print([item["title"] for item in related.get("items", [])])

# 3. Lossless video + audio download
ytdlm.download_video("aqz-KE-bpKQ", output_path="./downloads", quality="1080p")
```

See [`sdks/python/README.md`](./sdks/python/README.md) and [`sdks/python/audio_player.py`](./sdks/python/audio_player.py).

### 7.3. Java ([`sdks/java/YtdlmClient.java`](./sdks/java/YtdlmClient.java))

```java
import dev.ytdlm.YtdlmClient;
import java.io.InputStream;

public class MediaPlayerExample {
    public static void main(String[] args) throws Exception {
        YtdlmClient ytdlm = new YtdlmClient("ytdlm", "http://127.0.0.1:8787", 251, true);

        // HTTP URLs for any Java HTTP audio player or media service
        String streamUrl = ytdlm.getStreamUrl("aqz-KE-bpKQ", 251, 0L, 1.0);
        String liveUrl = ytdlm.getWatchLiveUrl("<live_video_id_or_url>", true);

        // Direct binary stdout stream pipe
        try (InputStream audio = ytdlm.openStreamPipe("aqz-KE-bpKQ")) {
            byte[] header = audio.readNBytes(4096);
            System.out.println("Header bytes: " + header.length);
        }

        // Related videos, profiles, and lossless video download
        String relatedJson = ytdlm.getRelatedJsonViaHttp("aqz-KE-bpKQ", 10, false);
        String profilesJson = ytdlm.listProfilesJsonViaCli();
        ytdlm.downloadVideoViaCli("aqz-KE-bpKQ", "./downloads", "highest", true);
    }
}
```

### 7.4. Rust ([`sdks/rust/src/lib.rs`](./sdks/rust/src/lib.rs))

```rust
use tokio::io::AsyncReadExt;
use ytdlm_rs::YtdlmClient;

pub async fn stream_and_download() -> std::io::Result<()> {
    let ytdlm = YtdlmClient::default().try_with_server_url("http://127.0.0.1:8787")?;

    // Live audio pipe via Tokio async process
    let mut child = ytdlm.spawn_stream("aqz-KE-bpKQ", 0)?;
    if let Some(mut out) = child.stdout.take() {
        let mut buf = [0u8; 4096];
        let _ = out.read(&mut buf).await?;
    }
    let _ = child.kill().await;

    // Livestream pipe & HTTP URL
    let live_url = ytdlm.get_watchlive_url("<live_video_id_or_url>", true);
    println!("Live URL: {live_url}");

    // Inspect formats & download highest quality video
    let formats = ytdlm.list_formats_json("aqz-KE-bpKQ").await?;
    println!("Title: {}", formats["title"]);
    ytdlm.download_video("aqz-KE-bpKQ", "./downloads", "highest", true).await?;
    Ok(())
}
```

### 7.5. Go & C#

#### Go (`os/exec` live audio pipe or `net/http`)

```go
cmd := exec.Command("ytdlm", "stream", "aqz-KE-bpKQ", "-f", "251", "--guest", "--smooth", "-o", "-", "-q")
stdoutPipe, err := cmd.StdoutPipe()
if err != nil {
    return err
}
if err := cmd.Start(); err != nil {
    return err
}
// Read paced WebM/Opus bytes from stdoutPipe (or stream via GET http://127.0.0.1:8787/stream?v=...&smooth=1)
```

#### C# (`HttpClient` HTTP gateway stream)

```csharp
using var http = new HttpClient();
string streamUrl = $"http://127.0.0.1:8787/stream?v={Uri.EscapeDataString(videoId)}&itag=251&guest=1&smooth=1";
using Stream audioStream = await http.GetStreamAsync(streamUrl);
// Feed audioStream into your decoder, media player, or HTTP response
```

---

## 8. Testing & Verification

Run the automated test suite ([`test/verify.js`](./test/verify.js)), which validates against Creative Commons / open-source benchmark media (Blender Foundation's *Big Buck Bunny*, `aqz-KE-bpKQ`):

```bash
npm test
```

The verification suite covers:
- **Offline unit & security tests**: `ProfileStore` (AES-256-GCM encryption, per-profile AAD tamper rejection, `rotateMasterKey`, N:1 mapping, single-profile locks, IDOR-safe `deleteOwnProfile`), `SmoothStreamPacer` & `pipeSmooth`, `AudioQueue` & `QueueManager`, `PlayabilityError` classification, `parseLiveFmp4Segment` ISO BMFF splicing, Protobuf/SABR demuxing, WebM speed patching, pure-JS `muxer`, CLI `parseArgs`, fail-closed HTTP mutation guards, and zero-`child_process` supply-chain invariants.
- **Live integration tests (CI-aware)**: `getInfo()`, `streamAudio(..., { smooth: true })`, `getRelatedVideos()`, `streamQueue()` auto-skipping unplayable/age-restricted tracks, `watchLive()` fMP4 splicing, `listFormats()`, `downloadVideo()`, `getSubtitles()`, `getPlaylist()`, and HTTP gateway endpoints.

---

## 9. Contributing

Bug fixes, protocol updates, performance improvements, and SDK additions are welcome. Read [`CONTRIBUTING.md`](./CONTRIBUTING.md) before opening an Issue or Pull Request—in particular, never reference copyrighted commercial media in tests, docs, or commits (use Creative Commons or open-source media such as `aqz-KE-bpKQ`).

---

## 10. License & Legal Disclaimer

Released into the public domain under [The Unlicense](./LICENSE) ([unlicense.org](https://unlicense.org/)). See [`DISCLAIMER.md`](./DISCLAIMER.md) for the full Universal Zero-Responsibility & Zero-Liability Notice.

> [!CAUTION]
> **Universal Zero-Responsibility & Zero-Liability Notice**
>
> 1. **Strictly "AS IS" / "AS AVAILABLE" — No Warranties**: `ytdlm` is provided free of charge strictly "AS IS" and "AS AVAILABLE", without express, implied, or statutory warranties of any kind (including merchantability, fitness for a particular purpose, non-infringement, or legality in any jurisdiction).
> 2. **Zero Responsibility & Zero Liability for Any Party**: No person, entity, or party—including original authors, creators, maintainers, contributors, package publishers, mirror operators, distributors, and end users, operators, or deployers—assumes any legal, civil, criminal, administrative, statutory, or financial responsibility or liability of any kind (direct, indirect, vicarious, contributory, secondary, punitive, or consequential) arising out of or relating to `ytdlm` or its use.
> 3. **Source Code Only, No DRM Circumvention & No Affiliation**: This repository distributes source code only, hosts/caches/proxies no third-party media, performs no DRM circumvention (17 U.S.C. § 1201 or equivalent laws worldwide), and is not affiliated with, endorsed by, or sponsored by YouTube, Google LLC, or Alphabet Inc.
> 4. **Universal Non-Responsibility (Including End Users & Operators)**: Neither authors/contributors nor end users/operators accept any responsibility, assumption of risk, contractual duty, or indemnification obligation under this notice. Nothing here constitutes legal advice.
>
> Full text: [`DISCLAIMER.md`](./DISCLAIMER.md)
