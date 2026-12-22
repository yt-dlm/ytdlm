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
const {
  resolveSabrContext,
  sanitizeFilename,
  PlayabilityError,
  extractVideoId,
} = require('./innertube');
const {
  fetchValidated,
  readResponseBytes,
  isTransientNetworkError,
  isTransientHttpStatus,
} = require('./http-safe');
const { pipeSmooth } = require('./smooth-stream');

const SABR_FETCH_TIMEOUT_MS = 20000;
const MAX_SABR_REDIRECTS = 10;
const MAX_SABR_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_SABR_LOOPS = 2000;
const MAX_MP4_SEEN_SEQS = 64;
const DEFAULT_MAX_CONSECUTIVE_SKIPS = 15;
const DEFAULT_STREAM_TRANSIENT_RETRIES = 12;
const DEFAULT_DOWNLOAD_TRANSIENT_RETRIES = 8;
const DEFAULT_MAX_RETRY_BACKOFF_MS = 8000;
const DEFAULT_MAX_REFRESH_COUNT = 8;

function clampInt(val, fallback, min, max) {
  if (val === undefined || val === null || val === '') {
    return fallback;
  }
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function computeRetryDelayMs(
  attempt,
  maxBackoffMs = DEFAULT_MAX_RETRY_BACKOFF_MS
) {
  const step = Math.max(0, Math.floor(Number(attempt) || 1) - 1);
  const cap = clampInt(
    maxBackoffMs,
    DEFAULT_MAX_RETRY_BACKOFF_MS,
    500,
    30000
  );
  const base = Math.min(cap, 500 * Math.pow(2, step));
  const jitter = (step * 37 + 19) % 151;
  return base + jitter;
}

function cancelBodyQuietly(resp) {
  if (resp && resp.body && typeof resp.body.cancel === 'function') {
    resp.body.cancel().catch(() => {});
  }
}

function normalizeSmoothOptions(smooth, speed) {
  if (!smooth) return null;
  if (smooth === true) {
    return speed !== undefined ? { speed } : {};
  }
  if (typeof smooth === 'object') {
    return speed !== undefined && smooth.speed === undefined
      ? { speed, ...smooth }
      : { ...smooth };
  }
  return {};
}

function buildResolveOptions(options, extra = null) {
  const src = options && typeof options === 'object' ? options : {};
  const out = { ...src };
  if (src.profileId !== undefined) out.profileId = src.profileId;
  if (src.userId !== undefined) out.userId = src.userId;
  if (src.profileStore !== undefined) {
    out.profileStore = src.profileStore;
  }
  if (src.webmOnly !== undefined) out.webmOnly = src.webmOnly;
  if (src.fallbackToGuestOnProfileError !== undefined) {
    out.fallbackToGuestOnProfileError =
      src.fallbackToGuestOnProfileError;
  }
  if (src.guestFallbackProfileId !== undefined) {
    out.guestFallbackProfileId = src.guestFallbackProfileId;
  }
  if (src.poTokenProvider !== undefined) {
    out.poTokenProvider = src.poTokenProvider;
  }
  if (extra) Object.assign(out, extra);
  return out;
}

function sortMp4Segments(segments) {
  return segments.slice().sort((a, b) => {
    if (Boolean(a.isInit) !== Boolean(b.isInit)) {
      return a.isInit ? -1 : 1;
    }
    return (a.seq || 0) - (b.seq || 0);
  });
}

/**
 * Creates a real-time Node.js Readable stream of WebM/Opus or
 * fMP4/AAC audio from YouTube SABR UMP. Starts emitting the
 * init segment and media packets within ~300-500ms without
 * waiting for the whole file to download. Ideal for piping into
 * FFmpeg, media players, audio engines, or streaming pipelines.
 *
 * @param {string} videoIdOrQuery - URL, videoId, or search query
 * @param {object} [options]
 * @param {number|string} [options.itag] - 251, 774, 141, 140, or auto
 * @param {boolean} [options.guest] - Force anonymous Guest session
 * @param {string} [options.accessToken] - Optional TV OAuth token
 * @param {string} [options.profileId] - Optional stored profile ID
 * @param {string} [options.userId] - Optional mapped user ID
 * @param {object} [options.profileStore] - Optional ProfileStore instance
 * @param {boolean} [options.webmOnly] - Restrict selection to WebM Opus
 * @param {boolean|object} [options.smooth] - Opt-in SmoothStreamPacer
 * @param {number} [options.startTimeMs] - Start offset in ms (default 0)
 * @param {number|string} [options.speed=1.0] - Playback speed 0.10..4.00
 * @param {boolean} [options.preservePitch=true] - Keep original pitch
 * @param {number} [options.highWaterMark] - Buffer HWM (default 512 KB)
 * @param {Function} [options.onProgress] - Progress callback
 * @returns {Readable & { getInfo: () => Promise<object>, speed: number, preservePitch: boolean, atempoFilter: string }}
 */
function createSabrAudioStream(videoIdOrQuery, options = {}) {
  const speed = normalizePlaybackSpeed(options.speed);
  const preservePitch = options.preservePitch !== false;
  const atempoFilter = buildAtempoFilter(speed, { preservePitch });
  const maxTransientRetries = clampInt(
    options.maxTransientRetries,
    DEFAULT_STREAM_TRANSIENT_RETRIES,
    1,
    30
  );
  const maxRetryBackoffMs = clampInt(
    options.maxRetryBackoffMs,
    DEFAULT_MAX_RETRY_BACKOFF_MS,
    500,
    30000
  );
  const maxRefreshCount = clampInt(
    options.maxRefreshCount,
    DEFAULT_MAX_REFRESH_COUNT,
    1,
    20
  );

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

  function clearRetryTimer() {
    if (session && session.retryTimer) {
      clearTimeout(session.retryTimer);
      session.retryTimer = null;
    }
  }

  function scheduleRetry(delayMs) {
    if (!session || aborted || session.reachedEof) return;
    clearRetryTimer();
    session.retryTimer = setTimeout(() => {
      if (session) session.retryTimer = null;
      if (
        !aborted &&
        !pausedByBackpressure &&
        session &&
        !session.reachedEof
      ) {
        pump();
      }
    }, delayMs);
  }

  const stream = new Readable({
    highWaterMark: options.highWaterMark || 512 * 1024,
    read() {
      if (pausedByBackpressure && session && !aborted) {
        pausedByBackpressure = false;
        if (!session.retryTimer) {
          pump();
        }
      }
    },
    destroy(err, cb) {
      aborted = true;
      clearRetryTimer();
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

  // fMP4 streaming state (used only when ctx.container === 'mp4')
  let lastEmittedSeq = 0;
  const seenMp4Seqs = new Set();
  let emittedMp4Segments = 0;
  let mp4MaxEndMs = 0;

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
      const ctx = await resolveSabrContext(
        session.videoId,
        buildResolveOptions(options, {
          itag: session.targetItag,
          forceRefresh: true,
        })
      );
      const ustreamerBytes = pbDecodeBase64ToU8(ctx.ustreamerConfig);
      if (!ustreamerBytes || ustreamerBytes.length < 16) return false;
      if (!isAllowedSabrRedirectUrl(ctx.sabrUrl)) return false;
      const nextUrl = await decipherSabrUrl(ctx.sabrUrl);
      if (!isAllowedSabrRedirectUrl(nextUrl)) return false;
      session.ctx = ctx;
      session.isMp4 = ctx.container === 'mp4';
      session.ustreamerBytes = ustreamerBytes;
      session.fmtMsg = buildFormatIdMsg(ctx.itag, ctx.format.lastModified, ctx.format.xtags);
      session.clientInfoMsg = buildClientInfoMsg(ctx.clientVersion);
      session.decipheredUrl = nextUrl;
      session.playbackCookie = null;
      session.emptyCount = 0;
      session.dupCount = 0;
      session.redirectCount = 0;
      session.refreshCount = (session.refreshCount || 0) + 1;
      return true;
    } catch (e) {
      return false;
    }
  }

  async function initSession() {
    try {
      const ctx = await resolveSabrContext(
        videoIdOrQuery,
        buildResolveOptions(options)
      );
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
        isMp4: ctx.container === 'mp4',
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
        dupCount: 0,
        redirectCount: 0,
        refreshCount: 0,
        abortCtrl: null,
        retryTimer: null,
      };

      ctx.speed = speed;
      ctx.preservePitch = preservePitch;
      ctx.atempoFilter = atempoFilter;
      ctx.effectiveDurationMs = Math.round((ctx.durationMs || 0) / speed);
      if (ctx.authFallback === undefined) ctx.authFallback = null;
      if (ctx.authFallbackReason === undefined) {
        ctx.authFallbackReason = null;
      }

      settleInfoResolve(ctx);
      stream.emit('info', ctx);
      pump();
    } catch (err) {
      settleInfoReject(err);
      if (!aborted) stream.destroy(err);
    }
  }

  async function pump() {
    if (
      !session ||
      aborted ||
      pausedByBackpressure ||
      session.inFlight ||
      session.reachedEof ||
      session.retryTimer
    ) {
      return;
    }

    const durMs = session.durationMs || 0;
    let targetMs = 0;

    if (!session.hasInit) {
      targetMs = 0;
    } else if (session.isMp4) {
      targetMs = Math.max(startOffsetMs, session.nextTargetMs || 0);
      if (
        durMs > 0 &&
        emittedMp4Segments > 0 &&
        (targetMs >= durMs - 200 || mp4MaxEndMs >= durMs - 200)
      ) {
        finishStream();
        return;
      }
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

      if (aborted) {
        cancelBodyQuietly(resp);
        return;
      }
      if (!resp.ok) {
        const status = resp.status;
        cancelBodyQuietly(resp);
        const retryable =
          isTransientHttpStatus(status) || status === 403;
        if (!retryable) {
          stream.destroy(
            new Error(`SABR POST HTTP ${status} for ${session.videoId}`)
          );
          return;
        }
        session.errorCount++;
        if (
          session.errorCount % 3 === 0 &&
          (session.refreshCount || 0) < maxRefreshCount
        ) {
          const refreshed = await refreshSabrSession();
          if (aborted) return;
          if (refreshed && session.errorCount <= maxTransientRetries) {
            stream.emit('retry', {
              attempt: session.errorCount,
              delayMs: 0,
              reason: `HTTP_${status}`,
            });
            session.inFlight = false;
            setImmediate(pump);
            return;
          }
        }
        if (session.errorCount > maxTransientRetries) {
          stream.destroy(
            new Error(`SABR POST HTTP ${status} for ${session.videoId}`)
          );
          return;
        }
        const delayMs = computeRetryDelayMs(
          session.errorCount,
          maxRetryBackoffMs
        );
        stream.emit('retry', {
          attempt: session.errorCount,
          delayMs,
          reason: `HTTP_${status}`,
        });
        session.inFlight = false;
        scheduleRetry(delayMs);
        return;
      }

      const buf = await readResponseBytes(resp, MAX_SABR_RESPONSE_BYTES);
      if (aborted) return;

      const demuxed = session.isMp4
        ? demuxUmp(buf, session.targetItag, true)
        : demuxUmp(buf, session.targetItag);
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
          if (
            session.errorCount % 3 === 0 &&
            (session.refreshCount || 0) < maxRefreshCount
          ) {
            const refreshed = await refreshSabrSession();
            if (aborted) return;
            if (refreshed && session.errorCount <= maxTransientRetries) {
              stream.emit('retry', {
                attempt: session.errorCount,
                delayMs: 0,
                reason: 'SABR_ERROR',
              });
              session.inFlight = false;
              setImmediate(pump);
              return;
            }
          }
          if (session.errorCount > maxTransientRetries) {
            stream.destroy(
              new Error(`SABR UMP SabrError on ${session.videoId}`)
            );
            return;
          }
          const delayMs = computeRetryDelayMs(
            session.errorCount,
            maxRetryBackoffMs
          );
          stream.emit('retry', {
            attempt: session.errorCount,
            delayMs,
            reason: 'SABR_ERROR',
          });
          scheduleRetry(delayMs);
          return;
        }
        session.emptyCount = (session.emptyCount || 0) + 1;
        if (session.isMp4) {
          if (
            session.hasInit &&
            emittedMp4Segments > 0 &&
            (session.emptyCount >= 2 || targetMs > 5000)
          ) {
            finishStream();
            return;
          }
        } else {
          assembler.flush();
          if (
            session.hasInit &&
            assembler.clustersCount > 0 &&
            (session.emptyCount >= 2 || targetMs > 5000)
          ) {
            finishStream();
            return;
          }
        }
        if (session.emptyCount >= 5) {
          stream.destroy(
            new Error(`Empty SABR response for ${session.videoId}`)
          );
          return;
        }
        scheduleRetry(150);
        return;
      } else if (session.isMp4) {
        session.errorCount = 0;
        session.emptyCount = 0;
        session.redirectCount = 0;
        let gotNewInit = false;
        let newSegs = 0;
        const ordered = sortMp4Segments(demuxed.segments);
        for (const seg of ordered) {
          if (aborted) break;
          if (seg.isInit) {
            session.hasInit = true;
            if (!emittedInit) {
              emittedInit = true;
              gotNewInit = true;
              const initBuf = Buffer.from(seg.data);
              emittedBytes += initBuf.length;
              if (!stream.push(initBuf)) {
                pausedByBackpressure = true;
              }
            }
          } else {
            const segEndMs = (seg.startMs || 0) + (seg.durMs || 0);
            if (
              startOffsetMs > 0 &&
              segEndMs > 0 &&
              segEndMs <= startOffsetMs
            ) {
              session.nextTargetMs = Math.max(
                session.nextTargetMs || 0,
                startOffsetMs,
                segEndMs + 20
              );
              continue;
            }
            const seq = Number(seg.seq) || 0;
            if (seq > 0) {
              if (seq <= lastEmittedSeq || seenMp4Seqs.has(seq)) {
                continue;
              }
              lastEmittedSeq = seq;
              seenMp4Seqs.add(seq);
              while (seenMp4Seqs.size > MAX_MP4_SEEN_SEQS) {
                const oldSeq = seenMp4Seqs.values().next().value;
                seenMp4Seqs.delete(oldSeq);
              }
            }
            const segBuf = Buffer.from(seg.data);
            emittedBytes += segBuf.length;
            emittedMp4Segments++;
            newSegs++;
            if (!stream.push(segBuf)) {
              pausedByBackpressure = true;
            }
            if (segEndMs > 0) {
              mp4MaxEndMs = Math.max(mp4MaxEndMs, segEndMs);
              session.nextTargetMs = Math.max(
                session.nextTargetMs || 0,
                segEndMs + 20
              );
            } else {
              session.nextTargetMs = Math.max(
                session.nextTargetMs || 0,
                targetMs + 5000
              );
            }
            if (typeof options.onProgress === 'function' && session) {
              const curMs = mp4MaxEndMs || session.nextTargetMs;
              const bMs = durMs > 0 ? Math.min(durMs, curMs) : curMs;
              const pct =
                durMs > 0
                  ? Math.min(100, Math.round((bMs / durMs) * 100))
                  : 0;
              options.onProgress({
                bufferedMs: bMs,
                durationMs: durMs,
                percent: pct,
                bytes: emittedBytes,
                itag: session.targetItag,
              });
            }
          }
        }
        if (newSegs > 0 || gotNewInit) {
          session.dupCount = 0;
        } else {
          session.dupCount = (session.dupCount || 0) + 1;
          session.nextTargetMs = Math.max(
            session.nextTargetMs || 0,
            targetMs + 2500
          );
          if (
            emittedMp4Segments > 0 &&
            ((durMs > 0 && mp4MaxEndMs >= durMs - 1500) ||
              session.dupCount >= 3)
          ) {
            finishStream();
            return;
          }
        }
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
      if (!aborted && (timedOut || isTransientNetworkError(err))) {
        session.errorCount++;
        const reason = timedOut
          ? 'timeout'
          : err?.code || err?.message || 'timeout';
        if (
          session.errorCount % 3 === 0 &&
          (session.refreshCount || 0) < maxRefreshCount
        ) {
          const refreshed = await refreshSabrSession();
          if (aborted) return;
          if (refreshed && session.errorCount <= maxTransientRetries) {
            stream.emit('retry', {
              attempt: session.errorCount,
              delayMs: 0,
              reason,
            });
            setImmediate(pump);
            return;
          }
        }
        if (session.errorCount > maxTransientRetries) {
          const finalErr = timedOut
            ? new Error(`SABR POST timeout for ${session.videoId}`)
            : err;
          stream.destroy(finalErr);
          return;
        }
        const delayMs = computeRetryDelayMs(
          session.errorCount,
          maxRetryBackoffMs
        );
        stream.emit('retry', {
          attempt: session.errorCount,
          delayMs,
          reason,
        });
        scheduleRetry(delayMs);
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

    if (
      !aborted &&
      !pausedByBackpressure &&
      session &&
      !session.reachedEof &&
      !session.retryTimer
    ) {
      setImmediate(pump);
    }
  }

  function finishStream() {
    if (!session || session.reachedEof || aborted) return;
    clearRetryTimer();
    session.reachedEof = true;
    if (!session.isMp4) {
      assembler.flush();
    }
    if (options.loop && !aborted) {
      // Infinite 24/7 loop mode on the same stream
      if (session.isMp4) {
        lastEmittedSeq = 0;
        seenMp4Seqs.clear();
        emittedMp4Segments = 0;
        mp4MaxEndMs = 0;
        session.dupCount = 0;
      } else {
        lastEmittedTc = -1;
        assembler.clusterSizes.clear();
        assembler.clusterDurations.clear();
        assembler.totalClusterDurationMs = 0;
        assembler.maxTimecode = 0;
        assembler.maxEndTimeMs = 0;
      }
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
  if (options.smooth) {
    return pipeSmooth(
      stream,
      normalizeSmoothOptions(options.smooth, speed)
    );
  }
  return stream;
}

/**
 * Downloads the full YouTube SABR UMP audio stream. For WebM/Opus,
 * patches the Duration, builds a SeekHead and Cues index, and writes
 * a seekable .opus file. For fMP4/AAC (141/140/139), assembles the
 * init + media segments in sequence order and writes a .m4a file.
 */
async function downloadSabrAudio(videoIdOrQuery, outputPath = null, options = {}) {
  const maxTransientRetries = clampInt(
    options.maxTransientRetries,
    DEFAULT_DOWNLOAD_TRANSIENT_RETRIES,
    1,
    30
  );
  const maxRetryBackoffMs = clampInt(
    options.maxRetryBackoffMs,
    DEFAULT_MAX_RETRY_BACKOFF_MS,
    500,
    30000
  );
  const maxRefreshCount = clampInt(
    options.maxRefreshCount,
    DEFAULT_MAX_REFRESH_COUNT,
    1,
    20
  );
  const ctx = await resolveSabrContext(
    videoIdOrQuery,
    buildResolveOptions(options)
  );
  if (ctx.authFallback === undefined) ctx.authFallback = null;
  if (ctx.authFallbackReason === undefined) {
    ctx.authFallbackReason = null;
  }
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

  const isMp4 = ctx.container === 'mp4';
  const assembler = isMp4 ? null : new WebmClusterAssembler();
  let mp4Init = null;
  const segBySeq = isMp4 ? new Map() : null;
  let mp4TotalBytes = 0;
  let mp4MaxSeq = 0;
  let mp4MaxContigSeq = 0;
  let mp4ContigEndMs = 0;
  let mp4DupCount = 0;
  let mp4ProbeOffsetMs = 0;

  const updateMp4Contiguous = () => {
    let s = 1;
    let endMs = 0;
    while (segBySeq.has(s)) {
      const it = segBySeq.get(s);
      endMs = Math.max(endMs, (it.startMs || 0) + (it.durMs || 0));
      s++;
    }
    mp4MaxContigSeq = s - 1;
    mp4ContigEndMs = endMs;
  };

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
    refreshCount: 0,
  };

  async function refreshDownloadSession() {
    try {
      const nextCtx = await resolveSabrContext(
        ctx.videoId,
        buildResolveOptions(options, {
          itag: ctx.itag,
          forceRefresh: true,
        })
      );
      const nextUst = pbDecodeBase64ToU8(nextCtx.ustreamerConfig);
      if (!nextUst || nextUst.length < 16) return false;
      if (!isAllowedSabrRedirectUrl(nextCtx.sabrUrl)) return false;
      const nextUrl = await decipherSabrUrl(nextCtx.sabrUrl);
      if (!isAllowedSabrRedirectUrl(nextUrl)) return false;
      session.ustreamerBytes = nextUst;
      session.fmtMsg = buildFormatIdMsg(
        nextCtx.itag,
        nextCtx.format.lastModified,
        nextCtx.format.xtags
      );
      session.clientInfoMsg = buildClientInfoMsg(
        nextCtx.clientVersion
      );
      decipheredUrl = nextUrl;
      session.playbackCookie = null;
      session.emptyCount = 0;
      session.redirectCount = 0;
      session.refreshCount++;
      return true;
    } catch (e) {
      return false;
    }
  }

  const durMs = session.durationMs || 0;
  let completed = false;

  for (let iter = 0; iter < MAX_SABR_LOOPS; iter++) {
    let targetMs = 0;
    if (!session.hasInit) {
      targetMs = 0;
    } else if (isMp4) {
      const hasGap = mp4MaxSeq > mp4MaxContigSeq;
      if (
        durMs > 0 &&
        mp4ContigEndMs >= durMs - 250 &&
        !hasGap &&
        segBySeq.size > 0
      ) {
        completed = true;
        break;
      }
      if (hasGap) {
        targetMs = mp4ContigEndMs + mp4ProbeOffsetMs + 20;
      } else {
        targetMs =
          Math.max(mp4ContigEndMs + 20, session.nextTargetMs || 0) +
          mp4ProbeOffsetMs;
      }
      if (
        durMs > 0 &&
        targetMs >= durMs - 200 &&
        !hasGap &&
        mp4ContigEndMs >= durMs - 500 &&
        segBySeq.size > 0
      ) {
        completed = true;
        break;
      }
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
        const status = resp.status;
        cancelBodyQuietly(resp);
        const retryable =
          isTransientHttpStatus(status) || status === 403;
        if (!retryable) {
          throw new Error(
            `SABR POST HTTP ${status} for ${ctx.videoId}`
          );
        }
        session.errorCount++;
        if (
          session.errorCount % 3 === 0 &&
          session.refreshCount < maxRefreshCount
        ) {
          const refreshed = await refreshDownloadSession();
          if (refreshed && session.errorCount <= maxTransientRetries) {
            continue;
          }
        }
        if (session.errorCount > maxTransientRetries) {
          throw new Error(
            `SABR POST HTTP ${status} for ${ctx.videoId}`
          );
        }
        const delayMs = computeRetryDelayMs(
          session.errorCount,
          maxRetryBackoffMs
        );
        await new Promise(r => setTimeout(r, delayMs));
        continue;
      }

      buf = await readResponseBytes(resp, MAX_SABR_RESPONSE_BYTES);
    } catch (err) {
      const isTimeout = Boolean(
        err && (err.name === 'TimeoutError' || err.name === 'AbortError')
      );
      if (isTimeout || isTransientNetworkError(err)) {
        session.errorCount++;
        if (
          session.errorCount % 3 === 0 &&
          session.refreshCount < maxRefreshCount
        ) {
          const refreshed = await refreshDownloadSession();
          if (refreshed && session.errorCount <= maxTransientRetries) {
            continue;
          }
        }
        if (session.errorCount > maxTransientRetries) {
          throw isTimeout
            ? new Error(`SABR POST timeout for ${ctx.videoId}`)
            : err;
        }
        const delayMs = computeRetryDelayMs(
          session.errorCount,
          maxRetryBackoffMs
        );
        await new Promise(r => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    }

    const demuxed = isMp4
      ? demuxUmp(buf, session.targetItag, true)
      : demuxUmp(buf, session.targetItag);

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
        if (
          session.errorCount % 3 === 0 &&
          session.refreshCount < maxRefreshCount
        ) {
          const refreshed = await refreshDownloadSession();
          if (refreshed && session.errorCount <= maxTransientRetries) {
            continue;
          }
        }
        if (session.errorCount > maxTransientRetries) {
          throw new Error(`SABR UMP SabrError on ${ctx.videoId}`);
        }
        const delayMs = computeRetryDelayMs(
          session.errorCount,
          maxRetryBackoffMs
        );
        await new Promise(r => setTimeout(r, delayMs));
        continue;
      }
      session.emptyCount = (session.emptyCount || 0) + 1;
      if (isMp4) {
        const hasGap = mp4MaxSeq > mp4MaxContigSeq;
        const nearEnd =
          durMs > 0 && mp4ContigEndMs >= durMs - 2000 && !hasGap;
        if (
          session.hasInit &&
          segBySeq.size > 0 &&
          ((session.emptyCount >= 2 && !hasGap) ||
            session.emptyCount >= 3 ||
            nearEnd)
        ) {
          completed = true;
          break;
        }
        if (session.emptyCount >= 5) {
          throw new Error(`Empty SABR response for ${ctx.videoId}`);
        }
        mp4ProbeOffsetMs += 2000;
        await new Promise(r => setTimeout(r, 150));
        continue;
      }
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

    if (isMp4) {
      let newSegs = 0;
      let gotInit = false;
      for (const seg of demuxed.segments) {
        if (seg.isInit) {
          if (!mp4Init) gotInit = true;
          mp4Init = seg.data;
          session.hasInit = true;
        } else {
          const seqKey = seg.seq > 0 ? seg.seq : segBySeq.size + 1;
          if (seqKey > mp4MaxSeq) mp4MaxSeq = seqKey;
          if (!segBySeq.has(seqKey)) {
            segBySeq.set(seqKey, seg);
            mp4TotalBytes += seg.data.length;
            newSegs++;
          }
          const segEnd = (seg.startMs || 0) + (seg.durMs || 0);
          if (segEnd > 0) {
            session.nextTargetMs = Math.max(
              session.nextTargetMs || 0,
              segEnd + 20
            );
          } else {
            session.nextTargetMs = Math.max(
              session.nextTargetMs || 0,
              targetMs + 5000
            );
          }
        }
      }
      updateMp4Contiguous();

      if (typeof options.onProgress === 'function') {
        const bMs =
          durMs > 0 ? Math.min(durMs, mp4ContigEndMs) : mp4ContigEndMs;
        const pct =
          durMs > 0 ? Math.min(100, Math.round((bMs / durMs) * 100)) : 0;
        options.onProgress({
          bufferedMs: bMs,
          durationMs: durMs,
          percent: pct,
          bytes: mp4TotalBytes + (mp4Init ? mp4Init.length : 0),
          itag: ctx.itag,
        });
      }

      if (newSegs > 0 || gotInit) {
        mp4DupCount = 0;
        mp4ProbeOffsetMs = 0;
      } else if (session.hasInit && segBySeq.size > 0) {
        mp4DupCount++;
        mp4ProbeOffsetMs += 2000;
        const hasGap = mp4MaxSeq > mp4MaxContigSeq;
        if (
          (durMs > 0 && mp4ContigEndMs >= durMs - 1500 && !hasGap) ||
          mp4DupCount >= 3
        ) {
          completed = true;
          break;
        }
      }
      continue;
    }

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

  const speed = normalizePlaybackSpeed(options.speed);
  const preservePitch = options.preservePitch !== false;
  const atempoFilter = buildAtempoFilter(speed, { preservePitch });

  let finalBuffer;
  let effectiveDurationMs;
  let clustersCount;

  if (isMp4) {
    if (!mp4Init || segBySeq.size === 0) {
      throw new Error('Failed to assemble MP4 audio from SABR UMP');
    }
    const orderedSeqs = Array.from(segBySeq.keys()).sort(
      (a, b) => a - b
    );
    const parts = [Buffer.from(mp4Init)];
    for (const k of orderedSeqs) {
      parts.push(Buffer.from(segBySeq.get(k).data));
    }
    finalBuffer = Buffer.concat(parts);
    effectiveDurationMs = Math.round((durMs || mp4ContigEndMs) / speed);
    clustersCount = orderedSeqs.length;
  } else {
    assembler.flush();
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
    finalBuffer = built.buffer;
    effectiveDurationMs = built.durationMs;
    clustersCount = built.clustersCount;
  }

  ctx.speed = speed;
  ctx.preservePitch = preservePitch;
  ctx.atempoFilter = atempoFilter;
  ctx.effectiveDurationMs = effectiveDurationMs;

  let finalPath = outputPath;
  if (finalPath === '-') {
    process.stdout.write(finalBuffer);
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
        isMp4
          ? sanitizeFilename(ctx.title, ctx.author, ctx.itag, 'm4a')
          : sanitizeFilename(ctx.title, ctx.author, ctx.itag)
      );
    }
    fs.mkdirSync(path.dirname(path.resolve(finalPath)), { recursive: true });
    fs.writeFileSync(finalPath, finalBuffer);
  }

  return {
    info: ctx,
    buffer: finalBuffer,
    outputPath: finalPath,
    durationMs: effectiveDurationMs,
    sourceDurationMs: durMs,
    speed,
    atempoFilter,
    clustersCount,
    sizeBytes: finalBuffer.length,
  };
}

/**
 * Creates a continuous 24/7 multi-track audio stream from a
 * playlist array or an async track provider function. Automatically
 * skips unplayable tracks (emitting trackSkipped) and transitions
 * smoothly between tracks without closing the output stream.
 *
 * @param {string[] | ((index: number) => Promise<string|null> | string | null)} tracksOrProvider
 * @param {object} [options]
 * @param {boolean} [options.loop=true] - Loop playlist array infinitely
 * @param {number} [options.itag=251] - Target audio itag
 * @param {boolean} [options.guest=true] - Force Guest session
 * @param {boolean|object} [options.smooth] - Opt-in SmoothStreamPacer
 * @param {number} [options.maxConsecutiveSkips=15] - Skip loop guard
 */
function createContinuousAudioStream(tracksOrProvider, options = {}) {
  let aborted = false;
  let paused = false;
  let currentSubStream = null;
  let retryTimer = null;
  let trackIndex = 0;
  let consecutiveErrors = 0;
  let consecutiveSkips = 0;
  const loopPlaylist = options.loop !== false;
  const maxConsecutiveSkips = Math.max(
    1,
    Math.floor(
      Number(options.maxConsecutiveSkips) || DEFAULT_MAX_CONSECUTIVE_SKIPS
    )
  );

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
      if (aborted) return;
      consecutiveErrors++;
      outStream.emit('trackError', err);
      if (consecutiveErrors >= 5) {
        outStream.destroy(err);
        return;
      }
      retryTimer = setTimeout(startNextTrack, 1000);
      return;
    }

    if (aborted) return;
    if (!target) {
      outStream.push(null);
      return;
    }

    const thisIndex = trackIndex - 1;
    paused = false;
    const sub = createSabrAudioStream(target, {
      ...options,
      loop: false,
      smooth: false,
    });
    currentSubStream = sub;
    let settled = false;

    sub.once('info', info => {
      consecutiveErrors = 0;
      consecutiveSkips = 0;
      if (!aborted) outStream.emit('trackStart', info);
    });

    sub.on('data', chunk => {
      consecutiveErrors = 0;
      consecutiveSkips = 0;
      if (aborted) return;
      if (!outStream.push(chunk)) {
        paused = true;
        sub.pause();
      }
    });

    sub.once('end', () => {
      if (settled || aborted) return;
      settled = true;
      currentSubStream = null;
      outStream.emit('trackEnd', target);
      setImmediate(startNextTrack);
    });

    sub.once('error', err => {
      if (settled || aborted) return;
      settled = true;
      currentSubStream = null;

      const isSkippable =
        err instanceof PlayabilityError || err?.skipRecommended === true;
      if (isSkippable) {
        consecutiveSkips++;
        outStream.emit('trackSkipped', {
          target,
          videoId:
            err.videoId || extractVideoId(String(target || '')),
          code: err.code || 'UNPLAYABLE',
          reason: err.reason || err.message,
          requiresLogin: Boolean(err.requiresLogin),
          playabilityStatus: err.playabilityStatus || null,
          index: thisIndex,
        });
        if (outStream.listenerCount('trackError') > 0) {
          outStream.emit('trackError', err, target);
        }
        if (consecutiveSkips >= maxConsecutiveSkips) {
          outStream.destroy(err);
          return;
        }
        setImmediate(startNextTrack);
        return;
      }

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
  if (options.smooth) {
    return pipeSmooth(
      outStream,
      normalizeSmoothOptions(options.smooth, options.speed)
    );
  }
  return outStream;
}

/**
 * Streams tracks continuously from an AudioQueue instance,
 * inheriting user/profile context from the queue unless overridden
 * and prefetching metadata for the next queued track on trackStart.
 *
 * @param {object} queue - AudioQueue instance
 * @param {object} [options] - Stream and optional smooth options
 */
function streamQueue(queue, options = {}) {
  if (!queue || typeof queue.next !== 'function') {
    throw new TypeError('queue must be an AudioQueue instance');
  }

  const opts = options && typeof options === 'object' ? options : {};
  const hasExplicitUser = opts.userId !== undefined;
  const hasExplicitProfile = opts.profileId !== undefined;
  const hasExplicitStore = opts.profileStore !== undefined;

  const mergedOpts = {
    ...opts,
    userId: hasExplicitUser ? opts.userId : queue.userId,
    profileId: hasExplicitProfile ? opts.profileId : queue.profileId,
    profileStore: hasExplicitStore
      ? opts.profileStore
      : queue.profileStore,
    loop: false,
  };

  const syncQueueAuth = () => {
    if (!hasExplicitUser) mergedOpts.userId = queue.userId;
    if (!hasExplicitProfile) mergedOpts.profileId = queue.profileId;
    if (!hasExplicitStore) mergedOpts.profileStore = queue.profileStore;
  };

  const stream = createContinuousAudioStream(async () => {
    syncQueueAuth();
    const item = await queue.next();
    return item ? item.videoId || item.url : null;
  }, mergedOpts);

  const { smooth: _omitSmooth, ...prefetchBase } = mergedOpts;
  stream.on('trackStart', info => {
    if (
      queue.currentTrack &&
      !queue.currentTrack.videoId &&
      info &&
      info.videoId
    ) {
      queue.currentTrack.videoId = info.videoId;
      queue.lastSeedVideoId = info.videoId;
      if (typeof queue._recordHistory === 'function') {
        queue._recordHistory(info.videoId);
      }
    }
    if (typeof queue.prefetchNextTrack === 'function') {
      syncQueueAuth();
      queue.prefetchNextTrack({
        ...prefetchBase,
        userId: mergedOpts.userId,
        profileId: mergedOpts.profileId,
        profileStore: mergedOpts.profileStore,
      });
    }
  });

  stream.queue = queue;
  return stream;
}

module.exports = {
  createSabrAudioStream,
  createContinuousAudioStream,
  streamQueue,
  downloadSabrAudio,
  computeRetryDelayMs,
};

