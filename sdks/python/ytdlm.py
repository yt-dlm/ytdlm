"""
ytdlm Python SDK — Real-Time YouTube SABR UMP Audio Streamer & Client
=====================================================================
Supports two zero-latency modes for Python audio pipelines and media applications:
1. Subprocess Pipe Mode (`open_stream_pipe` / `watch_live_pipe`): Spawns `ytdlm stream`
   or `ytdlm watchlive` and yields a live stdout binary pipe of WebM/Opus or fMP4/AAC
   audio chunks (with optional `--smooth` packet pacing and multi-profile auth).
2. HTTP Gateway Mode (`start_daemon` / `open_http_stream` / `iter_opus_frames` /
   `get_stream_url` / `get_watchlive_url`): Connects to a managed or external
   `ytdlm serve` HTTP gateway (`http://127.0.0.1:8787`) for WebM/Opus streaming,
   binary `[uint16 BE][Opus]` frame iteration, multi-profile management, and metrics.
"""

from __future__ import annotations

import contextlib
import json
import math
import os
import re
import secrets
import shutil
import socket
import struct
import subprocess  # nosec B404
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable, Dict, Iterator, List, NoReturn, Optional, Tuple, Union

MIN_PLAYBACK_SPEED = 0.10
MAX_PLAYBACK_SPEED = 4.00
MIN_SMOOTH_HEADROOM = 1.0
MAX_SMOOTH_HEADROOM = 4.0
MIN_MAX_BUFFER_SEC = 5
MAX_MAX_BUFFER_SEC = 600
MIN_KEEP_HISTORY_SEC = 0
MAX_KEEP_HISTORY_SEC = 180
MAX_HTTP_BYTES = 10 * 1024 * 1024
MAX_ERROR_BODY_BYTES = 64 * 1024
DEFAULT_CLI_TIMEOUT = 60
VALID_CONTAINERS = ("auto", "webm", "mp4")
VALID_STREAM_FORMATS = ("webm", "opus-frames")
MAX_START_MS = 7 * 24 * 60 * 60 * 1000

OPUS_FRAMES_CONTENT_TYPE = "application/vnd.ytdlm.opus-frames"
OPUS_FRAME_KEEPALIVE = 0x0000
OPUS_FRAME_CONTROL = 0xFFFF
MAX_OPUS_CONTROL_BYTES = 16384

PLAYABILITY_CODES = frozenset(
    {
        "AGE_RESTRICTED_LOGIN_REQUIRED",
        "LOGIN_REQUIRED",
        "MEMBERS_ONLY",
        "PRIVATE_VIDEO",
        "REGION_BLOCKED",
        "UNAVAILABLE",
        "LIVE_OFFLINE",
        "UNPLAYABLE",
    }
)

PROFILE_ERROR_CODES = frozenset(
    {
        "PROFILE_NOT_FOUND",
        "PROFILE_ALREADY_EXISTS",
        "PROFILE_LIMIT_LOCKED",
        "PROFILE_TOKEN_REVOKED",
        "FORBIDDEN_PROFILE_ACCESS",
        "USER_MAPPING_LOCKED",
        "INVALID_PROFILE_ID",
        "INVALID_USER_ID",
        "INVALID_MASTER_KEY",
        "DECRYPTION_FAILED",
        "AUTH_POLL_TIMEOUT",
        "LOGIN_SESSION_NOT_FOUND",
    }
)

_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")
_URL_FORBIDDEN_WS_CTRL_RE = re.compile(r"[\s\x00-\x1f\x7f]")
_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9._:@][A-Za-z0-9._:@-]{0,127}$")
_SAFE_HOST_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$|^::[A-Za-z0-9:.-]{0,252}$")
_UPPER_CODE_RE = re.compile(r"^[A-Z][A-Z0-9_]{1,95}$")
_RESERVED_IDS = frozenset(
    {"__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty"}
)
_DAEMON_STDERR_MAX_BYTES = 4096


class YtdlmError(Exception):
    """Base exception raised by the ytdlm Python SDK."""


class YtdlmGatewayError(YtdlmError):
    """Raised when the ytdlm HTTP gateway returns an error response."""

    def __init__(
        self,
        status_code: int,
        code: str = "",
        message: str = "",
        payload: Optional[Dict[str, Any]] = None,
    ):
        self.status_code: int = int(status_code)
        self.code: str = str(code or "")
        self.payload: Dict[str, Any] = dict(payload) if isinstance(payload, dict) else {}
        self.message: str = str(message or self.code or f"HTTP {self.status_code}")
        detail = (
            f"[{self.status_code}] {self.code}: {self.message}"
            if self.code and self.message != self.code
            else f"[{self.status_code}] {self.message}"
        )
        super().__init__(detail)


class YtdlmPlayabilityError(YtdlmGatewayError):
    """Raised when a target video is unplayable, restricted, or requires login."""

    def __init__(
        self,
        status_code: int,
        code: str = "UNPLAYABLE",
        message: str = "",
        payload: Optional[Dict[str, Any]] = None,
        *,
        requires_login: bool = False,
        skip_recommended: bool = True,
    ):
        self.requires_login: bool = bool(requires_login)
        self.skip_recommended: bool = bool(skip_recommended)
        super().__init__(status_code, code=code, message=message, payload=payload)


class YtdlmProfileError(YtdlmGatewayError):
    """Raised when a profile or user-mapping gateway operation fails."""


def normalize_playback_speed(speed: Union[float, int, str, None] = 1.0) -> float:
    """
    Normalizes and clamps playback speed to a 2-decimal float in [0.10, 4.00].
    Supports both dot ("0.10", 1.25) and comma ("0,10", "0,11") decimal strings.
    """
    if speed is None or speed == "":
        return 1.0
    try:
        raw = float(str(speed).strip().replace(",", "."))
    except (ValueError, TypeError):
        return 1.0
    if not math.isfinite(raw) or raw <= 0:
        return 1.0
    clamped = min(MAX_PLAYBACK_SPEED, max(MIN_PLAYBACK_SPEED, raw))
    return round(clamped, 2)


def build_atempo_filter(speed: Union[float, int, str, None] = 1.0) -> str:
    """
    Builds an FFmpeg `atempo` filter chain for any playback speed in [0.10, 4.00],
    keeping each stage within [0.5, 2.0].
    """
    spd = normalize_playback_speed(speed)
    if abs(spd - 1.0) < 1e-4:
        return "atempo=1.0"
    stages: List[str] = []
    rem = spd
    while rem < 0.5 - 1e-6:
        stages.append("atempo=0.5")
        rem /= 0.5
    while rem > 2.0 + 1e-6:
        stages.append("atempo=2.0")
        rem /= 2.0
    final_stage = round(rem, 4)
    if abs(final_stage - 1.0) > 1e-4 or not stages:
        stages.append(f"atempo={final_stage:g}")
    return ",".join(stages)


@dataclass
class TrackInfo:
    video_id: str
    title: str
    author: str
    duration_sec: int
    duration_ms: int
    url: str
    thumbnail: Optional[str]
    itag: int
    abr_kbps: int
    sample_rate: int
    channels: int
    is_guest: bool
    mode: str
    speed: float = 1.0
    atempo_filter: str = "atempo=1.0"
    effective_duration_ms: int = 0
    stream_url: Optional[str] = None
    container: str = "webm"
    profile_id: Optional[str] = None
    preserve_pitch: bool = True
    auth_fallback: Optional[str] = None
    auth_fallback_reason: Optional[str] = None

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "TrackInfo":
        dur_ms = int(data.get("durationMs") or 0)
        spd = normalize_playback_speed(data.get("speed", 1.0))
        return cls(
            video_id=data.get("videoId") or data.get("id", ""),
            title=data.get("title", "YouTube Audio"),
            author=data.get("author") or data.get("uploader", ""),
            duration_sec=int(data.get("durationSec") or data.get("duration") or 0),
            duration_ms=dur_ms,
            url=data.get("url") or data.get("webpage_url", ""),
            thumbnail=data.get("thumbnail"),
            itag=int(data.get("itag") or 251),
            abr_kbps=int(data.get("abr") or round(int(data.get("bitrate", 135000)) / 1000)),
            sample_rate=int(data.get("sampleRate") or data.get("asr") or 48000),
            channels=int(data.get("channels") or data.get("audio_channels") or 2),
            is_guest=bool(data.get("isGuest", True)),
            mode=data.get("mode", "TV_GUEST_SABR_251"),
            speed=spd,
            atempo_filter=data.get("atempoFilter") or build_atempo_filter(spd),
            effective_duration_ms=int(data.get("effectiveDurationMs") or round(dur_ms / spd)),
            stream_url=data.get("streamUrl"),
            container=str(data.get("container") or "webm"),
            profile_id=data.get("profileId"),
            preserve_pitch=bool(data.get("preservePitch", True)),
            auth_fallback=data.get("authFallback") or None,
            auth_fallback_reason=data.get("authFallbackReason") or None,
        )


def _validate_http_url(url: str) -> str:
    if not isinstance(url, str) or not url:
        raise ValueError(f"Unsupported URL: {url!r}")
    if _URL_FORBIDDEN_WS_CTRL_RE.search(url):
        raise ValueError(f"URL must not contain whitespace or control characters: {url!r}")
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"Unsupported URL scheme: {url!r}")
    if not parsed.hostname:
        raise ValueError(f"URL must include a non-empty hostname: {url!r}")
    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        raise ValueError(f"URL must not contain userinfo: {url!r}")
    if parsed.params or parsed.query or parsed.fragment or "?" in url or "#" in url:
        raise ValueError(f"Server URL must not contain query or fragment: {url!r}")
    # Accessing .port validates numeric port syntax and 0..65535 range.
    _ = parsed.port
    return url.rstrip("/")


def _validate_request_url(url: str) -> str:
    if not isinstance(url, str) or not url:
        raise ValueError(f"Unsupported request URL: {url!r}")
    if _URL_FORBIDDEN_WS_CTRL_RE.search(url):
        raise ValueError(f"Request URL must not contain whitespace or control characters: {url!r}")
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"Unsupported request URL scheme: {url!r}")
    if not parsed.hostname:
        raise ValueError(f"Request URL must include a non-empty hostname: {url!r}")
    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        raise ValueError(f"Request URL must not contain userinfo: {url!r}")
    _ = parsed.port
    return url


def _validate_host(host: Any) -> str:
    if not isinstance(host, str) or not host or not host.strip():
        raise ValueError("Invalid host: expected non-empty string")
    raw = host.strip()
    if raw.startswith("[") and raw.endswith("]"):
        raw = raw[1:-1]
    if not raw or _URL_FORBIDDEN_WS_CTRL_RE.search(raw):
        raise ValueError(f"Invalid host: {host!r}")
    if raw.startswith("-") or ".." in raw or not _SAFE_HOST_RE.match(raw):
        raise ValueError(f"Invalid host: {host!r}")
    return raw


def _format_url_host(host: str) -> str:
    if ":" in host and not host.startswith("["):
        return f"[{host}]"
    return host


def _validate_cli_opt(val: Any, name: str, allow_dash: bool = False) -> str:
    if val is None or isinstance(val, bool):
        raise ValueError(f"Invalid {name}: expected non-empty string")
    s = str(val)
    if not s or not s.strip():
        raise ValueError(f"Invalid {name}: must not be empty")
    if _CONTROL_CHAR_RE.search(s):
        raise ValueError(f"Invalid {name}: must not contain control characters")
    if s.startswith("-") and not (allow_dash and s == "-"):
        raise ValueError(f"Invalid {name}: must not start with '-'")
    return s


def _validate_positional(val: Any, name: str) -> str:
    if not isinstance(val, str) or not val or not val.strip():
        raise ValueError(f"Invalid {name}: expected non-empty string")
    if _CONTROL_CHAR_RE.search(val):
        raise ValueError(f"Invalid {name}: must not contain control characters")
    return val


def _validate_id(val: Any, name: str) -> str:
    if not isinstance(val, str) or not val:
        raise ValueError(f"Invalid {name}: expected non-empty string")
    if not _SAFE_ID_RE.match(val) or val == "." or ".." in val or val in _RESERVED_IDS:
        raise ValueError(
            f"Invalid {name}: must be 1..128 chars in [A-Za-z0-9._:@-], "
            "must not start with '-', must not contain '..', and must not be a reserved identifier"
        )
    return val


def _validate_optional_id(val: Optional[str], name: str) -> Optional[str]:
    if val is None:
        return None
    return _validate_id(val, name)


def _validate_label(val: Optional[str], name: str = "label") -> Optional[str]:
    if val is None:
        return None
    if not isinstance(val, str) or not val.strip():
        raise ValueError(f"Invalid {name}: expected non-empty string")
    if len(val) > 128 or _CONTROL_CHAR_RE.search(val):
        raise ValueError(f"Invalid {name}: must be <= 128 chars without control characters")
    return val.strip()


def _validate_api_key(api_key: Optional[str]) -> Optional[str]:
    if api_key is None or api_key == "":
        return None
    if not isinstance(api_key, str):
        raise ValueError("Invalid api_key: expected string")
    if _CONTROL_CHAR_RE.search(api_key):
        raise ValueError("Invalid api_key: must not contain control characters")
    return api_key


def _validate_env_value(val: Any, name: str) -> str:
    if not isinstance(val, str) or not val.strip():
        raise ValueError(f"Invalid {name}: expected non-empty string")
    if _CONTROL_CHAR_RE.search(val):
        raise ValueError(f"Invalid {name}: must not contain control characters")
    return val


def _coerce_bounded_int(
    val: Any,
    name: str,
    min_val: int,
    max_val: int,
    *,
    clamp: bool = False,
) -> int:
    if isinstance(val, bool) or val is None:
        raise ValueError(f"Invalid {name}: expected integer")
    if isinstance(val, float) and not math.isfinite(val):
        raise ValueError(f"Invalid {name}: must be finite")
    try:
        num = int(val)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Invalid {name}: expected integer ({val!r})") from exc
    if clamp:
        return max(min_val, min(max_val, num))
    if num < min_val or num > max_val:
        raise ValueError(f"Invalid {name}: must be between {min_val} and {max_val}")
    return num


def _coerce_bounded_float(
    val: Any,
    name: str,
    min_val: float,
    max_val: float,
    *,
    clamp: bool = False,
) -> float:
    if isinstance(val, bool) or val is None:
        raise ValueError(f"Invalid {name}: expected number")
    try:
        num = float(str(val).strip().replace(",", ".")) if isinstance(val, str) else float(val)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Invalid {name}: expected number ({val!r})") from exc
    if not math.isfinite(num):
        raise ValueError(f"Invalid {name}: must be finite")
    if clamp:
        return round(max(min_val, min(max_val, num)), 4)
    if num < min_val or num > max_val:
        raise ValueError(f"Invalid {name}: must be between {min_val} and {max_val}")
    return round(num, 4)


def _validate_stream_format(stream_format: Any) -> str:
    if not isinstance(stream_format, str) or not stream_format.strip():
        raise ValueError(f"Invalid stream_format: must be one of {VALID_STREAM_FORMATS}")
    fmt = stream_format.strip().lower()
    if fmt not in VALID_STREAM_FORMATS:
        raise ValueError(f"Invalid stream_format {stream_format!r}: must be one of {VALID_STREAM_FORMATS}")
    return fmt


def _validate_timeout(timeout: Optional[Union[int, float]]) -> Optional[Union[int, float]]:
    if timeout is None:
        return None
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)):
        raise ValueError("Invalid timeout: expected positive number")
    if not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("Invalid timeout: must be finite and greater than 0")
    return timeout


def _parse_header_int(headers: Any, name: str, default: int = 0) -> int:
    raw = headers.get(name) if headers is not None else None
    if raw is None or raw == "":
        return default
    try:
        return int(str(raw).strip())
    except (TypeError, ValueError):
        return default


def _parse_optional_header(headers: Any, name: str) -> Optional[str]:
    raw = headers.get(name) if headers is not None else None
    if raw is None:
        return None
    cleaned = str(raw).strip()
    return cleaned if cleaned else None


def _raise_from_http_error(exc: urllib.error.HTTPError) -> NoReturn:
    status_code = int(getattr(exc, "code", 0) or 0)
    raw = b""
    with contextlib.closing(exc):
        if getattr(exc, "fp", None) is not None:
            try:
                raw = exc.read(MAX_ERROR_BODY_BYTES + 1)
            except OSError:
                raw = b""

    payload: Dict[str, Any] = {}
    text = raw[:MAX_ERROR_BODY_BYTES].decode("utf-8", errors="replace").strip() if raw else ""
    if text:
        try:
            parsed = json.loads(text)
            if isinstance(parsed, dict):
                payload = parsed
        except json.JSONDecodeError:
            payload = {}

    code = ""
    raw_code = payload.get("code")
    raw_err = payload.get("error")
    if isinstance(raw_code, str) and raw_code.strip():
        code = raw_code.strip()
    elif isinstance(raw_err, str) and _UPPER_CODE_RE.match(raw_err.strip()):
        code = raw_err.strip()
    elif status_code:
        code = f"HTTP_{status_code}"

    raw_msg = payload.get("message")
    if isinstance(raw_msg, str) and raw_msg.strip():
        message = raw_msg.strip()
    elif isinstance(raw_err, str) and raw_err.strip():
        message = raw_err.strip()
    elif text:
        message = text[:512]
    else:
        message = str(getattr(exc, "reason", "") or f"HTTP {status_code}")

    if code in PLAYABILITY_CODES or payload.get("skipRecommended") is True:
        requires_login = bool(
            payload.get(
                "requiresLogin",
                code in ("AGE_RESTRICTED_LOGIN_REQUIRED", "LOGIN_REQUIRED"),
            )
        )
        skip_recommended = bool(payload.get("skipRecommended", True))
        raise YtdlmPlayabilityError(
            status_code,
            code=code or "UNPLAYABLE",
            message=message,
            payload=payload,
            requires_login=requires_login,
            skip_recommended=skip_recommended,
        ) from exc

    if code in PROFILE_ERROR_CODES or code.startswith("PROFILE_"):
        raise YtdlmProfileError(
            status_code,
            code=code,
            message=message,
            payload=payload,
        ) from exc

    raise YtdlmGatewayError(
        status_code,
        code=code,
        message=message,
        payload=payload,
    ) from exc


def _pick_free_port(host: str) -> int:
    bind_host = "127.0.0.1" if host == "localhost" else host
    family = socket.AF_INET6 if ":" in bind_host else socket.AF_INET
    with socket.socket(family, socket.SOCK_STREAM) as sock:
        sock.bind((bind_host, 0))
        return int(sock.getsockname()[1])


def _resolve_daemon_binary(binary_path: Optional[str]) -> str:
    if binary_path:
        return _validate_cli_opt(binary_path, "binary_path", allow_dash=False)
    found = shutil.which("ytdlm")
    if found:
        return found
    local_bin = os.path.abspath(
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "bin", "ytdlm.js")
    )
    if os.path.isfile(local_bin):
        return local_bin
    return "ytdlm"


class HttpAudioStream:
    """
    Context-managed HTTP audio stream returned by `YtdlmClient.open_http_stream()`.
    Exposes parsed `X-Audio-*` / `X-Auth-Fallback*` headers alongside binary reads.
    """

    def __init__(self, response: Any):
        self._response = response
        self._closed = False
        hdrs = getattr(response, "headers", None)
        self.status_code: int = int(getattr(response, "status", 200) or 200)
        self.headers: Dict[str, str] = dict(hdrs.items()) if hdrs is not None else {}
        self.bitrate: int = _parse_header_int(hdrs, "X-Audio-Bitrate", 0)
        self.itag: int = _parse_header_int(hdrs, "X-Audio-Itag", 0)
        self.mode: str = _parse_optional_header(hdrs, "X-Audio-Mode") or ""
        self.duration_ms: int = _parse_header_int(hdrs, "X-Duration-Ms", 0)
        self.video_id: str = _parse_optional_header(hdrs, "X-Video-Id") or ""
        self.content_type: str = _parse_optional_header(hdrs, "Content-Type") or ""
        self.audio_format: str = (
            _parse_optional_header(hdrs, "X-Audio-Format")
            or _parse_optional_header(hdrs, "X-Audio-Container")
            or ""
        )
        self.auth_fallback: Optional[str] = _parse_optional_header(hdrs, "X-Auth-Fallback")
        self.auth_fallback_reason: Optional[str] = _parse_optional_header(
            hdrs, "X-Auth-Fallback-Reason"
        )

    @property
    def closed(self) -> bool:
        return self._closed

    def read(self, size: int = -1) -> bytes:
        if self._closed:
            return b""
        amt = None if size is None or size < 0 else size
        return self._response.read(amt)

    def read_exact(self, n: int) -> bytes:
        """Reads up to `n` bytes, looping across partial TCP reads until `n` bytes or EOF."""
        if n < 0:
            raise ValueError("n must be non-negative")
        if n == 0 or self._closed:
            return b""
        buf = bytearray()
        while len(buf) < n:
            chunk = self.read(n - len(buf))
            if not chunk:
                break
            buf.extend(chunk)
        return bytes(buf)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._response.close()

    def __enter__(self) -> "HttpAudioStream":
        return self

    def __exit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> None:
        self.close()


class YtdlmDaemon:
    """
    Managed `ytdlm serve` background daemon with automatic session API key,
    readiness polling against `GET /health`, and clean teardown on `close()` / `__exit__`.
    """

    def __init__(
        self,
        host: str = "127.0.0.1",
        port: int = 0,
        api_key: Optional[str] = None,
        binary_path: Optional[str] = None,
        allow_mutations: bool = True,
        master_key: Optional[str] = None,
        config_dir: Optional[str] = None,
        guest_fallback_profile: Optional[str] = None,
        guest_fallback: bool = False,
        startup_timeout: float = 10.0,
        default_itag: int = 251,
        force_guest: bool = True,
        default_speed: Union[float, str] = 1.0,
    ):
        self.host: str = _validate_host(host)
        requested_port = _coerce_bounded_int(port, "port", 0, 65535)
        timeout_val = _validate_timeout(startup_timeout)
        if timeout_val is None:
            raise ValueError("Invalid startup_timeout: expected positive number")
        self._startup_timeout: float = float(timeout_val)
        if api_key is not None:
            validated_key = _validate_api_key(api_key)
            if not validated_key or not validated_key.strip():
                raise ValueError("Invalid api_key: must not be empty or whitespace")
            self.api_key: str = validated_key.strip()
        else:
            self.api_key = secrets.token_hex(24)
        self._binary_path: str = _resolve_daemon_binary(binary_path)
        self._allow_mutations: bool = bool(allow_mutations)
        self._guest_fallback: bool = bool(guest_fallback)

        self._env: Dict[str, str] = os.environ.copy()
        self._env["YTDLM_API_KEY"] = self.api_key
        if self._allow_mutations:
            self._env["YTDLM_ALLOW_MUTATIONS"] = "1"
        else:
            self._env.pop("YTDLM_ALLOW_MUTATIONS", None)
        if master_key is not None:
            self._env["YTDLM_MASTER_KEY"] = _validate_env_value(master_key, "master_key")
        if config_dir is not None:
            self._env["YTDLM_CONFIG_DIR"] = _validate_env_value(config_dir, "config_dir")
        if guest_fallback_profile is not None:
            self._env["YTDLM_GUEST_FALLBACK_PROFILE"] = _validate_env_value(
                guest_fallback_profile, "guest_fallback_profile"
            )

        self._proc: Optional[subprocess.Popen] = None
        self._stderr_buf = bytearray()
        self._stderr_lock = threading.Lock()
        self._stderr_thread: Optional[threading.Thread] = None
        self._closed = False
        self.port: int = 0
        self.server_url: str = ""

        # Retry ephemeral port allocation once if another process grabbed the probed port.
        max_attempts = 2 if requested_port == 0 else 1
        last_err: Optional[YtdlmError] = None
        for attempt in range(max_attempts):
            target_port = _pick_free_port(self.host) if requested_port == 0 else requested_port
            try:
                self._launch_and_wait(target_port)
                last_err = None
                break
            except YtdlmError as exc:
                last_err = exc
                self.close()
                if attempt + 1 < max_attempts and "EADDRINUSE" in str(exc):
                    self._closed = False
                    continue
                raise

        if last_err is not None:
            raise last_err

        self.client: YtdlmClient = YtdlmClient(
            binary_path=self._binary_path,
            server_url=self.server_url,
            default_itag=default_itag,
            force_guest=force_guest,
            default_speed=default_speed,
            api_key=self.api_key,
        )

    def _drain_stderr(self, pipe: Any) -> None:
        try:
            while True:
                chunk = pipe.read(512)
                if not chunk:
                    break
                with self._stderr_lock:
                    self._stderr_buf.extend(chunk)
                    overflow = len(self._stderr_buf) - _DAEMON_STDERR_MAX_BYTES
                    if overflow > 0:
                        del self._stderr_buf[:overflow]
        except OSError:
            return

    def _get_stderr_snippet(self) -> str:
        with self._stderr_lock:
            raw = bytes(self._stderr_buf)
        return raw.decode("utf-8", errors="replace").strip()

    def _launch_and_wait(self, port: int) -> None:
        self.port = port
        connect_host = "127.0.0.1" if self.host == "0.0.0.0" else ("::1" if self.host == "::" else self.host)
        self.server_url = _validate_http_url(f"http://{_format_url_host(connect_host)}:{self.port}")

        cmd = (
            ["node", self._binary_path]
            if self._binary_path.endswith(".js")
            else [self._binary_path]
        )
        cmd.extend(["serve", "--host", self.host, "--port", str(self.port)])
        if self._allow_mutations:
            cmd.append("--allow-mutations")
        if self._guest_fallback:
            cmd.append("--guest-fallback")

        with self._stderr_lock:
            self._stderr_buf.clear()

        try:
            self._proc = subprocess.Popen(  # nosec B603
                cmd,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                env=self._env,
            )
        except OSError as exc:
            raise YtdlmError(f"Failed to launch ytdlm daemon: {exc}") from exc

        if self._proc.stderr is not None:
            self._stderr_thread = threading.Thread(
                target=self._drain_stderr,
                args=(self._proc.stderr,),
                daemon=True,
            )
            self._stderr_thread.start()

        health_url = _validate_request_url(f"{_validate_http_url(self.server_url)}/health")
        deadline = time.monotonic() + self._startup_timeout
        headers = {"X-API-Key": self.api_key}
        last_probe_err: Optional[Exception] = None

        while True:
            rc = self._proc.poll()
            if rc is not None:
                if self._stderr_thread is not None:
                    self._stderr_thread.join(timeout=0.3)
                snippet = self._get_stderr_snippet()
                detail = f": {snippet}" if snippet else ""
                raise YtdlmError(f"ytdlm daemon exited prematurely (code {rc}){detail}")

            remaining = deadline - time.monotonic()
            if remaining <= 0:
                snippet = self._get_stderr_snippet()
                parts = [p for p in (snippet, str(last_probe_err) if last_probe_err else "") if p]
                detail = f": {' | '.join(parts)}" if parts else ""
                raise YtdlmError(
                    f"ytdlm daemon did not respond on {health_url} within {self._startup_timeout}s{detail}"
                )

            req = urllib.request.Request(health_url, headers=headers, method="GET")
            try:
                with urllib.request.urlopen(req, timeout=min(1.0, remaining)) as resp:  # nosec B310
                    if int(getattr(resp, "status", 0) or 0) == 200:
                        resp.read(MAX_HTTP_BYTES)
                        return
            except urllib.error.HTTPError as exc:
                status = int(getattr(exc, "code", 0) or 0)
                last_probe_err = exc
                with contextlib.closing(exc):
                    if getattr(exc, "fp", None) is not None:
                        exc.read(4096)
                if status in (401, 403):
                    raise YtdlmError(
                        f"ytdlm daemon rejected health check with HTTP {status}"
                    ) from exc
            except (urllib.error.URLError, OSError, TimeoutError) as exc:
                last_probe_err = exc

            time.sleep(min(0.05, max(0.0, deadline - time.monotonic())))

    def is_running(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    def close(self, timeout: float = 5.0) -> None:
        if self._closed:
            return
        self._closed = True
        proc = self._proc
        self._proc = None
        if proc is not None:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=timeout)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=2.0)
            if proc.stderr is not None:
                with contextlib.suppress(OSError):
                    proc.stderr.close()
        if self._stderr_thread is not None:
            self._stderr_thread.join(timeout=0.5)
            self._stderr_thread = None

    def __enter__(self) -> "YtdlmClient":
        return self.client

    def __exit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> None:
        self.close()


class YtdlmClient:
    def __init__(
        self,
        binary_path: Optional[str] = None,
        server_url: Optional[str] = None,
        gateway_url: Optional[str] = None,
        default_itag: int = 251,
        force_guest: bool = True,
        default_speed: Union[float, str] = 1.0,
        api_key: Optional[str] = None,
    ):
        """
        :param binary_path: Path to `ytdlm` CLI or `node /path/to/ytdlm/bin/ytdlm.js`.
        :param server_url: Optional URL of running `ytdlm serve` instance (e.g. "http://127.0.0.1:8787").
        :param gateway_url: Alias for `server_url`.
        :param default_itag: 251 (Guest ~160kbps Opus) or 774 (TV Premium ~256kbps Opus).
        :param force_guest: Force anonymous Guest TVHTML5 mode (default True for 251).
        :param default_speed: Default playback speed float in [0.10, 4.00] (default 1.0).
        :param api_key: Optional API key sent in the `X-API-Key` HTTP header when using gateway mode.
        """
        resolved_server = server_url or gateway_url
        if binary_path and (binary_path.startswith("http://") or binary_path.startswith("https://")) and not resolved_server:
            resolved_server = binary_path
            binary_path = None
        self.binary_path = binary_path or shutil.which("ytdlm") or "ytdlm"
        self.server_url = _validate_http_url(resolved_server) if resolved_server else None
        self.default_itag = _coerce_bounded_int(default_itag, "default_itag", 1, 99999)
        self.force_guest = bool(force_guest)
        self.default_speed = normalize_playback_speed(default_speed)
        self.api_key = _validate_api_key(api_key)

    @classmethod
    def start_daemon(
        cls,
        host: str = "127.0.0.1",
        port: int = 0,
        api_key: Optional[str] = None,
        binary_path: Optional[str] = None,
        allow_mutations: bool = True,
        master_key: Optional[str] = None,
        config_dir: Optional[str] = None,
        guest_fallback_profile: Optional[str] = None,
        guest_fallback: bool = False,
        startup_timeout: float = 10.0,
        default_itag: int = 251,
        force_guest: bool = True,
        default_speed: Union[float, str] = 1.0,
    ) -> YtdlmDaemon:
        """Spawns a managed `ytdlm serve` daemon and returns a context-managed `YtdlmDaemon`."""
        return YtdlmDaemon(
            host=host,
            port=port,
            api_key=api_key,
            binary_path=binary_path,
            allow_mutations=allow_mutations,
            master_key=master_key,
            config_dir=config_dir,
            guest_fallback_profile=guest_fallback_profile,
            guest_fallback=guest_fallback,
            startup_timeout=startup_timeout,
            default_itag=default_itag,
            force_guest=force_guest,
            default_speed=default_speed,
        )

    @staticmethod
    def normalize_speed(speed: Union[float, int, str, None]) -> float:
        return normalize_playback_speed(speed)

    @staticmethod
    def build_atempo_filter(speed: Union[float, int, str, None]) -> str:
        return build_atempo_filter(speed)

    def _build_cmd(self, *args: str) -> List[str]:
        if self.binary_path.endswith(".js"):
            return ["node", self.binary_path, *args]
        return [self.binary_path, *args]

    def _http_request_json_with_headers(
        self,
        method: str,
        path_and_query: str,
        body: Optional[Dict[str, Any]] = None,
        timeout: Union[int, float] = 15,
    ) -> Tuple[Any, Dict[str, str]]:
        if not self.server_url:
            raise ValueError("server_url is not configured")
        verb = str(method or "").upper()
        if verb not in ("GET", "POST", "DELETE", "HEAD"):
            raise ValueError(f"Unsupported HTTP method: {method!r}")
        if not isinstance(path_and_query, str) or not path_and_query.startswith("/"):
            raise ValueError(f"Invalid request path: {path_and_query!r}")
        if _URL_FORBIDDEN_WS_CTRL_RE.search(path_and_query):
            raise ValueError(f"Request path must not contain whitespace or control chars: {path_and_query!r}")
        safe_timeout = _validate_timeout(timeout)

        req_url = _validate_request_url(_validate_http_url(self.server_url) + path_and_query)
        headers: Dict[str, str] = {"Accept": "application/json"}
        key = _validate_api_key(self.api_key)
        if key:
            headers["X-API-Key"] = key

        payload_bytes: Optional[bytes] = None
        if body is not None:
            payload_bytes = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json; charset=utf-8"
        elif verb == "POST":
            payload_bytes = b"{}"
            headers["Content-Type"] = "application/json; charset=utf-8"

        req = urllib.request.Request(req_url, data=payload_bytes, headers=headers, method=verb)
        try:
            with urllib.request.urlopen(req, timeout=safe_timeout) as resp:  # nosec B310
                raw = resp.read(MAX_HTTP_BYTES + 1)
                if len(raw) > MAX_HTTP_BYTES:
                    raise ValueError(f"HTTP response exceeded maximum allowed size ({MAX_HTTP_BYTES} bytes)")
                resp_headers = dict(resp.headers.items()) if resp.headers is not None else {}
                data = json.loads(raw.decode("utf-8")) if raw else {}
                return data, resp_headers
        except urllib.error.HTTPError as exc:
            _raise_from_http_error(exc)

    def _http_request_json(
        self,
        method: str,
        path_and_query: str,
        body: Optional[Dict[str, Any]] = None,
        timeout: Union[int, float] = 15,
    ) -> Any:
        data, _ = self._http_request_json_with_headers(method, path_and_query, body=body, timeout=timeout)
        return data

    def _http_get_json(self, path: str, params: Dict[str, str], timeout: int = 15) -> Any:
        qs = urllib.parse.urlencode(params) if params else ""
        path_and_query = f"{path}?{qs}" if qs else path
        return self._http_request_json("GET", path_and_query, timeout=timeout)

    def get_info(
        self,
        url_or_query: str,
        itag: Optional[int] = None,
        speed: Union[float, str, None] = None,
        smooth: bool = False,
        profile_id: Optional[str] = None,
        user_id: Optional[str] = None,
        webm_only: bool = False,
        preserve_pitch: bool = True,
        guest_fallback: bool = False,
        smooth_headroom: Optional[float] = None,
        smooth_max_speed: Optional[float] = None,
    ) -> TrackInfo:
        """Fetches track metadata and SABR format details."""
        target = _validate_positional(url_or_query, "url_or_query")
        target_itag = _coerce_bounded_int(
            self.default_itag if itag is None else itag,
            "itag",
            1,
            99999,
        )
        spd = normalize_playback_speed(speed if speed is not None else self.default_speed)
        safe_profile_id = _validate_optional_id(profile_id, "profile_id")
        safe_user_id = _validate_optional_id(user_id, "user_id")
        safe_headroom = (
            _coerce_bounded_float(
                smooth_headroom, "smooth_headroom", MIN_SMOOTH_HEADROOM, MAX_SMOOTH_HEADROOM
            )
            if smooth_headroom is not None
            else None
        )
        safe_max_speed = (
            _coerce_bounded_float(
                smooth_max_speed, "smooth_max_speed", MIN_PLAYBACK_SPEED, MAX_PLAYBACK_SPEED
            )
            if smooth_max_speed is not None
            else None
        )
        effective_guest = self.force_guest and not (safe_profile_id or safe_user_id)

        if self.server_url:
            params: Dict[str, str] = {
                "v": target,
                "itag": str(target_itag),
                "guest": "1" if effective_guest else "0",
                "speed": str(spd),
            }
            if smooth:
                params["smooth"] = "1"
            if safe_profile_id is not None:
                params["profile"] = safe_profile_id
            if safe_user_id is not None:
                params["user"] = safe_user_id
            if webm_only:
                params["webmOnly"] = "1"
            if not preserve_pitch:
                params["preservePitch"] = "0"
            if guest_fallback:
                params["guestFallback"] = "1"
            if safe_headroom is not None:
                params["smoothHeadroom"] = f"{safe_headroom:g}"
            if safe_max_speed is not None:
                params["smoothMaxSpeed"] = f"{safe_max_speed:g}"
            qs = urllib.parse.urlencode(params)
            data, hdrs = self._http_request_json_with_headers("GET", f"/info?{qs}")
            if isinstance(data, dict):
                lower_hdrs = {k.lower(): v for k, v in hdrs.items()}
                if not data.get("authFallback") and lower_hdrs.get("x-auth-fallback"):
                    data["authFallback"] = lower_hdrs["x-auth-fallback"].strip()
                if not data.get("authFallbackReason") and lower_hdrs.get("x-auth-fallback-reason"):
                    data["authFallbackReason"] = lower_hdrs["x-auth-fallback-reason"].strip()
            return TrackInfo.from_dict(data)

        cmd = self._build_cmd("info", "-f", str(target_itag), "--speed", str(spd), "-j", "-q")
        if effective_guest:
            cmd.append("--guest")
        if smooth:
            cmd.append("--smooth")
        if webm_only:
            cmd.append("--webm-only")
        if not preserve_pitch:
            cmd.append("--no-preserve-pitch")
        if guest_fallback:
            cmd.append("--guest-fallback")
        if safe_headroom is not None:
            cmd.extend(["--smooth-headroom", f"{safe_headroom:g}"])
        if safe_max_speed is not None:
            cmd.extend(["--smooth-max-speed", f"{safe_max_speed:g}"])
        if safe_profile_id is not None:
            cmd.extend(["--profile", safe_profile_id])
        if safe_user_id is not None:
            cmd.extend(["--user", safe_user_id])
        cmd.extend(["--", target])
        out = subprocess.check_output(cmd, text=True, encoding="utf-8", timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603
        return TrackInfo.from_dict(json.loads(out))

    info = get_info

    def search(self, query: str, limit: int = 5) -> List[Dict[str, Any]]:
        """Searches YouTube in anonymous Guest mode."""
        safe_query = _validate_positional(query, "query")
        safe_limit = _coerce_bounded_int(limit, "limit", 1, 500, clamp=True)
        if self.server_url:
            data = self._http_get_json("/search", {"q": safe_query, "limit": str(safe_limit)})
            return data.get("results", [])

        cmd = self._build_cmd("search", "-n", str(safe_limit), "-j", "-q", "--", safe_query)
        out = subprocess.check_output(cmd, text=True, encoding="utf-8", timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603
        return json.loads(out)

    def open_stream_pipe(
        self,
        url_or_query: str,
        itag: Optional[int] = None,
        start_ms: int = 0,
        loop: bool = False,
        speed: Union[float, str, None] = None,
        smooth: bool = False,
        profile_id: Optional[str] = None,
        user_id: Optional[str] = None,
        webm_only: bool = False,
        preserve_pitch: bool = True,
        guest_fallback: bool = False,
        smooth_headroom: Optional[float] = None,
        smooth_max_speed: Optional[float] = None,
    ) -> subprocess.Popen:
        """
        Spawns `ytdlm stream` and returns a `Popen` process whose `.stdout` is a live
        real-time audio byte stream suitable for FFmpeg or custom audio pipelines.
        """
        target = _validate_positional(url_or_query, "url_or_query")
        target_itag = _coerce_bounded_int(
            self.default_itag if itag is None else itag,
            "itag",
            1,
            99999,
        )
        safe_start_ms = _coerce_bounded_int(start_ms, "start_ms", 0, MAX_START_MS, clamp=True)
        spd = normalize_playback_speed(speed if speed is not None else self.default_speed)
        safe_profile_id = _validate_optional_id(profile_id, "profile_id")
        safe_user_id = _validate_optional_id(user_id, "user_id")
        safe_headroom = (
            _coerce_bounded_float(
                smooth_headroom, "smooth_headroom", MIN_SMOOTH_HEADROOM, MAX_SMOOTH_HEADROOM
            )
            if smooth_headroom is not None
            else None
        )
        safe_max_speed = (
            _coerce_bounded_float(
                smooth_max_speed, "smooth_max_speed", MIN_PLAYBACK_SPEED, MAX_PLAYBACK_SPEED
            )
            if smooth_max_speed is not None
            else None
        )
        effective_guest = self.force_guest and not (safe_profile_id or safe_user_id)

        cmd = self._build_cmd(
            "stream",
            "-f",
            str(target_itag),
            "--start",
            str(safe_start_ms),
            "--speed",
            str(spd),
            "-o",
            "-",
            "-q",
        )
        if effective_guest:
            cmd.append("--guest")
        if loop:
            cmd.append("--loop")
        if smooth:
            cmd.append("--smooth")
        if webm_only:
            cmd.append("--webm-only")
        if not preserve_pitch:
            cmd.append("--no-preserve-pitch")
        if guest_fallback:
            cmd.append("--guest-fallback")
        if safe_headroom is not None:
            cmd.extend(["--smooth-headroom", f"{safe_headroom:g}"])
        if safe_max_speed is not None:
            cmd.extend(["--smooth-max-speed", f"{safe_max_speed:g}"])
        if safe_profile_id is not None:
            cmd.extend(["--profile", safe_profile_id])
        if safe_user_id is not None:
            cmd.extend(["--user", safe_user_id])
        cmd.extend(["--", target])

        return subprocess.Popen(  # nosec B603
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            bufsize=64 * 1024,
        )

    def get_stream_url(
        self,
        url_or_query: str,
        itag: Optional[int] = None,
        start_ms: int = 0,
        start_sec: Optional[float] = None,
        loop: bool = False,
        speed: Union[float, str, None] = None,
        smooth: bool = False,
        profile_id: Optional[str] = None,
        user_id: Optional[str] = None,
        webm_only: bool = False,
        preserve_pitch: bool = True,
        guest_fallback: bool = False,
        smooth_headroom: Optional[float] = None,
        smooth_max_speed: Optional[float] = None,
        stream_format: str = "webm",
        max_buffer_sec: Optional[int] = None,
        keep_history_sec: Optional[int] = None,
    ) -> str:
        """
        Returns an HTTP streaming URL when using `ytdlm serve` mode (default http://127.0.0.1:8787).
        Supports playback speed in [0.10, 4.00] (e.g. speed=0.10, speed=1.25, speed="0,75", speed=4.00).
        """
        target = _validate_positional(url_or_query, "url_or_query")
        base = _validate_http_url(self.server_url or "http://127.0.0.1:8787")
        target_itag = _coerce_bounded_int(
            self.default_itag if itag is None else itag,
            "itag",
            1,
            99999,
        )
        if start_sec is not None:
            if isinstance(start_sec, bool):
                raise ValueError("Invalid start_sec: expected number")
            sec_val = float(start_sec)
            if not math.isfinite(sec_val):
                raise ValueError("Invalid start_sec: must be finite")
            effective_start_ms = _coerce_bounded_int(int(sec_val * 1000), "start_sec", 0, MAX_START_MS, clamp=True)
        else:
            effective_start_ms = _coerce_bounded_int(start_ms, "start_ms", 0, MAX_START_MS, clamp=True)
        spd = normalize_playback_speed(speed if speed is not None else self.default_speed)
        safe_profile_id = _validate_optional_id(profile_id, "profile_id")
        safe_user_id = _validate_optional_id(user_id, "user_id")
        safe_fmt = _validate_stream_format(stream_format)
        safe_headroom = (
            _coerce_bounded_float(
                smooth_headroom, "smooth_headroom", MIN_SMOOTH_HEADROOM, MAX_SMOOTH_HEADROOM
            )
            if smooth_headroom is not None
            else None
        )
        safe_max_speed = (
            _coerce_bounded_float(
                smooth_max_speed, "smooth_max_speed", MIN_PLAYBACK_SPEED, MAX_PLAYBACK_SPEED
            )
            if smooth_max_speed is not None
            else None
        )
        safe_max_buf = (
            _coerce_bounded_int(
                max_buffer_sec, "max_buffer_sec", MIN_MAX_BUFFER_SEC, MAX_MAX_BUFFER_SEC
            )
            if max_buffer_sec is not None
            else None
        )
        safe_keep_hist = (
            _coerce_bounded_int(
                keep_history_sec, "keep_history_sec", MIN_KEEP_HISTORY_SEC, MAX_KEEP_HISTORY_SEC
            )
            if keep_history_sec is not None
            else None
        )
        effective_guest = self.force_guest and not (safe_profile_id or safe_user_id)

        query_params: Dict[str, str] = {
            "v": target,
            "itag": str(target_itag),
            "guest": "1" if effective_guest else "0",
            "start": str(effective_start_ms),
            "loop": "1" if loop else "0",
            "speed": str(spd),
        }
        if smooth:
            query_params["smooth"] = "1"
        if safe_profile_id is not None:
            query_params["profile"] = safe_profile_id
        if safe_user_id is not None:
            query_params["user"] = safe_user_id
        if webm_only:
            query_params["webmOnly"] = "1"
        if not preserve_pitch:
            query_params["preservePitch"] = "0"
        if guest_fallback:
            query_params["guestFallback"] = "1"
        if safe_headroom is not None:
            query_params["smoothHeadroom"] = f"{safe_headroom:g}"
        if safe_max_speed is not None:
            query_params["smoothMaxSpeed"] = f"{safe_max_speed:g}"
        if safe_fmt != "webm":
            query_params["format"] = safe_fmt
        if safe_max_buf is not None:
            query_params["maxBufferSec"] = str(safe_max_buf)
        if safe_keep_hist is not None:
            query_params["keepHistorySec"] = str(safe_keep_hist)
        params = urllib.parse.urlencode(query_params)
        return f"{base}/stream?{params}"

    def open_http_stream(
        self,
        url_or_query: str,
        itag: Optional[int] = None,
        start_ms: int = 0,
        loop: bool = False,
        speed: Union[float, str, None] = None,
        smooth: bool = False,
        profile_id: Optional[str] = None,
        user_id: Optional[str] = None,
        webm_only: bool = False,
        preserve_pitch: bool = True,
        guest_fallback: bool = False,
        stream_format: str = "webm",
        max_buffer_sec: Optional[int] = None,
        smooth_headroom: Optional[float] = None,
        smooth_max_speed: Optional[float] = None,
        timeout: Union[int, float] = 30,
        keep_history_sec: Optional[int] = None,
    ) -> HttpAudioStream:
        """
        Opens a live HTTP audio stream from `ytdlm serve` and returns an `HttpAudioStream`
        with parsed `X-Audio-*` / `X-Auth-Fallback*` headers and context-manager cleanup.
        """
        if not self.server_url:
            raise ValueError("server_url is not configured")
        safe_timeout = _validate_timeout(timeout)
        _validate_http_url(self.server_url)
        req_url = _validate_request_url(
            self.get_stream_url(
                url_or_query,
                itag=itag,
                start_ms=start_ms,
                loop=loop,
                speed=speed,
                smooth=smooth,
                profile_id=profile_id,
                user_id=user_id,
                webm_only=webm_only,
                preserve_pitch=preserve_pitch,
                guest_fallback=guest_fallback,
                smooth_headroom=smooth_headroom,
                smooth_max_speed=smooth_max_speed,
                stream_format=stream_format,
                max_buffer_sec=max_buffer_sec,
                keep_history_sec=keep_history_sec,
            )
        )
        headers: Dict[str, str] = {}
        key = _validate_api_key(self.api_key)
        if key:
            headers["X-API-Key"] = key

        req = urllib.request.Request(req_url, headers=headers, method="GET")
        try:
            resp = urllib.request.urlopen(req, timeout=safe_timeout)  # nosec B310
        except urllib.error.HTTPError as exc:
            _raise_from_http_error(exc)
        return HttpAudioStream(resp)

    def iter_opus_frames(
        self,
        url_or_query: str,
        itag: Optional[int] = None,
        start_ms: int = 0,
        loop: bool = False,
        speed: Union[float, str, None] = None,
        profile_id: Optional[str] = None,
        user_id: Optional[str] = None,
        guest_fallback: bool = False,
        max_buffer_sec: Optional[int] = None,
        keep_history_sec: Optional[int] = None,
        timeout: Union[int, float] = 30,
        yield_keepalive: bool = False,
        on_control: Optional[Callable[[Dict[str, Any]], Any]] = None,
    ) -> Iterator[bytes]:
        """
        Streams raw Opus packets from `/stream?format=opus-frames`, decoding the
        `[uint16 BE length][payload]` wire format (0x0000 keepalive, 0xFFFF JSON control).
        """
        if not self.server_url:
            raise ValueError("server_url is not configured")
        if on_control is not None and not callable(on_control):
            raise ValueError("on_control must be callable or None")
        # Validate arguments eagerly before returning the generator.
        _ = _validate_timeout(timeout)
        _ = self.get_stream_url(
            url_or_query,
            itag=itag,
            start_ms=start_ms,
            loop=loop,
            speed=speed,
            profile_id=profile_id,
            user_id=user_id,
            guest_fallback=guest_fallback,
            stream_format="opus-frames",
            max_buffer_sec=max_buffer_sec,
            keep_history_sec=keep_history_sec,
        )

        def _frame_generator() -> Iterator[bytes]:
            with self.open_http_stream(
                url_or_query,
                itag=itag,
                start_ms=start_ms,
                loop=loop,
                speed=speed,
                profile_id=profile_id,
                user_id=user_id,
                guest_fallback=guest_fallback,
                stream_format="opus-frames",
                max_buffer_sec=max_buffer_sec,
                keep_history_sec=keep_history_sec,
                timeout=timeout,
            ) as stream:
                fmt_hdr = (stream.audio_format or "").lower()
                ct_hdr = (stream.content_type or "").lower()
                if fmt_hdr != "opus-frames" and OPUS_FRAMES_CONTENT_TYPE not in ct_hdr:
                    raise YtdlmGatewayError(
                        stream.status_code,
                        code="INVALID_STREAM_FORMAT",
                        message=(
                            f"Expected opus-frames stream, got Content-Type={stream.content_type!r}, "
                            f"X-Audio-Format={stream.audio_format!r}"
                        ),
                    )

                while True:
                    hdr_bytes = stream.read_exact(2)
                    if len(hdr_bytes) == 0:
                        break
                    if len(hdr_bytes) < 2:
                        raise YtdlmError(
                            f"Truncated Opus wire frame header (expected 2 bytes, got {len(hdr_bytes)})"
                        )

                    hdr = struct.unpack(">H", hdr_bytes)[0]
                    if hdr == OPUS_FRAME_KEEPALIVE:
                        if yield_keepalive:
                            yield b""
                        continue

                    if hdr == OPUS_FRAME_CONTROL:
                        len_bytes = stream.read_exact(2)
                        if len(len_bytes) < 2:
                            raise YtdlmError("Truncated Opus control frame length")
                        json_len = struct.unpack(">H", len_bytes)[0]
                        if json_len > MAX_OPUS_CONTROL_BYTES:
                            raise YtdlmError(
                                f"Opus control frame length {json_len} exceeds limit ({MAX_OPUS_CONTROL_BYTES} bytes)"
                            )
                        payload_bytes = stream.read_exact(json_len)
                        if len(payload_bytes) < json_len:
                            raise YtdlmError(
                                f"Truncated Opus control frame payload (expected {json_len} bytes, got {len(payload_bytes)})"
                            )
                        try:
                            ctrl_msg = json.loads(payload_bytes.decode("utf-8"))
                        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                            raise YtdlmError(f"Invalid Opus control frame JSON: {exc}") from exc
                        if not isinstance(ctrl_msg, dict):
                            raise YtdlmError("Invalid Opus control frame JSON: expected object")
                        if on_control is not None:
                            on_control(ctrl_msg)
                        if ctrl_msg.get("type") == "eof":
                            break
                        continue

                    frame_bytes = stream.read_exact(hdr)
                    if len(frame_bytes) < hdr:
                        raise YtdlmError(
                            f"Truncated Opus wire frame (expected {hdr} bytes, got {len(frame_bytes)})"
                        )
                    yield frame_bytes

        return _frame_generator()

    def watch_live_pipe(
        self,
        url_or_query: str,
        smooth: bool = False,
        profile_id: Optional[str] = None,
        user_id: Optional[str] = None,
        guest_fallback: bool = False,
        smooth_headroom: Optional[float] = None,
        smooth_max_speed: Optional[float] = None,
    ) -> subprocess.Popen:
        """
        Spawns `ytdlm watchlive -o - -q` and returns a `Popen` process whose `.stdout`
        emits a gapless live fMP4/AAC audio stream suitable for real-time players.
        """
        target = _validate_positional(url_or_query, "url_or_query")
        safe_profile_id = _validate_optional_id(profile_id, "profile_id")
        safe_user_id = _validate_optional_id(user_id, "user_id")
        safe_headroom = (
            _coerce_bounded_float(
                smooth_headroom, "smooth_headroom", MIN_SMOOTH_HEADROOM, MAX_SMOOTH_HEADROOM
            )
            if smooth_headroom is not None
            else None
        )
        safe_max_speed = (
            _coerce_bounded_float(
                smooth_max_speed, "smooth_max_speed", MIN_PLAYBACK_SPEED, MAX_PLAYBACK_SPEED
            )
            if smooth_max_speed is not None
            else None
        )

        cmd = self._build_cmd("watchlive", "-o", "-", "-q")
        if smooth:
            cmd.append("--smooth")
        if guest_fallback:
            cmd.append("--guest-fallback")
        if safe_headroom is not None:
            cmd.extend(["--smooth-headroom", f"{safe_headroom:g}"])
        if safe_max_speed is not None:
            cmd.extend(["--smooth-max-speed", f"{safe_max_speed:g}"])
        if safe_profile_id is not None:
            cmd.extend(["--profile", safe_profile_id])
        if safe_user_id is not None:
            cmd.extend(["--user", safe_user_id])
        cmd.extend(["--", target])

        return subprocess.Popen(  # nosec B603
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            bufsize=64 * 1024,
        )

    def get_watchlive_url(
        self,
        url_or_query: str,
        smooth: bool = False,
        profile_id: Optional[str] = None,
        user_id: Optional[str] = None,
        guest_fallback: bool = False,
        smooth_headroom: Optional[float] = None,
        smooth_max_speed: Optional[float] = None,
    ) -> str:
        """
        Returns a live HTTP streaming URL (`GET /watchlive`) for `ytdlm serve` mode.
        """
        target = _validate_positional(url_or_query, "url_or_query")
        base = _validate_http_url(self.server_url or "http://127.0.0.1:8787")
        safe_profile_id = _validate_optional_id(profile_id, "profile_id")
        safe_user_id = _validate_optional_id(user_id, "user_id")
        safe_headroom = (
            _coerce_bounded_float(
                smooth_headroom, "smooth_headroom", MIN_SMOOTH_HEADROOM, MAX_SMOOTH_HEADROOM
            )
            if smooth_headroom is not None
            else None
        )
        safe_max_speed = (
            _coerce_bounded_float(
                smooth_max_speed, "smooth_max_speed", MIN_PLAYBACK_SPEED, MAX_PLAYBACK_SPEED
            )
            if smooth_max_speed is not None
            else None
        )

        query_params: Dict[str, str] = {
            "v": target,
            "smooth": "1" if smooth else "0",
        }
        if safe_profile_id is not None:
            query_params["profile"] = safe_profile_id
        if safe_user_id is not None:
            query_params["user"] = safe_user_id
        if guest_fallback:
            query_params["guestFallback"] = "1"
        if safe_headroom is not None:
            query_params["smoothHeadroom"] = f"{safe_headroom:g}"
        if safe_max_speed is not None:
            query_params["smoothMaxSpeed"] = f"{safe_max_speed:g}"
        return f"{base}/watchlive?{urllib.parse.urlencode(query_params)}"

    def get_related(
        self,
        url_or_query: str,
        limit: int = 20,
        personalized: bool = False,
        profile_id: Optional[str] = None,
        user_id: Optional[str] = None,
        guest_fallback: bool = False,
    ) -> Dict[str, Any]:
        """
        Fetches related / up-next recommendations via HTTP gateway (`GET /related`)
        or CLI (`ytdlm queue related`).
        """
        target = _validate_positional(url_or_query, "url_or_query")
        safe_limit = _coerce_bounded_int(limit, "limit", 1, 50, clamp=True)
        safe_profile_id = _validate_optional_id(profile_id, "profile_id")
        safe_user_id = _validate_optional_id(user_id, "user_id")

        if self.server_url:
            params: Dict[str, str] = {
                "v": target,
                "limit": str(safe_limit),
                "personalized": "1" if personalized else "0",
            }
            if safe_profile_id is not None:
                params["profile"] = safe_profile_id
            if safe_user_id is not None:
                params["user"] = safe_user_id
            if guest_fallback:
                params["guestFallback"] = "1"
            return self._http_get_json("/related", params)

        cmd = self._build_cmd("queue", "related", "-n", str(safe_limit), "-j", "-q")
        cmd.append("--personalized" if personalized else "--no-personalized")
        if guest_fallback:
            cmd.append("--guest-fallback")
        if safe_profile_id is not None:
            cmd.extend(["--profile", safe_profile_id])
        if safe_user_id is not None:
            cmd.extend(["--user", safe_user_id])
        cmd.extend(["--", target])
        out = subprocess.check_output(cmd, text=True, encoding="utf-8", timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603
        return json.loads(out)

    def start_profile_login(
        self,
        profile_id: Optional[str] = None,
        label: Optional[str] = None,
        owner_user_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Starts a YouTube TV device-code OAuth login session via `POST /profiles/login/start`."""
        if not self.server_url:
            raise ValueError("start_profile_login requires server_url (HTTP gateway mode)")
        safe_profile_id = _validate_optional_id(profile_id, "profile_id")
        safe_label = _validate_label(label, "label")
        safe_owner_id = _validate_optional_id(owner_user_id, "owner_user_id")

        body: Dict[str, Any] = {}
        if safe_profile_id is not None:
            body["profileId"] = safe_profile_id
        if safe_label is not None:
            body["label"] = safe_label
        if safe_owner_id is not None:
            body["ownerUserId"] = safe_owner_id
        return self._http_request_json("POST", "/profiles/login/start", body=body, timeout=30)

    def complete_profile_login(
        self,
        login_id: str,
        max_wait_sec: int = 300,
    ) -> Dict[str, Any]:
        """Polls and completes a pending device-code login via `POST /profiles/login/complete`."""
        if not self.server_url:
            raise ValueError("complete_profile_login requires server_url (HTTP gateway mode)")
        safe_login_id = _validate_id(login_id, "login_id")
        safe_wait = _coerce_bounded_float(max_wait_sec, "max_wait_sec", 0.1, 300.0)
        body: Dict[str, Any] = {
            "loginId": safe_login_id,
            "maxWaitSec": safe_wait,
        }
        return self._http_request_json(
            "POST",
            "/profiles/login/complete",
            body=body,
            timeout=safe_wait + 15.0,
        )

    def get_user_profile(self, user_id: str) -> Optional[Dict[str, Any]]:
        """
        Fetches safe profile metadata mapped to `user_id` (`GET /users/<user_id>/profile`).
        Returns `None` if no profile is mapped (`404 PROFILE_NOT_FOUND`).
        """
        safe_user_id = _validate_id(user_id, "user_id")
        if self.server_url:
            encoded = urllib.parse.quote(safe_user_id, safe="")
            try:
                return self._http_request_json("GET", f"/users/{encoded}/profile")
            except YtdlmProfileError as exc:
                if exc.status_code == 404 and exc.code == "PROFILE_NOT_FOUND":
                    return None
                raise

        cmd = self._build_cmd("map", "get", "-j", "-q", "--", safe_user_id)
        out = subprocess.check_output(cmd, text=True, encoding="utf-8", timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603
        data = json.loads(out)
        return data if isinstance(data, dict) else None

    def check_profile_health(self, profile_id: str) -> Dict[str, Any]:
        """Checks OAuth token health for a stored profile (`GET /profiles/<profile_id>/health`)."""
        safe_profile_id = _validate_id(profile_id, "profile_id")
        if self.server_url:
            encoded = urllib.parse.quote(safe_profile_id, safe="")
            return self._http_request_json("GET", f"/profiles/{encoded}/health", timeout=30)

        cmd = self._build_cmd("profile", "health", "-j", "-q", "--", safe_profile_id)
        out = subprocess.check_output(cmd, text=True, encoding="utf-8", timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603
        return json.loads(out)

    def get_metrics(self) -> Dict[str, Any]:
        """Fetches runtime observability metrics from `GET /metrics`."""
        if not self.server_url:
            raise ValueError("get_metrics requires server_url (HTTP gateway mode)")
        return self._http_request_json("GET", "/metrics")

    def list_profiles(self) -> List[Dict[str, Any]]:
        """Lists stored profile metadata via HTTP gateway (`GET /profiles`) or CLI. Never exposes tokens."""
        if self.server_url:
            data = self._http_request_json("GET", "/profiles")
            if isinstance(data, dict) and isinstance(data.get("profiles"), list):
                return data["profiles"]
            raise ValueError("Unexpected profile list JSON format")

        cmd = self._build_cmd("profile", "list", "-j", "-q")
        out = subprocess.check_output(cmd, text=True, encoding="utf-8", timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603
        data = json.loads(out)
        if isinstance(data, dict) and isinstance(data.get("profiles"), list):
            return data["profiles"]
        if isinstance(data, list):
            return data
        raise ValueError("Unexpected profile list JSON format")

    def delete_profile(self, profile_id: str) -> None:
        """Deletes a profile (logs out and unmaps linked users) via HTTP gateway or CLI."""
        safe_profile_id = _validate_id(profile_id, "profile_id")
        if self.server_url:
            encoded = urllib.parse.quote(safe_profile_id, safe="")
            self._http_request_json("DELETE", f"/profiles/{encoded}")
            return

        cmd = self._build_cmd("profile", "delete", "-q", "--", safe_profile_id)
        subprocess.check_call(cmd, timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603

    def delete_own_profile(self, user_id: str, profile_id: Optional[str] = None) -> None:
        """Deletes a profile owned by `user_id` via HTTP gateway or CLI."""
        safe_user_id = _validate_id(user_id, "user_id")
        safe_profile_id = _validate_optional_id(profile_id, "profile_id")
        if self.server_url:
            encoded = urllib.parse.quote(safe_user_id, safe="")
            path = f"/users/{encoded}/profile"
            if safe_profile_id is not None:
                path = f"{path}?{urllib.parse.urlencode({'profileId': safe_profile_id})}"
            self._http_request_json("DELETE", path)
            return

        cmd = self._build_cmd("profile", "delete", "--owner", safe_user_id, "-q")
        if safe_profile_id is not None:
            cmd.extend(["--", safe_profile_id])
        subprocess.check_call(cmd, timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603

    def map_user_profile(self, user_id: str, profile_id: str) -> None:
        """Maps a user identifier to a stored profile via HTTP gateway or CLI."""
        safe_user_id = _validate_id(user_id, "user_id")
        safe_profile_id = _validate_id(profile_id, "profile_id")
        if self.server_url:
            self._http_request_json(
                "POST",
                "/mappings",
                body={"userId": safe_user_id, "profileId": safe_profile_id},
            )
            return

        cmd = self._build_cmd("map", "set", "-q", "--", safe_user_id, safe_profile_id)
        subprocess.check_call(cmd, timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603

    def unmap_user_profile(self, user_id: str) -> None:
        """Removes a user's profile mapping via HTTP gateway or CLI."""
        safe_user_id = _validate_id(user_id, "user_id")
        if self.server_url:
            encoded = urllib.parse.quote(safe_user_id, safe="")
            self._http_request_json("DELETE", f"/mappings/{encoded}")
            return

        cmd = self._build_cmd("map", "remove", "-q", "--", safe_user_id)
        subprocess.check_call(cmd, timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603

    def lock_user_profile(self, user_id: str, profile_id: Optional[str] = None) -> None:
        """Locks a user to a single profile via HTTP gateway or CLI."""
        safe_user_id = _validate_id(user_id, "user_id")
        safe_profile_id = _validate_optional_id(profile_id, "profile_id")
        if self.server_url:
            encoded = urllib.parse.quote(safe_user_id, safe="")
            body: Dict[str, Any] = {"profileId": safe_profile_id} if safe_profile_id is not None else {}
            self._http_request_json("POST", f"/mappings/{encoded}/lock", body=body)
            return

        cmd = self._build_cmd("map", "lock", "-q", "--", safe_user_id)
        if safe_profile_id is not None:
            cmd.append(safe_profile_id)
        subprocess.check_call(cmd, timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603

    def unlock_user_profile(self, user_id: str) -> None:
        """Removes a user's single-profile lock via HTTP gateway or CLI."""
        safe_user_id = _validate_id(user_id, "user_id")
        if self.server_url:
            encoded = urllib.parse.quote(safe_user_id, safe="")
            self._http_request_json("DELETE", f"/mappings/{encoded}/lock")
            return

        cmd = self._build_cmd("map", "unlock", "-q", "--", safe_user_id)
        subprocess.check_call(cmd, timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603

    def download(
        self,
        url_or_query: str,
        output_path: str,
        itag: Optional[int] = None,
        speed: Union[float, str, None] = None,
        timeout: Optional[int] = None,
    ) -> str:
        """Downloads a 100% seekable `.opus` / `.webm` file with patched Duration, SeekHead & Cues."""
        target = _validate_positional(url_or_query, "url_or_query")
        safe_output = _validate_cli_opt(output_path, "output_path", allow_dash=True)
        target_itag = _coerce_bounded_int(
            self.default_itag if itag is None else itag,
            "itag",
            1,
            99999,
        )
        safe_timeout = _validate_timeout(timeout)
        spd = normalize_playback_speed(speed if speed is not None else self.default_speed)
        cmd = self._build_cmd(
            "download",
            "-f",
            str(target_itag),
            "--speed",
            str(spd),
            "-o",
            safe_output,
            "-q",
        )
        if self.force_guest:
            cmd.append("--guest")
        cmd.extend(["--", target])
        subprocess.check_call(cmd, timeout=safe_timeout)  # nosec B603
        return safe_output

    def list_formats(self, url_or_query: str, guest_fallback: bool = False) -> Dict[str, Any]:
        """Lists available video and audio formats (including Premium tracks when authenticated)."""
        target = _validate_positional(url_or_query, "url_or_query")
        if self.server_url:
            params: Dict[str, str] = {
                "v": target,
                "guest": "1" if self.force_guest else "0",
            }
            if guest_fallback:
                params["guestFallback"] = "1"
            return self._http_get_json("/formats", params)

        cmd = self._build_cmd("formats", "-j", "-q")
        if self.force_guest:
            cmd.append("--guest")
        if guest_fallback:
            cmd.append("--guest-fallback")
        cmd.extend(["--", target])
        out = subprocess.check_output(cmd, text=True, encoding="utf-8", timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603
        return json.loads(out)

    def get_playlist(self, playlist_url_or_id: str, limit: int = 100) -> Dict[str, Any]:
        """Fetches playlist metadata and items via HTTP gateway or CLI."""
        target = _validate_positional(playlist_url_or_id, "playlist_url_or_id")
        safe_limit = _coerce_bounded_int(limit, "limit", 1, 5000, clamp=True)
        if self.server_url:
            return self._http_get_json(
                "/playlist",
                {
                    "list": target,
                    "limit": str(safe_limit),
                },
            )

        cmd = self._build_cmd("playlist", "-n", str(safe_limit), "-j", "-q", "--", target)
        out = subprocess.check_output(cmd, text=True, encoding="utf-8", timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603
        return json.loads(out)

    def download_video(
        self,
        url_or_query: str,
        output_path: str = ".",
        quality: str = "highest",
        container: str = "auto",
        include_audio: bool = True,
        audio_track: Optional[str] = None,
        write_subs: bool = False,
        sub_langs: Optional[str] = None,
        timeout: Optional[int] = None,
    ) -> str:
        """Downloads video (and highest-quality audio by default) via pure-JS `ytdlm video`."""
        target = _validate_positional(url_or_query, "url_or_query")
        safe_output = _validate_cli_opt(output_path, "output_path", allow_dash=True)
        safe_quality = _validate_cli_opt(quality, "quality", allow_dash=False)
        safe_container = _validate_cli_opt(container, "container", allow_dash=False).lower()
        if safe_container not in VALID_CONTAINERS:
            raise ValueError(f"Invalid container {safe_container!r}: must be one of {VALID_CONTAINERS}")
        safe_timeout = _validate_timeout(timeout)

        cmd = self._build_cmd(
            "video",
            "-Q",
            safe_quality,
            "--container",
            safe_container,
            "-o",
            safe_output,
            "-q",
        )
        if not include_audio:
            cmd.append("--no-audio")
        if audio_track is not None and audio_track != "":
            safe_audio_track = _validate_cli_opt(audio_track, "audio_track", allow_dash=False)
            cmd.extend(["--audio-track", safe_audio_track])
        if write_subs:
            cmd.append("--write-subs")
        if sub_langs is not None and sub_langs != "":
            safe_sub_langs = _validate_cli_opt(sub_langs, "sub_langs", allow_dash=False)
            cmd.extend(["--sub-langs", safe_sub_langs])
        if self.force_guest:
            cmd.append("--guest")
        cmd.extend(["--", target])
        subprocess.check_call(cmd, timeout=safe_timeout)  # nosec B603
        return safe_output
