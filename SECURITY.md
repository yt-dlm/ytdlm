# Security Policy

## Supported Versions

Security updates are provided for the current `1.4.x` release line, with critical security fixes backported to `1.3.x`.

| Version | Supported      |
| ------- | -------------- |
| 1.4.x   | Yes            |
| 1.3.x   | Security fixes |
| < 1.3   | No             |

## Reporting a Vulnerability

Please report suspected security issues privately through GitHub Security Advisories:

https://github.com/yt-dlm/ytdlm/security/advisories/new

Do not open public GitHub issues for undisclosed vulnerabilities. When reporting, include:

- A clear description of the issue and its security impact
- Minimal reproduction steps or a proof of concept
- The affected `ytdlm` version and runtime or SDK (Node.js, CLI, HTTP gateway, Python, Java, or Rust)

You can expect an acknowledgment within 72 hours and status updates as a fix is prepared and released.

## Built-in Security Controls

`ytdlm` is designed with defense in depth across the core library, CLI, HTTP gateway, and language SDKs:

- **Pure-realm V8 VM sandbox**: YouTube player challenge evaluation runs inside an isolated V8 context with `codeGeneration: { strings: false }` and `microtaskMode: 'afterEvaluate'`, blocking dynamic code generation and host realm access.
- **Strict redirect-aware SSRF allowlist**: Outbound HTTP requests and redirect hops are checked against an allowlist of YouTube and Google media hosts, rejecting private, loopback, and link-local destinations and stripping `authorization`, `proxy-authorization`, and `cookie` headers on cross-origin redirects.
- **Large-header fetch with decompressed zip-bomb protection (`fetchTextLargeHeaders`)**: Supports up to 64 KB response headers (clamped `16 KB..256 KB`) for Node 22/24 compatibility with YouTube endpoints while capping content-encoding chains (`gzip`, `deflate`, `br`) and enforcing strict `maxBytes` limits on the **decompressed** stream (immediately unpiping and destroying the stream on overflow to prevent zip-bomb memory exhaustion).
- **Encrypted profile storage & fail-closed HTTP gateway**: `ProfileStore` encrypts OAuth tokens at rest with AES-256-GCM, `scrypt` key derivation, per-profile AAD (`ytdlm:v1:<profileId>`), and `0o600` file permissions. Mutating HTTP gateway routes remain disabled by default and fail closed unless both `allowMutations` and a non-empty `YTDLM_API_KEY` (verified in constant time) are configured.
- **CLI flag-injection guard**: Positional inputs are separated with `--` and CLI option values are validated across the CLI and Python, Java, and Rust SDKs.
- **Zero `child_process`, zero `async_hooks`, and zero external dependencies**: The core Node.js library executes no external binaries, avoids `async_hooks` debug hooks, and ships with no third-party npm dependencies.
