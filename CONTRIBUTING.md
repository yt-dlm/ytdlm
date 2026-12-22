# Contributing to ytdlm

First off, thank you for considering contributing to **`ytdlm`**! Like `yt-dlp`, this project thrives on community contributions—whether you are updating InnerTube/SABR protocol fields, improving EBML/WebM container assembly, or expanding our multi-language SDKs (`JavaScript`, `Python`, `Java`, `Rust`, `Go`, `C#`).

To keep the repository fast, maintainable, and legally protected for all contributors, please follow the guidelines below.

---

## 1. Mandatory Legal & Copyright Rules (The `yt-dlp` Golden Rules)

To protect the project and all contributors from DMCA notices or copyright claims, **every Pull Request, Issue, Commit Message, Test, and Documentation update MUST strictly adhere to these rules**:

1. **NO Copyrighted Commercial Media in Tests, Docs, or PRs**:
   - **Never** reference URLs, video IDs, titles, or lyrics of copyrighted commercial music or movies (e.g., Vevo, Sony, Universal, Warner) in code comments, unit tests (`test/`), documentation (`README.md`), or issue descriptions.
   - Always use **Creative Commons**, **Public Domain**, or **Open Source benchmark media**—such as the Blender Foundation's *Big Buck Bunny* (`aqz-KE-bpKQ`, licensed under CC-BY 3.0).
2. **NO DRM Circumvention**:
   - `ytdlm` only interacts with unencrypted media streams. Pull requests that attempt to bypass, decrypt, or circumvent Digital Rights Management (DRM) systems (such as Widevine, PlayReady, or FairPlay) will be rejected immediately.
3. **NO Hardcoded Credentials, Cookies, or Tokens**:
   - Never commit personal `auth.json` files, OAuth tokens, cookies, or private API keys.

---

## 2. Technical & Architecture Guidelines

See [`SECURITY.md`](./SECURITY.md) for security controls and vulnerability reporting.

1. **Zero External Dependencies & Node `>= 18` Compatibility**:
   - The core engine (`src/*.js`, `src/*.mjs`, and `bin/*.js`) must remain **100% free of third-party npm dependencies**, using built-in Node.js (`>= 18.0.0`) APIs only. Do not use `child_process` or `AbortSignal.any`.
2. **Audio Streaming Backward Compatibility**:
   - Never break existing real-time audio streaming paths (`streamAudio`, `createSabrAudioStream`, `streamContinuous`, `downloadAudio`, `getInfo`, `GET /stream` default `format=webm`, `ytdlm stream`, `ytdlm <url> -o -`, `ytdlm download -f 251`).
   - Preserve strict guest session isolation for `itag 251` (`TV_GUEST_SABR_251` with anonymous guest `visitorData` and zero account tokens or cookies). Keep new features additive.
3. **Bounded `O(1)` Memory & Lazy Loading**:
   - Live streaming and cache paths (`createSabrAudioStream` and frame/cluster buffers) must bound RAM (`retainClusters: false`, backpressure-aware Node.js streams, and full cleanup on `destroy()`). Keep optional modules lazy-loaded (`0` extra RAM when unused).
4. **Socket.dev & Supply-Chain Hygiene**:
   - Every single-line string or template literal in `src/*.js`, `src/*.mjs`, and `bin/*.js` must be `<= 60` characters (enforced by `test/verify.js`).
   - Do not import `async_hooks` (`Debug access` alert) or `child_process` (`Shell access` alert).
   - Centralize shared `process.env.*` reads and OAuth URL constants rather than duplicating them across files.
   - Keep GitHub Actions workflows pinned to full 40-character commit SHAs and preserve npm `--provenance`.
5. **Writing Style & Neutral Branding**:
   - Write plain, direct developer English in docs, comments, commit messages, and release notes—no marketing hype or filler.
   - Keep all code, docs, SDK docstrings, examples, and package keywords neutral as a general-purpose media streaming and downloading engine. Never reference specific third-party chat platforms or bot voice frameworks.
6. **Security Standards**:
   - Preserve SSRF redirect host validation (`fetchValidated` / `fetchTextLargeHeaders`), response size caps, AES-256-GCM AAD encryption with `0o600` file permissions, zero token leakage, ownership checks (`deleteOwnProfile`), fail-closed HTTP `allowMutations` + `apiKey`, CLI `--` flag-injection protection, prototype-pollution guards (`Object.create(null)` + reserved-key checks), and pure-realm VM isolation (`strings: false`, `microtaskMode: 'afterEvaluate'`).

---

## 3. Development & Pull Request Workflow

1. **Fork & Clone** the repository:
   ```bash
   git clone https://github.com/yt-dlm/ytdlm.git
   cd ytdlm
   ```
2. **Run Verification & Security Checks**:
   Before opening a Pull Request, run the verification suite and check any SDKs you touched:
   ```bash
   npm test
   npm pack --dry-run
   ```
   When modifying SDKs or preparing a release, also verify Python (`python -m py_compile sdks/python/ytdlm.py`), Java (`javac -Xlint:all sdks/java/YtdlmClient.java`), and Rust (`cargo test` in `sdks/rust`), keep versions aligned across `package.json`, `sdks/python/pyproject.toml`, `sdks/java/pom.xml`, `sdks/rust/Cargo.toml`, and `test/verify.js`, audit your diff against [`SECURITY.md`](./SECURITY.md), and remove temporary artifacts (`sdks/rust/target`, `sdks/rust/Cargo.lock`, `__pycache__`, `*.tgz`, `.class` files).
3. **Commit Messages**:
   Use clear, plain English commit messages (e.g., `fix(protobuf): follow UMP part 43 SabrRedirect URLs`, `feat(sdk-rust): add loop parameter to spawn_stream`).

---

## 4. Contributor License & Protection

By submitting a contribution to `ytdlm`, you agree that your contribution is released into the public domain under **[The Unlicense](./LICENSE)** (<https://unlicense.org/>) and covered by the **[Legal Disclaimer & Contributor Protection](./DISCLAIMER.md)**, which disclaims all warranties and liabilities to the fullest extent permitted by law.
