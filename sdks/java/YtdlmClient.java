package dev.ytdlm;

import java.io.BufferedReader;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * YtdlmClient — Java 11+ SDK for Real-Time YouTube SABR UMP Audio Streaming.
 *
 * Compatible with:
 * - JDA (Java Discord API)
 * - Lavaplayer / Lavalink (via HTTP Stream URL `getStreamUrl(...)` or `HttpAudioSourceManager`)
 * - Direct `ProcessBuilder` stdout `InputStream` pipe (`openStreamPipe(...)`)
 * - Real-time Playback Speed Control from 0.10x to 4.00x (`speed` parameter)
 */
public class YtdlmClient {

    public static final double MIN_PLAYBACK_SPEED = 0.10;
    public static final double MAX_PLAYBACK_SPEED = 4.00;
    public static final long DEFAULT_INFO_TIMEOUT_SECONDS = 60L;
    public static final long DEFAULT_DOWNLOAD_TIMEOUT_SECONDS = 3600L;
    private static final int MAX_CLI_ERR_CHARS = 65536;

    private final String binaryPath;
    private final String serverUrl;
    private final int defaultItag;
    private final boolean forceGuest;
    private final HttpClient httpClient;
    private volatile String apiKey;

    public YtdlmClient() {
        this("ytdlm", "http://127.0.0.1:8787", 251, true);
    }

    public YtdlmClient(String binaryPath, String serverUrl, int defaultItag, boolean forceGuest) {
        this.binaryPath = binaryPath != null ? binaryPath : "ytdlm";
        this.serverUrl = validateServerUrl(serverUrl != null ? serverUrl : "http://127.0.0.1:8787");
        this.defaultItag = defaultItag;
        this.forceGuest = forceGuest;
        this.httpClient = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(10))
                .build();
    }

    /**
     * Validates that the gateway server URL uses http/https with a non-empty host
     * and contains no userinfo, query, fragment, whitespace, or control characters.
     */
    public static String validateServerUrl(String url) {
        if (url == null || url.isEmpty()) {
            throw new IllegalArgumentException("serverUrl must not be null or empty");
        }
        for (int i = 0; i < url.length(); i++) {
            char c = url.charAt(i);
            if (Character.isWhitespace(c) || Character.isISOControl(c)) {
                throw new IllegalArgumentException("serverUrl must not contain whitespace or control characters");
            }
        }
        if (url.indexOf('?') >= 0 || url.indexOf('#') >= 0) {
            throw new IllegalArgumentException("serverUrl must not contain query or fragment");
        }
        URI uri = URI.create(url);
        String scheme = uri.getScheme();
        if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
            throw new IllegalArgumentException("serverUrl must use http or https scheme");
        }
        String host = uri.getHost();
        if (host == null || host.isEmpty()) {
            throw new IllegalArgumentException("serverUrl must include a non-empty host");
        }
        String rawAuthority = uri.getRawAuthority();
        if (uri.getRawUserInfo() != null || (rawAuthority != null && rawAuthority.indexOf('@') >= 0)) {
            throw new IllegalArgumentException("serverUrl must not contain userinfo");
        }
        if (uri.getRawQuery() != null || uri.getRawFragment() != null) {
            throw new IllegalArgumentException("serverUrl must not contain query or fragment");
        }
        if (uri.getPort() > 65535) {
            throw new IllegalArgumentException("serverUrl port out of range");
        }
        return url.replaceAll("/+$", "");
    }

    /**
     * Configures an optional API key sent in the `X-API-Key` HTTP header for gateway requests.
     */
    public YtdlmClient withApiKey(String apiKey) {
        if (apiKey == null || apiKey.isEmpty()) {
            this.apiKey = null;
            return this;
        }
        for (int i = 0; i < apiKey.length(); i++) {
            char c = apiKey.charAt(i);
            if (c < 0x20 || c == 0x7F) {
                throw new IllegalArgumentException("apiKey must not contain control characters");
            }
        }
        this.apiKey = apiKey;
        return this;
    }

    /**
     * Normalizes and clamps playback speed to a 2-decimal float in [0.10, 4.00].
     */
    public static double normalizeSpeed(double speed) {
        if (!Double.isFinite(speed) || speed <= 0.0) {
            return 1.0;
        }
        double clamped = Math.min(MAX_PLAYBACK_SPEED, Math.max(MIN_PLAYBACK_SPEED, speed));
        return Math.round(clamped * 100.0) / 100.0;
    }

    /**
     * Parses a string speed (supporting both "0.10" and "0,10") and clamps to [0.10, 4.00].
     */
    public static double normalizeSpeed(String speedStr) {
        if (speedStr == null || speedStr.trim().isEmpty()) {
            return 1.0;
        }
        try {
            double val = Double.parseDouble(speedStr.trim().replace(',', '.'));
            return normalizeSpeed(val);
        } catch (NumberFormatException e) {
            return 1.0;
        }
    }

    /**
     * Builds an FFmpeg `atempo` filter chain for any speed in [0.10, 4.00].
     */
    public static String buildAtempoFilter(double speed) {
        double spd = normalizeSpeed(speed);
        if (Math.abs(spd - 1.0) < 1e-4) {
            return "atempo=1.0";
        }
        List<String> stages = new ArrayList<>();
        double rem = spd;
        while (rem < 0.5 - 1e-6) {
            stages.add("atempo=0.5");
            rem /= 0.5;
        }
        while (rem > 2.0 + 1e-6) {
            stages.add("atempo=2.0");
            rem /= 2.0;
        }
        double finalStage = Math.round(rem * 10000.0) / 10000.0;
        if (Math.abs(finalStage - 1.0) > 1e-4 || stages.isEmpty()) {
            stages.add(String.format(Locale.US, "atempo=%s", finalStage));
        }
        return String.join(",", stages);
    }

    /**
     * Returns a direct HTTP streaming URL for Lavaplayer / Lavalink `playerManager.loadItem(...)`.
     * Requires `ytdlm serve --port 8787` running locally or in a sidecar container.
     */
    public String getStreamUrl(String videoUrlOrQuery) {
        return getStreamUrl(videoUrlOrQuery, this.defaultItag, 0L, 1.0);
    }

    public String getStreamUrl(String videoUrlOrQuery, int itag, long startTimeMs) {
        return getStreamUrl(videoUrlOrQuery, itag, startTimeMs, 1.0);
    }

    public String getStreamUrl(String videoUrlOrQuery, int itag, long startTimeMs, double speed) {
        String encodedV = URLEncoder.encode(videoUrlOrQuery, StandardCharsets.UTF_8);
        String guestFlag = this.forceGuest ? "1" : "0";
        double spd = normalizeSpeed(speed);
        return String.format(Locale.US, "%s/stream?v=%s&itag=%d&guest=%s&start=%d&speed=%.2f",
                this.serverUrl, encodedV, itag, guestFlag, Math.max(0L, startTimeMs), spd);
    }

    /**
     * Fetches JSON metadata from the `ytdlm serve` HTTP gateway.
     */
    public String getInfoJsonViaHttp(String videoUrlOrQuery) throws IOException, InterruptedException {
        String encodedV = URLEncoder.encode(videoUrlOrQuery, StandardCharsets.UTF_8);
        String guestFlag = this.forceGuest ? "1" : "0";
        String url = String.format(Locale.US, "%s/info?v=%s&itag=%d&guest=%s",
                this.serverUrl, encodedV, this.defaultItag, guestFlag);

        HttpRequest req = buildGetRequest(url);
        HttpResponse<String> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        if (resp.statusCode() != 200) {
            throw new IOException("ytdlm HTTP /info error " + resp.statusCode() + ": " + resp.body());
        }
        return resp.body();
    }

    /**
     * Spawns `ytdlm stream <url> -o -` as a child process and returns the live Process.
     * Read live WebM/Opus audio chunks immediately via `process.getInputStream()`.
     */
    public Process openStreamProcess(String videoUrlOrQuery, int itag, long startTimeMs) throws IOException {
        return openStreamProcess(videoUrlOrQuery, itag, startTimeMs, 1.0);
    }

    public Process openStreamProcess(String videoUrlOrQuery, int itag, long startTimeMs, double speed) throws IOException {
        validatePositional(videoUrlOrQuery, "videoUrlOrQuery");
        double spd = normalizeSpeed(speed);
        List<String> cmd = buildCommand(
                "stream",
                "-f", String.valueOf(itag),
                "--start", String.valueOf(Math.max(0L, startTimeMs)),
                "--speed", String.format(Locale.US, "%.2f", spd),
                "-o", "-",
                "-q"
        );
        if (this.forceGuest) {
            cmd.add("--guest");
        }
        cmd.add("--");
        cmd.add(videoUrlOrQuery);
        ProcessBuilder pb = new ProcessBuilder(cmd);
        pb.redirectError(ProcessBuilder.Redirect.DISCARD);
        return pb.start();
    }

    public InputStream openStreamPipe(String videoUrlOrQuery) throws IOException {
        return processBoundInputStream(openStreamProcess(videoUrlOrQuery, this.defaultItag, 0L, 1.0));
    }

    public InputStream openStreamPipe(String videoUrlOrQuery, double speed) throws IOException {
        return processBoundInputStream(openStreamProcess(videoUrlOrQuery, this.defaultItag, 0L, speed));
    }

    /**
     * Fetches JSON metadata via CLI (`ytdlm info <url> -j -q`).
     */
    public String getInfoJsonViaCli(String videoUrlOrQuery) throws IOException, InterruptedException {
        validatePositional(videoUrlOrQuery, "videoUrlOrQuery");
        List<String> cmd = buildCommand("info", "-f", String.valueOf(this.defaultItag), "-j", "-q");
        if (this.forceGuest) {
            cmd.add("--guest");
        }
        cmd.add("--");
        cmd.add(videoUrlOrQuery);

        ProcessBuilder pb = new ProcessBuilder(cmd);
        pb.redirectError(ProcessBuilder.Redirect.DISCARD);
        Process proc = pb.start();

        StringBuffer stdoutBuf = new StringBuffer();
        AtomicReference<IOException> readErr = new AtomicReference<>();
        Thread readerThread = new Thread(() -> {
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(proc.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    stdoutBuf.append(line).append('\n');
                }
            } catch (IOException e) {
                readErr.set(e);
            }
        }, "ytdlm-cli-stdout");
        readerThread.setDaemon(true);
        readerThread.start();

        try {
            boolean finished = proc.waitFor(DEFAULT_INFO_TIMEOUT_SECONDS, TimeUnit.SECONDS);
            if (!finished) {
                proc.destroyForcibly();
                throw new IOException("ytdlm CLI timed out after " + DEFAULT_INFO_TIMEOUT_SECONDS + "s");
            }
            readerThread.join(5000);
            if (readErr.get() != null) {
                throw readErr.get();
            }
            int code = proc.exitValue();
            if (code != 0) {
                throw new IOException("ytdlm CLI exited with code " + code);
            }
            return stdoutBuf.toString();
        } finally {
            proc.destroyForcibly();
        }
    }

    /**
     * Fetches available video and audio formats JSON from the `ytdlm serve` HTTP gateway.
     */
    public String getFormatsJsonViaHttp(String videoUrlOrQuery) throws IOException, InterruptedException {
        String encodedV = URLEncoder.encode(videoUrlOrQuery, StandardCharsets.UTF_8);
        String guestFlag = this.forceGuest ? "1" : "0";
        String url = String.format(Locale.US, "%s/formats?v=%s&guest=%s",
                this.serverUrl, encodedV, guestFlag);

        HttpRequest req = buildGetRequest(url);
        HttpResponse<String> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        if (resp.statusCode() != 200) {
            throw new IOException("ytdlm HTTP /formats error " + resp.statusCode() + ": " + resp.body());
        }
        return resp.body();
    }

    /**
     * Fetches playlist metadata and items JSON from the `ytdlm serve` HTTP gateway.
     */
    public String getPlaylistJsonViaHttp(String playlistUrlOrId, int limit) throws IOException, InterruptedException {
        String encodedList = URLEncoder.encode(playlistUrlOrId, StandardCharsets.UTF_8);
        int safeLimit = Math.max(1, limit);
        String url = String.format(Locale.US, "%s/playlist?list=%s&limit=%d",
                this.serverUrl, encodedList, safeLimit);

        HttpRequest req = buildGetRequest(url);
        HttpResponse<String> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        if (resp.statusCode() != 200) {
            throw new IOException("ytdlm HTTP /playlist error " + resp.statusCode() + ": " + resp.body());
        }
        return resp.body();
    }

    /**
     * Downloads video (and audio by default) via CLI (`ytdlm video ... -- <url>`).
     */
    public String downloadVideoViaCli(
            String videoUrlOrQuery,
            String outputPath,
            String quality,
            boolean includeAudio) throws IOException, InterruptedException {
        return downloadVideoViaCli(
                videoUrlOrQuery,
                outputPath,
                quality,
                includeAudio,
                DEFAULT_DOWNLOAD_TIMEOUT_SECONDS
        );
    }

    /**
     * Downloads video (and audio by default) via CLI with an explicit timeout in seconds.
     */
    public String downloadVideoViaCli(
            String videoUrlOrQuery,
            String outputPath,
            String quality,
            boolean includeAudio,
            long timeoutSeconds) throws IOException, InterruptedException {
        validatePositional(videoUrlOrQuery, "videoUrlOrQuery");
        String safeOutput = validateCliOption(outputPath, "outputPath", true);
        String safeQuality = validateCliOption(quality, "quality", false);
        if (timeoutSeconds <= 0) {
            throw new IllegalArgumentException("timeoutSeconds must be greater than 0");
        }

        List<String> cmd = buildCommand(
                "video",
                "-Q", safeQuality,
                "-o", safeOutput,
                "-q"
        );
        if (!includeAudio) {
            cmd.add("--no-audio");
        }
        if (this.forceGuest) {
            cmd.add("--guest");
        }
        cmd.add("--");
        cmd.add(videoUrlOrQuery);

        ProcessBuilder pb = new ProcessBuilder(cmd);
        pb.redirectOutput(ProcessBuilder.Redirect.DISCARD);
        Process proc = pb.start();

        StringBuffer errBuf = new StringBuffer();
        Thread errThread = new Thread(() -> {
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(proc.getErrorStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    if (errBuf.length() < MAX_CLI_ERR_CHARS) {
                        errBuf.append(line).append('\n');
                    }
                }
            } catch (IOException ignored) {
                // Pipe closed on process termination.
            }
        }, "ytdlm-cli-stderr");
        errThread.setDaemon(true);
        errThread.start();

        try {
            boolean finished = proc.waitFor(timeoutSeconds, TimeUnit.SECONDS);
            if (!finished) {
                proc.destroyForcibly();
                throw new IOException("ytdlm video CLI timed out after " + timeoutSeconds + "s");
            }
            errThread.join(5000);
            int code = proc.exitValue();
            if (code != 0) {
                throw new IOException("ytdlm video CLI exited with code " + code + ": " + errBuf.toString().trim());
            }
            return safeOutput;
        } finally {
            proc.destroyForcibly();
        }
    }

    private HttpRequest buildGetRequest(String url) {
        HttpRequest.Builder builder = HttpRequest.newBuilder()
                .uri(URI.create(url))
                .timeout(Duration.ofSeconds(15))
                .GET();
        String key = this.apiKey;
        if (key != null && !key.isEmpty()) {
            builder.header("X-API-Key", key);
        }
        return builder.build();
    }

    private static InputStream processBoundInputStream(Process proc) {
        return new FilterInputStream(proc.getInputStream()) {
            @Override
            public void close() throws IOException {
                try {
                    super.close();
                } finally {
                    proc.destroyForcibly();
                }
            }
        };
    }

    private static String validateCliOption(String value, String name, boolean allowDash) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(name + " must not be null or blank");
        }
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c < 0x20 || c == 0x7F) {
                throw new IllegalArgumentException(name + " must not contain control characters");
            }
        }
        if (value.startsWith("-") && !(allowDash && "-".equals(value))) {
            throw new IllegalArgumentException(name + " must not start with '-'");
        }
        return value;
    }

    private static void validatePositional(String value, String name) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(name + " must not be null or blank");
        }
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c < 0x20 || c == 0x7F) {
                throw new IllegalArgumentException(name + " must not contain control characters");
            }
        }
    }

    private List<String> buildCommand(String... args) {
        List<String> cmd = new ArrayList<>();
        if (this.binaryPath.endsWith(".js")) {
            cmd.add("node");
        }
        cmd.add(this.binaryPath);
        for (String a : args) {
            cmd.add(a);
        }
        return cmd;
    }
}
