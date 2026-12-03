# ytdlm — Pure-JS SABR UMP Audio Streamer & Video Downloader

[![License: Unlicense](https://img.shields.io/badge/License-Unlicense-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg)](./package.json)

`ytdlm` is a pure-JavaScript media engine, `yt-dlp`-style CLI, and HTTP gateway built directly on YouTube's **SABR UMP** (*Server-side ABR Unified Media Protocol*) transport. It has zero npm dependencies and does not call FFmpeg or `child_process`.

It handles both **real-time WebM/Opus audio streaming** (~270–350ms startup, constant `O(1)` memory) and **full video + audio downloads** (defaulting to the highest available resolution and framerate up to 4K60 / 8K, losslessly muxed in pure JS to `.webm`, `.mp4`, or RFC 7845 `.opus`), along with YouTube Premium Enhanced Bitrate and HQ Audio, subtitles, chapters, thumbnails, and playlists. Client SDKs and examples are included for Node.js, Python, Java, Rust, Go, and C#.

> [!CAUTION]
> **Legal Disclaimer — "AS IS" & Universal Zero Responsibility / Zero Liability**
>
> `ytdlm` is an independent open-source protocol research and container-muxing tool provided strictly **"AS IS"** and **"AS AVAILABLE"** with **no warranties of any kind**. This repository contains **source code only**: it does not host, cache, proxy, or distribute any media content, and it performs **no DRM circumvention**.
>
> **No person, entity, or party whatsoever assumes any legal, civil, criminal, administrative, statutory, or financial responsibility or liability of any kind** arising out of or relating to `ytdlm` or its use—neither original authors, creators, maintainers, contributors, package publishers, mirror operators, or distributors, nor end users, operators, or deployers. No party accepts any liability, assumption of risk, or indemnification obligation under this notice. See [`DISCLAIMER.md`](./DISCLAIMER.md) for the full text.

> [!IMPORTANT]
> **Audio Streaming Backward Compatibility**
>
> Existing real-time audio streaming interfaces—`streamAudio()`, `createSabrAudioStream()`, `streamContinuous()`, `downloadAudio()`, `getInfo()`, `GET /stream`, `ytdlm stream`, `ytdlm <url> -o -`, `ytdlm download -f 251`, and the Python, Java, and Rust stream pipes—remain unchanged (`O(1)` memory at ~512 KB/stream, ~270–350ms TTFB, 0% transcode CPU, no FFmpeg, 24/7 session auto-healing).

---

## Table of Contents

1. [Why `ytdlm`?](#1-why-ytdlm)
2. [Deep-Dive Technical Architecture](#2-deep-dive-technical-architecture)
   - [2.1. SABR UMP Audio & Adaptive Media Pipeline](#21-sabr-ump-audio--adaptive-media-pipeline)
   - [2.2. Anonymous Guest Isolation vs. YouTube Premium TV OAuth & Multi-Track Audio](#22-anonymous-guest-isolation-vs-youtube-premium-tv-oauth--multi-track-audio)
   - [2.3. Pure-JS Lossless Muxing (`src/muxer.js`) — Zero FFmpeg](#23-pure-js-lossless-muxing-srcmuxerjs--zero-ffmpeg)
   - [2.4. Binary EBML/WebM Patching & Zero-Chopping Speed Control (`0.10x – 4.00x`)](#24-binary-ebmlwebm-patching--zero-chopping-speed-control-010x--400x)
   - [2.5. Unlimited Multi-Stream Concurrency (O(1) RAM) & 24/7 Continuous Playback](#25-unlimited-multi-stream-concurrency-o1-ram--247-continuous-playback)
   - [2.6. Security & Supply Chain Hardening](#26-security--supply-chain-hardening)
3. [Project Structure](#3-project-structure)
4. [Installation & CLI Usage (`bin/ytdlm.js`)](#4-installation--cli-usage-binytdlmjs)
5. [Node.js API Reference (`src/index.js`)](#5-nodejs-api-reference-srcindexjs)
6. [HTTP Streaming & Metadata Gateway (`ytdlm serve`)](#6-http-streaming--metadata-gateway-ytdlm-serve)
7. [Multi-Language SDK & Integration Guides](#7-multi-language-sdk--integration-guides)
   - [7.1. JavaScript / TypeScript (`discord.js` v14 + `@discordjs/voice`) — Zero-FFmpeg](#71-javascript--typescript-discordjs-v14--discordjsvoice--zero-ffmpeg)
   - [7.2. Python (`sdks/python/ytdlm.py`)](#72-python-sdkspythonytdlmpy)
   - [7.3. Java (`sdks/java/YtdlmClient.java`)](#73-java-sdksjavaytdlmclientjava)
   - [7.4. Rust (`sdks/rust/src/lib.rs`)](#74-rust-sdksrustsrclibrs)
   - [7.5. Go (`DiscordGo`) & C# (`Discord.Net` / `DSharpPlus`)](#75-go-discordgo--c-discordnet--dsharpplus)
8. [Testing & Verification](#8-testing--verification)
9. [Contributing](#9-contributing)
10. [License & Legal Disclaimer](#10-license--legal-disclaimer)

---

## 1. Why `ytdlm`?

| Feature | Traditional Downloaders | `ytdlm` (Pure-JS SABR UMP Engine) |
| :--- | :--- | :--- |
| **External Binaries & Dependencies** | Requires Python + FFmpeg + external JS runtimes | **0 npm dependencies, 0 FFmpeg, 0 `child_process`** (pure Node.js >= 18) |
| **Live Audio Startup Latency (TTFB)** | Waits for process spawn or full download (1.5s – 5s+) | **~270ms – 350ms** (emits patched WebM Init + first Opus Cluster immediately) |
| **Audio Transcode CPU & RAM** | Re-encodes via FFmpeg; RAM grows with track length | **0% Transcode CPU** + **Constant $O(1)$ RAM (~512 KB / stream)** with backpressure |
| **Full Video + Audio Downloading** | Calls FFmpeg subprocess to merge adaptive tracks | **Pure-JS Lossless Muxing (`src/muxer.js`)**: defaults to **highest resolution & fps (up to 4K60/8K)** + best audio into seekable `.webm` (VP9/AV1 + Opus) or `.mp4` (H.264/AV1 + AAC) |
| **YouTube Premium Quality** | Manual cookie extraction or complex format flags | **Automatic via `ytdlm auth login`** (TV OAuth): prioritizes **1080p Premium Enhanced Bitrate (`356`/`616`)** & **HQ Audio (`774` Opus / `141` AAC ~256kbps)**, while Guest mode works zero-config up to 4K60 + `251`/`140` |
| **Multi-Track Audio Intelligence** | Often grabs AI auto-dubbed or DRC-compressed tracks | Always prioritizes **Original (`acont=original`)** non-DRC audio by default; `--audio-track <lang>` picks any dub language |
| **24/7 Continuous Streaming (10h+ mixes)** | Drops connection when CDN URL expires (`HTTP 403`) | **Auto-Healing SABR Session Refresh (`refreshSabrSession`)** resumes from exact millisecond |
| **Downloaded Audio Seekability** | Raw UMP dumps often show `00:00` or fail to seek | Full binary patching of `Duration` + `56-byte SeekHead` + multi-pass `Cues`, plus **RFC 7845 Ogg Opus (`.opus`)** remux with embedded Vorbis tags |
| **Playback Speed (`0.10x – 4.00x`)** | WSOLA slicing chops/drops 50–75% of audio frames | **2-Decimal Precision (`0.10` / `0,10` .. `4.00`)** with native WebM `TimecodeScale` patching & `atempoFilter` DSP metadata |
| **`yt-dlp`-Style Workflows** | External CLI ecosystem only | Built-in **format listing (`-F`)**, **format expressions (`-f`)**, **output templates (`-o`)**, **subtitles (`SRT`/`VTT`/`JSON3`)**, **chapters**, **thumbnails**, **info JSON**, and **playlists + download archive** |

---

## 2. Deep-Dive Technical Architecture

### 2.1. SABR UMP Audio & Adaptive Media Pipeline

```mermaid
flowchart LR
    subgraph Client["Client Application (Node.js, CLI, HTTP, Py, Java, Rust)"]
        A["Request: Video / Playlist URL, VideoID, or Search Query"]
    end

    subgraph Innertube["1. InnerTube, Guest Pool & Metadata (src/innertube.js)"]
        B["Guest VisitorData Pool (16 Rotating Anonymous Sessions) / TV OAuth"]
        C["POST /youtubei/v1/player (TVHTML5) + 60s Context LRU + /browse Playlist"]
        D["oEmbed, Captions & Description Chapters Parser"]
    end

    subgraph Decipher["2. Hardened In-Memory VM & n-LRU (src/decipher.js)"]
        E["In-Memory base.js (Zero Disk Writes)"]
        F["n-Challenge Decipher + 512-Entry LRU"]
    end

    subgraph Transport["3. SABR UMP & Direct Adaptive Transport (src/protobuf.js)"]
        G["VideoPlaybackAbrRequest (Audio / Video Track Bitfields)"]
        H["POST googlevideo.com/videoplayback?alr=yes&rn=N or Ranged Direct HTTPS"]
        I["UMP Track Demuxer (Part 20 Header, Part 21 Media, Part 35 Cookie, Part 43 Redirect)"]
    end

    subgraph LiveAudio["4a. Real-Time Audio Pipeline (src/sabr-stream.js & src/webm.js)"]
        J["Live Stream: O(1) RAM Indeterminate WebM + 0.10x..4.00x Speed"]
        K["Seekable Audio Download: Duration + 56B SeekHead + Multi-Pass Cues"]
    end

    subgraph VideoMux["4b. Video, Subtitle & Playlist Engine (src/video-downloader.js & src/muxer.js)"]
        L["Pure-JS Lossless Muxer: WebM (VP9/AV1+Opus), fMP4 (H.264/AV1+AAC), Ogg Opus"]
        M["Sidecars: SRT/VTT/JSON3 Subtitles, Thumbnail, .info.json, Description, Archive"]
    end

    A --> B & D
    B --> C
    C --> F
    E --> F
    F --> G --> H --> I
    I --> J & K
    I --> L
    D --> M
```

### 2.2. Anonymous Guest Isolation vs. YouTube Premium TV OAuth & Multi-Track Audio

In [`src/innertube.js`](./src/innertube.js) and [`src/video-downloader.js`](./src/video-downloader.js):

1. **Zero-Config Anonymous Guest Mode (`TV_GUEST_SABR_251` & Guest Adaptive Media)**:
   - Fetches an anonymous Guest `visitorData` token from `https://www.youtube.com/sw.js_data` and calls `/youtubei/v1/player` as `TVHTML5` with **zero cookies and zero `Authorization` headers**.
   - Delivers up to **4K60 / 8K adaptive video** + clean original **Opus `251` (~135–160kbps)** or **AAC `140` (~128kbps)** audio out of the box.
2. **YouTube Premium via TV OAuth (`ytdlm auth login`)**:
   - **Video + Audio Downloads (`downloadVideo` / `listFormats`)**: When authenticated with a YouTube Premium TV OAuth token, `ytdlm` automatically unlocks and prioritizes **1080p Premium Enhanced Bitrate video** (`itag 356` / `itag 616`) AND **Premium High-Quality Audio** (`itag 774` Opus ~256kbps for WebM; `itag 141` AAC ~256kbps for MP4). Pass `--no-premium` (`preferPremium: false`) or `--guest` (`guest: true`) to opt out at any time.
   - **Strict Guest Fallback for Audio Streaming (`resolveSabrContext`)**: For real-time audio streaming, if a video does not expose `itag 774`, `ytdlm` **discards the authenticated context** and resolves `itag 251` through an **Anonymous Guest session (`guest: true`)**. Main account tokens are never used to stream standard `itag 251`.
3. **Multi-Track Audio Intelligence (`pickAudioFormat`)**:
   - Inspects base64/plaintext `xtags` and `audioTrack` metadata to always prioritize the **Original audio track** (`acont=original` / `.4` track ID) over AI auto-dubbed tracks (`dubbed-auto`).
   - Automatically avoids Dynamic Range Compression (`drc`) tracks when a clean studio track is available (`774` > non-DRC `251` > DRC `251` for WebM; `141` > non-DRC `140` > DRC `140` for MP4).
   - Select any dubbed language or track ID explicitly via `--audio-track <lang_or_id>` (e.g., `--audio-track en`, `--audio-track vi`, `--audio-track ja.3`).

### 2.3. Pure-JS Lossless Muxing (`src/muxer.js`) — Zero FFmpeg

[`src/muxer.js`](./src/muxer.js) performs **100% pure-JavaScript, zero-transcode container muxing** directly on binary media streams with **zero external binaries**:

- **WebM Video + Audio Muxer (`muxWebmVideoAudio`)**:
  - Parses both EBML/WebM inputs (`parseWebmContainer`), combines video (`VP9`/`AV1`) and audio (`Opus` `774`/`251`) `TrackEntry` descriptors, chronologically interleaves video keyframes and audio blocks into aligned `Cluster` elements, and generates a seekable `.webm` with patched `Duration`, `SeekHead`, and multi-pass `Cues`.
- **fMP4 (ISO BMFF) Video + Audio Muxer (`muxFmp4VideoAudio`)**:
  - Parses ISO BMFF boxes (`ftyp`, `moov`, `mvex`, `moof`, `mdat`), merges video (`H.264`/`AV1`) and audio (`AAC` `141`/`140`) `trak` and `trex` entries with remapped track IDs (`1` = video, `2` = audio), sorts all media fragments chronologically by decode timestamp, rewrites `mfhd` sequence numbers sequentially, and outputs a standard playable `.mp4`.
- **Single-Track WebM Finalizer (`finalizeWebmSingleTrack`)**:
  - Finalizes `--no-audio` / `--video-only` WebM downloads with accurate `Duration`, `SeekHead`, and `Cues` tables.
- **RFC 7845 Ogg Opus Remuxer (`remuxWebmOpusToOggOpus`)**:
  - Losslessly extracts Opus packets from WebM blocks and repacks them into RFC 7845 Ogg Opus (`.opus`) pages with exact granule positions, IEEE CRC-32 page checksums, `OpusHead`, and embedded Vorbis `OpusTags` (`TITLE`, `ARTIST`, `ENCODER`).

### 2.4. Binary EBML/WebM Patching & Zero-Chopping Speed Control (`0.10x – 4.00x`)

Raw UMP media payloads (`Part 21`) contain an unpatched WebM Initialization Segment (`Duration = 0` and a fixed Segment size) followed by fragmented `Cluster` chunks. [`src/webm.js`](./src/webm.js) handles:

- **Live Streaming Mode (`buildStreamingWebmInit`)**:
  - Patches `Segment -> Info -> Duration` (`0x4489`, 64-bit float) with the track's effective duration (`durationMs / speed`).
  - Rewrites the 12-byte `Segment` header (`0x18538067`) to the standard 8-byte EBML unknown/indeterminate streaming size (`18 53 80 67 01 FF FF FF FF FF FF FF`).
- **Seekable File Download Mode (`buildSeekableWebmFile`)**:
  - Injects a 56-byte `SeekHead` (`0x114D9B74`) pointing to `Info`, `Tracks`, and `Cues`, and runs a convergent multi-pass loop to build the `Cues` index table (`0x1C53BB6B`).
- **Fine-Grained Playback Speed Control (`0.10x` to `4.00x`, step `0.01`)**:
  - Accepts both dot (`0.10`, `0.11`, ..., `4.00`) and comma (`"0,10"`, `"0,11"`, ..., `"4,00"`) decimal formats via `normalizePlaybackSpeed()`.
  - **Pitch-Preserving Mode (`preservePitch: true`, default)**: Decomposes any speed in `[0.10, 4.00]` into a smooth multi-stage `atempo` cascade (`buildAtempoFilter('0,11') -> 'atempo=0.5,atempo=0.5,atempo=0.5,atempo=0.88'`).
  - **Zero-Chopping Analog Tape Resampling Mode (`preservePitch: false` / `--tape` / `?tape=1`)**: Uses continuous sample-rate interpolation (`asetrate=48000*speed,aresample=48000`) so **0% of audio frames are ever dropped or repeated**.

### 2.5. Unlimited Multi-Stream Concurrency (O(1) RAM) & 24/7 Continuous Playback

1. **Constant $O(1)$ Memory per Active Stream (`retainClusters: false`)**:
   - In [`createSabrAudioStream`](./src/sabr-stream.js), `WebmClusterAssembler` runs with `retainClusters: false`.
   - As soon as a WebM `Cluster` is pushed to the Node.js `Readable` stream, its `Uint8Array` payload is immediately eligible for garbage collection.
   - Combined with native stream **backpressure (`highWaterMark: 512 KB`)**, `ytdlm` pauses SABR network polling whenever the consumer buffer is full and resumes only when the downstream player reads more frames (~16–20 KB/s).
   - **Result**: Streaming 100 concurrent audio channels consumes only ~50 MB of RAM in total.
2. **16-Session Rotating Guest Pool**:
   - [`src/innertube.js`](./src/innertube.js) maintains a rotating pool of up to 16 independent anonymous `visitorData` tokens (`GUEST_POOL_MAX = 16`), distributing concurrent stream initialization across separate guest sessions.
3. **Short-Lived Context LRU Cache (`60s` TTL) & `n`-Token LRU Cache (`512` entries)**:
   - `resolveSabrContext` caches resolved track contexts in a 64-entry LRU (`60s` TTL), cutting network round-trips in half when applications call `getInfo()` followed by `streamAudio()` or `downloadAudio()`.
   - [`src/decipher.js`](./src/decipher.js) caches transformed `n` tokens in a 512-entry in-memory LRU (`nTokenCache`) for instant $O(1)$ URL deciphering without re-invoking the VM.
4. **Auto-Healing SABR Session Refresh (`refreshSabrSession`)**:
   - During multi-hour streams or 24/7 radio playback, if a `googlevideo.com` URL expires (`HTTP 403`) or encounters transient network errors, `refreshSabrSession()` bypasses cache (`forceRefresh: true`), resolves a fresh `serverAbrStreamingUrl`, deciphers the new `n` challenge, and resumes fetching clusters from `lastEmittedTc` without interrupting the output stream.
5. **Infinite 24/7 Loop (`loop: true`) & Continuous Multi-Track Queue (`streamContinuous`)**:
   - Pass `{ loop: true }` to `streamAudio()` (or `--loop` in CLI / `?loop=1` in HTTP) to loop a single stream 24/7, or use `streamContinuous(playlistOrAsyncFn, options)` to stream an infinite queue back-to-back.

### 2.6. Security & Supply Chain Hardening

`ytdlm` adheres to zero-trust security practices and strict supply chain hygiene:

1. **Zero Shell Access (`0` `child_process` Imports)**:
   - The core library, muxer, video engine, and CLI are 100% pure JavaScript with **zero** `child_process` imports or subprocess spawning.
2. **Zero Obfuscated Payloads & Zero Long Strings**:
   - All constants and CLI help strings are written transparently in modular plaintext segments (`<= 60` chars per single-line literal in `src/` and `bin/`), eliminating obfuscated or base64-encoded payload patterns.
3. **In-Memory Hardened VM Execution Sandbox**:
   - [`src/decipher.js`](./src/decipher.js) fetches `base.js` purely in memory (zero temp-file writes) and runs inside a `vm.createContext` sandbox with the host `Function` constructor excluded.
4. **Strict Media & Redirect URL Allowlists + Path-Traversal Sanitization**:
   - Direct media fetches, subtitle/thumbnail fetches, and SABR Part 43 redirects are strictly validated against HTTPS-only YouTube/GoogleVideo host allowlists (`isAllowedSabrRedirectUrl`, `isAllowedYouTubeMediaUrl`).
   - Output filename templates (`renderOutputTemplate`) sanitize every interpolated field (`%(title)s`, `%(uploader)s`, etc.) to strip path separators, control characters, and `..` sequences.
5. **Fail-Fast Network Timeouts & Lean Scoped npm Distribution**:
   - Every HTTP request uses explicit `AbortSignal.timeout(...)` guards. The npm package `@ytdlm/ytdlm` bundles only pure Node.js runtime code (`bin/` and `src/`).

---

## 3. Project Structure

```text
ytdlm/
├── package.json                # Node.js package config (@ytdlm/ytdlm, CommonJS + ESM + CLI)
├── LICENSE                     # Canonical SPDX The Unlicense (Public Domain)
├── DISCLAIMER.md               # Universal Zero-Responsibility & Zero-Liability Notice
├── CONTRIBUTING.md             # Contributor Guidelines & Benchmark Test Standards
├── README.md                   # Architecture, CLI, API, HTTP Gateway & SDK Documentation
├── bin/
│   └── ytdlm.js                # yt-dlp compatible CLI (video, download, audio, stream, formats, playlist, subs, info, search, serve, auth)
├── src/
│   ├── index.js                # CommonJS entrypoint (audio streaming + video/format/subtitle/playlist/muxer APIs)
│   ├── index.mjs               # ES Module entrypoint
│   ├── protobuf.js             # Pure-JS Protobuf wire codec, audio/video Track ABR encoder & SABR UMP demuxer
│   ├── webm.js                 # EBML/WebM live patcher, SeekHead/Cues builder & 0.10x..4.00x Speed Engine
│   ├── muxer.js                # Pure-JS lossless muxer (WebM VP9/AV1+Opus, fMP4 H.264/AV1+AAC, Ogg Opus)
│   ├── video-downloader.js     # Adaptive video/audio engine, format picker, templates, subtitles, thumbnails & playlists
│   ├── decipher.js             # In-memory hardened VM base.js n-challenge decipher & 512-entry LRU cache
│   ├── innertube.js            # TVHTML5 Guest Pool, TV OAuth (Premium Video & 774/141), Search, Playlist, Chapters & 60s LRU
│   ├── sabr-stream.js          # Backpressure-aware O(1) Readable audio stream, auto-heal & seekable audio downloader
│   └── server.js               # HTTP Streaming & Metadata Gateway (/stream, /info, /search, /formats, /playlist, /subtitles, /health)
├── sdks/
│   ├── javascript/
│   │   └── discord-js-bot.js   # Example JavaScript / @discordjs/voice Multi-Guild & 24/7 Manager
│   ├── python/
│   │   ├── pyproject.toml      # PyPI package configuration (ytdlm)
│   │   ├── ytdlm.py            # Python SDK (Audio Pipe, HTTP Gateway, Video Download, Formats & Playlists)
│   │   └── discord_py_bot.py   # Example discord.py bot using FFmpegOpusAudio(codec="copy")
│   ├── java/
│   │   ├── pom.xml             # Maven / JitPack build configuration (dev.ytdlm:ytdlm-java)
│   │   └── YtdlmClient.java    # Java 11+ SDK (Lavaplayer/Lavalink HTTP, Stream Pipe, Formats, Playlists & Video CLI)
│   └── rust/
│       ├── Cargo.toml          # Crates.io package configuration (ytdlm-rs)
│       └── src/lib.rs          # Rust SDK (Tokio / Songbird Stream, Format Listing & Video Download)
└── test/
    └── verify.js               # Automated offline + live verification suite (Audio, Video, Muxer, Subtitles, Playlist, HTTP, Security)
```

---

## 4. Installation & CLI Usage ([`bin/ytdlm.js`](./bin/ytdlm.js))

Requirements: **Node.js >= 18.0.0** (zero external npm dependencies, zero FFmpeg required).

```bash
# Node.js / CLI (npm):
npm install -g @ytdlm/ytdlm

# Python SDK (PyPI):
pip install ytdlm

# Rust SDK (crates.io):
cargo add ytdlm-rs
```

### CLI Commands

| Command | Description |
| :--- | :--- |
| `ytdlm video <url> [options]` *(alias: `dl-video`)* | Download video + highest quality audio (defaults to highest available resolution & fps, Premium when authenticated), losslessly muxed in pure JS to `.webm` or `.mp4`. |
| `ytdlm download <url> [options]` *(or bare `ytdlm <url>`)* | Smart downloader: downloads highest-quality video + audio by default; automatically downloads audio-only when `-x`/`--audio-only` or an audio format (`-f 251`, `-f 774`, `-f bestaudio`) is passed. |
| `ytdlm audio <url> [-o path]` | Always download seekable audio (`.opus` WebM/Opus, or RFC 7845 Ogg Opus with `--ogg-opus` / `--audio-format opus`). |
| `ytdlm stream <url_or_query>` | Stream live WebM/Opus audio to `stdout` (or to a file with `-o`). |
| `ytdlm <url_or_query> -o -` | `yt-dlp`-compatible drop-in syntax for piping live audio to `stdout` (always resolves to live audio streaming). |
| `ytdlm formats <url> [-j]` *(or `-F` / `--list-formats`)* | List all adaptive video/audio formats, codecs, bitrates, Premium flags, audio tracks, and subtitles (table or JSON with `-j`). |
| `ytdlm playlist <url> [options]` | Batch download a playlist (supports `--playlist-items`, `--max-downloads`, `--download-archive`, `-x`); pass `-j` to print playlist metadata JSON without downloading. |
| `ytdlm subs <url> [options]` | Download subtitles/captions (`--sub-langs`, `--sub-format`, `--write-auto-subs`), or print to `stdout` with `-o -`. |
| `ytdlm info <url> [-j]` | Print track and SABR audio format metadata as `yt-dlp`-compatible JSON. |
| `ytdlm search <query> [-n 5] [-j]` | Search videos in anonymous Guest mode. |
| `ytdlm serve [-p 8787] [--host 127.0.0.1]` | Start the HTTP Streaming & Metadata Gateway Server. |
| `ytdlm auth <login\|status\|logout>` | Manage optional TV OAuth device token (unlocks Premium Enhanced Bitrate video `356`/`616` and HQ audio `774`/`141`). |

### `yt-dlp`-Compatible Flags & Options

| Flag | Description |
| :--- | :--- |
| `-F, --list-formats` | List all available video & audio formats, tracks, and subtitles without downloading. |
| `-f, --format <expr>` | Format expression: `best`, `highest`, `4k`, `1080p`, `worst`, `bestvideo[height<=1080]+bestaudio`, `bestvideo[ext=mp4]+bestaudio[ext=m4a]`, `248+251`, `315+774`, `137+140`, `bestaudio`, `251`, `774`. |
| `-Q, --quality <preset>` | Target video quality preset: `highest`, `4k`, `2160p`, `1440p`, `1080p`, `1080p60`, `720p`, `480p`, `360p`, `worst`. |
| `--container`, `--merge-output-format <auto\|webm\|mp4>` | Preferred muxed video container (`auto` picks WebM VP9/AV1+Opus when lossless-compatible, or force `webm` / `mp4`). |
| `--no-audio`, `--video-only` | Download video stream only (no audio track). |
| `-x, --extract-audio`, `--audio-only` | Download audio only instead of video + audio. |
| `--audio-format <webm\|opus\|ogg\|m4a>`, `--ogg-opus` | Select audio output format; `--ogg-opus` or `--audio-format opus\|ogg` losslessly remuxes to RFC 7845 Ogg Opus with embedded Vorbis tags. |
| `--audio-track <lang_or_id>` | Choose a specific multi-audio language or track ID (e.g., `en`, `vi`, `ja`). Defaults to Original non-DRC audio. |
| `--no-premium` | Disable automatic prioritization of Premium enhanced bitrate (`356`/`616`) and HQ audio (`774`/`141`). |
| `--guest` | Force anonymous Guest `TVHTML5` mode (zero cookies, zero OAuth token). |
| `-o, --output <path_or_template>` | File path, directory, `-` (`stdout`), or `yt-dlp` template: `%(title)s`, `%(author)s`, `%(uploader)s`, `%(id)s`, `%(ext)s`, `%(resolution)s`, `%(height)s`, `%(fps)s`, `%(itag)s`, `%(audio_itag)s`, `%(vcodec)s`, `%(acodec)s`, `%(playlist_index)s`, `%(playlist_title)s`. |
| `--write-subs`, `--write-auto-subs` | Download manual subtitles and/or auto-generated captions (ASR) alongside media or with `--skip-download`. |
| `--sub-langs <en,vi\|all>` | Comma-separated subtitle language codes (or `all`). |
| `--sub-format <srt\|vtt\|json3>` | Subtitle output format (default: `srt`). |
| `--write-thumbnail`, `--write-info-json`, `--write-description` | Write thumbnail image (`.jpg`/`.webp`/`.png`), `.info.json` (including parsed `chapters`), and `.description` sidecars. |
| `--get-title`, `--get-id`, `--get-duration`, `--get-thumbnail`, `--get-filename`, `--skip-download` | Print requested metadata fields (and optionally write `--write-*` sidecars) without downloading media. |
| `--playlist-items <spec>` | Select specific playlist entries/ranges (e.g., `1-5,8`, `2:6`). |
| `-n, --limit, --max-downloads <num>` | Max search results / playlist items / downloads. |
| `--download-archive <file>` | Track downloaded video IDs (`youtube <id>`) in a `yt-dlp`-compatible archive file and skip already-downloaded items. |
| `--yes-playlist`, `--no-playlist` | Control whether playlist URLs passed to `download`/`video` expand to the full playlist. |
| `--start <ms>`, `--speed <0.10..4.00>`, `--no-preserve-pitch`/`--tape`, `--loop` | Live audio streaming controls: instant seek, 2-decimal speed (`0.10` / `0,10` .. `4.00`), zero-chopping tape mode, and 24/7 loop. |
| `-j, --dump-json`, `-q, --quiet`, `-v, --version`, `-h, --help`, `--` | JSON output, suppress stderr logs, version/help, and `--` option terminator (safe for hyphen-prefixed IDs). |

### CLI Examples (Creative Commons 3.0 Benchmark: Blender Foundation `aqz-KE-bpKQ`)

```bash
# 1. List all available video/audio formats, Premium flags, audio tracks & subtitles:
ytdlm formats "https://www.youtube.com/watch?v=aqz-KE-bpKQ"
# Or yt-dlp style:
ytdlm -F "https://www.youtube.com/watch?v=aqz-KE-bpKQ"

# 2. Download highest available quality (up to 4K60/8K) + best audio (pure-JS lossless mux):
ytdlm video "https://www.youtube.com/watch?v=aqz-KE-bpKQ" -o "%(title)s [%(resolution)s].%(ext)s"

# 3. Download 1080p MP4 (H.264 + AAC) with English subtitles, thumbnail, and .info.json (with chapters):
ytdlm video "aqz-KE-bpKQ" -f "bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]" \
  --write-subs --sub-langs en --sub-format srt --write-thumbnail --write-info-json

# 4. Download exact itags (e.g., VP9 1080p + Opus 251) or video-only:
ytdlm download "aqz-KE-bpKQ" -f 248+251 -o ./videos/
ytdlm video "aqz-KE-bpKQ" -Q 4k --no-audio -o ./video-only/

# 5. Download RFC 7845 Ogg Opus audio with embedded Vorbis tags:
ytdlm audio "aqz-KE-bpKQ" --ogg-opus -o ./music/
# Or yt-dlp style:
ytdlm download "aqz-KE-bpKQ" -x --audio-format opus -o ./music/

# 6. Batch download a playlist with range selection and download archive:
ytdlm playlist "https://www.youtube.com/playlist?list=PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf" \
  --playlist-items 1-5 --max-downloads 3 --download-archive archive.txt \
  -Q 1080p -o "./downloads/%(playlist_index)s - %(title)s [%(resolution)s].%(ext)s"

# 7. Pipe live WebM/Opus audio directly to ffplay or mpv (~300ms startup, 0% transcode CPU):
ytdlm stream "https://www.youtube.com/watch?v=aqz-KE-bpKQ" | ffplay -i pipe:0 -nodisp
ytdlm "ytsearch:Big Buck Bunny Blender Foundation" -f 251 -o - -q | mpv -

# 8. Stream at 0.85x slow-mo with Zero-Chopping Tape Resampling (--tape):
ytdlm stream "aqz-KE-bpKQ" --speed 0,85 --tape | ffplay -i pipe:0 -nodisp
```

---

## 5. Node.js API Reference ([`src/index.js`](./src/index.js))

```javascript
// CommonJS
const {
  Ytdlm,
  // Real-Time Audio Streaming & Audio Download (100% backward compatible)
  streamAudio,
  streamContinuous,
  downloadAudio,
  getInfo,
  searchVideos,
  normalizePlaybackSpeed,
  buildAtempoFilter,
  clearContextCache,
  clearDecipherCache,
  startServer,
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
} = require('@ytdlm/ytdlm');

// ES Modules (ESM)
import {
  Ytdlm,
  streamAudio,
  streamContinuous,
  downloadAudio,
  downloadVideo,
  listFormats,
  getSubtitles,
  downloadSubtitles,
  getPlaylist,
  downloadPlaylist,
  parseChapters,
  muxer,
  getInfo,
  searchVideos,
  startServer,
} from '@ytdlm/ytdlm';
```

### 5.1. `streamAudio(videoIdOrQuery, options)` — Real-Time Audio Pipe
Returns a backpressure-aware Node.js `Readable` stream emitting patched WebM Init + Opus Cluster chunks in real time.
- **`options`**:
  - `itag` (`number | string`, default: `251`): `251` (Guest Opus) or `774` (TV Premium HQ Opus).
  - `guest` (`boolean`, default: `true` for `251`): Force anonymous Guest session.
  - `startTimeMs` (`number`, default: `0`): Instant seek offset in milliseconds.
  - `speed` (`number | string`, default: `1.0`): Playback speed float from `0.10` (`"0,10"`) to `4.00` (`"4.00"`), patched natively at the WebM container `TimecodeScale` level (`0%` CPU).
  - `preservePitch` (`boolean`, default: `true`): Controls generated `atempoFilter` DSP chain metadata (`atempo=...` vs. `asetrate=...`).
  - `forceRefresh` (`boolean`, default: `false`): Bypass the 60s `resolveSabrContext` LRU cache.
  - `loop` (`boolean`, default: `false`): Infinite 24/7 single-track loop.
  - `highWaterMark` (`number`, default: `524288` / 512 KB): Stream buffer threshold.
  - `onProgress` (`function({ bufferedMs, durationMs, percent, bytes, itag })`): Progress callback.
- **Methods & Events**: `await stream.getInfo()`, `'info'`, `'loop'`.

### 5.2. `streamContinuous(tracksOrProvider, options)`
Creates a 24/7 continuous audio stream across an array of tracks or an `async (index) => nextUrlOrQuery` provider function. Emits `'trackStart'`, `'trackEnd'`, and `'trackError'`.

### 5.3. `downloadAudio(videoIdOrQuery, outputPath, options)`
Downloads and assembles a seekable `.opus` file with patched `Duration`, `SeekHead`, and `Cues` (supporting `speed: 0.10 .. 4.00` and `preservePitch`). Returns `{ info, buffer, outputPath, durationMs, sourceDurationMs, speed, atempoFilter, clustersCount, sizeBytes }`.

### 5.4. `downloadVideo(videoIdOrQuery, outputPath, options)` — Pure-JS Lossless Video + Audio
Downloads adaptive video and audio tracks in parallel and losslessly muxes them into `.webm` or `.mp4` with zero FFmpeg.
- **`outputPath`**: Target file path, directory, `yt-dlp` output template (`"%(title)s [%(resolution)s].%(ext)s"`), `"-"` (`stdout`), or `null` (in-memory `Buffer` only).
- **`options`**:
  - `quality` (`string`, default: `'highest'`): `'highest'`, `'4k'`, `'2160p'`, `'1440p'`, `'1080p'`, `'1080p60'`, `'720p'`, `'480p'`, `'360p'`, `'worst'`.
  - `format` (`string`): `yt-dlp` format expression (e.g. `'bestvideo[height<=1080]+bestaudio'`, `'248+251'`, `'137+140'`).
  - `container` (`'auto' | 'webm' | 'mp4'`, default: `'auto'`): Preferred output container.
  - `maxHeight` (`number`), `videoItag` (`number`), `audioItag` (`number`).
  - `includeAudio` (`boolean`, default: `true`): Set `false` for video-only.
  - `preferPremium` (`boolean`, default: `true`): Prioritize Premium enhanced bitrate (`356`/`616`) & Premium HQ audio (`774`/`141`) when authenticated.
  - `guest` (`boolean`): Force anonymous Guest `TVHTML5` mode.
  - `audioTrack` (`string`, default: `'default'`): Language or track ID (defaults to Original non-DRC audio).
  - `allowSurround` (`boolean`, default: `false`): Allow multi-channel surround MP4 audio tracks (`773`/`258`/`328`/`380`/`256`).
  - Sidecars: `writeSubs`, `writeAutoSubs`, `subLangs`, `subFormat` (`'srt' | 'vtt' | 'json3'`), `writeThumbnail`, `writeInfoJson`, `writeDescription`.
  - `onProgress` (`function({ phase, percent, videoPercent, audioPercent, videoItag, audioItag })`).
- **Returns**: `{ info, buffer, outputPath, ext, qualityLabel, includeAudio, videoFormat, audioFormat, sizeBytes, sidecars }`.

```javascript
const { downloadVideo, listFormats } = require('@ytdlm/ytdlm');

// Inspect available resolutions, Premium flags, audio tracks, chapters & captions:
const formats = await listFormats('aqz-KE-bpKQ', { guest: true });
console.log(formats.qualityOptions.map(q => q.label));

// Download highest quality (or constrain to 1080p MP4) with SRT subtitles:
const res = await downloadVideo(
  'aqz-KE-bpKQ',
  './downloads/%(title)s [%(resolution)s].%(ext)s',
  {
    quality: '1080p',
    container: 'mp4',
    writeSubs: true,
    subLangs: ['en'],
    subFormat: 'srt',
    writeInfoJson: true,
  }
);
console.log(`Saved ${res.qualityLabel} (${res.sizeBytes} bytes) -> ${res.outputPath}`);
```

### 5.5. `listFormats(videoIdOrQuery, options)` & `formatFormatsTable(info)`
Resolves and returns `{ videoId, url, title, author, durationSec, isGuest, hasPremiumVideo, hasPremiumAudio, qualityOptions, audioTracks, chapters, captions, videoFormats, audioFormats }`. Pass the result to `formatFormatsTable(info)` for a `yt-dlp -F`-style formatted table string.

### 5.6. `getSubtitles(videoIdOrQuery, options)` & `downloadSubtitles(videoIdOrQuery, outputBasePath, options)`
- `getSubtitles(videoIdOrQuery, { lang, langs, includeAuto, format: 'srt' | 'vtt' | 'json3', guest })` returns an array of `{ languageCode, name, isAutoGenerated, format, content }`.
- `downloadSubtitles(videoIdOrQuery, outputBasePath, options)` writes `<base>.<lang>.<format>` files and returns each track with its written `path`.

### 5.7. `getPlaylist(playlistIdOrUrl, limit)` & `downloadPlaylist(playlistIdOrUrl, outputDirOrTemplate, options)`
- `getPlaylist(playlistIdOrUrl, limit = 100)` resolves playlist metadata and items (`{ playlistId, title, count, items: [{ videoId, url, title, author, durationSec, durationText, thumbnail }] }`).
- `downloadPlaylist(playlistIdOrUrl, outputDirOrTemplate, options)` batch-downloads video or audio (`mode: 'video' | 'audio'`, `playlistItems: '1-5,8'`, `maxDownloads`, `downloadArchive`, `remuxOggOpus`, `continueOnError`, `onItemStart`, `onItemComplete`, `onItemError`). Returns `{ playlistId, title, total, downloaded, skipped, errors, results }`.

### 5.8. `parseChapters(description, durationSec)` & Pure-JS `muxer`
- `parseChapters(description, durationSec)` extracts timestamped chapters (`[{ title, startTimeSec, endTimeSec }]`) from video descriptions.
- `muxer` exposes the low-level zero-dependency container engines:
  - `muxer.muxWebmVideoAudio(videoBytes, audioBytes)` -> `{ ok, bytes, ... }`
  - `muxer.muxFmp4VideoAudio(videoBytes, audioBytes)` -> `{ ok, bytes, videoFragments, audioFragments }`
  - `muxer.finalizeWebmSingleTrack(videoBytes)` -> `{ ok, bytes, ... }`
  - `muxer.remuxWebmOpusToOggOpus(webmBytes, { title, author, encoder })` -> `{ ok, bytes, ... }`
  - `muxer.parseWebmContainer(webmBytes)`

### 5.9. `Ytdlm` Class & Cache Management
- `new Ytdlm(defaultOptions)` provides convenience methods covering both audio streaming and video/media workflows: `stream`, `streamContinuous`, `download`, `downloadVideo`, `listFormats`, `getSubtitles`, `downloadSubtitles`, `getPlaylist`, `downloadPlaylist`, `getInfo`, `search`, `serve`, `normalizeSpeed`, `buildAtempoFilter`, and `clearCache()`.
- `clearContextCache()` clears the 60s TTL `resolveSabrContext` LRU cache; `clearDecipherCache()` clears the 512-entry `n`-token LRU cache and in-memory player VM state.

---

## 6. HTTP Streaming & Metadata Gateway (`ytdlm serve`)

For **Java (`Lavaplayer` / `Lavalink`)**, **Python**, **Rust (`Songbird`)**, **Go**, or **C#**, start the built-in HTTP gateway server ([`src/server.js`](./src/server.js)):

```bash
ytdlm serve --port 8787 --host 127.0.0.1
```

### Endpoints

1. **`GET /stream?v=<id_or_url>&itag=251&guest=1&start=0&loop=0&speed=1.0&tape=0`**
   - Streams live `audio/webm; codecs="opus"` (`Transfer-Encoding: chunked`).
   - Supports `speed=0.10..4.00` (or `0,10..4,00`) and `tape=1` (`preservePitch=0`) for zero-chopping waveform resampling metadata.
   - Response headers include `X-Video-Id`, `X-Audio-Itag`, `X-Audio-Mode`, `X-Duration-Ms`, `X-Effective-Duration-Ms`, `X-Audio-Bitrate`, `X-Audio-Speed`, `X-Audio-Preserve-Pitch`, `X-Audio-Atempo-Filter`.
   - Example: `http://127.0.0.1:8787/stream?v=aqz-KE-bpKQ&itag=251&guest=1&speed=1.25&tape=1`
2. **`GET /info?v=<id_or_url>&itag=251&speed=1.0`** — Returns JSON audio track metadata + `streamUrl`.
3. **`GET /search?q=<query>&limit=5`** — Returns JSON search results.
4. **`GET /formats?v=<id_or_url>&guest=0|1`** — Returns full adaptive video/audio format listing, quality presets, audio tracks, Premium flags, captions, and chapters (`listFormats()`).
5. **`GET /playlist?list=<id_or_url>&limit=50`** — Returns playlist title and items (`limit` clamped to `1..100`).
6. **`GET /subtitles?v=<id_or_url>&lang=en&format=srt|vtt|json3&auto=0|1`** — Returns subtitle content (`text/plain` for SRT, `text/vtt` for VTT, `application/json` for JSON3) or `404` if no matching track exists.
7. **`GET /health`** — Health check endpoint listing all active routes.

> [!TIP]
> Set `YTDLM_API_KEY=your_secret` to require `X-API-Key` or `Authorization: Bearer` authentication (verified with timing-safe comparison) on all HTTP endpoints.

> [!NOTE]
> **CORS is disabled by default (`v1.1.3+`)** so local gateways are not exposed to arbitrary web origins. If a browser frontend calls `ytdlm serve` cross-origin, explicitly opt in via `YTDLM_CORS_ORIGIN=https://your-app.example` (or `startServer({ corsOrigin: 'https://your-app.example' })`).

---

## 7. Multi-Language SDK & Integration Guides

### 7.1. JavaScript / TypeScript (`discord.js` v14 + `@discordjs/voice`) — Zero-FFmpeg

See [`sdks/javascript/discord-js-bot.js`](./sdks/javascript/discord-js-bot.js).

Because `ytdlm` emits native 48kHz Stereo WebM/Opus with a patched indeterminate Segment header, `@discordjs/voice` can demux the stream directly via `StreamType.WebmOpus` **without spawning FFmpeg**:

```javascript
const { Client, GatewayIntentBits } = require('discord.js');
const { joinVoiceChannel } = require('@discordjs/voice');
const { DiscordMusicManager } = require('./sdks/javascript/discord-js-bot');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

// Multi-guild concurrent manager (isolated O(1) memory per guild, Guest mode 251)
const music = new DiscordMusicManager({ itag: 251, guest: true });

client.on('messageCreate', async message => {
  if (message.author.bot || !message.guild) return;

  if (message.content.startsWith('!play ')) {
    const query = message.content.slice(6).trim();
    const voiceChannel = message.member?.voice?.channel;
    if (!voiceChannel) return message.reply('Join a voice channel first!');

    const connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId: message.guild.id,
      adapterCreator: message.guild.voiceAdapterCreator,
    });

    const track = await music.enqueue(message.guild.id, connection, query);
    return message.reply(
      `Playing [${track.mode} | ${Math.round(track.bitrate / 1000)}kbps]: **${track.title}** (${track.durationSec}s)`
    );
  }

  if (message.content.startsWith('!seek ')) {
    const sec = Number(message.content.slice(6).trim()) || 0;
    const track = await music.seek(message.guild.id, sec * 1000);
    if (track) return message.reply(`Seeked to **${sec}s**!`);
  }

  if (message.content.startsWith('!speed ')) {
    const rawSpeed = message.content.slice(7).trim(); // e.g. "0,85" or "1.25" (0.10 .. 4.00)
    const track = await music.setSpeed(message.guild.id, rawSpeed);
    if (track) return message.reply(`Playback speed set to **${track.speed}x**!`);
  }

  if (message.content.startsWith('!loop ')) {
    const mode = message.content.slice(6).trim().toLowerCase(); // 'off' | 'track' | 'queue'
    music.setLoopMode(message.guild.id, mode);
    return message.reply(`Loop mode set to: **${mode}**`);
  }

  if (message.content === '!skip') {
    music.skip(message.guild.id);
    return message.reply('Skipped!');
  }

  if (message.content === '!stop') {
    music.destroyGuild(message.guild.id);
    return message.reply('Stopped and disconnected.');
  }
});

client.login(process.env.DISCORD_TOKEN);
```

---

### 7.2. Python ([`sdks/python/ytdlm.py`](./sdks/python/ytdlm.py))

See [`sdks/python/ytdlm.py`](./sdks/python/ytdlm.py) and [`sdks/python/discord_py_bot.py`](./sdks/python/discord_py_bot.py).

#### Video Download, Format Listing & Playlists
```python
from ytdlm import YtdlmClient

ytdlm = YtdlmClient(default_itag=251, force_guest=True)

# 1. List adaptive video & audio formats (uses HTTP /formats if server_url is set, else CLI):
formats = ytdlm.list_formats("aqz-KE-bpKQ")
print([q["label"] for q in formats["qualityOptions"]])

# 2. Fetch playlist items:
pl = ytdlm.get_playlist("PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf", limit=10)
print(pl["title"], pl["count"])

# 3. Download highest-quality video + audio with subtitles (zero FFmpeg):
ytdlm.download_video(
    "aqz-KE-bpKQ",
    output_path="./downloads",
    quality="1080p",
    container="auto",
    include_audio=True,
    audio_track=None,
    write_subs=True,
    sub_langs="en",
)
```

#### Real-Time Audio Pipe (`discord.py` / `py-cord` / `nextcord`)
Use `discord.FFmpegOpusAudio(proc.stdout, pipe=True, codec="copy")` so FFmpeg copies pre-encoded 48kHz Opus frames directly with **0% transcoding CPU usage**:

```python
import discord
from discord.ext import commands
from ytdlm import YtdlmClient

intents = discord.Intents.default()
intents.message_content = True
bot = commands.Bot(command_prefix="!", intents=intents)

ytdlm = YtdlmClient(default_itag=251, force_guest=True)
guild_processes = {}

def cleanup_guild_proc(guild_id: int):
    proc = guild_processes.pop(guild_id, None)
    if proc:
        try:
            proc.terminate()
        except Exception:
            pass

@bot.command(name="play")
async def play(ctx: commands.Context, *, query: str):
    if not ctx.author.voice:
        return await ctx.send("Please join a voice channel first!")

    vc: discord.VoiceClient = ctx.voice_client or await ctx.author.voice.channel.connect()
    if vc.is_playing():
        vc.stop()
    cleanup_guild_proc(ctx.guild.id)

    track = ytdlm.get_info(query, speed=1.0)
    proc = ytdlm.open_stream_pipe(track.video_id, itag=track.itag, start_ms=0, loop=False, speed=1.0)
    guild_processes[ctx.guild.id] = proc

    source = discord.FFmpegOpusAudio(proc.stdout, pipe=True, codec="copy")
    vc.play(source, after=lambda err: cleanup_guild_proc(ctx.guild.id))

    await ctx.send(
        f"Streaming [**{track.mode}** | `{track.abr_kbps}kbps` Opus]: **{track.title}** — *{track.author}*"
    )
```

---

### 7.3. Java ([`sdks/java/YtdlmClient.java`](./sdks/java/YtdlmClient.java))

See [`sdks/java/YtdlmClient.java`](./sdks/java/YtdlmClient.java) and [`sdks/java/pom.xml`](./sdks/java/pom.xml).

Supports both **Lavaplayer / Lavalink / JDA live HTTP audio streaming** and **format listing, playlists, and video downloading**:

```java
import com.sedmelluq.discord.lavaplayer.player.AudioPlayerManager;
import com.sedmelluq.discord.lavaplayer.player.DefaultAudioPlayerManager;
import com.sedmelluq.discord.lavaplayer.source.http.HttpAudioSourceManager;
import dev.ytdlm.YtdlmClient;

public class YtdlmJavaExample {
    private final AudioPlayerManager playerManager = new DefaultAudioPlayerManager();
    private final YtdlmClient ytdlm = new YtdlmClient("ytdlm", "http://127.0.0.1:8787", 251, true);

    public YtdlmJavaExample() {
        this.playerManager.registerSourceManager(new HttpAudioSourceManager());
    }

    // Live audio stream URL for Lavaplayer / Lavalink:
    public String resolveStreamUrl(String queryOrUrl, long startTimeMs, double speed) {
        return ytdlm.getStreamUrl(queryOrUrl, 251, startTimeMs, speed);
    }

    // Query adaptive formats, playlists, or download muxed video:
    public void videoHelpers() throws Exception {
        String formatsJson = ytdlm.getFormatsJsonViaHttp("aqz-KE-bpKQ");
        String playlistJson = ytdlm.getPlaylistJsonViaHttp("PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf", 10);
        ytdlm.downloadVideoViaCli("aqz-KE-bpKQ", "./downloads", "highest", true);
    }
}
```

---

### 7.4. Rust ([`sdks/rust/src/lib.rs`](./sdks/rust/src/lib.rs))

See [`sdks/rust/Cargo.toml`](./sdks/rust/Cargo.toml) and [`sdks/rust/src/lib.rs`](./sdks/rust/src/lib.rs).

```rust
use songbird::input::HttpRequest;
use ytdlm_rs::YtdlmClient;

pub async fn play_on_songbird(
    call_lock: std::sync::Arc<tokio::sync::Mutex<songbird::Call>>,
    http_client: reqwest::Client,
    query_or_url: &str,
    start_ms: u64,
    speed: f64,
) -> Result<ytdlm_rs::TrackInfo, Box<dyn std::error::Error + Send + Sync>> {
    let ytdlm = YtdlmClient::default().with_server_url("http://127.0.0.1:8787");
    let info = ytdlm.get_info(query_or_url).await?;
    let stream_url = ytdlm.get_stream_url_with_speed(&info.video_id, start_ms, speed);

    let input = HttpRequest::new(http_client, stream_url);
    let mut handler = call_lock.lock().await;
    handler.play_only_input(input.into());

    Ok(info)
}

pub async fn inspect_and_download_video() -> std::io::Result<()> {
    let ytdlm = YtdlmClient::default();
    let formats = ytdlm.list_formats_json("aqz-KE-bpKQ").await?;
    println!("Title: {}", formats["title"]);
    ytdlm.download_video("aqz-KE-bpKQ", "./downloads", "highest", true).await?;
    Ok(())
}
```

---

### 7.5. Go (`DiscordGo`) & C# (`Discord.Net` / `DSharpPlus`)

#### Go (`exec.Command` Live Pipe):
```go
cmd := exec.Command("ytdlm", "stream", videoURL, "-f", "251", "--guest", "-o", "-", "-q")
stdoutPipe, err := cmd.StdoutPipe()
if err != nil {
    return err
}
if err := cmd.Start(); err != nil {
    return err
}
// Pipe stdoutPipe directly into dca / ffmpeg -c:a copy
```

#### C# (`Lavalink4NET` / `Victoria` / `HttpClient`):
```csharp
string streamUrl = $"http://127.0.0.1:8787/stream?v={Uri.EscapeDataString(videoId)}&itag=251&guest=1";
```

---

## 8. Testing & Verification

Run the automated verification suite ([`test/verify.js`](./test/verify.js)), which validates against open-source / Creative Commons benchmark media (including Blender Foundation's Creative Commons Attribution 3.0 film *Big Buck Bunny*, `aqz-KE-bpKQ`):

```bash
npm test
```

The test suite verifies:
- **Deterministic Offline Unit & Security Tests**:
  - Protobuf & SABR UMP track encoder/demuxer (`buildTrackAbrRequestBytes`, `demuxUmpTrack`, redirect allowlist enforcement),
  - WebM binary patching & `0.10x – 4.00x` speed control,
  - Format expression parser (`parseFormatExpression`), video/audio format selection (`pickVideoFormat`, `pickAudioFormat`: highest resolution/fps, Premium `356`/`616` & `774`/`141` priority, Original over AI auto-dub, non-DRC),
  - Output template path-traversal sanitization (`renderOutputTemplate`), chapters (`parseChapters`), playlist item specs (`parsePlaylistItems`), SRT/VTT subtitle formatters, pure-JS `muxer` boundary guards,
  - CLI `parseArgs` routing (new video/formats/playlist/subs flags + backward-compatible `ytdlm <url> -o -` stream and `ytdlm download -f 251`),
  - Supply-chain invariants (`0` `child_process` references and `<= 60`-char single-line literals in `src/` and `bin/`).
- **Live Integration Tests** (CI-aware):
  - `getInfo()` (Guest TVHTML5 SABR `251`) + 60s LRU context cache hit,
  - `streamAudio()` real-time WebM/Opus live pipe,
  - `listFormats()`, `downloadVideo()` pure-JS WebM & fMP4 mux validation, `getSubtitles()` (SRT), `getPlaylist()`,
  - HTTP Gateway endpoints (`/health`, `/info`, `/stream`, `/formats`, `/playlist`, `/subtitles`).

---

## 9. Contributing

Contributions—protocol updates, bug fixes, performance improvements, and language SDKs—are welcome.

Please read [`CONTRIBUTING.md`](./CONTRIBUTING.md) before opening an Issue or Pull Request. Following the `yt-dlp` standard, **never include URLs or titles of copyrighted commercial media** in tests, code, or pull requests—always use Creative Commons or open-source benchmark videos (such as Blender Foundation's `aqz-KE-bpKQ`).

---

## 10. License & Legal Disclaimer

Released into the public domain under [The Unlicense](./LICENSE) ([unlicense.org](https://unlicense.org/)). See [`DISCLAIMER.md`](./DISCLAIMER.md) for the full Universal Zero-Responsibility & Zero-Liability Notice.

> [!CAUTION]
> **Universal Zero-Responsibility & Zero-Liability Notice**
>
> 1. **Strictly "AS IS" / "AS AVAILABLE" — No Warranties**: `ytdlm` is provided free of charge strictly "AS IS" and "AS AVAILABLE", without express, implied, or statutory warranties of any kind (including merchantability, fitness for a particular purpose, non-infringement, or legality in any jurisdiction).
> 2. **Zero Responsibility & Zero Liability for Any Party**: No person, entity, or party—including original authors, creators, maintainers, contributors, package publishers, mirror operators, distributors, and end users, operators, or deployers—assumes any legal, civil, criminal, administrative, statutory, or financial responsibility or liability of any kind (direct, indirect, vicarious, contributory, secondary, punitive, or consequential) arising out of or relating to `ytdlm` or its use.
> 3. **Source Code Only, No DRM Circumvention & No Affiliation**: This repository distributes source code only, hosts/caches/proxies no third-party media, performs no DRM circumvention (17 U.S.C. § 1201 or equivalent laws worldwide), and is not affiliated with, endorsed by, or sponsored by YouTube, Google LLC, Alphabet Inc., or Discord Inc.
> 4. **Universal Non-Responsibility (Including End Users & Operators)**: Neither authors/contributors nor end users/operators accept any responsibility, assumption of risk, contractual duty, or indemnification obligation under this notice. Nothing here constitutes legal advice.
>
> Full text: [`DISCLAIMER.md`](./DISCLAIMER.md)
