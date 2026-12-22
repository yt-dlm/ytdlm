'use strict';

const { Readable } = require('stream');
const {
  PLAYABILITY_CODES,
  PlayabilityError,
  classifyPlayability,
  extractVideoId,
  searchVideos,
  fetchIosPlayer,
  fetchTvPlayer,
  resolveAuthToken,
  resolveFallbackProfileIds,
  isNonAgeLoginRequired,
} = require('./innertube');
const { decipherSabrUrl, getPlayerContext } = require('./decipher');
const { isAllowedSabrRedirectUrl } = require('./protobuf');
const {
  fetchValidated,
  readResponseBytes,
  readResponseJson,
  isAllowedYouTubeApiUrl,
  isTransientNetworkError,
  isTransientHttpStatus,
} = require('./http-safe');
const { pipeSmooth } = require('./smooth-stream');

const DEFAULT_FETCH_TIMEOUT_MS = 25000;
const MIN_FETCH_TIMEOUT_MS = 3000;
const MAX_FETCH_TIMEOUT_MS = 120000;
const MAX_SEGMENT_BYTES = 16 * 1024 * 1024;
const MAX_OEMBED_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_REFRESH_COUNT = 8;
const MAX_GAP_RETRIES = 4;
const DEFAULT_MAX_TRANSIENT_RETRIES = 10;
const DEFAULT_MAX_RETRY_BACKOFF_MS = 8000;
const MAX_EMPTY_SEGMENTS = 6;
const DEFAULT_HIGH_WATER_MARK = 256 * 1024;
const DEFAULT_LIVE_MIME = 'audio/mp4; codecs="mp4a.40.2"';

function clampInt(val, fallback, min, max) {
  if (val === undefined || val === null || val === '') {
    return fallback;
  }
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function computeLiveRetryDelayMs(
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

const HARD_PLAYABILITY_CODES = new Set([
  PLAYABILITY_CODES.AGE_RESTRICTED_LOGIN_REQUIRED,
  PLAYABILITY_CODES.MEMBERS_ONLY,
  PLAYABILITY_CODES.PRIVATE_VIDEO,
  PLAYABILITY_CODES.REGION_BLOCKED,
  PLAYABILITY_CODES.LIVE_OFFLINE,
  PLAYABILITY_CODES.UNAVAILABLE,
]);

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(
      input.buffer,
      input.byteOffset,
      input.byteLength
    );
  }
  return new Uint8Array(0);
}

function concatU8(chunks) {
  let total = 0;
  for (let i = 0; i < chunks.length; i++) {
    total += chunks[i].byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], off);
    off += chunks[i].byteLength;
  }
  return out;
}

function readFourCC(bytes, off) {
  return String.fromCharCode(
    bytes[off],
    bytes[off + 1],
    bytes[off + 2],
    bytes[off + 3]
  );
}

/**
 * Safely parses ISO BMFF top-level or nested boxes with strict bounds
 * checks for both 32-bit and 64-bit extended box sizes.
 *
 * @param {Uint8Array} bytes
 * @param {number} [start=0]
 * @param {number} [end=bytes.length]
 * @returns {Array<{type:string,start:number,end:number,dataStart:number,dataEnd:number,size:number}>}
 */
function parseIsoBoxes(bytes, start = 0, end = bytes?.length || 0) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    return [];
  }
  const loBound = Math.max(0, Math.min(bytes.byteLength, start | 0));
  const hiBound = Math.max(
    loBound,
    Math.min(bytes.byteLength, Number(end) || 0)
  );
  const boxes = [];
  const dv = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength
  );
  let pos = loBound;

  while (pos + 8 <= hiBound) {
    let size = dv.getUint32(pos, false);
    const type = readFourCC(bytes, pos + 4);
    let hdrSize = 8;

    if (size === 1) {
      if (pos + 16 > hiBound) break;
      const hi = dv.getUint32(pos + 8, false);
      const lo = dv.getUint32(pos + 12, false);
      const bigSize = (BigInt(hi) << 32n) | BigInt(lo);
      const remain = BigInt(hiBound - pos);
      if (bigSize < 16n || bigSize > remain) break;
      size = Number(bigSize);
      hdrSize = 16;
    } else if (size === 0) {
      size = hiBound - pos;
    }

    if (
      !Number.isSafeInteger(size) ||
      size < hdrSize ||
      size > hiBound - pos
    ) {
      break;
    }

    boxes.push({
      type,
      start: pos,
      end: pos + size,
      dataStart: pos + hdrSize,
      dataEnd: pos + size,
      size,
    });
    pos += size;
  }

  return boxes;
}

/**
 * Creates a fresh O(1) splicer state for parseLiveFmp4Segment.
 *
 * @returns {{emittedInit:boolean,seqNum:number,baseTfdt:bigint|null,initHeader:Uint8Array|null}}
 */
function createSpliceState() {
  return {
    emittedInit: false,
    seqNum: 0,
    baseTfdt: null,
    initHeader: null,
  };
}

function normalizeSpliceState(state) {
  const s =
    state && typeof state === 'object' ? state : createSpliceState();
  if (
    typeof s.seqNum !== 'number' ||
    !Number.isFinite(s.seqNum) ||
    s.seqNum < 0
  ) {
    s.seqNum = 0;
  }
  if (s.baseTfdt === undefined) {
    s.baseTfdt = null;
  } else if (s.baseTfdt !== null && typeof s.baseTfdt !== 'bigint') {
    const n = Number(s.baseTfdt);
    s.baseTfdt = Number.isFinite(n) && n >= 0 ? BigInt(Math.floor(n)) : null;
  }
  if (s.emittedInit === undefined) s.emittedInit = false;
  if (s.initHeader === undefined) s.initHeader = null;
  return s;
}

function patchTfdtBox(copy, dv, tk, state) {
  const payLen = tk.dataEnd - tk.dataStart;
  if (payLen < 1) return;
  const ver = copy[tk.dataStart];

  if (ver === 1 && payLen >= 12) {
    const hi = dv.getUint32(tk.dataStart + 4, false);
    const lo = dv.getUint32(tk.dataStart + 8, false);
    const dt = (BigInt(hi) << 32n) | BigInt(lo);
    if (state.baseTfdt === null) {
      state.baseTfdt = dt;
    }
    const rebased = dt >= state.baseTfdt ? dt - state.baseTfdt : 0n;
    const outHi = Number((rebased >> 32n) & 0xffffffffn);
    const outLo = Number(rebased & 0xffffffffn);
    dv.setUint32(tk.dataStart + 4, outHi, false);
    dv.setUint32(tk.dataStart + 8, outLo, false);
    return;
  }

  if (ver === 0 && payLen >= 8) {
    const dt = dv.getUint32(tk.dataStart + 4, false);
    if (state.baseTfdt === null) {
      state.baseTfdt = BigInt(dt);
    }
    const dtBig = BigInt(dt);
    const diff = dtBig >= state.baseTfdt ? dtBig - state.baseTfdt : 0n;
    const rebased = diff > 0xffffffffn ? 0xffffffff : Number(diff);
    dv.setUint32(tk.dataStart + 4, rebased, false);
  }
}

function patchMoofBox(bytes, moofBox, state) {
  const copy = bytes.slice(moofBox.start, moofBox.end);
  const hdrLen = moofBox.dataStart - moofBox.start;
  const dv = new DataView(
    copy.buffer,
    copy.byteOffset,
    copy.byteLength
  );
  const kids = parseIsoBoxes(copy, hdrLen, copy.length);

  for (let i = 0; i < kids.length; i++) {
    const kid = kids[i];
    if (kid.type === 'mfhd') {
      const payLen = kid.dataEnd - kid.dataStart;
      if (payLen >= 8) {
        state.seqNum = (state.seqNum + 1) >>> 0;
        if (state.seqNum === 0) state.seqNum = 1;
        dv.setUint32(kid.dataStart + 4, state.seqNum, false);
      }
      continue;
    }
    if (kid.type !== 'traf') continue;

    const trafKids = parseIsoBoxes(copy, kid.dataStart, kid.dataEnd);
    for (let j = 0; j < trafKids.length; j++) {
      if (trafKids[j].type === 'tfdt') {
        patchTfdtBox(copy, dv, trafKids[j], state);
      }
    }
  }

  return copy;
}

/**
 * Pure-JS gapless fMP4 live segment splicer.
 * Emits ftyp+moov+moof+mdat on the first segment and moof+mdat on all
 * subsequent segments while stripping duplicate ftyp/moov/emsg/styp/sidx,
 * incrementing mfhd sequence_number, and rebasing traf/tfdt to 0.
 *
 * @param {Uint8Array|Buffer|ArrayBuffer} u8
 * @param {object} [state]
 * @returns {Uint8Array}
 */
function parseLiveFmp4Segment(u8, state) {
  const bytes = toUint8Array(u8);
  const st = normalizeSpliceState(state);
  if (bytes.byteLength < 8) return new Uint8Array(0);

  const top = parseIsoBoxes(bytes, 0, bytes.byteLength);
  if (top.length === 0) return new Uint8Array(0);

  let ftypBox = null;
  let moovBox = null;
  const fragParts = [];

  for (let i = 0; i < top.length; i++) {
    const box = top[i];
    if (box.type === 'ftyp') {
      if (!ftypBox) ftypBox = box;
      continue;
    }
    if (box.type === 'moov') {
      if (!moovBox) moovBox = box;
      continue;
    }
    if (
      box.type === 'moof' &&
      i + 1 < top.length &&
      top[i + 1].type === 'mdat'
    ) {
      const mdatBox = top[i + 1];
      const patchedMoof = patchMoofBox(bytes, box, st);
      const mdatView = bytes.subarray(mdatBox.start, mdatBox.end);
      fragParts.push(patchedMoof, mdatView);
      i++;
    }
  }

  if (!st.initHeader && ftypBox && moovBox) {
    // Copy only the ~632B init boxes so the large segment buffer can GC
    st.initHeader = concatU8([
      bytes.subarray(ftypBox.start, ftypBox.end),
      bytes.subarray(moovBox.start, moovBox.end),
    ]);
  }

  const outParts = [];
  if (!st.emittedInit) {
    if (ftypBox && moovBox) {
      outParts.push(
        bytes.subarray(ftypBox.start, ftypBox.end),
        bytes.subarray(moovBox.start, moovBox.end)
      );
      st.emittedInit = true;
    } else if (st.initHeader && fragParts.length > 0) {
      outParts.push(st.initHeader);
      st.emittedInit = true;
    }
  }

  for (let i = 0; i < fragParts.length; i++) {
    outParts.push(fragParts[i]);
  }

  if (outParts.length === 0) return new Uint8Array(0);
  return concatU8(outParts);
}

function cancelBodyQuietly(resp) {
  if (resp && resp.body && typeof resp.body.cancel === 'function') {
    resp.body.cancel().catch(() => {});
  }
}

function clampTimeoutMs(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) {
    return DEFAULT_FETCH_TIMEOUT_MS;
  }
  return Math.max(
    MIN_FETCH_TIMEOUT_MS,
    Math.min(MAX_FETCH_TIMEOUT_MS, Math.floor(num))
  );
}

function parseSeqHeader(headers, name) {
  const raw = headers && headers.get(name);
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) return null;
  return n;
}

async function fetchOembedMeta(videoId, signal = null) {
  const ctrl = new AbortController();
  let onParentAbort = null;
  if (signal) {
    if (signal.aborted) return null;
    onParentAbort = () => ctrl.abort();
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(), 8000);

  try {
    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const oembedUrl = [
      'https://www.youtube.com/oembed?url=',
      encodeURIComponent(watchUrl),
      '&format=json',
    ].join('');
    const resp = await fetchValidated(
      oembedUrl,
      { method: 'GET', signal: ctrl.signal },
      isAllowedYouTubeApiUrl
    );
    if (!resp.ok) {
      cancelBodyQuietly(resp);
      return null;
    }
    return await readResponseJson(resp, MAX_OEMBED_BYTES);
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
    if (signal && onParentAbort) {
      signal.removeEventListener('abort', onParentAbort);
    }
  }
}

function pickLiveItag(audioFmts, itag) {
  return (
    audioFmts.find(
      f =>
        Number(f.itag) === itag &&
        !String(f.xtags || '').includes('drc') &&
        f.audioTrack?.audioIsDefault !== false
    ) ||
    audioFmts.find(
      f =>
        Number(f.itag) === itag &&
        !String(f.xtags || '').includes('drc')
    ) ||
    audioFmts.find(f => Number(f.itag) === itag) ||
    null
  );
}

function pickLiveAudioFormat(allFormats, requestedItag = null) {
  const audioFmts = (allFormats || []).filter(
    f =>
      f &&
      typeof f.url === 'string' &&
      String(f.mimeType || '').includes('audio/') &&
      isAllowedSabrRedirectUrl(f.url)
  );
  if (audioFmts.length === 0) return null;

  const req = requestedItag ? Number(requestedItag) : null;
  if (req && Number.isFinite(req)) {
    const exact = pickLiveItag(audioFmts, req);
    if (exact) return exact;
  }

  const itag140 = pickLiveItag(audioFmts, 140);
  if (itag140) return itag140;

  const itag139 = pickLiveItag(audioFmts, 139);
  if (itag139) return itag139;

  const byBitrate = (a, b) =>
    (Number(b.averageBitrate || b.bitrate) || 0) -
    (Number(a.averageBitrate || a.bitrate) || 0);

  const mp4Fmts = audioFmts
    .filter(f => String(f.mimeType || '').includes('audio/mp4'))
    .sort(byBitrate);
  if (mp4Fmts.length > 0) return mp4Fmts[0];

  const sorted = audioFmts.slice().sort(byBitrate);
  return sorted[0] || null;
}

async function prepareDirectStreamUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  if (!isAllowedSabrRedirectUrl(rawUrl)) return null;

  try {
    const parsed = new URL(rawUrl);
    if (!parsed.searchParams.has('n')) return rawUrl;
    const deciphered = await decipherSabrUrl(rawUrl);
    if (isAllowedSabrRedirectUrl(deciphered)) return deciphered;
  } catch (e) {
    return null;
  }
  return rawUrl;
}

function isActiveLiveDetails(vd, microformat) {
  if (!vd || typeof vd !== 'object') return false;
  if (vd.isLive === true) return true;
  if (vd.isLive === false) return false;
  if (microformat?.liveBroadcastDetails?.isLiveNow === true) {
    return true;
  }
  const len = Number(vd.lengthSeconds || 0);
  return vd.isLiveContent === true && len === 0;
}

function buildLivePlayabilityError(ps, videoId, authInfo = null) {
  const classified = classifyPlayability(ps, videoId);
  const extra = {};
  if (authInfo?.fallbackReason) {
    extra.fallbackReason = authInfo.fallbackReason;
  }
  if (authInfo?.revokedProfileId) {
    extra.revokedProfileId = authInfo.revokedProfileId;
  }
  if (classified) {
    return new PlayabilityError({ ...classified, ...extra });
  }
  return new PlayabilityError({
    code: PLAYABILITY_CODES.UNPLAYABLE,
    playabilityStatus: ps || null,
    videoId,
    reason: 'Missing live audio stream',
    requiresLogin: false,
    skipRecommended: true,
    ...extra,
  });
}

async function tryExtractLiveCandidate(
  playerData,
  {
    videoId,
    requestedItag,
    allowVod,
    isGuest,
    profileId,
    signal,
    authFallback = null,
    authFallbackReason = null,
  }
) {
  const ps = playerData?.playabilityStatus || null;
  if (ps?.status !== 'OK' || !playerData?.streamingData) {
    return { ok: false, playabilityStatus: ps, notLive: false };
  }

  const vd = playerData.videoDetails || {};
  const mf = playerData.microformat?.playerMicroformatRenderer || null;
  const isLive = isActiveLiveDetails(vd, mf);
  if (!isLive && !allowVod) {
    return { ok: false, playabilityStatus: ps, notLive: true };
  }

  const fmt = pickLiveAudioFormat(
    playerData.streamingData.adaptiveFormats,
    requestedItag
  );
  if (!fmt) {
    return {
      ok: false,
      playabilityStatus: ps,
      notLive: false,
      missingDirectUrl: true,
    };
  }

  const streamUrl = await prepareDirectStreamUrl(fmt.url);
  if (!streamUrl) {
    return {
      ok: false,
      playabilityStatus: ps,
      notLive: false,
      missingDirectUrl: true,
    };
  }

  let oembed = null;
  if (!vd.title || !vd.author) {
    oembed = await fetchOembedMeta(videoId, signal);
  }

  const thumbs = vd.thumbnail?.thumbnails;
  const isLowLatency = Boolean(vd.isLowLatencyLiveStream);
  const targetDurationSec =
    Number(fmt.targetDurationSec) ||
    Number(vd.targetDurationSec) ||
    (isLowLatency ? 2 : 5);
  const itag = Number(fmt.itag) || 140;
  const mimeType = fmt.mimeType || DEFAULT_LIVE_MIME;
  const container = String(mimeType).includes('webm') ? 'webm' : 'mp4';

  return {
    ok: true,
    context: {
      videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      title: vd.title || oembed?.title || 'YouTube Live',
      author: vd.author || oembed?.author_name || '',
      thumbnail:
        thumbs?.slice(-1)?.[0]?.url || oembed?.thumbnail_url || null,
      isLive: Boolean(isLive),
      isLowLatency,
      targetDurationSec,
      itag,
      mimeType,
      container,
      bitrate: Number(fmt.averageBitrate || fmt.bitrate || 144000),
      sampleRate: Number(fmt.audioSampleRate || 44100),
      channels: Number(fmt.audioChannels || 2),
      isGuest: Boolean(isGuest),
      profileId: isGuest ? null : profileId || null,
      authFallback: authFallback || null,
      authFallbackReason: authFallback
        ? authFallbackReason || null
        : null,
      streamUrl,
      mode: `LIVE_FMP4_${itag}`,
    },
  };
}

async function resolveVideoIdForLive(videoIdOrQuery) {
  const normalized = String(videoIdOrQuery || '').trim();
  if (!normalized) {
    throw new PlayabilityError({
      code: PLAYABILITY_CODES.UNAVAILABLE,
      reason: 'Empty video ID or query',
    });
  }
  const extracted = extractVideoId(normalized);
  if (extracted) return extracted;

  const results = await searchVideos(normalized, 1);
  if (!results.length || !results[0]?.videoId) {
    throw new PlayabilityError({
      code: PLAYABILITY_CODES.UNAVAILABLE,
      reason: 'Could not find live stream for query',
    });
  }
  return results[0].videoId;
}

/**
 * Resolves a YouTube livestream into a direct fMP4 audio context.
 * Uses IOS Guest as the primary fast path, with authenticated TVHTML5
 * when a profile/token is requested or when IOS hits login/age gates.
 *
 * @param {string} videoIdOrQuery
 * @param {object} [options]
 * @returns {Promise<object>}
 */
async function resolveLiveContext(videoIdOrQuery, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const videoId = await resolveVideoIdForLive(videoIdOrQuery);
  const requestedItag = opts.itag ? Number(opts.itag) : null;
  const allowVod = Boolean(opts.allowVod);
  const explicitGuest = Boolean(opts.guest);
  const fallbackOnProfileErr = Boolean(
    opts.fallbackToGuestOnProfileError
  );
  const fallbackToGuest =
    opts.fallbackToGuest !== false || fallbackOnProfileErr;
  const fallbackProfileIds = resolveFallbackProfileIds(
    opts.guestFallbackProfileId
  );
  const poTokenProvider = opts.poTokenProvider;
  const hasExplicitAuth =
    !explicitGuest &&
    Boolean(opts.profileId || opts.userId || opts.accessToken);
  const hl = opts.hl || 'en';
  const gl = opts.gl || 'US';
  const signal = opts.signal || null;

  let authInfo = null;
  let authFallback = null;
  let authFallbackReason = null;
  let lastPlayability = null;
  let lastError = null;
  let sawNotLive = false;

  const getStsQuiet = async () => {
    let sts = 20732;
    try {
      const pCtx = await getPlayerContext(false);
      if (pCtx?.sts) sts = pCtx.sts;
    } catch (e) {
      // Keep default sts when player context lookup fails
    }
    return sts;
  };

  const tryTvAuth = async () => {
    if (!authInfo) {
      try {
        authInfo = await resolveAuthToken(opts);
      } catch (err) {
        if (!fallbackToGuest) throw err;
        authInfo = {
          accessToken: null,
          profileId: null,
          fallbackReason: err?.code || 'AUTH_FAILED',
          authFallback: fallbackOnProfileErr ? 'guest' : null,
          authFallbackReason: fallbackOnProfileErr
            ? err?.code || 'AUTH_FAILED'
            : null,
        };
      }
    }
    if (authInfo?.authFallback === 'guest') {
      authFallback = 'guest';
      authFallbackReason =
        authInfo.authFallbackReason ||
        authInfo.fallbackReason ||
        'PROFILE_ERROR';
    }
    if (!authInfo?.accessToken) return null;

    const sts = await getStsQuiet();

    let tvData;
    try {
      tvData = await fetchTvPlayer(videoId, {
        guest: false,
        accessToken: authInfo.accessToken,
        sts,
        hl,
        gl,
        poTokenProvider,
      });
    } catch (err) {
      if (fallbackOnProfileErr && err?.status === 401) {
        authFallback = 'guest';
        authFallbackReason = 'LOGIN_REQUIRED';
        return null;
      }
      throw err;
    }
    if (
      fallbackOnProfileErr &&
      isNonAgeLoginRequired(tvData?.playabilityStatus, videoId)
    ) {
      authFallback = 'guest';
      authFallbackReason = 'LOGIN_REQUIRED';
      lastPlayability = tvData.playabilityStatus;
      return null;
    }
    const res = await tryExtractLiveCandidate(tvData, {
      videoId,
      requestedItag,
      allowVod,
      isGuest: false,
      profileId: authInfo.profileId,
      signal,
    });
    if (res.ok) return res.context;
    if (res.notLive) sawNotLive = true;
    if (res.playabilityStatus) lastPlayability = res.playabilityStatus;
    return null;
  };

  const tryIosGuest = async () => {
    const iosData = await fetchIosPlayer(videoId, { hl, gl, signal });
    const res = await tryExtractLiveCandidate(iosData, {
      videoId,
      requestedItag,
      allowVod,
      isGuest: true,
      profileId: null,
      signal,
      authFallback,
      authFallbackReason,
    });
    if (res.ok) return res.context;
    if (res.notLive) sawNotLive = true;
    if (res.playabilityStatus) lastPlayability = res.playabilityStatus;
    return null;
  };

  const tryFallbackProfiles = async () => {
    if (fallbackProfileIds.length === 0) return null;
    const sts = await getStsQuiet();
    for (const fbProfileId of fallbackProfileIds) {
      let fbAuth = null;
      try {
        fbAuth = await resolveAuthToken({
          profileId: fbProfileId,
          profileStore: opts.profileStore,
          fallbackToGuest: false,
          fallbackToGuestOnProfileError: true,
        });
      } catch (e) {
        continue;
      }
      if (!fbAuth?.accessToken) continue;
      try {
        const tvData = await fetchTvPlayer(videoId, {
          guest: false,
          accessToken: fbAuth.accessToken,
          sts,
          hl,
          gl,
          poTokenProvider,
        });
        const res = await tryExtractLiveCandidate(tvData, {
          videoId,
          requestedItag,
          allowVod,
          isGuest: false,
          profileId: fbAuth.profileId || fbProfileId,
          signal,
          authFallback: 'profile',
          authFallbackReason: 'GUEST_LOGIN_REQUIRED',
        });
        if (res.ok) return res.context;
      } catch (e) {
        continue;
      }
    }
    return null;
  };

  if (hasExplicitAuth) {
    try {
      const authCtx = await tryTvAuth();
      if (authCtx) return authCtx;
    } catch (err) {
      lastError = err;
      if (!fallbackToGuest) throw err;
    }

    if (sawNotLive) {
      throw new PlayabilityError({
        code: PLAYABILITY_CODES.LIVE_OFFLINE,
        videoId,
        reason: 'Video is not an active livestream',
      });
    }

    const tvCls = lastPlayability
      ? classifyPlayability(lastPlayability, videoId)
      : null;
    if (tvCls && HARD_PLAYABILITY_CODES.has(tvCls.code)) {
      throw buildLivePlayabilityError(lastPlayability, videoId, authInfo);
    }

    if (fallbackToGuest) {
      try {
        const iosCtx = await tryIosGuest();
        if (iosCtx) return iosCtx;
      } catch (err) {
        lastError = err;
      }
      if (
        fallbackProfileIds.length > 0 &&
        isNonAgeLoginRequired(lastPlayability, videoId)
      ) {
        const rescued = await tryFallbackProfiles();
        if (rescued) return rescued;
      }
    }
  } else {
    try {
      const iosCtx = await tryIosGuest();
      if (iosCtx) return iosCtx;
    } catch (err) {
      lastError = err;
    }

    if (sawNotLive) {
      throw new PlayabilityError({
        code: PLAYABILITY_CODES.LIVE_OFFLINE,
        videoId,
        reason: 'Video is not an active livestream',
      });
    }

    if (
      fallbackProfileIds.length > 0 &&
      isNonAgeLoginRequired(lastPlayability, videoId)
    ) {
      const rescued = await tryFallbackProfiles();
      if (rescued) return rescued;
    }

    const iosCls = lastPlayability
      ? classifyPlayability(lastPlayability, videoId)
      : null;
    const hardNonAuth =
      iosCls &&
      HARD_PLAYABILITY_CODES.has(iosCls.code) &&
      !iosCls.requiresLogin;

    if (!explicitGuest && !hardNonAuth) {
      try {
        const authCtx = await tryTvAuth();
        if (authCtx) return authCtx;
      } catch (err) {
        lastError = err;
      }
    }
  }

  if (sawNotLive) {
    throw new PlayabilityError({
      code: PLAYABILITY_CODES.LIVE_OFFLINE,
      videoId,
      reason: 'Video is not an active livestream',
    });
  }
  if (lastPlayability && lastPlayability.status !== 'OK') {
    throw buildLivePlayabilityError(lastPlayability, videoId, authInfo);
  }
  if (lastError) throw lastError;
  throw buildLivePlayabilityError(lastPlayability, videoId, authInfo);
}

function buildSegmentUrl(baseUrl, seq) {
  if (seq === null || seq === undefined) return baseUrl;
  const u = new URL(baseUrl);
  u.searchParams.set('sq', String(seq));
  return u.toString();
}

/**
 * Streams continuous gapless fMP4 AAC audio from a live YouTube broadcast
 * with O(1) RAM, strict backpressure, and transparent 24/7 URL refresh.
 *
 * @param {string} videoIdOrQuery
 * @param {object} [options]
 * @returns {Readable & { getInfo: () => Promise<object> }}
 */
function watchLive(videoIdOrQuery, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const timeoutMs = clampTimeoutMs(opts.timeoutMs);
  const maxTransientRetries = clampInt(
    opts.maxTransientRetries,
    DEFAULT_MAX_TRANSIENT_RETRIES,
    1,
    30
  );
  const maxRetryBackoffMs = clampInt(
    opts.maxRetryBackoffMs,
    DEFAULT_MAX_RETRY_BACKOFF_MS,
    500,
    30000
  );
  const maxRefreshCount = clampInt(
    opts.maxRefreshCount,
    DEFAULT_MAX_REFRESH_COUNT,
    1,
    20
  );
  const highWaterMark =
    Number(opts.highWaterMark) > 0
      ? Math.floor(Number(opts.highWaterMark))
      : DEFAULT_HIGH_WATER_MARK;

  let session = null;
  let aborted = false;
  let ended = false;
  let pausedByBackpressure = false;
  let readRequested = false;
  let inFlight = false;
  let refreshing = false;
  let activeAbortCtrl = null;
  let activeReqTimer = null;
  let retryTimer = null;
  let pumpImmediate = null;
  let totalBytes = 0;
  let infoSettled = false;
  let infoResolve = null;
  let infoReject = null;

  const spliceState = createSpliceState();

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

  function clearActiveTimers() {
    if (activeReqTimer) {
      clearTimeout(activeReqTimer);
      activeReqTimer = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (pumpImmediate) {
      clearImmediate(pumpImmediate);
      pumpImmediate = null;
    }
  }

  function releaseSpliceState() {
    spliceState.emittedInit = false;
    spliceState.seqNum = 0;
    spliceState.baseTfdt = null;
    spliceState.initHeader = null;
  }

  const stream = new Readable({
    highWaterMark,
    read() {
      readRequested = true;
      if (pausedByBackpressure && session && !aborted && !ended) {
        pausedByBackpressure = false;
        schedulePump();
      }
    },
    destroy(err, cb) {
      aborted = true;
      clearActiveTimers();
      if (activeAbortCtrl) {
        try {
          activeAbortCtrl.abort();
        } catch (e) {}
        activeAbortCtrl = null;
      }
      session = null;
      releaseSpliceState();
      if (!infoSettled) {
        const abortErr = err || new Error('Live stream destroyed');
        if (!err) abortErr.name = 'AbortError';
        settleInfoReject(abortErr);
      }
      cb(err);
    },
  });

  stream.getInfo = () => infoPromise;

  function schedulePump() {
    if (
      aborted ||
      ended ||
      pausedByBackpressure ||
      inFlight ||
      refreshing ||
      retryTimer ||
      pumpImmediate ||
      !session
    ) {
      return;
    }
    pumpImmediate = setImmediate(() => {
      pumpImmediate = null;
      pump();
    });
  }

  function scheduleRetry(delayMs) {
    if (aborted || ended || !session) return;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!aborted && !ended && !pausedByBackpressure && session) {
        pump();
      }
    }, delayMs);
  }

  function finishStream() {
    if (aborted || ended) return;
    ended = true;
    clearActiveTimers();
    session = null;
    releaseSpliceState();
    stream.push(null);
  }

  async function resolveWithTimeout(target, extraOpts) {
    const ctrl = new AbortController();
    activeAbortCtrl = ctrl;
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    activeReqTimer = timer;

    try {
      return await resolveLiveContext(target, {
        ...opts,
        ...extraOpts,
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
      if (activeReqTimer === timer) activeReqTimer = null;
      if (activeAbortCtrl === ctrl) activeAbortCtrl = null;
    }
  }

  async function refreshSessionUrl(resetSeqToHead) {
    if (!session || aborted || ended) return 'ABORTED';
    if (session.consecutiveRefreshes >= maxRefreshCount) {
      return 'EXHAUSTED';
    }
    session.consecutiveRefreshes++;
    refreshing = true;

    try {
      const freshCtx = await resolveWithTimeout(session.videoId, {
        itag: session.ctx.itag,
      });
      if (aborted || ended || !session) return 'ABORTED';
      if (!isAllowedSabrRedirectUrl(freshCtx.streamUrl)) {
        return 'FAILED';
      }
      session.ctx = freshCtx;
      session.streamUrl = freshCtx.streamUrl;
      session.gapRetries = 0;
      if (resetSeqToHead) {
        session.nextSeq = null;
      }
      return 'OK';
    } catch (err) {
      if (aborted || ended) return 'ABORTED';
      if (
        err instanceof PlayabilityError &&
        (err.code === PLAYABILITY_CODES.LIVE_OFFLINE ||
          err.code === PLAYABILITY_CODES.UNAVAILABLE)
      ) {
        return 'ENDED';
      }
      if (err instanceof PlayabilityError) {
        stream.destroy(err);
        return 'FATAL';
      }
      return 'FAILED';
    } finally {
      refreshing = false;
    }
  }

  async function handleGapStatus(status, headSeq) {
    session.gapRetries++;
    if (session.gapRetries <= MAX_GAP_RETRIES) {
      if (
        session.gapRetries >= 3 &&
        headSeq !== null &&
        session.nextSeq !== null &&
        headSeq > session.nextSeq
      ) {
        session.nextSeq = headSeq;
      }
      const delayMs = Math.min(4000, 500 * session.gapRetries);
      scheduleRetry(delayMs);
      return;
    }

    const outcome = await refreshSessionUrl(true);
    if (outcome === 'ABORTED' || outcome === 'FATAL') return;
    if (outcome === 'ENDED') {
      finishStream();
      return;
    }
    if (outcome === 'OK') {
      schedulePump();
      return;
    }
    if (status === 204) {
      finishStream();
      return;
    }
    stream.destroy(new Error(`Live segment gap HTTP ${status}`));
  }

  async function handleAuthOrExpiryStatus(status) {
    const outcome = await refreshSessionUrl(false);
    if (outcome === 'ABORTED' || outcome === 'FATAL') return;
    if (outcome === 'ENDED') {
      finishStream();
      return;
    }
    if (outcome === 'OK') {
      schedulePump();
      return;
    }
    if (outcome === 'EXHAUSTED') {
      stream.destroy(new Error(`Live refresh failed HTTP ${status}`));
      return;
    }
    const delayMs = Math.min(4000, 600 * session.consecutiveRefreshes);
    scheduleRetry(delayMs);
  }

  async function handleTransientFailure(err, timedOut, reason) {
    if (!session || aborted || ended) return;
    session.errorCount++;
    const retryReason =
      reason ||
      (timedOut
        ? 'timeout'
        : err?.code || err?.message || 'network');
    if (
      session.errorCount % 3 === 0 &&
      session.consecutiveRefreshes < maxRefreshCount
    ) {
      const outcome = await refreshSessionUrl(false);
      if (outcome === 'ABORTED' || outcome === 'FATAL') return;
      if (outcome === 'ENDED') {
        finishStream();
        return;
      }
      if (
        outcome === 'OK' &&
        session.errorCount <= maxTransientRetries
      ) {
        stream.emit('retry', {
          attempt: session.errorCount,
          delayMs: 0,
          reason: retryReason,
        });
        schedulePump();
        return;
      }
    }
    if (session.errorCount > maxTransientRetries) {
      const msg = timedOut
        ? `Live segment timeout for ${session.videoId}`
        : err?.message || `Live fetch error for ${session.videoId}`;
      stream.destroy(
        err instanceof Error && !timedOut ? err : new Error(msg)
      );
      return;
    }
    const delayMs = computeLiveRetryDelayMs(
      session.errorCount,
      maxRetryBackoffMs
    );
    stream.emit('retry', {
      attempt: session.errorCount,
      delayMs,
      reason: retryReason,
    });
    scheduleRetry(delayMs);
  }

  async function fetchOneStep() {
    inFlight = true;
    const abortCtrl = new AbortController();
    activeAbortCtrl = abortCtrl;
    let timedOut = false;
    const reqTimer = setTimeout(() => {
      timedOut = true;
      abortCtrl.abort();
    }, timeoutMs);
    activeReqTimer = reqTimer;

    try {
      const reqUrl = buildSegmentUrl(session.streamUrl, session.nextSeq);
      const resp = await fetchValidated(
        reqUrl,
        { method: 'GET', signal: abortCtrl.signal },
        isAllowedSabrRedirectUrl
      );

      if (aborted || ended || !session) {
        cancelBodyQuietly(resp);
        return { action: 'stop' };
      }

      const status = resp.status;
      if (status === 403 || status === 410) {
        cancelBodyQuietly(resp);
        return { action: 'authExpiry', status };
      }

      if (status === 404 || status === 204) {
        const headSeq = parseSeqHeader(resp.headers, 'x-head-seqnum');
        cancelBodyQuietly(resp);
        return { action: 'gap', status, headSeq };
      }

      if (!resp.ok) {
        cancelBodyQuietly(resp);
        const httpErr = new Error(`Live segment HTTP ${status}`);
        httpErr.status = status;
        if (isTransientHttpStatus(status)) {
          return {
            action: 'transient',
            err: httpErr,
            timedOut: false,
            reason: `HTTP_${status}`,
          };
        }
        return { action: 'fatal', err: httpErr };
      }

      const respSeq = parseSeqHeader(resp.headers, 'x-sequence-num');
      const headSeq = parseSeqHeader(resp.headers, 'x-head-seqnum');
      const segBytes = await readResponseBytes(resp, MAX_SEGMENT_BYTES);

      if (aborted || ended || !session) return { action: 'stop' };

      const fetchedSeq =
        respSeq !== null
          ? respSeq
          : session.nextSeq !== null
            ? session.nextSeq
            : headSeq !== null
              ? headSeq
              : spliceState.seqNum;

      if (respSeq !== null) {
        session.nextSeq = respSeq + 1;
      } else if (session.nextSeq !== null) {
        session.nextSeq = session.nextSeq + 1;
      } else if (headSeq !== null) {
        session.nextSeq = headSeq + 1;
      }

      if (segBytes.byteLength === 0) {
        return { action: 'gap', status: 204, headSeq };
      }

      const spliced = parseLiveFmp4Segment(segBytes, spliceState);
      if (spliced.byteLength === 0) {
        session.emptyCount++;
        if (session.emptyCount >= MAX_EMPTY_SEGMENTS) {
          stream.destroy(new Error('Invalid fMP4 live segment stream'));
          return { action: 'stop' };
        }
        return { action: 'continue' };
      }

      session.emptyCount = 0;
      session.errorCount = 0;
      session.gapRetries = 0;
      session.consecutiveRefreshes = 0;

      const chunk = Buffer.from(
        spliced.buffer,
        spliced.byteOffset,
        spliced.byteLength
      );
      totalBytes += chunk.length;
      readRequested = false;
      const canContinue = stream.push(chunk);
      stream.emit('liveSegment', {
        seq: fetchedSeq,
        bytes: chunk.length,
        totalBytes,
      });

      if (!canContinue && !readRequested) {
        pausedByBackpressure = true;
        return { action: 'pause' };
      }
      pausedByBackpressure = false;
      return { action: 'continue' };
    } catch (err) {
      if (aborted || ended) return { action: 'stop' };
      if (timedOut) {
        return {
          action: 'transient',
          err,
          timedOut: true,
          reason: 'timeout',
        };
      }
      if (isTransientNetworkError(err)) {
        return {
          action: 'transient',
          err,
          timedOut: false,
          reason: err?.code || err?.message || 'network',
        };
      }
      if (err?.name !== 'AbortError') {
        return { action: 'fatal', err };
      }
      return { action: 'stop' };
    } finally {
      clearTimeout(reqTimer);
      if (activeReqTimer === reqTimer) activeReqTimer = null;
      if (activeAbortCtrl === abortCtrl) activeAbortCtrl = null;
      inFlight = false;
    }
  }

  async function pump() {
    if (
      !session ||
      aborted ||
      ended ||
      pausedByBackpressure ||
      inFlight ||
      refreshing
    ) {
      return;
    }

    const step = await fetchOneStep();
    if (aborted || ended || !session) return;

    if (step.action === 'continue') {
      if (!pausedByBackpressure) schedulePump();
      return;
    }
    if (step.action === 'fatal') {
      stream.destroy(step.err);
      return;
    }
    if (step.action === 'authExpiry') {
      await handleAuthOrExpiryStatus(step.status);
      return;
    }
    if (step.action === 'gap') {
      await handleGapStatus(step.status, step.headSeq);
      return;
    }
    if (step.action === 'transient') {
      await handleTransientFailure(
        step.err,
        step.timedOut,
        step.reason
      );
    }
  }

  async function initSession() {
    try {
      const ctx = await resolveWithTimeout(videoIdOrQuery, {});
      if (aborted || ended) return;

      if (!isAllowedSabrRedirectUrl(ctx.streamUrl)) {
        throw new Error('Blocked live stream URL');
      }

      session = {
        videoId: ctx.videoId,
        ctx,
        streamUrl: ctx.streamUrl,
        nextSeq: null,
        errorCount: 0,
        gapRetries: 0,
        emptyCount: 0,
        consecutiveRefreshes: 0,
      };

      settleInfoResolve({ ...ctx });
      stream.emit('info', { ...ctx });
      schedulePump();
    } catch (err) {
      settleInfoReject(err);
      if (!aborted && !ended) {
        stream.destroy(err);
      }
    }
  }

  initSession();

  if (opts.smooth) {
    const smoothOpts =
      typeof opts.smooth === 'object' && opts.smooth !== null
        ? opts.smooth
        : {};
    return pipeSmooth(stream, smoothOpts);
  }

  return stream;
}

module.exports = {
  parseIsoBoxes,
  createSpliceState,
  parseLiveFmp4Segment,
  resolveLiveContext,
  watchLive,
  watchlive: watchLive,
};
