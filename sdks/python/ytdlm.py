"""
ytdlm Python SDK — Real-Time YouTube SABR UMP Audio Streamer & Client
=====================================================================
Supports two zero-latency modes for Python audio pipelines and media applications:
1. Subprocess Pipe Mode (`open_stream_pipe` / `watch_live_pipe`): Spawns `ytdlm stream`
   or `ytdlm watchlive` and yields a live stdout binary pipe of WebM/Opus or fMP4/AAC
   audio chunks (with optional `--smooth` packet pacing and multi-profile auth).
2. HTTP Gateway Mode (`get_stream_url` / `get_watchlive_url`): Connects to the
   `ytdlm serve` HTTP micro-server (`http://127.0.0.1:8787`) so FFmpeg or any HTTP
   audio player can stream directly via URL (including playback speed 0.10x to 4.00x).
"""

from __future__ import annotations
import json
import math
import re
import shutil
import subprocess  # nosec B404
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Union

MIN_PLAYBACK_SPEED = 0.10
MAX_PLAYBACK_SPEED = 4.00
MAX_HTTP_BYTES = 10 * 1024 * 1024
DEFAULT_CLI_TIMEOUT = 60
VALID_CONTAINERS = ("auto", "webm", "mp4")
MAX_START_MS = 7 * 24 * 60 * 60 * 1000

_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")
_URL_FORBIDDEN_WS_CTRL_RE = re.compile(r"[\s\x00-\x1f\x7f]")
_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9._:@][A-Za-z0-9._:@-]{0,127}$")
_RESERVED_IDS = frozenset({"__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty"})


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


def _validate_api_key(api_key: Optional[str]) -> Optional[str]:
    if api_key is None or api_key == "":
        return None
    if not isinstance(api_key, str):
        raise ValueError("Invalid api_key: expected string")
    if _CONTROL_CHAR_RE.search(api_key):
        raise ValueError("Invalid api_key: must not contain control characters")
    return api_key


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


def _validate_timeout(timeout: Optional[Union[int, float]]) -> Optional[Union[int, float]]:
    if timeout is None:
        return None
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)):
        raise ValueError("Invalid timeout: expected positive number")
    if not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("Invalid timeout: must be finite and greater than 0")
    return timeout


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

    def _http_get_json(self, path: str, params: Dict[str, str], timeout: int = 15) -> Any:
        if not self.server_url:
            raise ValueError("server_url is not configured")
        req_url = _validate_http_url(self.server_url) + f"{path}?{urllib.parse.urlencode(params)}"
        headers: Dict[str, str] = {}
        key = _validate_api_key(self.api_key)
        if key:
            headers["X-API-Key"] = key
        req = urllib.request.Request(req_url, headers=headers, method="GET")
        with urllib.request.urlopen(req, timeout=timeout) as resp:  # nosec B310
            raw = resp.read(MAX_HTTP_BYTES + 1)
            if len(raw) > MAX_HTTP_BYTES:
                raise ValueError(f"HTTP response exceeded maximum allowed size ({MAX_HTTP_BYTES} bytes)")
            return json.loads(raw.decode("utf-8"))

    def get_info(
        self,
        url_or_query: str,
        itag: Optional[int] = None,
        speed: Union[float, str, None] = None,
        smooth: bool = False,
        profile_id: Optional[str] = None,
        user_id: Optional[str] = None,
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
            data = self._http_get_json("/info", params)
            return TrackInfo.from_dict(data)

        cmd = self._build_cmd("info", "-f", str(target_itag), "--speed", str(spd), "-j", "-q")
        if effective_guest:
            cmd.append("--guest")
        if smooth:
            cmd.append("--smooth")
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
        params = urllib.parse.urlencode(query_params)
        return f"{base}/stream?{params}"

    def watch_live_pipe(
        self,
        url_or_query: str,
        smooth: bool = False,
        profile_id: Optional[str] = None,
        user_id: Optional[str] = None,
    ) -> subprocess.Popen:
        """
        Spawns `ytdlm watchlive -o - -q` and returns a `Popen` process whose `.stdout`
        emits a gapless live fMP4/AAC audio stream suitable for real-time players.
        """
        target = _validate_positional(url_or_query, "url_or_query")
        safe_profile_id = _validate_optional_id(profile_id, "profile_id")
        safe_user_id = _validate_optional_id(user_id, "user_id")

        cmd = self._build_cmd("watchlive", "-o", "-", "-q")
        if smooth:
            cmd.append("--smooth")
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
    ) -> str:
        """
        Returns a live HTTP streaming URL (`GET /watchlive`) for `ytdlm serve` mode.
        """
        target = _validate_positional(url_or_query, "url_or_query")
        base = _validate_http_url(self.server_url or "http://127.0.0.1:8787")
        safe_profile_id = _validate_optional_id(profile_id, "profile_id")
        safe_user_id = _validate_optional_id(user_id, "user_id")

        query_params: Dict[str, str] = {
            "v": target,
            "smooth": "1" if smooth else "0",
        }
        if safe_profile_id is not None:
            query_params["profile"] = safe_profile_id
        if safe_user_id is not None:
            query_params["user"] = safe_user_id
        return f"{base}/watchlive?{urllib.parse.urlencode(query_params)}"

    def get_related(
        self,
        url_or_query: str,
        limit: int = 20,
        personalized: bool = False,
        profile_id: Optional[str] = None,
        user_id: Optional[str] = None,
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
            return self._http_get_json("/related", params)

        cmd = self._build_cmd("queue", "related", "-n", str(safe_limit), "-j", "-q")
        cmd.append("--personalized" if personalized else "--no-personalized")
        if safe_profile_id is not None:
            cmd.extend(["--profile", safe_profile_id])
        if safe_user_id is not None:
            cmd.extend(["--user", safe_user_id])
        cmd.extend(["--", target])
        out = subprocess.check_output(cmd, text=True, encoding="utf-8", timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603
        return json.loads(out)

    def list_profiles(self) -> List[Dict[str, Any]]:
        """Lists stored profile metadata via CLI (`ytdlm profile list -j -q`). Never exposes tokens."""
        cmd = self._build_cmd("profile", "list", "-j", "-q")
        out = subprocess.check_output(cmd, text=True, encoding="utf-8", timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603
        data = json.loads(out)
        if isinstance(data, dict) and isinstance(data.get("profiles"), list):
            return data["profiles"]
        if isinstance(data, list):
            return data
        raise ValueError("Unexpected profile list JSON format")

    def delete_profile(self, profile_id: str) -> None:
        """Deletes a profile (logs out and unmaps linked users) via CLI (`ytdlm profile delete`)."""
        safe_profile_id = _validate_id(profile_id, "profile_id")
        cmd = self._build_cmd("profile", "delete", "-q", "--", safe_profile_id)
        subprocess.check_call(cmd, timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603

    def delete_own_profile(self, user_id: str, profile_id: Optional[str] = None) -> None:
        """Deletes a profile owned by `user_id` via CLI (`ytdlm profile delete --owner`)."""
        safe_user_id = _validate_id(user_id, "user_id")
        safe_profile_id = _validate_optional_id(profile_id, "profile_id")
        cmd = self._build_cmd("profile", "delete", "--owner", safe_user_id, "-q")
        if safe_profile_id is not None:
            cmd.extend(["--", safe_profile_id])
        subprocess.check_call(cmd, timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603

    def map_user_profile(self, user_id: str, profile_id: str) -> None:
        """Maps a user identifier to a stored profile via CLI (`ytdlm map set`)."""
        safe_user_id = _validate_id(user_id, "user_id")
        safe_profile_id = _validate_id(profile_id, "profile_id")
        cmd = self._build_cmd("map", "set", "-q", "--", safe_user_id, safe_profile_id)
        subprocess.check_call(cmd, timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603

    def unmap_user_profile(self, user_id: str) -> None:
        """Removes a user's profile mapping via CLI (`ytdlm map remove`)."""
        safe_user_id = _validate_id(user_id, "user_id")
        cmd = self._build_cmd("map", "remove", "-q", "--", safe_user_id)
        subprocess.check_call(cmd, timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603

    def lock_user_profile(self, user_id: str, profile_id: Optional[str] = None) -> None:
        """Locks a user to a single profile via CLI (`ytdlm map lock`)."""
        safe_user_id = _validate_id(user_id, "user_id")
        safe_profile_id = _validate_optional_id(profile_id, "profile_id")
        cmd = self._build_cmd("map", "lock", "-q", "--", safe_user_id)
        if safe_profile_id is not None:
            cmd.append(safe_profile_id)
        subprocess.check_call(cmd, timeout=DEFAULT_CLI_TIMEOUT)  # nosec B603

    def unlock_user_profile(self, user_id: str) -> None:
        """Removes a user's single-profile lock via CLI (`ytdlm map unlock`)."""
        safe_user_id = _validate_id(user_id, "user_id")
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

    def list_formats(self, url_or_query: str) -> Dict[str, Any]:
        """Lists available video and audio formats (including Premium tracks when authenticated)."""
        target = _validate_positional(url_or_query, "url_or_query")
        if self.server_url:
            return self._http_get_json(
                "/formats",
                {
                    "v": target,
                    "guest": "1" if self.force_guest else "0",
                },
            )

        cmd = self._build_cmd("formats", "-j", "-q")
        if self.force_guest:
            cmd.append("--guest")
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
