'use strict';

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const {
  pbDecodeBase64ToU8,
  buildFormatIdMsg,
  buildClientInfoMsg,
  buildAbrRequestBytes,
  isAllowedSabrRedirectUrl,
  demuxUmp,
} = require('./protobuf');
const {
  normalizePlaybackSpeed,
  buildAtempoFilter,
  buildStreamingWebmInit,
  buildSeekableWebmFile,
  WebmClusterAssembler,
} = require('./webm');
const { decipherSabrUrl } = require('./decipher');
const { resolveSabrContext, sanitizeFilename } = require('./innertube');
const { fetchValidated, readResponseBytes } = require('./http-safe');

const SABR_FETCH_TIMEOUT_MS = 20000;
const MAX_SABR_REDIRECTS = 10;
const MAX_SABR_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_SABR_LOOPS = 2000;

/**
 * Creates a real-time Node.js Readable stream of WebM/Opus audio from YouTube SABR UMP.
 * Starts emitting the patched WebM Init Segment + Clusters within ~300-500ms without
 * waiting for the whole file to download. Ideal for piping into FFmpeg, @discordjs/voice,
 * Lavaplayer, discord.py, or Songbird (Rust).
 *
 * @param {string} videoIdOrQuery - YouTube URL, 11-char videoId, or search query
 * @param {object} [options]
 * @param {number|string} [options.itag] - 251 (Guest Opus), 774 (Premium HQ Opus), or 'auto'
 * @param {boolean} [options.guest] - Force anonymous Guest session (no tokens/cookies)
 * @param {string} [options.accessToken] - Optional TV OAuth access token for ITAG 774
 * @param {number} [options.startTimeMs] - Optional start time offset in milliseconds (default 0)
 * @param {number|string} [options.speed=1.0] - Playback speed float from 0.10 to 4.00 (supports "0,10".."4.00")
 * @param {boolean} [options.preservePitch=true] - Keep original pitch (true) or use pure zero-chopping tape resampling (false)
 * @param {number} [options.highWaterMark] - Stream buffer highWaterMark (default 512 KB)
 * @param {Function} [options.onProgress] - Callback ({ bufferedMs, durationMs, percent, bytes })
 * @returns {Readable & { getInfo: () => Promise<object>, speed: number, preservePitch: boolean, atempoFilter: string }}
 */
function createSabrAudioStream(videoIdOrQuery, options = {}) {
  const speed = normalizePlaybackSpeed(options.speed);
  const preservePitch = options.preservePitch !== false;
  const atempoFilter = buildAtempoFilter(speed, { preservePitch });

  let session = null;
  let aborted = false;
  let pausedByBackpressure = false;
  let infoSettled = false;
  let infoResolve, infoReject;
  const infoPromise = new Promise((res, rej) => {
    infoResolve = res;
    infoReject = rej;
  });
  infoPromise.catch(() => {});

  const settleInfoResolve = val => {
    if (infoSettled) return;
    infoSettled = true;
    infoResolve(val);
  };
  const settleInfoReject = err => {
    if (infoSettled) return;
    infoSettled = true;
    infoReject(err);
  };

  const stream = new Readable({
    highWaterMark: options.highWaterMark || 512 * 1024,
    read() {
      if (pausedByBackpressure && session && !aborted) {
        pausedByBackpressure = false;
        pump();
      }
    },
    destroy(err, cb) {
      aborted = true;
      if (!infoSettled) {
        const abortErr = err || new Error('Stream destroyed before ready');
        if (!err) abortErr.name = 'AbortError';
        settleInfoReject(abortErr);
      }
      if (session && session.abortCtrl) {
        try {
          session.abortCtrl.abort();
        } catch (e) {}
      }
      cb(err);
    },
  });

  stream.speed = speed;
  stream.preservePitch = preservePitch;
  stream.atempoFilter = atempoFilter;
  stream.getInfo = () => infoPromise;

  let lastEmittedTc = -1;
  let emittedInit = false;
  let emittedBytes = 0;

  const startOffsetMs = Math.max(
    0,
    Number(options.startTimeMs !== undefined ? options.startTimeMs : (Number(options.startSec) || 0) * 1000) || 0
  );

  const assembler = new WebmClusterAssembler({
    retainClusters: false, // O(1) constant memory for live streaming (never holds emitted clusters in RAM)
    startOffsetMs,
    onInit(initU8) {
      if (emittedInit || aborted) return;
      emittedInit = true;
      const patchedInit = buildStreamingWebmInit(initU8, session?.durationMs || 0, speed);
      emittedBytes += patchedInit.length;
      const canContinue = stream.push(patchedInit);
      if (!canContinue) pausedByBackpressure = true;
    },
    onCluster(tc, clusterU8, cDur) {
      if (aborted) return;
      if (tc <= lastEmittedTc) return;
      lastEmittedTc = tc;
      const buf = Buffer.from(clusterU8);
      emittedBytes += buf.length;
      const canContinue = stream.push(buf);
      if (!canContinue) pausedByBackpressure = true;

      if (typeof options.onProgress === 'function' && session) {
        const bufferedMs = Math.min(session.durationMs || 0, tc + cDur);
        const pct = session.durationMs > 0 ? Math.min(100, Math.round((bufferedMs / session.durationMs) * 100)) : 0;
        options.onProgress({
          bufferedMs,
          durationMs: session.durationMs || 0,
          percent: pct,
          bytes: emittedBytes,
          itag: session.targetItag,
        });
      }
    },
  });

  async function refreshSabrSession() {
    if (!session || aborted) return false;
    try {
      const ctx = await resolveSabrContext(session.videoId, {
        ...options,
        itag: session.targetItag,
        forceRefresh: true,
      });
      const ustreamerBytes = pbDecodeBase64ToU8(ctx.ustreamerConfig);
      if (!ustreamerBytes || ustreamerBytes.length < 16) return false;
      if (!isAllowedSabrRedirectUrl(ctx.sabrUrl)) return false;
      const nextUrl = await decipherSabrUrl(ctx.sabrUrl);
      if (!isAllowedSabrRedirectUrl(nextUrl)) return false;
      session.ustreamerBytes = ustreamerBytes;
      session.fmtMsg = buildFormatIdMsg(ctx.itag, ctx.format.lastModified, ctx.format.xtags);
      session.clientInfoMsg = buildClientInfoMsg(ctx.clientVersion);
      session.decipheredUrl = nextUrl;
      session.playbackCookie = null;
      session.errorCount = 0;
      session.emptyCount = 0;
      session.redirectCount = 0;
      session.refreshCount = (session.refreshCount || 0) + 1;
      return true;
    } catch (e) {
      return false;
    }
  }

  async function initSession() {
    try {
      const ctx = await resolveSabrContext(videoIdOrQuery, options);
      if (aborted) return;

      const ustreamerBytes = pbDecodeBase64ToU8(ctx.ustreamerConfig);
      if (!ustreamerBytes || ustreamerBytes.length < 16) {
        throw new Error('Invalid ustreamerConfig bytes in SABR context');
      }
      if (!isAllowedSabrRedirectUrl(ctx.sabrUrl)) {
        throw new Error('Blocked SABR URL');
      }

      const fmtMsg = buildFormatIdMsg(ctx.itag, ctx.format.lastModified, ctx.format.xtags);
      const clientInfoMsg = buildClientInfoMsg(ctx.clientVersion);
      const decipheredUrl = await decipherSabrUrl(ctx.sabrUrl);
      if (aborted) return;
      if (!isAllowedSabrRedirectUrl(decipheredUrl)) {
        throw new Error('Blocked SABR URL');
      }

      session = {
        ctx,
        videoId: ctx.videoId,
        targetItag: ctx.itag,
        durationMs: ctx.durationMs,
        ustreamerBytes,
        fmtMsg,
        clientInfoMsg,
        decipheredUrl,
        playbackCookie: null,
        hasInit: false,
        inFlight: false,
        reachedEof: false,
        rn: 0,
        nextTargetMs: startOffsetMs,
        lastMissingMs: undefined,
        errorCount: 0,
        emptyCount: 0,
        redirectCount: 0,
        refreshCount: 0,
        abortCtrl: null,
      };

      ctx.speed = speed;
      ctx.preservePitch = preservePitch;
      ctx.atempoFilter = atempoFilter;
      ctx.effectiveDurationMs = Math.round((ctx.durationMs || 0) / speed);

      settleInfoResolve(ctx);
      stream.emit('info', ctx);
      pump();
    } catch (err) {
      settleInfoReject(err);
      if (!aborted) stream.destroy(err);
    }
  }

  async function pump() {
    if (!session || aborted || pausedByBackpressure || session.inFlight || session.reachedEof) {
      return;
    }

    const durMs = session.durationMs || 0;
    let targetMs = 0;

    if (!session.hasInit) {
      targetMs = 0;
    } else {
      const missingMs = assembler.getNextMissingTimeMs(durMs);
      if (missingMs === null && durMs > 0 && assembler.clustersCount > 0) {
        finishStream();
        return;
      }
      if (missingMs !== null) {
        if (session.lastMissingMs !== undefined && Math.abs(missingMs - session.lastMissingMs) < 50) {
          targetMs = Math.max(missingMs, session.nextTargetMs || 0);
        } else {
          session.lastMissingMs = missingMs;
          targetMs = Math.max(missingMs, startOffsetMs);
        }
      } else {
        targetMs = session.nextTargetMs || 0;
      }

      if (durMs > 0 && targetMs >= durMs - 200) {
        const checkMissing = assembler.getNextMissingTimeMs(durMs);
        if (checkMissing === null || checkMissing >= durMs - 500) {
          finishStream();
          return;
        }
        targetMs = checkMissing;
      }
    }

    session.inFlight = true;
    const abortCtrl = new AbortController();
    session.abortCtrl = abortCtrl;
    let timedOut = false;
    const reqTimer = setTimeout(() => {
      timedOut = true;
      abortCtrl.abort();
    }, SABR_FETCH_TIMEOUT_MS);

    try {
      const reqBytes = buildAbrRequestBytes(session, targetMs);
      const u = new URL(session.decipheredUrl);
      u.searchParams.set('alr', 'yes');
      u.searchParams.set('rn', String(++session.rn));

      const resp = await fetchValidated(
        u.toString(),
        {
          method: 'POST',
          body: reqBytes,
          signal: abortCtrl.signal,
        },
        isAllowedSabrRedirectUrl
      );

      if (aborted) return;
      if (!resp.ok) {
        session.errorCount++;
        if (session.errorCount >= 3 && (session.refreshCount || 0) < 5) {
          const refreshed = await refreshSabrSession();
          if (aborted) return;
          if (refreshed) {
            session.inFlight = false;
            setImmediate(pump);
            return;
          }
        }
        if (session.errorCount >= 6) {
          throw new Error(`SABR POST HTTP ${resp.status} for ${session.videoId}`);
        }
        session.inFlight = false;
        setTimeout(pump, 250);
        return;
      }

      const buf = await readResponseBytes(resp, MAX_SABR_RESPONSE_BYTES);
      if (aborted) return;

      const demuxed = demuxUmp(buf, session.targetItag);
      if (demuxed.nextPlaybackCookie) {
        session.playbackCookie = demuxed.nextPlaybackCookie;
      }
      if (demuxed.redirectUrl) {
        if (!isAllowedSabrRedirectUrl(demuxed.redirectUrl)) {
          throw new Error('Blocked SABR redirect URL');
        }
        session.redirectCount = (session.redirectCount || 0) + 1;
        if (session.redirectCount > MAX_SABR_REDIRECTS) {
          throw new Error('Too many SABR redirects');
        }
        session.decipheredUrl = demuxed.redirectUrl;
        session.inFlight = false;
        setImmediate(pump);
        return;
      }

      if (demuxed.segments.length === 0) {
        if (demuxed.sabrError) {
          session.errorCount++;
          if (session.errorCount >= 3 && (session.refreshCount || 0) < 5) {
            const refreshed = await refreshSabrSession();
            if (aborted) return;
            if (refreshed) {
              session.inFlight = false;
              setImmediate(pump);
              return;
            }
          }
          if (session.errorCount >= 6) {
            throw new Error(`SABR UMP SabrError (part 43) on ${session.videoId}`);
          }
          if (!aborted && !pausedByBackpressure && !session.reachedEof) {
            setTimeout(pump, 200);
          }
          return;
        }
        session.emptyCount = (session.emptyCount || 0) + 1;
        assembler.flush();
        if (
          session.hasInit &&
          assembler.clustersCount > 0 &&
          (session.emptyCount >= 2 || targetMs > 5000)
        ) {
          finishStream();
          return;
        }
        if (session.emptyCount >= 5) {
          throw new Error(`Empty SABR response for ${session.videoId}`);
        }
        if (!aborted && !pausedByBackpressure && !session.reachedEof) {
          setTimeout(pump, 150);
        }
        return;
      } else {
        session.errorCount = 0;
        session.emptyCount = 0;
        session.redirectCount = 0;
        for (const seg of demuxed.segments) {
          if (seg.isInit) {
            session.hasInit = true;
            assembler.feed(seg.data, seg);
          } else {
            assembler.feed(seg.data, seg);
            if ((seg.startMs || 0) + (seg.durMs || 0) > 0) {
              session.nextTargetMs = Math.max(session.nextTargetMs || 0, (seg.startMs || 0) + (seg.durMs || 0) + 20);
            } else {
              session.nextTargetMs = Math.max(session.nextTargetMs || 0, targetMs + 5000);
            }
          }
        }
      }
    } catch (err) {
      if (timedOut && !aborted) {
        session.errorCount++;
        if (session.errorCount >= 3 && (session.refreshCount || 0) < 5) {
          const refreshed = await refreshSabrSession();
          if (aborted) return;
          if (refreshed) {
            setImmediate(pump);
            return;
          }
        }
        if (session.errorCount >= 6) {
          stream.destroy(new Error(`SABR POST timeout for ${session.videoId}`));
          return;
        }
        setTimeout(pump, 250);
        return;
      }
      if (!aborted && err?.name !== 'AbortError') {
        stream.destroy(err);
        return;
      }
    } finally {
      clearTimeout(reqTimer);
      if (session) {
        session.abortCtrl = null;
        session.inFlight = false;
      }
    }

    if (!aborted && !pausedByBackpressure && session && !session.reachedEof) {
      setImmediate(pump);
    }
  }

  function finishStream() {
    if (!session || session.reachedEof || aborted) return;
    session.reachedEof = true;
    assembler.flush();
    if (options.loop && !aborted) {
      // Infinite 24/7 loop mode on the same stream: reset timecode tracking and continue
      lastEmittedTc = -1;
      assembler.clusterSizes.clear();
      assembler.clusterDurations.clear();
      assembler.totalClusterDurationMs = 0;
      assembler.maxTimecode = 0;
      assembler.maxEndTimeMs = 0;
      session.reachedEof = false;
      session.nextTargetMs = startOffsetMs;
      session.lastMissingMs = undefined;
      session.emptyCount = 0;
      session.redirectCount = 0;
      stream.emit('loop', session.ctx);
      setImmediate(pump);
      return;
    }
    stream.push(null);
  }

  initSession();
  return stream;
}

/**
 * Downloads the full YouTube SABR UMP audio stream, patches the WebM Duration,
 * builds a 56-byte SeekHead and convergent multi-pass Cues index table, and
 * writes a 100% seekable `.opus` file (or returns the Buffer).
 */
async function downloadSabrAudio(videoIdOrQuery, outputPath = null, options = {}) {
  const ctx = await resolveSabrContext(videoIdOrQuery, options);
  const ustreamerBytes = pbDecodeBase64ToU8(ctx.ustreamerConfig);
  if (!ustreamerBytes || ustreamerBytes.length < 16) {
    throw new Error('Invalid ustreamerConfig bytes in SABR context');
  }

  const fmtMsg = buildFormatIdMsg(ctx.itag, ctx.format.lastModified, ctx.format.xtags);
  const clientInfoMsg = buildClientInfoMsg(ctx.clientVersion);
  if (!isAllowedSabrRedirectUrl(ctx.sabrUrl)) {
    throw new Error('Blocked SABR URL');
  }
  let decipheredUrl = await decipherSabrUrl(ctx.sabrUrl);
  if (!isAllowedSabrRedirectUrl(decipheredUrl)) {
    throw new Error('Blocked SABR URL');
  }

  const assembler = new WebmClusterAssembler();
  const session = {
    videoId: ctx.videoId,
    targetItag: ctx.itag,
    durationMs: ctx.durationMs,
    ustreamerBytes,
    fmtMsg,
    clientInfoMsg,
    playbackCookie: null,
    hasInit: false,
    rn: 0,
    nextTargetMs: 0,
    lastMissingMs: undefined,
    errorCount: 0,
    emptyCount: 0,
    redirectCount: 0,
  };

  const durMs = session.durationMs || 0;
  let completed = false;

  for (let iter = 0; iter < MAX_SABR_LOOPS; iter++) {
    let targetMs = 0;
    if (!session.hasInit) {
      targetMs = 0;
    } else {
      const missingMs = assembler.getNextMissingTimeMs(durMs);
      if (missingMs === null && durMs > 0 && assembler.clusters.size > 0) {
        completed = true;
        break;
      }
      if (missingMs !== null) {
        if (session.lastMissingMs !== undefined && Math.abs(missingMs - session.lastMissingMs) < 50) {
          targetMs = Math.max(missingMs, session.nextTargetMs || 0);
        } else {
          session.lastMissingMs = missingMs;
          targetMs = missingMs;
        }
      } else {
        targetMs = session.nextTargetMs || 0;
      }
      if (durMs > 0 && targetMs >= durMs - 200) {
        const checkMissing = assembler.getNextMissingTimeMs(durMs);
        if (checkMissing === null || checkMissing >= durMs - 500) {
          completed = true;
          break;
        }
        targetMs = checkMissing;
      }
    }

    const reqBytes = buildAbrRequestBytes(session, targetMs);
    const u = new URL(decipheredUrl);
    u.searchParams.set('alr', 'yes');
    u.searchParams.set('rn', String(++session.rn));

    let buf;
    try {
      const resp = await fetchValidated(
        u.toString(),
        {
          method: 'POST',
          body: reqBytes,
          signal: AbortSignal.timeout(SABR_FETCH_TIMEOUT_MS),
        },
        isAllowedSabrRedirectUrl
      );

      if (!resp.ok) {
        session.errorCount++;
        if (session.errorCount >= 4) {
          throw new Error(`SABR POST HTTP ${resp.status} for ${ctx.videoId}`);
        }
        await new Promise(r => setTimeout(r, 200));
        continue;
      }

      buf = await readResponseBytes(resp, MAX_SABR_RESPONSE_BYTES);
    } catch (err) {
      if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        session.errorCount++;
        if (session.errorCount >= 4) {
          throw new Error(`SABR POST timeout for ${ctx.videoId}`);
        }
        await new Promise(r => setTimeout(r, 250));
        continue;
      }
      throw err;
    }

    const demuxed = demuxUmp(buf, session.targetItag);

    if (demuxed.nextPlaybackCookie) {
      session.playbackCookie = demuxed.nextPlaybackCookie;
    }
    if (demuxed.redirectUrl) {
      if (!isAllowedSabrRedirectUrl(demuxed.redirectUrl)) {
        throw new Error('Blocked SABR redirect URL');
      }
      session.redirectCount = (session.redirectCount || 0) + 1;
      if (session.redirectCount > MAX_SABR_REDIRECTS) {
        throw new Error('Too many SABR redirects');
      }
      decipheredUrl = demuxed.redirectUrl;
      continue;
    }

    if (demuxed.segments.length === 0) {
      if (demuxed.sabrError) {
        session.errorCount++;
        if (session.errorCount >= 4) {
          throw new Error(`SABR UMP SabrError on ${ctx.videoId}`);
        }
        await new Promise(r => setTimeout(r, 200));
        continue;
      }
      session.emptyCount = (session.emptyCount || 0) + 1;
      assembler.flush();
      if (
        session.hasInit &&
        assembler.clustersCount > 0 &&
        (session.emptyCount >= 2 || targetMs > 5000)
      ) {
        completed = true;
        break;
      }
      if (session.emptyCount >= 5) {
        throw new Error(`Empty SABR response for ${ctx.videoId}`);
      }
      await new Promise(r => setTimeout(r, 150));
      continue;
    }

    session.errorCount = 0;
    session.emptyCount = 0;
    session.redirectCount = 0;
    for (const seg of demuxed.segments) {
      if (seg.isInit) {
        session.hasInit = true;
        assembler.feed(seg.data, seg);
      } else {
        assembler.feed(seg.data, seg);
        if ((seg.startMs || 0) + (seg.durMs || 0) > 0) {
          session.nextTargetMs = Math.max(session.nextTargetMs || 0, (seg.startMs || 0) + (seg.durMs || 0) + 20);
        } else {
          session.nextTargetMs = Math.max(session.nextTargetMs || 0, targetMs + 5000);
        }
      }
    }

    if (typeof options.onProgress === 'function') {
      assembler.flush();
      const bMs = Math.min(durMs, assembler.totalClusterDurationMs || assembler.maxEndTimeMs);
      const pct = durMs > 0 ? Math.min(100, Math.round((bMs / durMs) * 100)) : 0;
      options.onProgress({
        bufferedMs: bMs,
        durationMs: durMs,
        percent: pct,
        bytes: assembler.totalBytes,
        itag: ctx.itag,
      });
    }
  }

  if (!completed) {
    throw new Error('SABR download exceeded max iterations');
  }

  assembler.flush();
  const speed = normalizePlaybackSpeed(options.speed);
  const preservePitch = options.preservePitch !== false;
  const atempoFilter = buildAtempoFilter(speed, { preservePitch });

  const built = buildSeekableWebmFile(
    assembler.initSegment,
    assembler.clusters,
    assembler.clusterDurations,
    durMs,
    speed
  );
  if (!built || !built.buffer) {
    throw new Error('Failed to assemble WebM audio from SABR UMP');
  }

  ctx.speed = speed;
  ctx.preservePitch = preservePitch;
  ctx.atempoFilter = atempoFilter;
  ctx.effectiveDurationMs = built.durationMs;

  let finalPath = outputPath;
  if (finalPath === '-') {
    process.stdout.write(built.buffer);
  } else if (finalPath) {
    const endsWithSep =
      finalPath.endsWith('/') || finalPath.endsWith('\\');
    const isDir =
      endsWithSep ||
      (fs.existsSync(finalPath) && fs.statSync(finalPath).isDirectory());
    if (isDir) {
      fs.mkdirSync(finalPath, { recursive: true });
      finalPath = path.join(
        finalPath,
        sanitizeFilename(ctx.title, ctx.author, ctx.itag)
      );
    }
    fs.mkdirSync(path.dirname(path.resolve(finalPath)), { recursive: true });
    fs.writeFileSync(finalPath, built.buffer);
  }

  return {
    info: ctx,
    buffer: built.buffer,
    outputPath: finalPath,
    durationMs: built.durationMs,
    sourceDurationMs: durMs,
    speed,
    atempoFilter,
    clustersCount: built.clustersCount,
    sizeBytes: built.buffer.length,
  };
}

/**
 * Creates a continuous 24/7 multi-track audio stream from a playlist array or an async track provider function.
 * Automatically transitions from one track to the next without closing the output stream.
 *
 * @param {string[] | ((index: number) => Promise<string|null> | string | null)} tracksOrProvider
 * @param {object} [options]
 * @param {boolean} [options.loop=true] - Loop playlist array infinitely (24/7 radio mode)
 * @param {number} [options.itag=251] - Target audio itag (251 Guest or 774 HQ)
 * @param {boolean} [options.guest=true] - Force Guest session for 251
 */
function createContinuousAudioStream(tracksOrProvider, options = {}) {
  let aborted = false;
  let paused = false;
  let currentSubStream = null;
  let retryTimer = null;
  let trackIndex = 0;
  let consecutiveErrors = 0;
  const loopPlaylist = options.loop !== false;

  const outStream = new Readable({
    highWaterMark: options.highWaterMark || 512 * 1024,
    read() {
      if (paused && currentSubStream && !aborted) {
        paused = false;
        currentSubStream.resume();
      }
    },
    destroy(err, cb) {
      aborted = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (currentSubStream) {
        try {
          currentSubStream.destroy();
        } catch (e) {}
      }
      cb(err);
    },
  });

  async function resolveNextTarget() {
    if (typeof tracksOrProvider === 'function') {
      return await tracksOrProvider(trackIndex++);
    }
    if (Array.isArray(tracksOrProvider) && tracksOrProvider.length > 0) {
      if (trackIndex >= tracksOrProvider.length) {
        if (!loopPlaylist) return null;
        trackIndex = 0;
      }
      return tracksOrProvider[trackIndex++];
    }
    return null;
  }

  async function startNextTrack() {
    if (aborted) return;
    let target = null;
    try {
      target = await resolveNextTarget();
    } catch (err) {
      consecutiveErrors++;
      outStream.emit('trackError', err);
      if (consecutiveErrors >= 5) {
        outStream.destroy(err);
        return;
      }
      retryTimer = setTimeout(startNextTrack, 1000);
      return;
    }

    if (!target) {
      outStream.push(null);
      return;
    }

    const sub = createSabrAudioStream(target, {
      ...options,
      loop: false,
    });
    currentSubStream = sub;

    sub.once('info', info => {
      consecutiveErrors = 0;
      if (!aborted) outStream.emit('trackStart', info);
    });

    sub.on('data', chunk => {
      consecutiveErrors = 0;
      if (aborted) return;
      if (!outStream.push(chunk)) {
        paused = true;
        sub.pause();
      }
    });

    sub.once('end', () => {
      if (aborted) return;
      currentSubStream = null;
      outStream.emit('trackEnd', target);
      setImmediate(startNextTrack);
    });

    sub.once('error', err => {
      if (aborted) return;
      currentSubStream = null;
      consecutiveErrors++;
      outStream.emit('trackError', err, target);
      if (consecutiveErrors >= 5) {
        outStream.destroy(err);
        return;
      }
      retryTimer = setTimeout(startNextTrack, 500);
    });
  }

  startNextTrack();
  return outStream;
}

module.exports = {
  createSabrAudioStream,
  createContinuousAudioStream,
  downloadSabrAudio,
};

