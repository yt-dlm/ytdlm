//! # `ytdlm-rs` — Real-Time YouTube SABR UMP Audio Streamer for Rust & Discord Bots
//!
//! Integrates `ytdlm` with Rust Discord voice libraries (`songbird`, `serenity`, `twilight`):
//! 1. **Subprocess Live Pipe (`spawn_stream` / `spawn_stream_with_speed`)**: Spawns `ytdlm stream <url> -o -`
//!    and yields an async `tokio::process::Child` whose `stdout` emits live WebM/Opus audio chunks immediately.
//! 2. **HTTP Stream Gateway (`get_stream_url` / `get_stream_url_with_speed`)**: Returns an HTTP URL
//!    (`http://127.0.0.1:8787/stream?v=...&speed=1.25`) that can be passed directly to
//!    `songbird::input::HttpRequest::new(client, stream_url)`.
//! 3. **Real-Time Speed Control (`0.10x` to `4.00x`)**: Supports fine-grained 2-decimal float speeds
//!    (`0.10`, `0.11`, ..., `4.00`).

use serde::{Deserialize, Serialize};
use std::io;
use std::process::Stdio;
use tokio::process::{Child, Command};

pub const MIN_PLAYBACK_SPEED: f64 = 0.10;
pub const MAX_PLAYBACK_SPEED: f64 = 4.00;
const DEFAULT_SERVER_URL: &str = "http://127.0.0.1:8787";

/// Validates that `url` uses `http://` or `https://` with a non-empty host and
/// contains no userinfo (`@`), query (`?`), fragment (`#`), whitespace, or control chars.
pub fn validate_server_url(url: &str) -> io::Result<String> {
    if url.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "server_url must not be empty",
        ));
    }
    if url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "server_url must not contain whitespace or control characters",
        ));
    }
    if url.contains('@') || url.contains('?') || url.contains('#') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "server_url must not contain userinfo, query, or fragment",
        ));
    }

    let (scheme, rest) = url.split_once("://").ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "server_url must use http:// or https:// scheme",
        )
    })?;
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "server_url must use http:// or https:// scheme",
        ));
    }

    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "server_url must include a non-empty host",
        ));
    }

    let (host, port_opt) = if let Some(after_bracket) = authority.strip_prefix('[') {
        let (ipv6_host, tail) = after_bracket.split_once(']').ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "server_url has unclosed IPv6 host bracket",
            )
        })?;
        let port = if tail.is_empty() {
            None
        } else if let Some(p) = tail.strip_prefix(':') {
            Some(p)
        } else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "server_url has invalid characters after IPv6 host",
            ));
        };
        (ipv6_host, port)
    } else if let Some((h, p)) = authority.split_once(':') {
        (h, Some(p))
    } else {
        (authority, None)
    };

    if host.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "server_url must include a non-empty host",
        ));
    }
    if let Some(port_str) = port_opt {
        if port_str.is_empty() || port_str.parse::<u16>().is_err() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "server_url has invalid port",
            ));
        }
    }

    Ok(url.trim_end_matches('/').to_string())
}

fn validate_cli_opt(val: &str, name: &str, allow_dash: bool) -> io::Result<()> {
    if val.trim().is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{} must not be empty", name),
        ));
    }
    if val.chars().any(|c| c.is_control()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{} must not contain control characters", name),
        ));
    }
    if val.starts_with('-') && !(allow_dash && val == "-") {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{} must not start with '-'", name),
        ));
    }
    Ok(())
}

fn validate_positional(val: &str, name: &str) -> io::Result<()> {
    if val.trim().is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{} must not be empty", name),
        ));
    }
    if val.chars().any(|c| c.is_control()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{} must not contain control characters", name),
        ));
    }
    Ok(())
}

/// Normalizes and clamps playback speed to a 2-decimal float in `[0.10, 4.00]`.
pub fn normalize_speed(speed: f64) -> f64 {
    if !speed.is_finite() || speed <= 0.0 {
        return 1.0;
    }
    let clamped = speed.clamp(MIN_PLAYBACK_SPEED, MAX_PLAYBACK_SPEED);
    (clamped * 100.0).round() / 100.0
}

/// Parses a string playback speed (supporting both `"0.10"` and `"0,10"`) and clamps to `[0.10, 4.00]`.
pub fn parse_speed(speed_str: &str) -> f64 {
    let cleaned = speed_str.trim().replace(',', ".");
    match cleaned.parse::<f64>() {
        Ok(val) => normalize_speed(val),
        Err(_) => 1.0,
    }
}

/// Builds an FFmpeg `atempo` filter chain for any playback speed in `[0.10, 4.00]`.
pub fn build_atempo_filter(speed: f64) -> String {
    let spd = normalize_speed(speed);
    if (spd - 1.0).abs() < 1e-4 {
        return "atempo=1.0".to_string();
    }
    let mut stages = Vec::new();
    let mut rem = spd;
    while rem < 0.5 - 1e-6 {
        stages.push("atempo=0.5".to_string());
        rem /= 0.5;
    }
    while rem > 2.0 + 1e-6 {
        stages.push("atempo=2.0".to_string());
        rem /= 2.0;
    }
    let final_stage = (rem * 10000.0).round() / 10000.0;
    if (final_stage - 1.0).abs() > 1e-4 || stages.is_empty() {
        stages.push(format!("atempo={}", final_stage));
    }
    stages.join(",")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackInfo {
    #[serde(alias = "id")]
    pub video_id: String,
    pub title: String,
    #[serde(alias = "uploader")]
    pub author: String,
    #[serde(default)]
    pub duration_ms: u64,
    #[serde(default)]
    pub effective_duration_ms: u64,
    pub itag: u32,
    #[serde(default)]
    pub is_guest: bool,
    pub mode: String,
    #[serde(default = "default_speed_val")]
    pub speed: f64,
    pub thumbnail: Option<String>,
}

fn default_speed_val() -> f64 {
    1.0
}

#[derive(Debug, Clone)]
pub struct YtdlmClient {
    pub binary_path: String,
    pub server_url: String,
    pub default_itag: u32,
    pub force_guest: bool,
    pub default_speed: f64,
}

impl Default for YtdlmClient {
    fn default() -> Self {
        Self {
            binary_path: "ytdlm".to_string(),
            server_url: DEFAULT_SERVER_URL.to_string(),
            default_itag: 251,
            force_guest: true,
            default_speed: 1.0,
        }
    }
}

impl YtdlmClient {
    pub fn new(binary_path: impl Into<String>, default_itag: u32, force_guest: bool) -> Self {
        Self {
            binary_path: binary_path.into(),
            server_url: DEFAULT_SERVER_URL.to_string(),
            default_itag,
            force_guest,
            default_speed: 1.0,
        }
    }

    /// Validates and configures the HTTP gateway `server_url`, returning an error on invalid input.
    pub fn try_with_server_url(mut self, server_url: impl Into<String>) -> io::Result<Self> {
        let raw = server_url.into();
        self.server_url = validate_server_url(&raw)?;
        Ok(self)
    }

    /// Configures the HTTP gateway `server_url`. Panics if `server_url` fails `validate_server_url`.
    /// Prefer `try_with_server_url` when handling untrusted URLs.
    pub fn with_server_url(mut self, server_url: impl Into<String>) -> Self {
        let raw = server_url.into();
        self.server_url = validate_server_url(&raw).expect("invalid server_url");
        self
    }

    pub fn with_default_speed(mut self, speed: f64) -> Self {
        self.default_speed = normalize_speed(speed);
        self
    }

    /// Returns a live HTTP streaming URL (`Content-Type: audio/webm; codecs="opus"`)
    /// suitable for `songbird::input::HttpRequest::new(http_client, url)`.
    pub fn get_stream_url(&self, url_or_query: &str, start_ms: u64) -> String {
        self.get_stream_url_with_speed(url_or_query, start_ms, self.default_speed)
    }

    /// Returns a live HTTP streaming URL with custom playback speed in `[0.10, 4.00]`.
    pub fn get_stream_url_with_speed(&self, url_or_query: &str, start_ms: u64, speed: f64) -> String {
        let base = match validate_server_url(&self.server_url) {
            Ok(valid) => valid,
            Err(_) => {
                // Defensively strip control/whitespace chars and query/fragment if `pub server_url` was mutated directly.
                let stripped: String = self
                    .server_url
                    .chars()
                    .filter(|c| !c.is_control() && !c.is_whitespace())
                    .take_while(|c| *c != '?' && *c != '#')
                    .collect();
                validate_server_url(&stripped).unwrap_or_else(|_| DEFAULT_SERVER_URL.to_string())
            }
        };
        let encoded_v = urlencoding::encode(url_or_query);
        let guest_flag = if self.force_guest { "1" } else { "0" };
        let spd = normalize_speed(speed);
        format!(
            "{}/stream?v={}&itag={}&guest={}&start={}&speed={:.2}",
            base, encoded_v, self.default_itag, guest_flag, start_ms, spd
        )
    }

    /// Fetches track metadata via `ytdlm info <url> -j -q`.
    pub async fn get_info(&self, url_or_query: &str) -> io::Result<TrackInfo> {
        validate_positional(url_or_query, "url_or_query")?;
        let mut cmd = self.base_command();
        cmd.args([
            "info",
            "-f",
            &self.default_itag.to_string(),
            "--speed",
            &format!("{:.2}", self.default_speed),
            "-j",
            "-q",
        ]);
        if self.force_guest {
            cmd.arg("--guest");
        }
        cmd.args(["--", url_or_query]);

        let output = cmd.output().await?;
        if !output.status.success() {
            let err_str = String::from_utf8_lossy(&output.stderr);
            return Err(io::Error::new(
                io::ErrorKind::Other,
                format!("ytdlm info failed: {}", err_str),
            ));
        }

        serde_json::from_slice::<TrackInfo>(&output.stdout)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
    }

    /// Spawns a live real-time WebM/Opus stream on `Child.stdout`.
    /// Starts emitting patched WebM Init + Clusters within ~300ms.
    pub fn spawn_stream(&self, url_or_query: &str, start_ms: u64) -> io::Result<Child> {
        self.spawn_stream_with_speed(url_or_query, start_ms, self.default_speed)
    }

    /// Spawns a live real-time WebM/Opus stream on `Child.stdout` with custom playback speed in `[0.10, 4.00]`.
    pub fn spawn_stream_with_speed(&self, url_or_query: &str, start_ms: u64, speed: f64) -> io::Result<Child> {
        validate_positional(url_or_query, "url_or_query")?;
        let mut cmd = self.base_command();
        let spd = normalize_speed(speed);
        cmd.args([
            "stream",
            "-f",
            &self.default_itag.to_string(),
            "--start",
            &start_ms.to_string(),
            "--speed",
            &format!("{:.2}", spd),
            "-o",
            "-",
            "-q",
        ]);
        if self.force_guest {
            cmd.arg("--guest");
        }
        cmd.args(["--", url_or_query]);

        cmd.stdout(Stdio::piped()).stderr(Stdio::null()).spawn()
    }

    /// Lists available video and audio formats via `ytdlm formats -j -q [--guest] -- <url>`.
    pub async fn list_formats_json(&self, url_or_query: &str) -> io::Result<serde_json::Value> {
        validate_positional(url_or_query, "url_or_query")?;
        let mut cmd = self.base_command();
        cmd.args(["formats", "-j", "-q"]);
        if self.force_guest {
            cmd.arg("--guest");
        }
        cmd.args(["--", url_or_query]);

        let output = cmd.output().await?;
        if !output.status.success() {
            let err_str = String::from_utf8_lossy(&output.stderr);
            return Err(io::Error::new(
                io::ErrorKind::Other,
                format!("ytdlm formats failed: {}", err_str),
            ));
        }

        serde_json::from_slice::<serde_json::Value>(&output.stdout)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
    }

    /// Downloads video (and audio by default) via `ytdlm video -Q <quality> -o <output_path> -q [--no-audio] [--guest] -- <url>`.
    pub async fn download_video(
        &self,
        url_or_query: &str,
        output_path: &str,
        quality: &str,
        include_audio: bool,
    ) -> io::Result<()> {
        validate_positional(url_or_query, "url_or_query")?;
        validate_cli_opt(quality, "quality", false)?;
        validate_cli_opt(output_path, "output_path", true)?;

        let mut cmd = self.base_command();
        cmd.args([
            "video",
            "-Q",
            quality,
            "-o",
            output_path,
            "-q",
        ]);
        if !include_audio {
            cmd.arg("--no-audio");
        }
        if self.force_guest {
            cmd.arg("--guest");
        }
        cmd.args(["--", url_or_query]);

        let output = cmd.output().await?;
        if !output.status.success() {
            let err_str = String::from_utf8_lossy(&output.stderr);
            return Err(io::Error::new(
                io::ErrorKind::Other,
                format!("ytdlm video failed: {}", err_str),
            ));
        }

        Ok(())
    }

    fn base_command(&self) -> Command {
        let mut c = if self.binary_path.ends_with(".js") {
            let mut cmd = Command::new("node");
            cmd.arg(&self.binary_path);
            cmd
        } else {
            Command::new(&self.binary_path)
        };
        c.kill_on_drop(true);
        c
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_server_urls() {
        assert_eq!(
            validate_server_url("http://127.0.0.1:8787/").unwrap(),
            "http://127.0.0.1:8787"
        );
        assert_eq!(
            validate_server_url("https://[::1]:8443/prefix/").unwrap(),
            "https://[::1]:8443/prefix"
        );
        for bad in [
            "",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "http://",
            "http://user:pass@127.0.0.1:8787",
            "http://127.0.0.1:8787?x=1",
            "http://127.0.0.1:8787#frag",
            "http://127.0.0.1:8787\r\nX-Test: 1",
            "http://127.0.0.1:8787/foo bar",
            "http://127.0.0.1:99999",
        ] {
            let err = validate_server_url(bad).unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::InvalidInput, "expected error for {bad:?}");
        }
    }

    #[test]
    fn stream_url_handles_mutated_server_url() {
        let mut client = YtdlmClient::default();
        client.server_url = "http://127.0.0.1:9000/\r\n".to_string();
        assert!(client.get_stream_url("dQw4w9WgXcQ", 0).starts_with("http://127.0.0.1:9000/stream?"));

        client.server_url = "javascript:alert(1)".to_string();
        assert!(client.get_stream_url("dQw4w9WgXcQ", 0).starts_with("http://127.0.0.1:8787/stream?"));
    }

    #[test]
    fn validates_cli_options() {
        assert!(validate_cli_opt("highest", "quality", false).is_ok());
        assert!(validate_cli_opt("-", "output_path", true).is_ok());
        assert!(validate_cli_opt("-", "quality", false).is_err());
        assert!(validate_cli_opt("--guest", "quality", false).is_err());
        assert!(validate_cli_opt("--guest", "output_path", true).is_err());
        assert!(validate_cli_opt("", "quality", false).is_err());
        assert!(validate_cli_opt("  ", "output_path", true).is_err());
        assert!(validate_cli_opt("out\n.mp4", "output_path", true).is_err());
    }
}
