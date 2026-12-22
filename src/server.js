'use strict';

const http = require('http');
const crypto = require('crypto');
const {
  createSabrAudioStream,
  createContinuousAudioStream,
  streamQueue,
} = require('./sabr-stream');
const {
  PLAYABILITY_CODES,
  PlayabilityError,
  resolveSabrContext,
  resolveMediaFormats,
  getContextCacheStats,
  searchVideos,
  getPlaylist,
  getRelatedVideos,
} = require('./innertube');
const { getDecipherCacheStats } = require('./decipher');
const {
  normalizePlaybackSpeed,
  buildAtempoFilter,
} = require('./webm');
const {
  isAllowedYouTubeMediaUrl,
  isDrcAudioFormat,
  isOriginalAudioFormat,
  isAutoDubbedAudioFormat,
  isPremiumVideoFormat,
  isPremiumAudioFormat,
  getFormatQualityKey,
  getCodecShort,
  buildQualityOptions,
  buildAudioTrackOptions,
  getSubtitles,
} = require('./video-downloader');
const { version } = require('../package.json');

const MAX_URL_LEN = 4096;
const MAX_PARAM_LEN = 2048;
const MAX_TRACK_LIST = 50;
const MAX_JSON_BODY = 16384;
const MAX_PENDING_LOGINS = 32;
const PENDING_LOGIN_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_STREAMS = 64;
const JSON_CT = 'application/json; charset=utf-8';
const CSP_VAL = "default-src 'none'; frame-ancestors 'none'";
const DEFAULT_WEBM_CT = 'audio/webm; codecs="opus"';
const DEFAULT_LIVE_CT = 'audio/mp4; codecs="mp4a.40.2"';
const DEFAULT_ACTIVATE_URL = 'https://www.youtube.com/activate';
const SAFE_ID_RE = /^[a-zA-Z0-9._:@-]{1,128}$/;
const RESERVED_IDS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);

const VALID_PLAYABILITY_CODES = new Set(
  Object.values(PLAYABILITY_CODES)
);

const PROFILE_STATUS_MAP = Object.freeze({
  PROFILE_NOT_FOUND: 404,
  FORBIDDEN_PROFILE_ACCESS: 403,
  PROFILE_ALREADY_EXISTS: 409,
  PROFILE_LIMIT_LOCKED: 409,
  USER_MAPPING_LOCKED: 409,
  INVALID_PROFILE_ID: 400,
  INVALID_USER_ID: 400,
  INVALID_MASTER_KEY: 400,
  PROFILE_TOKEN_REVOKED: 401,
  AUTH_POLL_TIMEOUT: 408,
  DECRYPTION_FAILED: 500,
});

function safeHeaderVal(v) {
  return String(v ?? '').replace(/[^\x20-\x7e]/g, '').trim();
}

function formatUrlHost(host) {
  const h = String(host || '127.0.0.1');
  return h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
}

function isValidSafeId(val) {
  return (
    typeof val === 'string' &&
    val !== '.' &&
    SAFE_ID_RE.test(val) &&
    !val.includes('..') &&
    !RESERVED_IDS.has(val)
  );
}

function decodePathParam(raw) {
  try {
    return decodeURIComponent(raw);
  } catch (e) {
    return null;
  }
}

function parseBoolParam(val, defaultVal = false) {
  if (val === null || val === undefined) return defaultVal;
  return val === '1' || val === 'true';
}

function parseOptionalBoolParam(val) {
  if (val === null || val === undefined) return undefined;
  return val !== '0' && val !== 'false';
}

function parseClampedIntParam(raw, defVal, min, max) {
  if (raw === null || raw === undefined || raw === '') return defVal;
  const n = Number(raw);
  if (!Number.isFinite(n)) return defVal;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function parseClampedFloatParam(raw, min, max) {
  if (raw === null || raw === undefined || raw === '') {
    return undefined;
  }
  const n = Number(String(raw).trim().replace(',', '.'));
  if (!Number.isFinite(n)) return undefined;
  return Math.max(min, Math.min(max, n));
}

function buildSmoothOption(sp) {
  if (!parseBoolParam(sp.get('smooth'))) return false;
  const headroom = parseClampedFloatParam(
    sp.get('smoothHeadroom'),
    1.0,
    4.0
  );
  const maxSpeed = parseClampedFloatParam(
    sp.get('smoothMaxSpeed'),
    0.1,
    4.0
  );
  if (headroom === undefined && maxSpeed === undefined) {
    return true;
  }
  const opts = {};
  if (headroom !== undefined) opts.headroom = headroom;
  if (maxSpeed !== undefined) opts.maxSpeed = maxSpeed;
  return opts;
}

function buildAuthFallbackHeaders(ctx) {
  if (!ctx || !ctx.authFallback) return {};
  return {
    'X-Auth-Fallback': safeHeaderVal(ctx.authFallback),
    'X-Auth-Fallback-Reason': safeHeaderVal(
      ctx.authFallbackReason || ''
    ),
  };
}

function isDirectMediaUrl(url) {
  return (
    typeof url === 'string' &&
    url.startsWith('https://') &&
    !url.includes('sabr=1') &&
    isAllowedYouTubeMediaUrl(url)
  );
}

function formatMediaFormatsPayload(media) {
  return {
    videoId: media.videoId,
    url: media.url,
    title: media.title,
    author: media.author,
    durationSec: media.durationSec,
    isGuest: media.isGuest,
    ...(media.authFallback
      ? {
          authFallback: media.authFallback,
          authFallbackReason: media.authFallbackReason || null,
        }
      : {}),
    hasPremiumVideo: media.hasPremiumVideo,
    hasPremiumAudio: media.hasPremiumAudio,
    qualityOptions: buildQualityOptions(media.videoFormats),
    audioTracks: buildAudioTrackOptions(media.audioFormats),
    chapters: media.chapters || [],
    captions: (media.captions || []).map(c => ({
      languageCode: c.languageCode,
      name: c.name,
      isAutoGenerated: c.isAutoGenerated,
    })),
    videoFormats: media.videoFormats.map(f => ({
      itag: f.itag,
      ext: String(f.mimeType || '').includes('webm')
        ? 'webm'
        : 'mp4',
      qualityLabel: getFormatQualityKey(f),
      width: Number(f.width) || 0,
      height: Number(f.height) || 0,
      fps: Number(f.fps) || 0,
      codec: getCodecShort(f.mimeType),
      bitrate: Number(f.bitrate) || 0,
      contentLength: Number(f.contentLength) || null,
      isPremium: isPremiumVideoFormat(f),
      transport: isDirectMediaUrl(f.url) ? 'direct' : 'sabr',
    })),
    audioFormats: media.audioFormats.map(f => ({
      itag: f.itag,
      ext: String(f.mimeType || '').includes('webm')
        ? 'webm'
        : 'm4a',
      codec: getCodecShort(f.mimeType),
      bitrate: Number(f.bitrate) || 0,
      sampleRate: Number(f.audioSampleRate) || 48000,
      channels: Number(f.audioChannels) || 2,
      contentLength: Number(f.contentLength) || null,
      isPremium: isPremiumAudioFormat(f),
      isDrc: isDrcAudioFormat(f),
      isOriginal: isOriginalAudioFormat(f),
      isAutoDubbed: isAutoDubbedAudioFormat(f),
      trackId: f.audioTrack?.id || null,
      trackName: f.audioTrack?.displayName || null,
      transport: isDirectMediaUrl(f.url) ? 'direct' : 'sabr',
    })),
  };
}

function timingSafeMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function sendJson(req, res, statusCode, payload, extraHeaders = null) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const headers = extraHeaders
    ? { 'Content-Type': JSON_CT, ...extraHeaders }
    : { 'Content-Type': JSON_CT };
  res.writeHead(statusCode, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(JSON.stringify(payload));
}

function isPlayabilityErr(err) {
  return Boolean(
    err &&
      (err instanceof PlayabilityError ||
        err.skipRecommended === true)
  );
}

function sendPlayabilityError(req, res, err) {
  const rawCode = typeof err?.code === 'string' ? err.code : '';
  const code = VALID_PLAYABILITY_CODES.has(rawCode)
    ? rawCode
    : PLAYABILITY_CODES.UNPLAYABLE;
  const requiresLogin = Boolean(err?.requiresLogin);
  const status = requiresLogin ? 403 : 422;
  sendJson(req, res, status, {
    error: code,
    code,
    requiresLogin,
    skipRecommended: true,
  });
}

function isProfileStoreErr(err) {
  return Boolean(
    err &&
      err.name === 'ProfileStoreError' &&
      typeof err.code === 'string' &&
      Object.prototype.hasOwnProperty.call(
        PROFILE_STATUS_MAP,
        err.code
      )
  );
}

function sendMappedError(req, res, err) {
  if (err && err.isBodyError && Number.isInteger(err.statusCode)) {
    if (err.statusCode === 413 && !res.headersSent) {
      res.setHeader('Connection', 'close');
    }
    sendJson(req, res, err.statusCode, { error: err.message });
    return;
  }
  if (isPlayabilityErr(err)) {
    sendPlayabilityError(req, res, err);
    return;
  }
  if (isProfileStoreErr(err)) {
    const code = err.code;
    const status = PROFILE_STATUS_MAP[code] || 500;
    sendJson(req, res, status, { error: code, code });
    return;
  }
  sendJson(req, res, 500, { error: 'Internal Server Error' });
}

function makeBodyError(statusCode, message) {
  const err = new Error(message);
  err.isBodyError = true;
  err.statusCode = statusCode;
  return err;
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY) {
  return new Promise((resolve, reject) => {
    const clHeader = req.headers['content-length'];
    if (clHeader !== undefined) {
      const clNum = Number(clHeader);
      if (Number.isFinite(clNum) && clNum > maxBytes) {
        req.resume();
        reject(makeBodyError(413, 'Payload Too Large'));
        return;
      }
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onErr);
      req.removeListener('aborted', onAbort);
    };

    const fail = err => {
      if (settled) return;
      settled = true;
      cleanup();
      req.on('error', () => {});
      req.resume();
      reject(err);
    };

    const onData = chunk => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        fail(makeBodyError(413, 'Payload Too Large'));
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (
          !parsed ||
          typeof parsed !== 'object' ||
          Array.isArray(parsed)
        ) {
          reject(makeBodyError(400, 'JSON body must be an object'));
          return;
        }
        resolve(parsed);
      } catch (e) {
        reject(makeBodyError(400, 'Invalid JSON body'));
      }
    };

    const onErr = () => {
      fail(makeBodyError(400, 'Failed to read request body'));
    };

    const onAbort = () => {
      fail(makeBodyError(400, 'Request aborted'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onErr);
    req.on('aborted', onAbort);
  });
}

function extractAuthQueryParams(searchParams) {
  const profileId =
    searchParams.get('profile') ||
    searchParams.get('profileId') ||
    undefined;
  const userId =
    searchParams.get('user') ||
    searchParams.get('userId') ||
    undefined;

  if (profileId !== undefined && !isValidSafeId(profileId)) {
    return { errorCode: 'INVALID_PROFILE_ID' };
  }
  if (userId !== undefined && !isValidSafeId(userId)) {
    return { errorCode: 'INVALID_USER_ID' };
  }
  return { profileId, userId, errorCode: null };
}

function pipeMediaStream(req, res, cfg) {
  const { createStream, buildHeaders, releaseStream } = cfg;
  let mediaStream;
  try {
    mediaStream = createStream();
  } catch (err) {
    releaseStream();
    sendMappedError(req, res, err);
    return;
  }

  if (typeof mediaStream.getInfo === 'function') {
    mediaStream.getInfo().catch(() => {});
  }

  let headersSent = false;
  let clientClosed = false;

  const onInfo = ctx => {
    if (
      clientClosed ||
      headersSent ||
      res.headersSent ||
      res.writableEnded ||
      res.destroyed
    ) {
      return;
    }
    headersSent = true;
    try {
      res.writeHead(200, buildHeaders(ctx));
      if (req.method === 'HEAD') {
        mediaStream.destroy();
        res.end();
        releaseStream();
      }
    } catch (err) {
      mediaStream.destroy();
      releaseStream();
      if (
        !res.headersSent &&
        !res.writableEnded &&
        !res.destroyed
      ) {
        sendMappedError(req, res, err);
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    }
  };

  const onEarlyEnd = () => {
    releaseStream();
    if (
      !clientClosed &&
      !headersSent &&
      !res.headersSent &&
      !res.writableEnded &&
      !res.destroyed
    ) {
      headersSent = true;
      sendJson(req, res, 502, { error: 'Stream unavailable' });
    }
  };

  const onStreamClose = () => {
    releaseStream();
    if (clientClosed || res.writableEnded || res.destroyed) return;
    if (!headersSent && !res.headersSent) {
      headersSent = true;
      sendJson(req, res, 502, { error: 'Stream unavailable' });
    } else if (!mediaStream.readableEnded) {
      res.destroy();
    }
  };

  mediaStream.once('info', onInfo);
  mediaStream.once('trackStart', onInfo);
  mediaStream.once('end', onEarlyEnd);
  mediaStream.once('close', onStreamClose);

  mediaStream.on('error', err => {
    releaseStream();
    if (
      !clientClosed &&
      !headersSent &&
      !res.headersSent &&
      !res.writableEnded &&
      !res.destroyed
    ) {
      headersSent = true;
      sendMappedError(req, res, err);
    } else if (!res.writableEnded && !res.destroyed) {
      res.destroy();
    }
  });

  res.once('finish', releaseStream);
  res.once('close', () => {
    clientClosed = true;
    mediaStream.destroy();
    releaseStream();
  });

  if (req.method === 'HEAD') {
    mediaStream.resume();
  } else {
    mediaStream.pipe(res);
  }
}

function pipeOpusFrameStream(req, res, cfg) {
  const { createOpusStream, createWire, buildHeaders, releaseStream } =
    cfg;
  let opusStream = null;
  let wire = null;
  try {
    opusStream = createOpusStream();
    wire = createWire();
  } catch (err) {
    if (opusStream && !opusStream.destroyed) opusStream.destroy();
    if (wire && !wire.destroyed) wire.destroy();
    releaseStream();
    sendMappedError(req, res, err);
    return;
  }

  if (typeof opusStream.getInfo === 'function') {
    opusStream.getInfo().catch(() => {});
  }

  let headersSent = false;
  let clientClosed = false;

  const destroyBoth = () => {
    if (opusStream && !opusStream.destroyed) opusStream.destroy();
    if (wire && !wire.destroyed) wire.destroy();
  };

  const handleErr = err => {
    destroyBoth();
    releaseStream();
    if (
      !clientClosed &&
      !headersSent &&
      !res.headersSent &&
      !res.writableEnded &&
      !res.destroyed
    ) {
      headersSent = true;
      sendMappedError(req, res, err);
    } else if (!res.writableEnded && !res.destroyed) {
      res.destroy();
    }
  };

  const onInfo = ctx => {
    if (
      clientClosed ||
      headersSent ||
      res.headersSent ||
      res.writableEnded ||
      res.destroyed
    ) {
      return;
    }
    headersSent = true;
    try {
      res.writeHead(200, buildHeaders(ctx));
      if (req.method === 'HEAD') {
        destroyBoth();
        res.end();
        releaseStream();
        return;
      }
      opusStream.pipe(wire).pipe(res);
    } catch (err) {
      handleErr(err);
    }
  };

  const onEarlyCloseOrEnd = () => {
    if (
      !clientClosed &&
      !headersSent &&
      !res.headersSent &&
      !res.writableEnded &&
      !res.destroyed
    ) {
      headersSent = true;
      destroyBoth();
      releaseStream();
      sendJson(req, res, 502, { error: 'Stream unavailable' });
    }
  };

  const onClientClose = () => {
    clientClosed = true;
    destroyBoth();
    releaseStream();
  };

  opusStream.once('info', onInfo);
  opusStream.once('end', onEarlyCloseOrEnd);
  opusStream.once('close', () => {
    onEarlyCloseOrEnd();
    if (
      headersSent &&
      !clientClosed &&
      !opusStream.readableEnded
    ) {
      destroyBoth();
      if (!res.writableEnded && !res.destroyed) res.destroy();
      releaseStream();
    }
  });
  opusStream.on('error', handleErr);
  wire.on('error', handleErr);
  wire.once('close', () => {
    if (
      headersSent &&
      !clientClosed &&
      !wire.readableEnded &&
      !res.writableEnded &&
      !res.destroyed
    ) {
      res.destroy();
    }
    releaseStream();
  });

  req.once('aborted', onClientClose);
  res.once('error', onClientClose);
  res.once('finish', releaseStream);
  res.once('close', onClientClose);
}

/**
 * Starts a local HTTP streaming & metadata gateway server for
 * multi-language media applications (Node, Python, Java, Rust, Go).
 */
async function startServer(options = {}) {
  const port =
    options.port !== undefined
      ? Number(options.port)
      : Number(process.env.YTDLM_PORT || 8787);
  const host = options.host || process.env.YTDLM_HOST || '127.0.0.1';
  const urlHost = formatUrlHost(host);

  const rawApiKey =
    options.apiKey !== undefined
      ? options.apiKey
      : process.env.YTDLM_API_KEY;
  const apiKey =
    rawApiKey !== undefined &&
    rawApiKey !== null &&
    String(rawApiKey).trim() !== ''
      ? String(rawApiKey).trim()
      : null;

  const allowMutations =
    options.allowMutations !== undefined
      ? Boolean(options.allowMutations)
      : process.env.YTDLM_ALLOW_MUTATIONS === '1';

  if (allowMutations && !apiKey) {
    throw new Error('allowMutations requires apiKey');
  }

  const rawCors =
    options.corsOrigin !== undefined
      ? options.corsOrigin
      : process.env.YTDLM_CORS_ORIGIN;
  let corsOrigin = null;
  if (rawCors !== undefined && rawCors !== null && rawCors !== '') {
    const corsStr = String(rawCors);
    if (/[\r\n\x00-\x1f\x7f]|[^\x20-\x7e]/.test(corsStr)) {
      throw new Error('Invalid corsOrigin');
    }
    corsOrigin = corsStr.trim() || null;
  }

  const rawMax =
    options.maxConcurrentStreams !== undefined
      ? Number(options.maxConcurrentStreams)
      : DEFAULT_MAX_STREAMS;
  const maxConcurrentStreams =
    Number.isFinite(rawMax) && rawMax > 0
      ? Math.floor(rawMax)
      : DEFAULT_MAX_STREAMS;

  const defaultGuestFallback = Boolean(
    options.fallbackToGuestOnProfileError
  );
  const guestFallbackProfileId = options.guestFallbackProfileId;
  const poTokenProvider =
    typeof options.poTokenProvider === 'function'
      ? options.poTokenProvider
      : undefined;

  const startedAt = Date.now();
  let storeAccessed = Boolean(options.profileStore);
  let activeStreams = 0;
  let boundPort = port;
  let internalStore = null;
  let internalQueues = null;
  const pendingLogins = new Map();

  const getStore = () => {
    storeAccessed = true;
    if (options.profileStore) return options.profileStore;
    if (!internalStore) {
      const { getDefaultProfileStore } = require('./profile-store');
      internalStore = getDefaultProfileStore();
    }
    return internalStore;
  };

  const getQueues = () => {
    if (options.queueManager) return options.queueManager;
    if (!internalQueues) {
      const { QueueManager } = require('./queue');
      internalQueues = new QueueManager();
    }
    return internalQueues;
  };

  const getPassThroughStoreOpt = () =>
    options.profileStore
      ? { profileStore: options.profileStore }
      : {};

  const buildFallbackPassOpts = sp => {
    const rawGf = sp.get('guestFallback');
    const qGf =
      rawGf === '' ? undefined : parseOptionalBoolParam(rawGf);
    const fallbackToGuestOnProfileError =
      qGf !== undefined ? qGf : defaultGuestFallback;
    const out = { fallbackToGuestOnProfileError };
    if (guestFallbackProfileId !== undefined) {
      out.guestFallbackProfileId = guestFallbackProfileId;
    }
    if (poTokenProvider !== undefined) {
      out.poTokenProvider = poTokenProvider;
    }
    return out;
  };

  const prunePendingLogins = () => {
    const now = Date.now();
    for (const [key, entry] of pendingLogins.entries()) {
      if (now >= entry.expiresAt) {
        pendingLogins.delete(key);
      }
    }
  };

  const acquireStreamSlot = (req, res) => {
    if (activeStreams >= maxConcurrentStreams) {
      sendJson(req, res, 503, { error: 'Too many active streams' });
      return null;
    }
    activeStreams++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeStreams = Math.max(0, activeStreams - 1);
    };
  };

  async function handleAdminRoutes(req, res, pathname, parsedUrl) {
    const method = req.method;

    if (pathname === '/profiles') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(req, res, 405, { error: 'Method Not Allowed' });
        return true;
      }
      const ownerUserId =
        parsedUrl.searchParams.get('ownerUserId') ||
        parsedUrl.searchParams.get('owner') ||
        undefined;
      if (ownerUserId !== undefined && !isValidSafeId(ownerUserId)) {
        sendJson(req, res, 400, {
          error: 'INVALID_USER_ID',
          code: 'INVALID_USER_ID',
        });
        return true;
      }
      try {
        const profiles = await getStore().listProfiles(
          ownerUserId ? { ownerUserId } : {}
        );
        sendJson(req, res, 200, { profiles });
      } catch (err) {
        sendMappedError(req, res, err);
      }
      return true;
    }

    if (pathname === '/profiles/login/start') {
      if (method !== 'POST') {
        sendJson(req, res, 405, { error: 'Method Not Allowed' });
        return true;
      }
      try {
        const body = await readJsonBody(req, MAX_JSON_BODY);
        prunePendingLogins();
        if (pendingLogins.size >= MAX_PENDING_LOGINS) {
          sendJson(req, res, 429, {
            error: 'Too many pending logins',
          });
          return true;
        }
        const pending = await getStore().startProfileLogin({
          profileId:
            body.profileId !== undefined && body.profileId !== null
              ? body.profileId
              : undefined,
          label:
            typeof body.label === 'string' ? body.label : undefined,
          ownerUserId:
            body.ownerUserId !== undefined
              ? body.ownerUserId
              : null,
        });
        const loginId = crypto.randomBytes(16).toString('hex');
        const ttlMs = Math.min(
          PENDING_LOGIN_TTL_MS,
          Math.max(60, Number(pending.expiresIn) || 900) * 1000
        );
        pendingLogins.set(loginId, {
          pending,
          inFlight: false,
          expiresAt: Date.now() + ttlMs,
        });
        sendJson(req, res, 201, {
          loginId,
          profileId: pending.profileId,
          label: pending.label,
          ownerUserId: pending.ownerUserId,
          userCode: pending.userCode,
          verificationUrl: pending.verificationUrl,
          activateUrl: pending.activateUrl || DEFAULT_ACTIVATE_URL,
          expiresIn: pending.expiresIn,
          interval: pending.interval,
        });
      } catch (err) {
        sendMappedError(req, res, err);
      }
      return true;
    }

    if (pathname === '/profiles/login/complete') {
      if (method !== 'POST') {
        sendJson(req, res, 405, { error: 'Method Not Allowed' });
        return true;
      }
      let entry = null;
      let loginId = null;
      try {
        const body = await readJsonBody(req, MAX_JSON_BODY);
        loginId =
          typeof body.loginId === 'string'
            ? body.loginId.trim()
            : '';
        if (!loginId || loginId.length > 128) {
          sendJson(req, res, 400, { error: 'Invalid loginId' });
          return true;
        }
        prunePendingLogins();
        entry = pendingLogins.get(loginId);
        if (!entry) {
          sendJson(req, res, 404, {
            error: 'LOGIN_SESSION_NOT_FOUND',
          });
          return true;
        }
        if (entry.inFlight) {
          sendJson(req, res, 409, {
            error: 'Login completion already in progress',
          });
          return true;
        }
        entry.inFlight = true;
        const rawWait = body.maxWaitSec;
        const maxWaitSec =
          rawWait !== undefined && Number.isFinite(Number(rawWait))
            ? Math.min(300, Math.max(0.1, Number(rawWait)))
            : Math.min(120, Number(entry.pending.expiresIn) || 120);
        const ctrl = new AbortController();
        const onClose = () => ctrl.abort();
        res.once('close', onClose);
        try {
          const profile = await getStore().completeProfileLogin(
            entry.pending,
            {
              maxWaitSec,
              autoMapUser: body.autoMapUser !== false,
              signal: ctrl.signal,
            }
          );
          pendingLogins.delete(loginId);
          sendJson(req, res, 200, { profile });
        } finally {
          res.removeListener('close', onClose);
          entry.inFlight = false;
        }
      } catch (err) {
        if (entry) entry.inFlight = false;
        if (
          loginId &&
          err?.code !== 'AUTH_POLL_TIMEOUT' &&
          !err?.isBodyError
        ) {
          pendingLogins.delete(loginId);
        }
        sendMappedError(req, res, err);
      }
      return true;
    }

    const profHealthMatch = pathname.match(
      /^\/profiles\/([^/]+)\/health$/
    );
    if (profHealthMatch) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(req, res, 405, { error: 'Method Not Allowed' });
        return true;
      }
      const id = decodePathParam(profHealthMatch[1]);
      if (!isValidSafeId(id)) {
        sendJson(req, res, 400, {
          error: 'INVALID_PROFILE_ID',
          code: 'INVALID_PROFILE_ID',
        });
        return true;
      }
      try {
        const health = await getStore().checkProfileHealth(id);
        const payload = {
          profileId: health.profileId || id,
          ok: Boolean(health.ok),
          status: health.status || 'unknown',
          expiresAt: health.expiresAt ?? null,
          errorCode: health.errorCode ?? null,
        };
        if (payload.errorCode === 'PROFILE_NOT_FOUND') {
          sendJson(req, res, 404, {
            error: 'PROFILE_NOT_FOUND',
            code: 'PROFILE_NOT_FOUND',
            ...payload,
          });
          return true;
        }
        sendJson(req, res, 200, payload);
      } catch (err) {
        sendMappedError(req, res, err);
      }
      return true;
    }

    const profMatch = pathname.match(/^\/profiles\/([^/]+)$/);
    if (profMatch) {
      if (method !== 'DELETE') {
        sendJson(req, res, 405, { error: 'Method Not Allowed' });
        return true;
      }
      const id = decodePathParam(profMatch[1]);
      if (!isValidSafeId(id)) {
        sendJson(req, res, 400, {
          error: 'INVALID_PROFILE_ID',
          code: 'INVALID_PROFILE_ID',
        });
        return true;
      }
      const revokeParam = parsedUrl.searchParams.get('revokeRemote');
      const revokeRemote =
        revokeParam === null
          ? true
          : revokeParam !== '0' && revokeParam !== 'false';
      try {
        const result = await getStore().deleteProfile(id, {
          revokeRemote,
        });
        sendJson(req, res, 200, result);
      } catch (err) {
        sendMappedError(req, res, err);
      }
      return true;
    }

    const ownMatch = pathname.match(
      /^\/users\/([^/]+)\/profile$/
    );
    if (ownMatch) {
      const userId = decodePathParam(ownMatch[1]);
      if (!isValidSafeId(userId)) {
        sendJson(req, res, 400, {
          error: 'INVALID_USER_ID',
          code: 'INVALID_USER_ID',
        });
        return true;
      }
      if (method === 'GET' || method === 'HEAD') {
        try {
          const mapped = await getStore().getUserProfile(userId);
          if (!mapped) {
            sendJson(req, res, 404, {
              error: 'PROFILE_NOT_FOUND',
              code: 'PROFILE_NOT_FOUND',
            });
            return true;
          }
          sendJson(req, res, 200, {
            userId,
            profile: {
              id: mapped.id,
              label: mapped.label,
              ownerUserId: mapped.ownerUserId ?? null,
              createdAt: mapped.createdAt ?? null,
              updatedAt: mapped.updatedAt ?? null,
              expiresAt: mapped.expiresAt ?? null,
              status: mapped.status || 'active',
              mappedUsersCount: Number(mapped.mappedUsersCount) || 0,
            },
            locked: Boolean(mapped.locked),
            mappedAt: mapped.mappedAt ?? null,
          });
        } catch (err) {
          sendMappedError(req, res, err);
        }
        return true;
      }
      if (method !== 'DELETE') {
        sendJson(req, res, 405, { error: 'Method Not Allowed' });
        return true;
      }
      try {
        const qProf =
          parsedUrl.searchParams.get('profileId') ||
          parsedUrl.searchParams.get('profile') ||
          null;
        let profileId = qProf;
        if (!profileId) {
          const body = await readJsonBody(req, MAX_JSON_BODY);
          if (body.profileId !== undefined && body.profileId !== null) {
            if (typeof body.profileId !== 'string') {
              sendJson(req, res, 400, {
                error: 'INVALID_PROFILE_ID',
                code: 'INVALID_PROFILE_ID',
              });
              return true;
            }
            profileId = body.profileId;
          }
        }
        if (profileId !== null && !isValidSafeId(profileId)) {
          sendJson(req, res, 400, {
            error: 'INVALID_PROFILE_ID',
            code: 'INVALID_PROFILE_ID',
          });
          return true;
        }
        const revParam = parsedUrl.searchParams.get('revokeRemote');
        const revokeRemote =
          revParam === null
            ? true
            : revParam !== '0' && revParam !== 'false';
        const result = await getStore().deleteOwnProfile(
          userId,
          profileId,
          { revokeRemote }
        );
        sendJson(req, res, 200, result);
      } catch (err) {
        sendMappedError(req, res, err);
      }
      return true;
    }

    if (pathname === '/mappings') {
      if (method === 'GET' || method === 'HEAD') {
        try {
          const store = getStore();
          const [singleProfilePerUser, mappings] = await Promise.all([
            store.getSingleProfileMode(),
            store.listUserMappings(),
          ]);
          sendJson(req, res, 200, {
            singleProfilePerUser,
            mappings,
          });
        } catch (err) {
          sendMappedError(req, res, err);
        }
        return true;
      }
      if (method === 'POST') {
        try {
          const body = await readJsonBody(req, MAX_JSON_BODY);
          if (!isValidSafeId(body.userId)) {
            sendJson(req, res, 400, {
              error: 'INVALID_USER_ID',
              code: 'INVALID_USER_ID',
            });
            return true;
          }
          if (!isValidSafeId(body.profileId)) {
            sendJson(req, res, 400, {
              error: 'INVALID_PROFILE_ID',
              code: 'INVALID_PROFILE_ID',
            });
            return true;
          }
          const result = await getStore().mapUserToProfile(
            body.userId,
            body.profileId
          );
          sendJson(req, res, 200, result);
        } catch (err) {
          sendMappedError(req, res, err);
        }
        return true;
      }
      sendJson(req, res, 405, { error: 'Method Not Allowed' });
      return true;
    }

    const lockMatch = pathname.match(
      /^\/mappings\/([^/]+)\/lock$/
    );
    if (lockMatch) {
      const userId = decodePathParam(lockMatch[1]);
      if (!isValidSafeId(userId)) {
        sendJson(req, res, 400, {
          error: 'INVALID_USER_ID',
          code: 'INVALID_USER_ID',
        });
        return true;
      }
      if (method === 'POST') {
        try {
          const body = await readJsonBody(req, MAX_JSON_BODY);
          const pid =
            body.profileId !== undefined && body.profileId !== null
              ? body.profileId
              : null;
          if (
            pid !== null &&
            (typeof pid !== 'string' || !isValidSafeId(pid))
          ) {
            sendJson(req, res, 400, {
              error: 'INVALID_PROFILE_ID',
              code: 'INVALID_PROFILE_ID',
            });
            return true;
          }
          const result = await getStore().lockUserProfile(
            userId,
            pid
          );
          sendJson(req, res, 200, result);
        } catch (err) {
          sendMappedError(req, res, err);
        }
        return true;
      }
      if (method === 'DELETE') {
        try {
          const result = await getStore().unlockUserProfile(userId);
          sendJson(req, res, 200, result);
        } catch (err) {
          sendMappedError(req, res, err);
        }
        return true;
      }
      sendJson(req, res, 405, { error: 'Method Not Allowed' });
      return true;
    }

    const unmapMatch = pathname.match(/^\/mappings\/([^/]+)$/);
    if (unmapMatch) {
      if (method !== 'DELETE') {
        sendJson(req, res, 405, { error: 'Method Not Allowed' });
        return true;
      }
      const userId = decodePathParam(unmapMatch[1]);
      if (!isValidSafeId(userId)) {
        sendJson(req, res, 400, {
          error: 'INVALID_USER_ID',
          code: 'INVALID_USER_ID',
        });
        return true;
      }
      const force = parseBoolParam(
        parsedUrl.searchParams.get('force')
      );
      try {
        const result = await getStore().unmapUser(userId, { force });
        sendJson(req, res, 200, result);
      } catch (err) {
        sendMappedError(req, res, err);
      }
      return true;
    }

    if (pathname === '/queues') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(req, res, 405, { error: 'Method Not Allowed' });
        return true;
      }
      sendJson(req, res, 200, { queues: getQueues().list() });
      return true;
    }

    const qEnqueueMatch = pathname.match(
      /^\/queues\/([^/]+)\/enqueue$/
    );
    if (qEnqueueMatch) {
      if (method !== 'POST') {
        sendJson(req, res, 405, { error: 'Method Not Allowed' });
        return true;
      }
      const queueId = decodePathParam(qEnqueueMatch[1]);
      if (!isValidSafeId(queueId)) {
        sendJson(req, res, 400, { error: 'INVALID_QUEUE_ID' });
        return true;
      }
      const q = getQueues().get(queueId);
      if (!q) {
        sendJson(req, res, 404, { error: 'Queue not found' });
        return true;
      }
      try {
        const body = await readJsonBody(req, MAX_JSON_BODY);
        let items = null;
        if (body.tracks !== undefined) {
          if (!Array.isArray(body.tracks)) {
            sendJson(req, res, 400, {
              error: 'tracks must be an array',
            });
            return true;
          }
          if (body.tracks.length > MAX_TRACK_LIST) {
            sendJson(req, res, 400, {
              error: `Too many tracks (max ${MAX_TRACK_LIST})`,
            });
            return true;
          }
          items = body.tracks;
        } else if (body.track !== undefined) {
          if (Array.isArray(body.track)) {
            sendJson(req, res, 400, {
              error: 'Use tracks for arrays',
            });
            return true;
          }
          items = [body.track];
        }
        if (!items || items.length === 0) {
          sendJson(req, res, 400, {
            error: 'Missing track or tracks',
          });
          return true;
        }
        const resObj = body.next
          ? q.enqueueNext(items)
          : q.enqueue(items);
        sendJson(req, res, 200, {
          id: queueId,
          ...resObj,
          state: q.getState(),
        });
      } catch (err) {
        sendMappedError(req, res, err);
      }
      return true;
    }

    const qStreamMatch = pathname.match(
      /^\/queues\/([^/]+)\/stream$/
    );
    if (qStreamMatch) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(req, res, 405, { error: 'Method Not Allowed' });
        return true;
      }
      const queueId = decodePathParam(qStreamMatch[1]);
      if (!isValidSafeId(queueId)) {
        sendJson(req, res, 400, { error: 'INVALID_QUEUE_ID' });
        return true;
      }
      const q = getQueues().get(queueId);
      if (!q) {
        sendJson(req, res, 404, { error: 'Queue not found' });
        return true;
      }
      const releaseStream = acquireStreamSlot(req, res);
      if (!releaseStream) return true;

      const sp = parsedUrl.searchParams;
      const smooth = buildSmoothOption(sp);
      const itag = sp.get('itag') || undefined;
      const guest = parseOptionalBoolParam(sp.get('guest'));
      const webmOnly = parseBoolParam(sp.get('webmOnly'));
      const fallbackOpts = buildFallbackPassOpts(sp);
      const speed = normalizePlaybackSpeed(
        sp.get('speed') || sp.get('rate') || 1.0
      );
      const pitchParam = sp.get('preservePitch');
      const tapeParam = sp.get('tape');
      const preservePitch =
        tapeParam === '1' || tapeParam === 'true'
          ? false
          : pitchParam !== '0' && pitchParam !== 'false';
      const atempoFilter = buildAtempoFilter(speed, {
        preservePitch,
      });

      pipeMediaStream(req, res, {
        releaseStream,
        createStream: () =>
          streamQueue(q, {
            itag,
            guest,
            speed,
            preservePitch,
            smooth,
            webmOnly,
            ...fallbackOpts,
            ...getPassThroughStoreOpt(),
          }),
        buildHeaders: ctx => {
          const durMs = Number(ctx.durationMs) || 0;
          const effMs = Math.round(durMs / speed);
          return {
            'Content-Type': safeHeaderVal(
              ctx.mimeType || DEFAULT_WEBM_CT
            ),
            'X-Queue-Id': safeHeaderVal(queueId),
            'X-Video-Id': safeHeaderVal(ctx.videoId),
            'X-Audio-Itag': safeHeaderVal(ctx.itag),
            'X-Audio-Mode': safeHeaderVal(ctx.mode),
            'X-Audio-Container': safeHeaderVal(
              ctx.container || 'webm'
            ),
            'X-Smooth-Streaming': String(Boolean(smooth)),
            'X-Duration-Ms': String(durMs),
            'X-Effective-Duration-Ms': String(effMs),
            'X-Audio-Bitrate': String(Number(ctx.bitrate) || 0),
            'X-Audio-Speed': String(speed),
            'X-Audio-Preserve-Pitch': String(preservePitch),
            'X-Audio-Atempo-Filter': safeHeaderVal(atempoFilter),
            ...buildAuthFallbackHeaders(ctx),
          };
        },
      });
      return true;
    }

    const qMatch = pathname.match(/^\/queues\/([^/]+)$/);
    if (qMatch) {
      const queueId = decodePathParam(qMatch[1]);
      if (!isValidSafeId(queueId)) {
        sendJson(req, res, 400, { error: 'INVALID_QUEUE_ID' });
        return true;
      }
      if (method === 'GET' || method === 'HEAD') {
        const q = getQueues().get(queueId);
        if (!q) {
          sendJson(req, res, 404, { error: 'Queue not found' });
          return true;
        }
        sendJson(req, res, 200, { id: queueId, ...q.getState() });
        return true;
      }
      if (method === 'DELETE') {
        const deleted = getQueues().delete(queueId);
        if (!deleted) {
          sendJson(req, res, 404, { error: 'Queue not found' });
          return true;
        }
        sendJson(req, res, 200, { deleted: true, id: queueId });
        return true;
      }
      if (method === 'POST') {
        try {
          const body = await readJsonBody(req, MAX_JSON_BODY);
          if (
            body.userId !== undefined &&
            body.userId !== null &&
            (typeof body.userId !== 'string' ||
              !isValidSafeId(body.userId))
          ) {
            sendJson(req, res, 400, {
              error: 'INVALID_USER_ID',
              code: 'INVALID_USER_ID',
            });
            return true;
          }
          if (
            body.profileId !== undefined &&
            body.profileId !== null &&
            (typeof body.profileId !== 'string' ||
              !isValidSafeId(body.profileId))
          ) {
            sendJson(req, res, 400, {
              error: 'INVALID_PROFILE_ID',
              code: 'INVALID_PROFILE_ID',
            });
            return true;
          }
          if (body.tracks !== undefined) {
            if (!Array.isArray(body.tracks)) {
              sendJson(req, res, 400, {
                error: 'tracks must be an array',
              });
              return true;
            }
            if (body.tracks.length > MAX_TRACK_LIST) {
              sendJson(req, res, 400, {
                error: `Too many tracks (max ${MAX_TRACK_LIST})`,
              });
              return true;
            }
          }

          const qm = getQueues();
          const existing = qm.get(queueId);
          if (existing) {
            if (body.autoQueue !== undefined) {
              existing.setAutoQueue(body.autoQueue);
            }
            if (body.maxSize !== undefined) {
              existing.setMaxSize(body.maxSize);
            }
            if (body.personalized !== undefined) {
              existing.setPersonalized(body.personalized);
            }
            if (body.userId !== undefined) {
              existing.setUser(body.userId);
            }
            if (body.profileId !== undefined) {
              existing.setProfile(body.profileId);
            }
            if (body.minDurationSec !== undefined) {
              const v = Number(body.minDurationSec);
              existing.minDurationSec =
                Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
            }
            if (body.maxDurationSec !== undefined) {
              const v = Number(body.maxDurationSec);
              existing.maxDurationSec =
                Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
            }
            if (body.skipLive !== undefined) {
              existing.skipLive = Boolean(body.skipLive);
            }
            if (body.prefetchNext !== undefined) {
              existing.prefetchNext = Boolean(body.prefetchNext);
            }
            if (body.useRadioMix !== undefined) {
              existing.useRadioMix = Boolean(body.useRadioMix);
            }
            if (
              Array.isArray(body.tracks) &&
              body.tracks.length > 0
            ) {
              existing.enqueue(body.tracks);
            }
            sendJson(req, res, 200, {
              id: queueId,
              ...existing.getState(),
            });
            return true;
          }

          const createOpts = {
            ...getPassThroughStoreOpt(),
            ...(body.autoQueue !== undefined
              ? { autoQueue: Boolean(body.autoQueue) }
              : {}),
            ...(body.maxSize !== undefined
              ? { maxSize: body.maxSize }
              : {}),
            ...(body.personalized !== undefined
              ? { personalized: Boolean(body.personalized) }
              : {}),
            ...(body.userId !== undefined
              ? { userId: body.userId }
              : {}),
            ...(body.profileId !== undefined
              ? { profileId: body.profileId }
              : {}),
            ...(body.minDurationSec !== undefined
              ? { minDurationSec: body.minDurationSec }
              : {}),
            ...(body.maxDurationSec !== undefined
              ? { maxDurationSec: body.maxDurationSec }
              : {}),
            ...(body.skipLive !== undefined
              ? { skipLive: Boolean(body.skipLive) }
              : {}),
            ...(body.prefetchNext !== undefined
              ? { prefetchNext: Boolean(body.prefetchNext) }
              : {}),
            ...(body.useRadioMix !== undefined
              ? { useRadioMix: Boolean(body.useRadioMix) }
              : {}),
            ...(Array.isArray(body.tracks)
              ? { tracks: body.tracks }
              : {}),
          };

          let created;
          try {
            created = qm.create(queueId, createOpts);
          } catch (err) {
            if (
              String(err?.message || '').includes(
                'Maximum concurrent queues'
              )
            ) {
              sendJson(req, res, 503, {
                error: 'Maximum concurrent queues reached',
              });
              return true;
            }
            throw err;
          }
          sendJson(req, res, 201, {
            id: queueId,
            ...created.getState(),
          });
        } catch (err) {
          sendMappedError(req, res, err);
        }
        return true;
      }
      sendJson(req, res, 405, { error: 'Method Not Allowed' });
      return true;
    }

    return false;
  }

  async function handleRequest(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', CSP_VAL);
    res.setHeader('Cache-Control', 'no-store');
    if (corsOrigin) {
      res.setHeader('Access-Control-Allow-Origin', corsOrigin);
      res.setHeader(
        'Access-Control-Allow-Methods',
        allowMutations
          ? 'GET, HEAD, POST, DELETE, OPTIONS'
          : 'GET, HEAD, OPTIONS'
      );
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-API-Key'
      );
      if (corsOrigin !== '*') {
        res.setHeader('Vary', 'Origin');
      }
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const isReadMethod = req.method === 'GET' || req.method === 'HEAD';
    const isMutMethod =
      req.method === 'POST' || req.method === 'DELETE';
    if (!isReadMethod && !(allowMutations && isMutMethod)) {
      sendJson(req, res, 405, { error: 'Method Not Allowed' });
      return;
    }

    if (apiKey) {
      const rawKey =
        req.headers['x-api-key'] ||
        req.headers['authorization'] ||
        '';
      const provided = String(rawKey).replace(/^Bearer\s+/i, '');
      if (!timingSafeMatch(provided, apiKey)) {
        sendJson(req, res, 401, { error: 'Unauthorized' });
        return;
      }
    }

    const rawReqUrl = req.url || '/';
    if (rawReqUrl.length > MAX_URL_LEN) {
      sendJson(req, res, 414, { error: 'URI Too Long' });
      return;
    }

    let parsedUrl;
    try {
      const baseHost =
        req.headers.host || `${urlHost}:${boundPort}`;
      parsedUrl = new URL(rawReqUrl, `http://${baseHost}`);
    } catch (e) {
      sendJson(req, res, 400, { error: 'Invalid URL' });
      return;
    }

    const pathname = parsedUrl.pathname;
    const sp = parsedUrl.searchParams;

    if (allowMutations) {
      const handled = await handleAdminRoutes(
        req,
        res,
        pathname,
        parsedUrl
      );
      if (handled) return;
    }

    if (!isReadMethod) {
      sendJson(req, res, 405, { error: 'Method Not Allowed' });
      return;
    }

    if (pathname === '/health' || pathname === '/') {
      const mem = process.memoryUsage();
      sendJson(req, res, 200, {
        ok: true,
        service: 'ytdlm',
        version,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        activeStreams,
        maxConcurrentStreams,
        memoryRssBytes: mem.rss,
        cacheStats: {
          context: getContextCacheStats(),
          decipher: getDecipherCacheStats(),
        },
        endpoints: [
          '/stream?v=<id_or_url>&speed=1.0&smooth=0',
          '/stream?v=<id>&format=opus-frames',
          '/watchlive?v=<id_or_url>&smooth=0',
          '/related?v=<id_or_url>&limit=20',
          '/info?v=<id_or_url>',
          '/search?q=<query>',
          '/formats?v=<id_or_url>',
          '/playlist?list=<id_or_url>&limit=50',
          '/subtitles?v=<id_or_url>&lang=en&format=srt',
          '/metrics',
        ],
      });
      return;
    }

    if (pathname === '/metrics') {
      try {
        const mem = process.memoryUsage();
        const qRef = options.queueManager || internalQueues;
        let profiles = null;
        if (storeAccessed) {
          const store = getStore();
          if (typeof store.getStats === 'function') {
            profiles = await store.getStats();
          }
        }
        sendJson(req, res, 200, {
          ok: true,
          version,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          activeStreams,
          maxConcurrentStreams,
          memoryRssBytes: mem.rss,
          heapUsedBytes: mem.heapUsed,
          cacheStats: {
            context: getContextCacheStats(),
            decipher: getDecipherCacheStats(),
          },
          profiles,
          activeQueues: qRef ? qRef.list().length : 0,
        });
      } catch (err) {
        sendMappedError(req, res, err);
      }
      return;
    }

    if (pathname === '/search') {
      const q = sp.get('q') || sp.get('query') || '';
      const rawLim = Number(sp.get('limit') || 5);
      const limit = Math.min(
        20,
        Math.max(1, Number.isFinite(rawLim) ? Math.floor(rawLim) : 5)
      );
      if (!q.trim() || q.length > MAX_PARAM_LEN) {
        sendJson(req, res, 400, {
          error: 'Invalid query parameter ?q=',
        });
        return;
      }
      try {
        const results = await searchVideos(q, limit);
        sendJson(req, res, 200, { query: q, results });
      } catch (err) {
        sendMappedError(req, res, err);
      }
      return;
    }

    if (pathname === '/related') {
      const v = sp.get('v') || sp.get('url') || '';
      if (!v.trim() || v.length > MAX_PARAM_LEN) {
        sendJson(req, res, 400, { error: 'Invalid parameter ?v=' });
        return;
      }
      const authParams = extractAuthQueryParams(sp);
      if (authParams.errorCode) {
        sendJson(req, res, 400, {
          error: authParams.errorCode,
          code: authParams.errorCode,
        });
        return;
      }
      const rawLim = Number(sp.get('limit') || 20);
      const limit = Math.min(
        50,
        Math.max(1, Number.isFinite(rawLim) ? Math.floor(rawLim) : 20)
      );
      const personalized = parseOptionalBoolParam(
        sp.get('personalized')
      );
      const includeLive = parseBoolParam(sp.get('includeLive'));
      const guest = parseOptionalBoolParam(sp.get('guest'));
      try {
        const data = await getRelatedVideos(v, {
          limit,
          personalized,
          includeLive,
          guest,
          profileId: authParams.profileId,
          userId: authParams.userId,
          ...buildFallbackPassOpts(sp),
          ...getPassThroughStoreOpt(),
        });
        sendJson(
          req,
          res,
          200,
          data,
          buildAuthFallbackHeaders(data)
        );
      } catch (err) {
        sendMappedError(req, res, err);
      }
      return;
    }

    if (pathname === '/formats') {
      const v = sp.get('v') || sp.get('url') || '';
      const guest = parseOptionalBoolParam(sp.get('guest'));
      const webmOnly = parseBoolParam(sp.get('webmOnly'));
      if (!v.trim() || v.length > MAX_PARAM_LEN) {
        sendJson(req, res, 400, { error: 'Invalid parameter ?v=' });
        return;
      }
      const authParams = extractAuthQueryParams(sp);
      if (authParams.errorCode) {
        sendJson(req, res, 400, {
          error: authParams.errorCode,
          code: authParams.errorCode,
        });
        return;
      }
      try {
        const media = await resolveMediaFormats(v, {
          guest,
          webmOnly,
          profileId: authParams.profileId,
          userId: authParams.userId,
          ...buildFallbackPassOpts(sp),
          ...getPassThroughStoreOpt(),
        });
        sendJson(
          req,
          res,
          200,
          formatMediaFormatsPayload(media),
          buildAuthFallbackHeaders(media)
        );
      } catch (err) {
        sendMappedError(req, res, err);
      }
      return;
    }

    if (pathname === '/playlist') {
      const list =
        sp.get('list') || sp.get('url') || sp.get('id') || '';
      const rawLim = Number(sp.get('limit') || 50);
      const limit = Math.min(
        100,
        Math.max(1, Number.isFinite(rawLim) ? Math.floor(rawLim) : 50)
      );
      if (!list.trim() || list.length > MAX_PARAM_LEN) {
        sendJson(req, res, 400, {
          error: 'Invalid parameter ?list=',
        });
        return;
      }
      try {
        const data = await getPlaylist(list, limit);
        sendJson(req, res, 200, data);
      } catch (err) {
        sendMappedError(req, res, err);
      }
      return;
    }

    if (pathname === '/subtitles') {
      const v = sp.get('v') || sp.get('url') || '';
      const lang = sp.get('lang') || '';
      const rawFmt = String(sp.get('format') || 'srt').toLowerCase();
      const format =
        rawFmt === 'vtt' || rawFmt === 'json3' ? rawFmt : 'srt';
      const includeAuto = parseBoolParam(sp.get('auto'));
      const guest = parseOptionalBoolParam(sp.get('guest'));

      if (!v.trim() || v.length > MAX_PARAM_LEN) {
        sendJson(req, res, 400, { error: 'Invalid parameter ?v=' });
        return;
      }
      if (lang.length > MAX_PARAM_LEN) {
        sendJson(req, res, 400, {
          error: 'Invalid parameter ?lang=',
        });
        return;
      }

      try {
        const subs = await getSubtitles(v, {
          lang: lang || undefined,
          format,
          includeAuto,
          guest,
        });
        if (!subs || subs.length === 0) {
          sendJson(req, res, 404, { error: 'No subtitles found' });
          return;
        }
        const sub = subs[0];
        const ct =
          format === 'json3'
            ? JSON_CT
            : format === 'vtt'
              ? 'text/vtt; charset=utf-8'
              : 'text/plain; charset=utf-8';
        res.writeHead(200, {
          'Content-Type': ct,
          'X-Subtitle-Lang': safeHeaderVal(sub.languageCode),
          'X-Subtitle-Format': safeHeaderVal(format),
        });
        if (req.method === 'HEAD') {
          res.end();
        } else {
          res.end(sub.content);
        }
      } catch (err) {
        sendMappedError(req, res, err);
      }
      return;
    }

    if (pathname === '/info') {
      const v = sp.get('v') || sp.get('url') || '';
      const itag = sp.get('itag') || undefined;
      const guest = parseOptionalBoolParam(sp.get('guest'));
      const webmOnly = parseBoolParam(sp.get('webmOnly'));
      const speed = normalizePlaybackSpeed(
        sp.get('speed') || sp.get('rate') || 1.0
      );
      const pitchParam = sp.get('preservePitch');
      const tapeParam = sp.get('tape');
      const preservePitch =
        tapeParam === '1' || tapeParam === 'true'
          ? false
          : pitchParam !== '0' && pitchParam !== 'false';
      const atempoFilter = buildAtempoFilter(speed, {
        preservePitch,
      });

      if (!v.trim() || v.length > MAX_PARAM_LEN) {
        sendJson(req, res, 400, { error: 'Invalid parameter ?v=' });
        return;
      }
      const authParams = extractAuthQueryParams(sp);
      if (authParams.errorCode) {
        sendJson(req, res, 400, {
          error: authParams.errorCode,
          code: authParams.errorCode,
        });
        return;
      }

      try {
        const fallbackOpts = buildFallbackPassOpts(sp);
        const ctx = await resolveSabrContext(v, {
          itag,
          guest,
          webmOnly,
          profileId: authParams.profileId,
          userId: authParams.userId,
          ...fallbackOpts,
          ...getPassThroughStoreOpt(),
        });
        const qs = new URLSearchParams({
          v: ctx.videoId,
          itag: String(ctx.itag),
        });
        if (speed !== 1.0) qs.set('speed', String(speed));
        if (!preservePitch) qs.set('preservePitch', '0');
        if (authParams.profileId) {
          qs.set('profile', authParams.profileId);
        }
        if (authParams.userId) qs.set('user', authParams.userId);
        if (webmOnly) qs.set('webmOnly', '1');
        if (fallbackOpts.fallbackToGuestOnProfileError) {
          qs.set('guestFallback', '1');
        }
        const streamUrl =
          `http://${urlHost}:${boundPort}/stream?${qs.toString()}`;
        sendJson(
          req,
          res,
          200,
          {
            videoId: ctx.videoId,
            url: `https://www.youtube.com/watch?v=${ctx.videoId}`,
            title: ctx.title,
            author: ctx.author,
            durationSec: ctx.durationSec,
            durationMs: ctx.durationMs,
            effectiveDurationMs: Math.round(
              (ctx.durationMs || 0) / speed
            ),
            thumbnail: ctx.thumbnail,
            itag: ctx.itag,
            container: ctx.container || 'webm',
            mimeType: ctx.mimeType,
            bitrate: ctx.bitrate,
            sampleRate: ctx.sampleRate,
            channels: ctx.channels,
            isGuest: ctx.isGuest,
            profileId: ctx.profileId || null,
            ...(ctx.authFallback
              ? {
                  authFallback: ctx.authFallback,
                  authFallbackReason:
                    ctx.authFallbackReason || null,
                }
              : {}),
            mode: ctx.mode,
            speed,
            preservePitch,
            atempoFilter,
            streamUrl,
          },
          buildAuthFallbackHeaders(ctx)
        );
      } catch (err) {
        sendMappedError(req, res, err);
      }
      return;
    }

    if (pathname === '/watchlive') {
      const v = sp.get('v') || sp.get('url') || '';
      if (!v.trim() || v.length > MAX_PARAM_LEN) {
        sendJson(req, res, 400, { error: 'Invalid parameter ?v=' });
        return;
      }
      const authParams = extractAuthQueryParams(sp);
      if (authParams.errorCode) {
        sendJson(req, res, 400, {
          error: authParams.errorCode,
          code: authParams.errorCode,
        });
        return;
      }
      const releaseStream = acquireStreamSlot(req, res);
      if (!releaseStream) return;

      const itag = sp.get('itag') || undefined;
      const guest = parseOptionalBoolParam(sp.get('guest'));
      const smooth = buildSmoothOption(sp);
      const fallbackOpts = buildFallbackPassOpts(sp);
      const { watchLive } = require('./watchlive');

      pipeMediaStream(req, res, {
        releaseStream,
        createStream: () =>
          watchLive(v, {
            itag,
            guest,
            smooth,
            profileId: authParams.profileId,
            userId: authParams.userId,
            ...fallbackOpts,
            ...getPassThroughStoreOpt(),
          }),
        buildHeaders: ctx => ({
          'Content-Type': safeHeaderVal(
            ctx.mimeType || DEFAULT_LIVE_CT
          ),
          'X-Live-Stream': 'true',
          'X-Video-Id': safeHeaderVal(ctx.videoId),
          'X-Audio-Itag': safeHeaderVal(ctx.itag),
          'X-Audio-Mode': safeHeaderVal(ctx.mode),
          'X-Audio-Container': safeHeaderVal(ctx.container || 'mp4'),
          'X-Audio-Bitrate': String(Number(ctx.bitrate) || 0),
          'X-Smooth-Streaming': String(Boolean(smooth)),
          ...buildAuthFallbackHeaders(ctx),
        }),
      });
      return;
    }

    if (pathname === '/stream') {
      const v = sp.get('v') || sp.get('url') || '';
      const formatParam = (sp.get('format') || 'webm').toLowerCase();
      if (formatParam !== 'webm' && formatParam !== 'opus-frames') {
        sendJson(req, res, 400, {
          error: 'Invalid format parameter',
        });
        return;
      }
      const itag = sp.get('itag') || undefined;
      const guest = parseOptionalBoolParam(sp.get('guest'));
      const smooth = buildSmoothOption(sp);
      const webmOnly = parseBoolParam(sp.get('webmOnly'));
      const fallbackOpts = buildFallbackPassOpts(sp);
      const rawStart = Number(
        sp.get('start') || sp.get('startTimeMs') || 0
      );
      const startTimeMs = Number.isFinite(rawStart)
        ? Math.max(0, Math.floor(rawStart))
        : 0;
      const loop = parseBoolParam(sp.get('loop'));
      const speed = normalizePlaybackSpeed(
        sp.get('speed') || sp.get('rate') || 1.0
      );
      const pitchParam = sp.get('preservePitch');
      const tapeParam = sp.get('tape');
      const preservePitch =
        tapeParam === '1' || tapeParam === 'true'
          ? false
          : pitchParam !== '0' && pitchParam !== 'false';
      const atempoFilter = buildAtempoFilter(speed, {
        preservePitch,
      });

      if (!v.trim() || v.length > MAX_PARAM_LEN) {
        sendJson(req, res, 400, { error: 'Invalid parameter ?v=' });
        return;
      }
      const authParams = extractAuthQueryParams(sp);
      if (authParams.errorCode) {
        sendJson(req, res, 400, {
          error: authParams.errorCode,
          code: authParams.errorCode,
        });
        return;
      }

      const trackList =
        v.includes(',') && !/^https?:\/\//i.test(v)
          ? v
              .split(',')
              .map(s => s.trim())
              .filter(Boolean)
          : null;

      if (trackList && trackList.length > MAX_TRACK_LIST) {
        sendJson(req, res, 400, {
          error: `Too many tracks (max ${MAX_TRACK_LIST})`,
        });
        return;
      }

      if (
        formatParam === 'opus-frames' &&
        trackList &&
        trackList.length > 1
      ) {
        sendJson(req, res, 400, {
          error: 'opus-frames supports single track only',
        });
        return;
      }

      const releaseStream = acquireStreamSlot(req, res);
      if (!releaseStream) return;

      if (formatParam === 'opus-frames') {
        const {
          createOpusFrameStream,
          createOpusFramesWireTransform,
          OPUS_FRAMES_CONTENT_TYPE,
        } = require('./opus-frame-stream');
        const maxBufferSec = parseClampedIntParam(
          sp.get('maxBufferSec'),
          180,
          5,
          600
        );
        const keepHistorySec = parseClampedIntParam(
          sp.get('keepHistorySec'),
          0,
          0,
          180
        );

        pipeOpusFrameStream(req, res, {
          releaseStream,
          createOpusStream: () =>
            createOpusFrameStream(v, {
              itag,
              guest,
              profileId: authParams.profileId,
              userId: authParams.userId,
              ...fallbackOpts,
              ...getPassThroughStoreOpt(),
              startTimeMs,
              maxBufferSec,
              keepHistorySec,
              paced: false,
            }),
          createWire: () =>
            createOpusFramesWireTransform({
              emitControlFrames: true,
            }),
          buildHeaders: ctx => ({
            'Content-Type': OPUS_FRAMES_CONTENT_TYPE,
            'X-Audio-Format': 'opus-frames',
            'X-Audio-Container': 'opus-frames',
            'X-Video-Id': safeHeaderVal(ctx.videoId),
            'X-Audio-Itag': safeHeaderVal(ctx.itag),
            'X-Audio-Mode': safeHeaderVal(ctx.mode),
            'X-Duration-Ms': String(Number(ctx.durationMs) || 0),
            'X-Audio-Bitrate': String(Number(ctx.bitrate) || 0),
            ...buildAuthFallbackHeaders(ctx),
          }),
        });
        return;
      }

      const streamOpts = {
        itag,
        guest,
        startTimeMs,
        loop,
        speed,
        preservePitch,
        smooth,
        webmOnly,
        profileId: authParams.profileId,
        userId: authParams.userId,
        ...fallbackOpts,
        ...getPassThroughStoreOpt(),
      };

      pipeMediaStream(req, res, {
        releaseStream,
        createStream: () =>
          trackList && trackList.length > 1
            ? createContinuousAudioStream(trackList, streamOpts)
            : createSabrAudioStream(v, streamOpts),
        buildHeaders: ctx => {
          const durMs = Number(ctx.durationMs) || 0;
          const effMs = Math.round(durMs / speed);
          return {
            'Content-Type': safeHeaderVal(
              ctx.mimeType || DEFAULT_WEBM_CT
            ),
            'X-Video-Id': safeHeaderVal(ctx.videoId),
            'X-Audio-Itag': safeHeaderVal(ctx.itag),
            'X-Audio-Mode': safeHeaderVal(ctx.mode),
            'X-Audio-Container': safeHeaderVal(
              ctx.container || 'webm'
            ),
            'X-Smooth-Streaming': String(Boolean(smooth)),
            'X-Duration-Ms': String(durMs),
            'X-Effective-Duration-Ms': String(effMs),
            'X-Audio-Bitrate': String(Number(ctx.bitrate) || 0),
            'X-Audio-Speed': String(speed),
            'X-Audio-Preserve-Pitch': String(preservePitch),
            'X-Audio-Atempo-Filter': safeHeaderVal(atempoFilter),
            ...buildAuthFallbackHeaders(ctx),
          };
        },
      });
      return;
    }

    sendJson(req, res, 404, { error: 'Not Found' });
  }

  const server = http.createServer(async (req, res) => {
    try {
      await handleRequest(req, res);
    } catch (err) {
      if (
        !res.headersSent &&
        !res.writableEnded &&
        !res.destroyed
      ) {
        sendMappedError(req, res, err);
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    }
  });

  server.headersTimeout = 15000;
  server.keepAliveTimeout = 15000;
  server.requestTimeout = 0;

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      boundPort =
        typeof addr === 'object' && addr ? addr.port : port;
      resolve({
        server,
        host,
        port: boundPort,
        url: `http://${urlHost}:${boundPort}`,
        close: () =>
          new Promise(resolveClose => {
            pendingLogins.clear();
            if (internalQueues) {
              try {
                internalQueues.close();
              } catch (e) {
                // Ignore queue manager close error
              }
              internalQueues = null;
            }
            if (internalStore) {
              try {
                const ps = require('./profile-store');
                ps.resetDefaultProfileStore();
              } catch (e) {
                // Ignore profile store close error
              }
              internalStore = null;
            }
            server.close(resolveClose);
          }),
      });
    });
  });
}

module.exports = {
  startServer,
};
