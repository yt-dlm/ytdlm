'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getPlayerContext } = require('./decipher');
const {
  fetchValidated,
  fetchTextLargeHeaders,
  readResponseJson,
  isAllowedYouTubeApiUrl,
} = require('./http-safe');
const {
  getDefaultProfileStore,
  TV_OAUTH,
  OAUTH_DEVICE_CODE_URL,
  OAUTH_TOKEN_URL,
  getDefaultConfigDir,
} = require('./profile-store');

const MAX_API_BYTES = 10 * 1024 * 1024;
const WIN_RESERVED_NAME_RE =
  /^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(\.|$)/i;

const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
const TV_CLIENT_VERSION = '7.20260728.17.00';
const IOS_CLIENT_VERSION = '20.10.4';
const TV_USER_AGENT = [
  'Mozilla/5.0 (SMART-TV; Linux; Tizen 5.0)',
  'AppleWebKit/538.1 (KHTML, like Gecko)',
  'Version/5.0 TV Safari/538.1',
].join(' ');

const IOS_USER_AGENT = [
  'com.google.ios.youtube/20.10.4',
  '(iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X)',
].join(' ');

const WEB_USER_AGENT = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  'AppleWebKit/537.36',
].join(' ');

const PLAYABILITY_CODES = Object.freeze({
  AGE_RESTRICTED_LOGIN_REQUIRED: 'AGE_RESTRICTED_LOGIN_REQUIRED',
  LOGIN_REQUIRED: 'LOGIN_REQUIRED',
  MEMBERS_ONLY: 'MEMBERS_ONLY',
  PRIVATE_VIDEO: 'PRIVATE_VIDEO',
  REGION_BLOCKED: 'REGION_BLOCKED',
  UNAVAILABLE: 'UNAVAILABLE',
  LIVE_OFFLINE: 'LIVE_OFFLINE',
  UNPLAYABLE: 'UNPLAYABLE',
});

const AGE_GATE_RE =
  /confirm your age|age.?restricted|inappropriate for some users/i;
const MEMBERS_ONLY_RE = /members?-?only|join this channel/i;
const PRIVATE_VIDEO_RE = /private video/i;
const REGION_BLOCKED_RE =
  /not available in your country|country|geo/i;
const UNAVAILABLE_RE = /unavailable|removed|deleted|terminated/i;

function extractRunsText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (typeof node.simpleText === 'string') return node.simpleText;
  if (typeof node.content === 'string') return node.content;
  if (Array.isArray(node.runs)) {
    return node.runs.map(r => r?.text || '').join('');
  }
  return '';
}

class PlayabilityError extends Error {
  constructor(infoOrCode = {}, extra = null) {
    const info =
      typeof infoOrCode === 'string'
        ? {
            code: infoOrCode,
            ...(typeof extra === 'string'
              ? { reason: extra }
              : extra || {}),
          }
        : infoOrCode || {};
    const code = info.code || PLAYABILITY_CODES.UNPLAYABLE;
    const videoId = info.videoId || '';
    const reason = info.reason || info.status || code;
    const explicitMsg =
      typeof infoOrCode !== 'string' && typeof extra === 'string'
        ? extra
        : info.message;
    const msg =
      explicitMsg ||
      (videoId
        ? `Unplayable (${code}) ${videoId}: ${reason}`
        : `Unplayable (${code}): ${reason}`);
    super(msg);
    this.name = 'PlayabilityError';
    this.code = code;
    this.playabilityStatus = info.playabilityStatus || null;
    this.videoId = videoId;
    this.reason = reason;
    this.requiresLogin = Boolean(info.requiresLogin);
    this.skipRecommended =
      info.skipRecommended !== undefined
        ? Boolean(info.skipRecommended)
        : true;
    if (info.fallbackReason) {
      this.fallbackReason = info.fallbackReason;
    }
    if (info.revokedProfileId) {
      this.revokedProfileId = info.revokedProfileId;
    }
  }
}

function classifyPlayability(playabilityStatus, videoId = '') {
  const ps =
    playabilityStatus && typeof playabilityStatus === 'object'
      ? playabilityStatus
      : null;
  const status = String(ps?.status || '').toUpperCase();
  if (status === 'OK') return null;

  const errRenderer =
    ps?.errorScreen?.playerErrorMessageRenderer || null;
  const primaryReason =
    (typeof ps?.reason === 'string' && ps.reason.trim()) ||
    (Array.isArray(ps?.messages)
      ? ps.messages.filter(Boolean).join(' ').trim()
      : '') ||
    extractRunsText(errRenderer?.reason).trim();
  const subReason = extractRunsText(errRenderer?.subreason).trim();
  const reason = primaryReason || subReason || status || 'UNPLAYABLE';
  const searchText = [primaryReason, subReason]
    .filter(Boolean)
    .join(' ');

  const base = {
    playabilityStatus: ps,
    videoId: String(videoId || ''),
    reason,
    skipRecommended: true,
  };

  if (
    Number(ps?.desktopLegacyAgeGateReason) === 1 ||
    status === 'AGE_CHECK_REQUIRED' ||
    AGE_GATE_RE.test(searchText)
  ) {
    return {
      ...base,
      code: PLAYABILITY_CODES.AGE_RESTRICTED_LOGIN_REQUIRED,
      requiresLogin: true,
    };
  }
  if (MEMBERS_ONLY_RE.test(searchText)) {
    return {
      ...base,
      code: PLAYABILITY_CODES.MEMBERS_ONLY,
      requiresLogin: true,
    };
  }
  if (PRIVATE_VIDEO_RE.test(searchText)) {
    return {
      ...base,
      code: PLAYABILITY_CODES.PRIVATE_VIDEO,
      requiresLogin: true,
    };
  }
  if (REGION_BLOCKED_RE.test(searchText)) {
    return {
      ...base,
      code: PLAYABILITY_CODES.REGION_BLOCKED,
      requiresLogin: false,
    };
  }
  if (status === 'LIVE_STREAM_OFFLINE') {
    return {
      ...base,
      code: PLAYABILITY_CODES.LIVE_OFFLINE,
      requiresLogin: false,
    };
  }
  if (status === 'LOGIN_REQUIRED') {
    return {
      ...base,
      code: PLAYABILITY_CODES.LOGIN_REQUIRED,
      requiresLogin: true,
    };
  }
  if (status === 'ERROR' || UNAVAILABLE_RE.test(searchText)) {
    return {
      ...base,
      code: PLAYABILITY_CODES.UNAVAILABLE,
      requiresLogin: false,
    };
  }
  return {
    ...base,
    code: PLAYABILITY_CODES.UNPLAYABLE,
    requiresLogin: false,
  };
}

const CONFIG_DIR = getDefaultConfigDir();
const AUTH_FILE = path.join(CONFIG_DIR, 'auth.json');

let globalPoTokenProvider = null;

function setPoTokenProvider(fn) {
  if (fn === null || fn === undefined) {
    globalPoTokenProvider = null;
    return;
  }
  if (typeof fn !== 'function') {
    throw new TypeError(
      'poTokenProvider must be a function or null'
    );
  }
  globalPoTokenProvider = fn;
}

async function resolvePoToken(
  providerOpt,
  { visitorData = null, videoId = '' } = {}
) {
  if (providerOpt === null || providerOpt === false) {
    return null;
  }
  let fn = null;
  if (typeof providerOpt === 'function') {
    fn = providerOpt;
  } else if (typeof globalPoTokenProvider === 'function') {
    fn = globalPoTokenProvider;
  }
  if (!fn) return null;
  try {
    const raw = await fn({
      visitorData: visitorData || null,
      videoId: String(videoId || ''),
    });
    if (typeof raw !== 'string') return null;
    const tok = raw.trim();
    if (!tok || tok.length >= 2048) return null;
    return tok;
  } catch (e) {
    return null;
  }
}

function resolveFallbackProfileIds(optVal) {
  const raw =
    optVal !== undefined
      ? optVal
      : process.env.YTDLM_GUEST_FALLBACK_PROFILE;
  if (!raw) return [];
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function isNonAgeLoginRequired(playabilityStatus, videoId = '') {
  const st = String(playabilityStatus?.status || '').toUpperCase();
  if (st !== 'LOGIN_REQUIRED') return false;
  if (Number(playabilityStatus?.desktopLegacyAgeGateReason) === 1) {
    return false;
  }
  const cls = classifyPlayability(playabilityStatus, videoId);
  return (
    cls !== null && cls.code === PLAYABILITY_CODES.LOGIN_REQUIRED
  );
}

function extractVideoId(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (VIDEO_ID_RE.test(trimmed)) return trimmed;

  try {
    const rawUrl = trimmed.startsWith('http://') || trimmed.startsWith('https://')
      ? trimmed
      : `https://${trimmed}`;
    const u = new URL(rawUrl);
    const v = u.searchParams.get('v');
    if (v && VIDEO_ID_RE.test(v)) return v;

    if (u.hostname === 'youtu.be' || u.hostname.endsWith('.youtu.be')) {
      const id = u.pathname.split('/').filter(Boolean)[0];
      if (id && VIDEO_ID_RE.test(id)) return id;
    }

    const parts = u.pathname.split('/').filter(Boolean);
    if (['shorts', 'live', 'embed', 'v'].includes(parts[0]) && parts[1] && VIDEO_ID_RE.test(parts[1])) {
      return parts[1];
    }
  } catch (e) {}

  return null;
}

function trimEdgePunct(str) {
  let start = 0;
  let end = str.length;
  while (start < end && /[\s._-]/.test(str[start])) start++;
  while (end > start && /[\s._-]/.test(str[end - 1])) end--;
  return str.slice(start, end);
}

function trimTrailingPunct(str) {
  let end = str.length;
  while (end > 0 && /[\s._-]/.test(str[end - 1])) end--;
  return str.slice(0, end);
}

function stripYouTubeSuffix(str) {
  const trimmed = str.trimEnd();
  const low = trimmed.toLowerCase();
  let cut = trimmed.length;
  if (low.endsWith('music')) {
    let p = cut - 5;
    while (p > 0 && /\s/.test(trimmed[p - 1])) p--;
    if (low.slice(0, p).endsWith('youtube')) {
      cut = p - 7;
    } else {
      return trimmed;
    }
  } else if (low.endsWith('youtube')) {
    cut -= 7;
  } else {
    return trimmed;
  }
  while (cut > 0 && /\s/.test(trimmed[cut - 1])) cut--;
  if (cut > 0 && trimmed[cut - 1] === '-') {
    cut--;
    while (cut > 0 && /\s/.test(trimmed[cut - 1])) cut--;
    return trimmed.slice(0, cut);
  }
  return trimmed;
}

function stripTopicSuffix(str) {
  const trimmed = str.trimEnd();
  if (!trimmed.toLowerCase().endsWith('topic')) return trimmed;
  let cut = trimmed.length - 5;
  while (cut > 0 && /\s/.test(trimmed[cut - 1])) cut--;
  if (cut > 0 && trimmed[cut - 1] === '-') {
    cut--;
    while (cut > 0 && /\s/.test(trimmed[cut - 1])) cut--;
    return trimmed.slice(0, cut);
  }
  return trimmed;
}

function clampLimit(val, fallback, min = 1, max = 200) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (Number.isNaN(n)) return fallback;
  if (!Number.isFinite(n)) return n > 0 ? max : min;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function sanitizeFilename(title, author = '', itag = 251, extOverride = null) {
  let cleanTitle = stripYouTubeSuffix(
    String(title || 'Audio Track').trim()
  ).slice(0, 2048);
  let cleanAuthor = stripTopicSuffix(
    String(author || '').trim()
  ).slice(0, 1024);

  const stripBadChars = s =>
    (s || '')
      .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
      .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u061C]/g, '')
      .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, ' ');

  cleanTitle = stripBadChars(cleanTitle);
  cleanAuthor = stripBadChars(cleanAuthor);

  let name = cleanTitle;
  if (cleanAuthor && !cleanTitle.toLowerCase().includes(cleanAuthor.toLowerCase())) {
    name = `${cleanAuthor} - ${cleanTitle}`;
  }

  name = trimEdgePunct(
    name.replace(/[<>:"/\\|?*]/g, '_').replace(/\s+/g, ' ')
  );

  if (Array.from(name).length > 150) {
    name = trimEdgePunct(Array.from(name).slice(0, 150).join(''));
  }

  const defaultExt = Number(itag) === 141 || Number(itag) === 140 ? 'm4a' : 'opus';
  const rawExt = typeof extOverride === 'string'
    ? extOverride.trim().replace(/^\./, '')
    : '';
  const ext = /^[a-z0-9]{1,10}$/i.test(rawExt) ? rawExt : defaultExt;

  const extSuffix = `.${ext.toLowerCase()}`;
  if (name.toLowerCase().endsWith(extSuffix)) {
    name = trimTrailingPunct(name.slice(0, name.length - extSuffix.length));
  }
  if (WIN_RESERVED_NAME_RE.test(name)) {
    name = `_${name}`;
  }
  if (!name) name = 'Audio Track';
  return `${name}.${ext}`;
}

const GUEST_POOL_MAX = 16;
const GUEST_TOKEN_TTL_MS = 25 * 60 * 1000;
const GUEST_ROTATE_COOLDOWN_MS = 2000;
const guestVisitorPool = [];
let guestPoolRoundRobin = 0;
let lastGuestRotateAt = 0;
let guestRotatePromise = null;

function evictGuestVisitorData(badToken) {
  if (!badToken || typeof badToken !== 'string') return false;
  let removed = false;
  for (let i = guestVisitorPool.length - 1; i >= 0; i--) {
    if (guestVisitorPool[i].token === badToken) {
      guestVisitorPool.splice(i, 1);
      removed = true;
    }
  }
  return removed;
}

async function fetchFreshGuestVisitorData() {
  try {
    const resp = await fetchTextLargeHeaders(
      'https://www.youtube.com/sw.js_data',
      isAllowedYouTubeApiUrl,
      {
        headers: {
          'User-Agent': TV_USER_AGENT,
          'Cache-Control': 'no-cache',
        },
        timeoutMs: 8000,
        maxHeaderSize: 65536,
        maxBytes: MAX_API_BYTES,
      }
    );
    if (resp.ok) {
      const text = resp.text || '';
      const m = text.match(/(Cg[st][a-zA-Z0-9_-]+)/);
      if (m && m[1]) {
        const token = m[1];
        const existing = guestVisitorPool.find(
          e => e.token === token
        );
        if (existing) {
          existing.ts = Date.now();
        } else {
          guestVisitorPool.push({ token, ts: Date.now() });
          while (guestVisitorPool.length > GUEST_POOL_MAX) {
            guestVisitorPool.shift();
          }
        }
        return token;
      }
    }
  } catch (e) {}
  return null;
}

async function rotateGuestVisitorData(badToken) {
  if (badToken) {
    evictGuestVisitorData(badToken);
  }
  if (guestRotatePromise) {
    const token = await guestRotatePromise;
    return { didRotate: true, token };
  }
  const now = Date.now();
  if (now - lastGuestRotateAt < GUEST_ROTATE_COOLDOWN_MS) {
    if (guestVisitorPool.length > 0) {
      const token = await getGuestVisitorData(false);
      return { didRotate: true, token };
    }
    return { didRotate: false, token: null };
  }
  lastGuestRotateAt = now;
  guestRotatePromise = fetchFreshGuestVisitorData().finally(() => {
    guestRotatePromise = null;
  });
  const token = await guestRotatePromise;
  return { didRotate: true, token };
}

async function getGuestVisitorData(forceRefresh = false) {
  const now = Date.now();
  for (let i = guestVisitorPool.length - 1; i >= 0; i--) {
    if (now - guestVisitorPool[i].ts > GUEST_TOKEN_TTL_MS) {
      guestVisitorPool.splice(i, 1);
    }
  }

  if (forceRefresh || guestVisitorPool.length === 0) {
    const fresh = await fetchFreshGuestVisitorData();
    if (fresh) return fresh;
  }

  // Background replenish pool up to 4 concurrent guest identities for multi-stream load distribution
  if (guestVisitorPool.length < 4) {
    fetchFreshGuestVisitorData().catch(() => {});
  }

  if (guestVisitorPool.length > 0) {
    const idx = (guestPoolRoundRobin++) % guestVisitorPool.length;
    return guestVisitorPool[idx].token;
  }
  return null;
}

// ─── TV OAUTH DEVICE CODE MANAGER (OPTIONAL FOR ITAG 774 HQ) ────────
function loadStoredAuth() {
  try {
    if (fs.existsSync(AUTH_FILE)) {
      return JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
    }
  } catch (e) {}
  return null;
}

function saveStoredAuth(tokenObj) {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(AUTH_FILE, JSON.stringify(tokenObj, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      fs.chmodSync(AUTH_FILE, 0o600);
    } catch (e) {}
    clearContextCache();
  } catch (e) {}
}

function clearStoredAuth() {
  try {
    if (fs.existsSync(AUTH_FILE)) fs.unlinkSync(AUTH_FILE);
    clearContextCache();
  } catch (e) {}
}

async function requestTvDeviceCode() {
  const res = await fetchValidated(
    OAUTH_DEVICE_CODE_URL,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({
        client_id: TV_OAUTH.clientId,
        scope: TV_OAUTH.scope,
        device_id: crypto.randomUUID(),
        device_model: 'YtTv',
      }),
    },
    isAllowedYouTubeApiUrl
  );
  if (!res.ok) throw new Error(`OAuth device code failed: HTTP ${res.status}`);
  return await readResponseJson(res, MAX_API_BYTES);
}

async function pollTvDeviceToken(deviceCode, intervalSec = 5, maxWaitSec = 300) {
  const deadline = Date.now() + maxWaitSec * 1000;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, intervalSec * 1000));
    const res = await fetchValidated(
      OAUTH_TOKEN_URL,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({
          client_id: TV_OAUTH.clientId,
          client_secret: TV_OAUTH.clientSecret,
          code: deviceCode,
          grant_type: 'http://oauth.net/grant_type/device/1.0',
        }),
      },
      isAllowedYouTubeApiUrl
    );
    const data = await readResponseJson(res, MAX_API_BYTES);
    if (data.access_token) {
      const tokenObj = {
        access_token: data.access_token,
        refresh_token: data.refresh_token,
        expires_at: Date.now() + (Number(data.expires_in) || 3600) * 1000,
      };
      saveStoredAuth(tokenObj);
      return tokenObj;
    }
    if (data.error && data.error !== 'authorization_pending' && data.error !== 'slow_down') {
      throw new Error(`OAuth error: ${data.error}`);
    }
  }
  throw new Error('OAuth polling timed out');
}

async function getValidTvAccessToken(explicitToken = null) {
  if (explicitToken) return explicitToken;
  if (process.env.YTDLM_TV_TOKEN) return process.env.YTDLM_TV_TOKEN;

  const stored = loadStoredAuth();
  if (!stored) return null;
  if (stored.access_token && stored.expires_at && Date.now() < stored.expires_at - 60000) {
    return stored.access_token;
  }
  if (!stored.refresh_token) return stored.access_token || null;

  try {
    const res = await fetchValidated(
      OAUTH_TOKEN_URL,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({
          client_id: TV_OAUTH.clientId,
          client_secret: TV_OAUTH.clientSecret,
          refresh_token: stored.refresh_token,
          grant_type: 'refresh_token',
        }),
      },
      isAllowedYouTubeApiUrl
    );
    if (res.ok) {
      const data = await readResponseJson(res, MAX_API_BYTES);
      if (data.access_token) {
        const updated = {
          access_token: data.access_token,
          refresh_token: data.refresh_token || stored.refresh_token,
          expires_at: Date.now() + (Number(data.expires_in) || 3600) * 1000,
        };
        saveStoredAuth(updated);
        return updated.access_token;
      }
    }
  } catch (e) {}
  return null;
}

// ─── YOUTUBE SEARCH (GUEST MODE) ────────────────────────────────────
async function searchVideos(query, limit = 5) {
  const cleanQuery = String(query || '').replace(/^ytsearch\d*:/i, '').trim();
  if (!cleanQuery) return [];
  const safeLimit = clampLimit(limit, 5, 1, 200);

  const guestVd = await getGuestVisitorData(false);
  const searchUrl = ['https://www.youtube.com/youtubei/v1/search', '?prettyPrint=false'].join('');
  const res = await fetchValidated(
    searchUrl,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-YouTube-Client-Name': '1',
        'X-YouTube-Client-Version': '2.20260728.01.00',
        ...(guestVd ? { 'X-Goog-Visitor-Id': guestVd } : {}),
        'User-Agent': WEB_USER_AGENT,
      },
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: '2.20260728.01.00',
            hl: 'en',
            gl: 'US',
            ...(guestVd ? { visitorData: guestVd } : {}),
          },
        },
        query: cleanQuery,
      }),
    },
    isAllowedYouTubeApiUrl
  );

  if (!res.ok) return [];
  const data = await readResponseJson(res, MAX_API_BYTES);
  const results = [];

  function walk(obj, depth = 0) {
    if (depth > 64 || !obj || typeof obj !== 'object' || results.length >= safeLimit) {
      return;
    }
    if (obj.videoRenderer && obj.videoRenderer.videoId) {
      const vr = obj.videoRenderer;
      const title =
        vr.title?.runs?.map(r => r.text).join('') ||
        vr.title?.simpleText ||
        'Unknown Title';
      const author =
        vr.ownerText?.runs?.[0]?.text ||
        vr.longBylineText?.runs?.[0]?.text ||
        '';
      const lengthText = vr.lengthText?.simpleText || '';
      results.push({
        videoId: vr.videoId,
        url: `https://www.youtube.com/watch?v=${vr.videoId}`,
        title,
        author,
        durationText: lengthText,
        thumbnail: vr.thumbnail?.thumbnails?.slice(-1)?.[0]?.url || null,
      });
      return;
    }
    for (const v of Object.values(obj)) {
      if (Array.isArray(v)) {
        for (const item of v) walk(item, depth + 1);
      } else if (v && typeof v === 'object') {
        walk(v, depth + 1);
      }
    }
  }

  walk(data.contents, 0);
  return results.slice(0, safeLimit);
}

function parseDurationText(text) {
  if (!text || typeof text !== 'string') return 0;
  const parts = text.trim().split(':').map(n => Number(n));
  if (parts.some(n => !Number.isFinite(n) || n < 0)) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts.length === 1 ? parts[0] : 0;
}

function parseChapters(description, durationSec = 0) {
  if (!description || typeof description !== 'string') return [];
  const raw = [];
  const seen = new Set();
  const re = /^(?:\[|\()?(\d{1,2}:\d{2}(?::\d{2})?)(?:\]|\))?[\s\-–—|:]+(.+)$/;
  for (const line of description.split(/\r?\n/)) {
    const m = line.trim().match(re);
    if (!m) continue;
    const startSec = parseDurationText(m[1]);
    const title = m[2].trim();
    if (!title || seen.has(startSec)) continue;
    seen.add(startSec);
    raw.push({ title, startTimeSec: startSec });
  }
  if (raw.length < 2) return [];
  raw.sort((a, b) => a.startTimeSec - b.startTimeSec);
  return raw.map((ch, idx) => ({
    title: ch.title,
    startTimeSec: ch.startTimeSec,
    endTimeSec: idx + 1 < raw.length
      ? raw[idx + 1].startTimeSec
      : Math.max(ch.startTimeSec, Number(durationSec) || ch.startTimeSec),
  }));
}

function extractPlaylistId(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (/^(PL|UU|LL|RD|OLAK5uy_)[a-zA-Z0-9_-]{10,}$/.test(trimmed)) {
    return trimmed;
  }
  try {
    const rawUrl = trimmed.startsWith('http://') || trimmed.startsWith('https://')
      ? trimmed
      : `https://${trimmed}`;
    const listId = new URL(rawUrl).searchParams.get('list');
    if (listId && /^[a-zA-Z0-9_-]{10,}$/.test(listId)) return listId;
  } catch (e) {}
  return null;
}

async function getPlaylist(playlistIdOrUrl, limit = 100) {
  const listId = extractPlaylistId(playlistIdOrUrl);
  if (!listId) {
    throw new Error(`Invalid playlist ID or URL: ${playlistIdOrUrl}`);
  }
  const safeLimit = clampLimit(limit, 100, 1, 200);
  const guestVd = await getGuestVisitorData(false);
  const browseUrl = [
    'https://www.youtube.com/youtubei/v1/browse',
    '?prettyPrint=false',
  ].join('');
  const res = await fetchValidated(
    browseUrl,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-YouTube-Client-Name': '1',
        'X-YouTube-Client-Version': '2.20260728.01.00',
        ...(guestVd ? { 'X-Goog-Visitor-Id': guestVd } : {}),
        'User-Agent': WEB_USER_AGENT,
      },
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: '2.20260728.01.00',
            hl: 'en',
            gl: 'US',
            ...(guestVd ? { visitorData: guestVd } : {}),
          },
        },
        browseId: listId.startsWith('VL') ? listId : `VL${listId}`,
      }),
    },
    isAllowedYouTubeApiUrl
  );
  if (!res.ok) {
    throw new Error(`InnerTube playlist HTTP ${res.status}`);
  }
  const data = await readResponseJson(res, MAX_API_BYTES);
  const title =
    data?.header?.playlistHeaderRenderer?.title?.simpleText ||
    data?.header?.pageHeaderRenderer?.pageTitle ||
    data?.metadata?.playlistMetadataRenderer?.title ||
    'YouTube Playlist';
  const items = [];
  const seen = new Set();

  function addItem(item) {
    if (!item.videoId || seen.has(item.videoId) || items.length >= safeLimit) return;
    seen.add(item.videoId);
    items.push({
      videoId: item.videoId,
      url: `https://www.youtube.com/watch?v=${item.videoId}`,
      title: item.title || 'Unknown',
      author: item.author || '',
      durationSec: Number(item.durationSec) || parseDurationText(item.durationText),
      durationText: item.durationText || '',
      thumbnail: item.thumbnail || null,
    });
  }

  function walkPlaylist(obj, depth = 0) {
    if (depth > 64 || !obj || typeof obj !== 'object' || items.length >= safeLimit) {
      return;
    }
    const pvr = obj.playlistVideoRenderer || obj.playlistPanelVideoRenderer;
    if (pvr && pvr.videoId) {
      addItem({
        videoId: pvr.videoId,
        title: pvr.title?.runs?.map(r => r.text).join('') || pvr.title?.simpleText,
        author: pvr.shortBylineText?.runs?.[0]?.text || '',
        durationSec: Number(pvr.lengthSeconds || 0),
        durationText: pvr.lengthText?.simpleText || '',
        thumbnail: pvr.thumbnail?.thumbnails?.slice(-1)?.[0]?.url || null,
      });
      return;
    }
    const lvm = obj.lockupViewModel;
    if (lvm && lvm.contentId && /^[a-zA-Z0-9_-]{11}$/.test(lvm.contentId)) {
      const meta = lvm.metadata?.lockupMetadataViewModel;
      const rows = meta?.metadata?.contentMetadataViewModel?.metadataRows || [];
      const author = rows[0]?.metadataParts?.[0]?.text?.content || '';
      const img = lvm.contentImage?.thumbnailViewModel;
      const thumb = img?.image?.sources?.slice(-1)?.[0]?.url || null;
      let durText = '';
      for (const ov of (img?.overlays || [])) {
        const badges = ov?.thumbnailBottomOverlayViewModel?.badges || [];
        const bText = badges[0]?.thumbnailBadgeViewModel?.text;
        if (bText && /^\d+:\d{2}/.test(bText)) {
          durText = bText;
          break;
        }
      }
      addItem({
        videoId: lvm.contentId,
        title: meta?.title?.content || 'Unknown',
        author,
        durationText: durText,
        thumbnail: thumb,
      });
      return;
    }
    for (const v of Object.values(obj)) {
      if (Array.isArray(v)) {
        for (const item of v) walkPlaylist(item, depth + 1);
      } else if (v && typeof v === 'object') {
        walkPlaylist(v, depth + 1);
      }
    }
  }

  walkPlaylist(data.contents, 0);
  return { playlistId: listId, title, count: items.length, items };
}

// ─── TVHTML5 PLAYER CALL (GUEST OR AUTHENTICATED 774) ───────────────
async function fetchTvPlayer(
  videoId,
  {
    guest = true,
    accessToken = null,
    sts = 20732,
    hl = 'vi',
    gl = 'VN',
    visitorData = null,
    poTokenProvider = undefined,
  } = {}
) {
  const isGuest = Boolean(guest || !accessToken);
  const guestVd = isGuest
    ? visitorData || (await getGuestVisitorData(false))
    : null;

  const headers = {
    'Content-Type': 'application/json',
    'X-YouTube-Client-Name': '7',
    'X-YouTube-Client-Version': TV_CLIENT_VERSION,
    'Origin': 'https://www.youtube.com',
    'User-Agent': TV_USER_AGENT,
  };

  if (isGuest && guestVd) {
    headers['X-Goog-Visitor-Id'] = guestVd;
  } else if (!isGuest && accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const clientObj = {
    clientName: 'TVHTML5',
    clientVersion: TV_CLIENT_VERSION,
    hl,
    gl,
    deviceMake: 'Samsung',
    deviceModel: 'SmartTV',
    deviceCategory: 'TV',
    clientFormFactor: 'LARGE_FORM_FACTOR',
    ...(isGuest && guestVd ? { visitorData: guestVd } : {}),
  };

  const context = {
    client: clientObj,
    user: {
      lockedSafetyMode: false,
      audioQuality: 'AUDIO_QUALITY_HIGH',
    },
    request: {
      useSsl: true,
      internalExperimentFlags: [
        { key: 'tv_high_quality_audio', value: 'true' },
        { key: 'html5_audio_quality', value: 'high' },
      ],
    },
  };

  const payload = {
    context,
    videoId,
    contentCheckOk: true,
    racyCheckOk: true,
    playbackContext: {
      contentPlaybackContext: {
        signatureTimestamp: sts || 20732,
        audioQualityPreference: 'AUDIO_QUALITY_HIGH',
        html5Preference: 'HTML5_PREF_WANTS',
      },
    },
  };

  const poToken = await resolvePoToken(poTokenProvider, {
    visitorData: guestVd,
    videoId,
  });
  if (poToken) {
    payload.serviceIntegrityDimensions = { poToken };
  }

  const playerUrl = ['https://www.youtube.com/youtubei/v1/player', '?prettyPrint=false'].join('');
  const res = await fetchValidated(
    playerUrl,
    {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify(payload),
    },
    isAllowedYouTubeApiUrl
  );

  if (!res.ok) {
    const err = new Error(`InnerTube TVHTML5 HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return await readResponseJson(res, MAX_API_BYTES);
}

async function fetchIosPlayer(
  videoId,
  { hl = 'en', gl = 'US', sts = null, signal = null } = {}
) {
  const guestVd = await getGuestVisitorData(false);
  const headers = {
    'Content-Type': 'application/json',
    'X-YouTube-Client-Name': '5',
    'X-YouTube-Client-Version': IOS_CLIENT_VERSION,
    'User-Agent': IOS_USER_AGENT,
  };
  if (guestVd) {
    headers['X-Goog-Visitor-Id'] = guestVd;
  }

  const clientObj = {
    clientName: 'IOS',
    clientVersion: IOS_CLIENT_VERSION,
    deviceMake: 'Apple',
    deviceModel: 'iPhone16,2',
    osName: 'iPhone',
    osVersion: '18.3.2.22D82',
    hl,
    gl,
    ...(guestVd ? { visitorData: guestVd } : {}),
  };

  const payload = {
    context: {
      client: clientObj,
      user: { lockedSafetyMode: false },
    },
    videoId,
    contentCheckOk: true,
    racyCheckOk: true,
  };
  if (sts) {
    payload.playbackContext = {
      contentPlaybackContext: { signatureTimestamp: sts },
    };
  }

  const playerUrl = [
    'https://www.youtube.com/youtubei/v1/player',
    '?prettyPrint=false',
  ].join('');
  const res = await fetchValidated(
    playerUrl,
    {
      method: 'POST',
      headers,
      signal: signal || AbortSignal.timeout(15000),
      body: JSON.stringify(payload),
    },
    isAllowedYouTubeApiUrl
  );

  if (!res.ok) {
    const err = new Error(`InnerTube IOS HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return await readResponseJson(res, MAX_API_BYTES);
}

async function resolveAuthToken(options = {}) {
  if (options.accessToken) {
    return {
      accessToken: options.accessToken,
      profileId: options.profileId || 'explicit',
      fallbackReason: null,
      authFallback: null,
      authFallbackReason: null,
    };
  }
  if (options.profileId || options.userId || options.profileStore) {
    const store = options.profileStore || getDefaultProfileStore();
    const res = await store.resolveAccessToken({
      profileId: options.profileId ?? null,
      userId: options.userId ?? null,
      fallbackToGuest: options.fallbackToGuest !== false,
      fallbackToGuestOnProfileError: Boolean(
        options.fallbackToGuestOnProfileError
      ),
    });
    return {
      accessToken: res?.accessToken || null,
      profileId: res?.profileId || null,
      fallbackReason: res?.fallbackReason || null,
      authFallback: res?.authFallback || null,
      authFallbackReason: res?.authFallbackReason || null,
      ...(res?.revokedProfileId
        ? { revokedProfileId: res.revokedProfileId }
        : {}),
    };
  }
  const token = await getValidTvAccessToken(null);
  return {
    accessToken: token || null,
    profileId: token ? 'legacy' : null,
    fallbackReason: null,
    authFallback: null,
    authFallbackReason: null,
  };
}

function parseNextRelatedItems(data, seedVideoId, limit, includeLive) {
  const items = [];
  const seen = new Set();

  function addItem(item) {
    const vid = item?.videoId;
    if (!vid || !VIDEO_ID_RE.test(vid)) return;
    if (vid === seedVideoId || seen.has(vid)) return;
    const isLive = Boolean(item.isLive);
    if (isLive && !includeLive) return;
    if (items.length >= limit) return;
    seen.add(vid);
    const durText = isLive
      ? item.durationText || 'LIVE'
      : item.durationText || '';
    const durSec = isLive
      ? 0
      : Number(item.durationSec) || parseDurationText(durText);
    items.push({
      videoId: vid,
      url: `https://www.youtube.com/watch?v=${vid}`,
      title: item.title || 'Unknown',
      author: item.author || '',
      durationSec: durSec,
      durationText: durText,
      isLive,
      thumbnail: item.thumbnail || null,
    });
  }

  function hasLiveOverlay(overlays) {
    if (!Array.isArray(overlays)) return false;
    return overlays.some(
      ov => ov?.thumbnailOverlayTimeStatusRenderer?.style === 'LIVE'
    );
  }

  function hasLiveBadge(badges) {
    if (!Array.isArray(badges)) return false;
    return badges.some(b => {
      const mb = b?.metadataBadgeRenderer;
      return (
        mb?.style === 'BADGE_STYLE_TYPE_LIVE_NOW' ||
        String(mb?.label || '').toUpperCase() === 'LIVE'
      );
    });
  }

  function walk(obj, depth = 0) {
    if (
      depth > 64 ||
      !obj ||
      typeof obj !== 'object' ||
      items.length >= limit
    ) {
      return;
    }

    const pvr = obj.playlistPanelVideoRenderer;
    if (pvr && pvr.videoId) {
      if (!pvr.selected) {
        const durText = extractRunsText(pvr.lengthText).trim();
        const isLive =
          durText.toUpperCase() === 'LIVE' ||
          hasLiveBadge(pvr.badges) ||
          hasLiveOverlay(pvr.thumbnailOverlays);
        addItem({
          videoId: pvr.videoId,
          title: extractRunsText(pvr.title) || 'Unknown',
          author:
            extractRunsText(pvr.shortBylineText) ||
            extractRunsText(pvr.longBylineText),
          durationSec: Number(pvr.lengthSeconds || 0),
          durationText: durText,
          isLive,
          thumbnail:
            pvr.thumbnail?.thumbnails?.slice(-1)?.[0]?.url || null,
        });
      }
      return;
    }

    const lvm = obj.lockupViewModel;
    if (lvm && lvm.contentId) {
      const cType = lvm.contentType;
      if (!cType || cType === 'LOCKUP_CONTENT_TYPE_VIDEO') {
        const meta = lvm.metadata?.lockupMetadataViewModel;
        const rows =
          meta?.metadata?.contentMetadataViewModel?.metadataRows || [];
        const author =
          rows[0]?.metadataParts?.[0]?.text?.content || '';
        const img = lvm.contentImage?.thumbnailViewModel;
        const thumb = img?.image?.sources?.slice(-1)?.[0]?.url || null;
        let durText = '';
        let isLive = false;
        for (const ov of img?.overlays || []) {
          const badges =
            ov?.thumbnailBottomOverlayViewModel?.badges ||
            ov?.thumbnailOverlayBadgeViewModel?.thumbnailBadges ||
            [];
          for (const b of badges) {
            const tb = b?.thumbnailBadgeViewModel;
            if (!tb) continue;
            const bText = String(tb.text || '').trim();
            const bStyle = String(tb.badgeStyle || '');
            if (
              bStyle === 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE' ||
              bText.toUpperCase() === 'LIVE'
            ) {
              isLive = true;
            } else if (!durText && /^\d+:\d{2}/.test(bText)) {
              durText = bText;
            }
          }
        }
        addItem({
          videoId: lvm.contentId,
          title: extractRunsText(meta?.title) || 'Unknown',
          author,
          durationText: durText,
          isLive,
          thumbnail: thumb,
        });
      }
      return;
    }

    const tr = obj.tileRenderer;
    if (tr && (tr.contentId || tr.onSelectCommand)) {
      const cType = tr.contentType;
      if (!cType || cType === 'TILE_CONTENT_TYPE_VIDEO') {
        const vid =
          tr.contentId ||
          tr.onSelectCommand?.watchEndpoint?.videoId ||
          '';
        const meta = tr.metadata?.tileMetadataRenderer;
        const lineItem =
          meta?.lines?.[0]?.lineRenderer?.items?.[0]
            ?.lineItemRenderer;
        const header = tr.header?.tileHeaderRenderer;
        const thumb =
          header?.thumbnail?.thumbnails?.slice(-1)?.[0]?.url || null;
        let durText = '';
        let isLive = false;
        for (const ov of header?.thumbnailOverlays || []) {
          const ts = ov?.thumbnailOverlayTimeStatusRenderer;
          if (!ts) continue;
          const tStyle = String(ts.style || '');
          const tText = extractRunsText(ts.text).trim();
          if (tStyle === 'LIVE' || tText.toUpperCase() === 'LIVE') {
            isLive = true;
          } else if (!durText && /^\d+:\d{2}/.test(tText)) {
            durText = tText;
          }
        }
        addItem({
          videoId: vid,
          title: extractRunsText(meta?.title) || 'Unknown',
          author: extractRunsText(lineItem?.text),
          durationText: durText,
          isLive,
          thumbnail: thumb,
        });
      }
      return;
    }

    const cvr = obj.compactVideoRenderer;
    if (cvr && cvr.videoId) {
      const durText = extractRunsText(cvr.lengthText).trim();
      const isLive =
        durText.toUpperCase() === 'LIVE' ||
        hasLiveBadge(cvr.badges) ||
        hasLiveOverlay(cvr.thumbnailOverlays);
      addItem({
        videoId: cvr.videoId,
        title: extractRunsText(cvr.title) || 'Unknown',
        author:
          extractRunsText(cvr.shortBylineText) ||
          extractRunsText(cvr.longBylineText),
        durationText: durText,
        isLive,
        thumbnail:
          cvr.thumbnail?.thumbnails?.slice(-1)?.[0]?.url || null,
      });
      return;
    }

    for (const v of Object.values(obj)) {
      if (Array.isArray(v)) {
        for (const item of v) walk(item, depth + 1);
      } else if (v && typeof v === 'object') {
        walk(v, depth + 1);
      }
    }
  }

  const pl = data?.contents?.twoColumnWatchNextResults?.playlist;
  if (pl) walk(pl, 0);
  walk(data?.contents, 0);
  return items;
}

async function fetchNextEndpoint({
  videoId,
  useRadioMix,
  accessToken = null,
  hl = 'en',
  gl = 'US',
}) {
  const nextUrl = [
    'https://www.youtube.com/youtubei/v1/next',
    '?prettyPrint=false',
  ].join('');
  const isAuthTv = Boolean(accessToken);

  if (isAuthTv) {
    const res = await fetchValidated(
      nextUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-YouTube-Client-Name': '7',
          'X-YouTube-Client-Version': TV_CLIENT_VERSION,
          'Origin': 'https://www.youtube.com',
          'User-Agent': TV_USER_AGENT,
          'Authorization': `Bearer ${accessToken}`,
        },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'TVHTML5',
              clientVersion: TV_CLIENT_VERSION,
              hl,
              gl,
              deviceMake: 'Samsung',
              deviceModel: 'SmartTV',
              deviceCategory: 'TV',
              clientFormFactor: 'LARGE_FORM_FACTOR',
            },
          },
          videoId,
          ...(useRadioMix ? { playlistId: `RD${videoId}` } : {}),
        }),
      },
      isAllowedYouTubeApiUrl
    );
    if (!res.ok) {
      const err = new Error(
        `InnerTube TVHTML5 next HTTP ${res.status}`
      );
      err.status = res.status;
      throw err;
    }
    return await readResponseJson(res, MAX_API_BYTES);
  }

  const guestVd = await getGuestVisitorData(false);
  const res = await fetchValidated(
    nextUrl,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-YouTube-Client-Name': '1',
        'X-YouTube-Client-Version': '2.20260728.01.00',
        ...(guestVd ? { 'X-Goog-Visitor-Id': guestVd } : {}),
        'User-Agent': WEB_USER_AGENT,
      },
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: '2.20260728.01.00',
            hl,
            gl,
            ...(guestVd ? { visitorData: guestVd } : {}),
          },
        },
        videoId,
        ...(useRadioMix ? { playlistId: `RD${videoId}` } : {}),
      }),
    },
    isAllowedYouTubeApiUrl
  );
  if (!res.ok) {
    throw new Error(`InnerTube WEB next HTTP ${res.status}`);
  }
  return await readResponseJson(res, MAX_API_BYTES);
}

async function getRelatedVideos(videoIdOrQuery, options = {}) {
  const normalizedInput = String(videoIdOrQuery || '').trim();
  const safeLimit = clampLimit(options.limit, 20, 1, 50);
  const includeLive = Boolean(options.includeLive);
  const useRadioMix = options.useRadioMix !== false;
  const hasAuthOpts = Boolean(
    options.profileId || options.userId || options.accessToken
  );
  const wantPersonalized =
    !options.guest &&
    (options.personalized !== undefined
      ? Boolean(options.personalized)
      : hasAuthOpts);

  let videoId = extractVideoId(normalizedInput);
  if (!videoId) {
    const searchRes = await searchVideos(normalizedInput, 1);
    if (!searchRes.length) {
      throw new Error(
        `Could not resolve video for "${normalizedInput}"`
      );
    }
    videoId = searchRes[0].videoId;
  }

  let usedAuth = false;
  let usedProfileId = null;
  let authFallback = null;
  let authFallbackReason = null;
  let items = [];
  const fallbackOnProfileErr = Boolean(
    options.fallbackToGuestOnProfileError
  );

  if (wantPersonalized) {
    let authInfo = null;
    try {
      authInfo = await resolveAuthToken(options);
    } catch (err) {
      if (
        !fallbackOnProfileErr &&
        options.fallbackToGuest === false
      ) {
        throw err;
      }
      if (fallbackOnProfileErr) {
        authFallback = 'guest';
        authFallbackReason = err?.code || 'PROFILE_ERROR';
      }
    }
    if (authInfo?.authFallback === 'guest') {
      authFallback = 'guest';
      authFallbackReason =
        authInfo.authFallbackReason ||
        authInfo.fallbackReason ||
        'PROFILE_ERROR';
    }
    if (authInfo?.accessToken) {
      try {
        const tvData = await fetchNextEndpoint({
          videoId,
          useRadioMix,
          accessToken: authInfo.accessToken,
          hl: options.hl || 'en',
          gl: options.gl || 'US',
        });
        items = parseNextRelatedItems(
          tvData,
          videoId,
          safeLimit,
          includeLive
        );
        if (items.length > 0) {
          usedAuth = true;
          usedProfileId = authInfo.profileId || null;
          authFallback = null;
          authFallbackReason = null;
        }
      } catch (e) {
        items = [];
        if (fallbackOnProfileErr && e?.status === 401) {
          authFallback = 'guest';
          authFallbackReason = 'LOGIN_REQUIRED';
        }
      }
    }
  }

  if (items.length === 0) {
    const webData = await fetchNextEndpoint({
      videoId,
      useRadioMix,
      accessToken: null,
      hl: options.hl || 'en',
      gl: options.gl || 'US',
    });
    items = parseNextRelatedItems(
      webData,
      videoId,
      safeLimit,
      includeLive
    );
    if (items.length === 0 && useRadioMix) {
      const plainData = await fetchNextEndpoint({
        videoId,
        useRadioMix: false,
        accessToken: null,
        hl: options.hl || 'en',
        gl: options.gl || 'US',
      });
      items = parseNextRelatedItems(
        plainData,
        videoId,
        safeLimit,
        includeLive
      );
    }
  }

  return {
    seedVideoId: videoId,
    personalized: usedAuth,
    profileId: usedProfileId,
    authFallback,
    authFallbackReason: authFallback ? authFallbackReason : null,
    count: items.length,
    items,
  };
}

async function fetchOembedMeta(videoId) {
  try {
    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const oembedUrl = [
      'https://www.youtube.com/oembed?url=',
      encodeURIComponent(watchUrl),
      '&format=json',
    ].join('');
    const res = await fetchValidated(
      oembedUrl,
      { signal: AbortSignal.timeout(10000) },
      isAllowedYouTubeApiUrl
    );
    if (res.ok) {
      return await readResponseJson(res, MAX_API_BYTES);
    }
  } catch (e) {}
  return null;
}

const CONTEXT_CACHE_TTL_MS = 60 * 1000;
const MAX_CONTEXT_CACHE = 64;
const sabrContextCache = new Map();
let contextCacheHits = 0;
let contextCacheMisses = 0;
const profileStoreIds = new WeakMap();
let nextProfileStoreId = 1;

function getStoreTag(store) {
  if (!store || typeof store !== 'object') return 'def';
  let id = profileStoreIds.get(store);
  if (!id) {
    id = nextProfileStoreId++;
    profileStoreIds.set(store, id);
  }
  return `s${id}`;
}

function pickAudioItag(audioFmts, itag) {
  return (
    audioFmts.find(
      f =>
        f.itag === itag &&
        !String(f.xtags || '').includes('drc') &&
        f.audioTrack?.audioIsDefault !== false
    ) ||
    audioFmts.find(
      f => f.itag === itag && !String(f.xtags || '').includes('drc')
    ) ||
    audioFmts.find(f => f.itag === itag) ||
    null
  );
}

function pickBestAudioFormat(
  allFormats,
  { requestedItag = null, webmOnly = false } = {}
) {
  const audioFmts = (allFormats || []).filter(f =>
    (f.mimeType || '').includes('audio/')
  );
  if (!webmOnly && requestedItag === 140) {
    return (
      pickAudioItag(audioFmts, 140) || pickAudioItag(audioFmts, 139)
    );
  }
  if (!webmOnly && requestedItag === 139) {
    return (
      pickAudioItag(audioFmts, 139) || pickAudioItag(audioFmts, 140)
    );
  }
  const opusOrder =
    requestedItag === 250
      ? [250, 251, 249]
      : requestedItag === 249
        ? [249, 250, 251]
        : [251, 250, 249];
  for (const itag of opusOrder) {
    const found = pickAudioItag(audioFmts, itag);
    if (found) return found;
  }
  if (!webmOnly) {
    return (
      pickAudioItag(audioFmts, 140) || pickAudioItag(audioFmts, 139)
    );
  }
  return null;
}

function isMp4AudioFormat(fmt) {
  const mime = String(fmt?.mimeType || '');
  if (mime) return mime.includes('mp4');
  const itag = Number(fmt?.itag || 0);
  return itag === 141 || itag === 140 || itag === 139;
}

function extractUstreamerConfig(playerData) {
  return (
    playerData?.streamingData?.ustreamerConfig ||
    playerData?.playerConfig?.mediaCommonConfig
      ?.mediaUstreamerRequestConfig?.videoPlaybackUstreamerConfig ||
    null
  );
}

function isHardPlayabilityCode(code) {
  return (
    code === PLAYABILITY_CODES.AGE_RESTRICTED_LOGIN_REQUIRED ||
    code === PLAYABILITY_CODES.MEMBERS_ONLY ||
    code === PLAYABILITY_CODES.PRIVATE_VIDEO ||
    code === PLAYABILITY_CODES.REGION_BLOCKED ||
    code === PLAYABILITY_CODES.LIVE_OFFLINE ||
    code === PLAYABILITY_CODES.UNAVAILABLE
  );
}

function buildPlayabilityError(ps, videoId, authInfo = null) {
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
    reason: 'Missing streamingData',
    requiresLogin: false,
    skipRecommended: true,
    ...extra,
  });
}

function clearContextCache() {
  sabrContextCache.clear();
  contextCacheHits = 0;
  contextCacheMisses = 0;
  lastGuestRotateAt = 0;
}

function getContextCacheStats() {
  const total = contextCacheHits + contextCacheMisses;
  return {
    size: sabrContextCache.size,
    maxSize: MAX_CONTEXT_CACHE,
    hits: contextCacheHits,
    misses: contextCacheMisses,
    hitRate: total > 0 ? contextCacheHits / total : 0,
    guestPoolSize: guestVisitorPool.length,
  };
}

function getCachedContext(key) {
  const entry = sabrContextCache.get(key);
  if (!entry) {
    contextCacheMisses++;
    return null;
  }
  if (Date.now() - entry.ts > CONTEXT_CACHE_TTL_MS) {
    sabrContextCache.delete(key);
    contextCacheMisses++;
    return null;
  }
  sabrContextCache.delete(key);
  sabrContextCache.set(key, entry);
  contextCacheHits++;
  return entry.value;
}

function lookupCachedContext(primaryKey, secondaryKey) {
  if (!primaryKey && !secondaryKey) return null;
  if (primaryKey && sabrContextCache.has(primaryKey)) {
    return getCachedContext(primaryKey);
  }
  if (
    secondaryKey &&
    secondaryKey !== primaryKey &&
    sabrContextCache.has(secondaryKey)
  ) {
    return getCachedContext(secondaryKey);
  }
  contextCacheMisses++;
  return null;
}

async function fetchGuestTvPlayerWithRetry(
  videoId,
  { sts, poTokenProvider } = {}
) {
  const guestVd = await getGuestVisitorData(false);
  let guestData = await fetchTvPlayer(videoId, {
    guest: true,
    sts,
    visitorData: guestVd,
    poTokenProvider,
  });
  if (
    guestData?.playabilityStatus?.status !== 'OK' ||
    !guestData.streamingData
  ) {
    const ps = guestData?.playabilityStatus;
    if (isNonAgeLoginRequired(ps, videoId)) {
      const rotated = await rotateGuestVisitorData(guestVd);
      if (rotated.didRotate) {
        guestData = await fetchTvPlayer(videoId, {
          guest: true,
          sts,
          visitorData: rotated.token,
          poTokenProvider,
        });
      }
    } else {
      const firstCls = classifyPlayability(ps, videoId);
      if (!firstCls || !isHardPlayabilityCode(firstCls.code)) {
        const freshVd = await getGuestVisitorData(true);
        guestData = await fetchTvPlayer(videoId, {
          guest: true,
          sts,
          visitorData: freshVd,
          poTokenProvider,
        });
      }
    }
  }
  return guestData;
}

async function tryGuestFallbackProfiles(
  videoId,
  fallbackProfileIds,
  { sts, profileStore = null, poTokenProvider = undefined } = {}
) {
  if (!fallbackProfileIds || fallbackProfileIds.length === 0) {
    return null;
  }
  const store = profileStore || getDefaultProfileStore();
  for (const fbProfileId of fallbackProfileIds) {
    let fbAuth = null;
    try {
      fbAuth = await store.resolveAccessToken({
        profileId: fbProfileId,
        fallbackToGuest: false,
        fallbackToGuestOnProfileError: true,
      });
    } catch (e) {
      continue;
    }
    if (!fbAuth?.accessToken) continue;
    try {
      const fbData = await fetchTvPlayer(videoId, {
        guest: false,
        accessToken: fbAuth.accessToken,
        sts,
        poTokenProvider,
      });
      if (
        fbData?.playabilityStatus?.status === 'OK' &&
        fbData.streamingData
      ) {
        return {
          data: fbData,
          profileId: fbAuth.profileId || fbProfileId,
        };
      }
    } catch (e) {
      continue;
    }
  }
  return null;
}

function setCachedContext(key, value) {
  if (sabrContextCache.has(key)) {
    sabrContextCache.delete(key);
  } else if (sabrContextCache.size >= MAX_CONTEXT_CACHE) {
    const oldest = sabrContextCache.keys().next().value;
    if (oldest !== undefined) sabrContextCache.delete(oldest);
  }
  sabrContextCache.set(key, { value, ts: Date.now() });
}

function formatResolvedContext({
  videoId,
  vd,
  oembed,
  fmt,
  sabrUrl,
  ustreamerConfig,
  isGuest,
  mode = null,
  profileId = null,
  authFallback = null,
  authFallbackReason = null,
}) {
  const approxDur = Number(fmt.approxDurationMs || 0);
  const lengthSec = Number(vd.lengthSeconds || 0);
  const thumbs = vd.thumbnail?.thumbnails;
  const fallbackThumb = oembed?.thumbnail_url || null;
  const isMp4 = isMp4AudioFormat(fmt);
  const container = isMp4 ? 'mp4' : 'webm';
  const defaultMime = isMp4
    ? 'audio/mp4; codecs="mp4a.40.2"'
    : 'audio/webm; codecs="opus"';
  const isHq = fmt.itag === 774 || fmt.itag === 141;
  const resolvedMode =
    mode ||
    (isGuest
      ? isMp4
        ? 'TV_GUEST_SABR_140'
        : 'TV_GUEST_SABR_251'
      : fmt.itag === 141
        ? 'TV_PREMIUM_SABR_141'
        : 'TV_PREMIUM_SABR_774');
  return {
    videoId,
    title: vd.title || oembed?.title || 'YouTube Audio',
    author: vd.author || oembed?.author_name || '',
    durationSec: lengthSec || Math.round(approxDur / 1000),
    durationMs: approxDur || lengthSec * 1000,
    isLive: Boolean(vd.isLive),
    thumbnail: thumbs?.slice(-1)?.[0]?.url || fallbackThumb,
    itag: fmt.itag,
    container,
    mimeType: fmt.mimeType || defaultMime,
    bitrate:
      fmt.averageBitrate || fmt.bitrate || (isHq ? 256000 : 135000),
    contentLength: Number(fmt.contentLength || 0),
    sampleRate: Number(fmt.audioSampleRate || (isMp4 ? 44100 : 48000)),
    channels: Number(fmt.audioChannels || 2),
    isGuest,
    profileId: isGuest ? null : (profileId || null),
    authFallback: authFallback || null,
    authFallbackReason: authFallback
      ? authFallbackReason || null
      : null,
    mode: resolvedMode,
    format: fmt,
    sabrUrl,
    ustreamerConfig,
    clientVersion: TV_CLIENT_VERSION,
  };
}

/**
 * Resolves the SABR UMP streaming context and format metadata for a video.
 * - For guest=true or guest-tier itags (251/250/249/140/139): uses Guest
 *   TVHTML5 first, with auth fallback only if Guest hits age/login gates.
 * - For auto/774/141 with auth: tries 774 then 141 (unless webmOnly),
 *   falling back to Guest 251/250/249 -> 140/139 or auth fallback.
 */
async function resolveSabrContext(videoIdOrQuery, options = {}) {
  const normalizedInput = String(videoIdOrQuery || '').trim();
  const requestedItag = options.itag ? Number(options.itag) : null;
  const explicitGuest = Boolean(options.guest);
  const webmOnly = Boolean(options.webmOnly);
  const isGuestTierItag =
    requestedItag === 251 ||
    requestedItag === 250 ||
    requestedItag === 249 ||
    requestedItag === 140 ||
    requestedItag === 139;
  const wantGuestFirst = explicitGuest || isGuestTierItag;
  const hasProfileOpts = Boolean(
    options.profileId || options.userId || options.profileStore
  );
  const itagTag = requestedItag || 'auto';
  const modeTag = wantGuestFirst
    ? explicitGuest
      ? 'guest'
      : 'std'
    : options.strictHq
      ? 'auth-strict'
      : 'auth';
  const wTag = webmOnly ? 'w1' : 'w0';

  const fbTag = options.fallbackToGuest !== false ? '1' : '0';
  const fallbackOnProfileErr = Boolean(
    options.fallbackToGuestOnProfileError
  );
  const feTag = fallbackOnProfileErr ? 'fe1' : 'fe0';
  const fallbackProfileIds = resolveFallbackProfileIds(
    options.guestFallbackProfileId
  );
  const storeTag = getStoreTag(options.profileStore);
  const gfbTag =
    fallbackProfileIds.length > 0
      ? `gfb:${storeTag}:${fallbackProfileIds.join(',')}`
      : 'gfb0';
  let profileKey = null;
  if (!options.accessToken) {
    if (explicitGuest) {
      profileKey = 'guest';
    } else if (options.profileId) {
      profileKey = `${storeTag}:prof:${options.profileId}:fb${fbTag}`;
    } else if (options.userId) {
      profileKey = `${storeTag}:user:${options.userId}:fb${fbTag}`;
    } else if (options.profileStore) {
      profileKey = `${storeTag}:guest`;
    } else {
      profileKey = 'legacy';
    }
  }

  const keySuffix = profileKey
    ? [itagTag, modeTag, wTag, profileKey, feTag, gfbTag].join('|')
    : null;
  const extractedId = extractVideoId(normalizedInput);
  const inputCacheKey = keySuffix
    ? `${normalizedInput}|${keySuffix}`
    : null;
  const idCacheKey =
    keySuffix && extractedId ? `${extractedId}|${keySuffix}` : null;

  if (!options.forceRefresh && keySuffix) {
    const cached = lookupCachedContext(idCacheKey, inputCacheKey);
    if (cached) {
      return { ...cached };
    }
  }

  let videoId = extractedId;
  if (!videoId) {
    const searchRes = await searchVideos(normalizedInput, 1);
    if (!searchRes.length) {
      throw new Error(
        `Could not resolve video for "${normalizedInput}"`
      );
    }
    videoId = searchRes[0].videoId;
  }

  const oembedPromise = fetchOembedMeta(videoId);
  const playerCtx = await getPlayerContext(false);
  const sts = playerCtx?.sts || 20732;

  let authFallback = null;
  let authFallbackReason = null;
  let authInfo = explicitGuest
    ? {
        accessToken: null,
        profileId: null,
        fallbackReason: null,
        authFallback: null,
        authFallbackReason: null,
      }
    : null;
  if (
    !explicitGuest &&
    (!wantGuestFirst ||
      (hasProfileOpts && options.fallbackToGuest === false))
  ) {
    authInfo = await resolveAuthToken(options);
    if (authInfo?.authFallback === 'guest') {
      authFallback = 'guest';
      authFallbackReason =
        authInfo.authFallbackReason ||
        authInfo.fallbackReason ||
        'PROFILE_ERROR';
    }
  }
  const tvToken = authInfo?.accessToken || null;

  const storeAndReturn = ctx => {
    if (keySuffix) {
      const resolvedIdKey = `${videoId}|${keySuffix}`;
      setCachedContext(resolvedIdKey, ctx);
      if (inputCacheKey && inputCacheKey !== resolvedIdKey) {
        setCachedContext(inputCacheKey, ctx);
      }
    }
    return { ...ctx };
  };

  let authFallbackData = null;
  const wantStrictHq =
    options.strictHq &&
    (requestedItag === 774 || requestedItag === 141);

  // 1. If TV OAuth token is present and user wants 774/141/'auto',
  // check authenticated TVHTML5 for Premium HQ and keep fallback audio
  if (tvToken && !wantGuestFirst) {
    try {
      const authData = await fetchTvPlayer(videoId, {
        guest: false,
        accessToken: tvToken,
        sts,
        poTokenProvider: options.poTokenProvider,
      });
      if (
        authData?.playabilityStatus?.status === 'OK' &&
        authData.streamingData
      ) {
        const allFormats = authData.streamingData.adaptiveFormats || [];
        const audioFmts = allFormats.filter(f =>
          (f.mimeType || '').includes('audio/')
        );
        const fmt774 = pickAudioItag(audioFmts, 774);
        const fmt141 = webmOnly ? null : pickAudioItag(audioFmts, 141);
        let chosenHq = null;
        if (requestedItag === 774) {
          chosenHq = fmt774;
        } else if (requestedItag === 141) {
          chosenHq = fmt141;
        } else {
          chosenHq = fmt774 || fmt141;
        }

        const sabrUrl = authData.streamingData.serverAbrStreamingUrl;
        const ustreamerConfig = extractUstreamerConfig(authData);

        if (chosenHq && sabrUrl && ustreamerConfig) {
          const vd = authData.videoDetails || {};
          const oembed =
            !vd.title || !vd.author ? await oembedPromise : null;
          const hqMode =
            chosenHq.itag === 141
              ? 'TV_PREMIUM_SABR_141'
              : 'TV_PREMIUM_SABR_774';
          return storeAndReturn(
            formatResolvedContext({
              videoId,
              vd,
              oembed,
              fmt: chosenHq,
              sabrUrl,
              ustreamerConfig,
              isGuest: false,
              mode: hqMode,
              profileId: authInfo.profileId,
            })
          );
        }

        const authAudio = pickBestAudioFormat(allFormats, {
          requestedItag: isGuestTierItag ? requestedItag : null,
          webmOnly,
        });
        if (authAudio && sabrUrl && ustreamerConfig) {
          authFallbackData = {
            data: authData,
            fmt: authAudio,
            sabrUrl,
            ustreamerConfig,
          };
        }
      } else if (
        fallbackOnProfileErr &&
        isNonAgeLoginRequired(authData?.playabilityStatus, videoId)
      ) {
        authFallback = 'guest';
        authFallbackReason = 'LOGIN_REQUIRED';
      }
    } catch (e) {
      if (wantStrictHq) {
        throw e;
      }
      if (fallbackOnProfileErr && e?.status === 401) {
        authFallback = 'guest';
        authFallbackReason = 'LOGIN_REQUIRED';
      }
    }

    if (wantStrictHq) {
      const codeTag =
        requestedItag === 141 ? 'NO_141_STREAM' : 'NO_774_STREAM';
      throw new Error(
        `${codeTag}: No ITAG ${requestedItag} for ${videoId}`
      );
    }
  } else if (wantStrictHq) {
    throw new Error(
      'NO_TV_TOKEN: Run ytdlm auth login for ITAG ' + requestedItag
    );
  }

  // 2. Resolve via Anonymous Guest TVHTML5 (251/250/249 -> 140/139)
  const guestData = await fetchGuestTvPlayerWithRetry(videoId, {
    sts,
    poTokenProvider: options.poTokenProvider,
  });

  const guestPlayable =
    guestData?.playabilityStatus?.status === 'OK' &&
    Boolean(guestData.streamingData);
  const guestAudio = guestPlayable
    ? pickBestAudioFormat(guestData.streamingData.adaptiveFormats, {
        requestedItag: isGuestTierItag ? requestedItag : null,
        webmOnly,
      })
    : null;
  const guestSabrUrl = guestPlayable
    ? guestData.streamingData.serverAbrStreamingUrl
    : null;
  const guestUcfg = guestPlayable
    ? extractUstreamerConfig(guestData)
    : null;

  if (guestPlayable && guestAudio && guestSabrUrl && guestUcfg) {
    const vd = guestData.videoDetails || {};
    const oembed =
      !vd.title || !vd.author ? await oembedPromise : null;
    const guestMode = isMp4AudioFormat(guestAudio)
      ? 'TV_GUEST_SABR_140'
      : 'TV_GUEST_SABR_251';
    return storeAndReturn(
      formatResolvedContext({
        videoId,
        vd,
        oembed,
        fmt: guestAudio,
        sabrUrl: guestSabrUrl,
        ustreamerConfig: guestUcfg,
        isGuest: true,
        mode: guestMode,
        profileId: null,
        authFallback,
        authFallbackReason,
      })
    );
  }

  // 2.5 Guest bot-check LOGIN_REQUIRED rescue via fallback profile(s)
  if (
    !guestPlayable &&
    fallbackProfileIds.length > 0 &&
    isNonAgeLoginRequired(guestData?.playabilityStatus, videoId)
  ) {
    const rescued = await tryGuestFallbackProfiles(
      videoId,
      fallbackProfileIds,
      {
        sts,
        profileStore: options.profileStore || null,
        poTokenProvider: options.poTokenProvider,
      }
    );
    if (rescued) {
      const fbAudio = pickBestAudioFormat(
        rescued.data.streamingData.adaptiveFormats,
        {
          requestedItag: isGuestTierItag ? requestedItag : null,
          webmOnly,
        }
      );
      const fbSabrUrl =
        rescued.data.streamingData.serverAbrStreamingUrl;
      const fbUcfg = extractUstreamerConfig(rescued.data);
      if (fbAudio && fbSabrUrl && fbUcfg) {
        const vd = rescued.data.videoDetails || {};
        const oembed =
          !vd.title || !vd.author ? await oembedPromise : null;
        return storeAndReturn(
          formatResolvedContext({
            videoId,
            vd,
            oembed,
            fmt: fbAudio,
            sabrUrl: fbSabrUrl,
            ustreamerConfig: fbUcfg,
            isGuest: false,
            mode: `TV_AUTH_SABR_${fbAudio.itag}`,
            profileId: rescued.profileId,
            authFallback: 'profile',
            authFallbackReason: 'GUEST_LOGIN_REQUIRED',
          })
        );
      }
    }
  }

  // 3. Guest failed (e.g. age-restricted / members-only / bot-check):
  // allow authenticated fallback when not explicitly guest-only
  if (!authFallbackData && !explicitGuest && wantGuestFirst) {
    if (!authInfo) {
      authInfo = await resolveAuthToken(options);
    }
    if (authInfo?.accessToken) {
      try {
        const authData = await fetchTvPlayer(videoId, {
          guest: false,
          accessToken: authInfo.accessToken,
          sts,
          poTokenProvider: options.poTokenProvider,
        });
        if (
          authData?.playabilityStatus?.status === 'OK' &&
          authData.streamingData
        ) {
          const authAudio = pickBestAudioFormat(
            authData.streamingData.adaptiveFormats,
            {
              requestedItag: isGuestTierItag ? requestedItag : null,
              webmOnly,
            }
          );
          const aSabrUrl = authData.streamingData.serverAbrStreamingUrl;
          const aUcfg = extractUstreamerConfig(authData);
          if (authAudio && aSabrUrl && aUcfg) {
            authFallbackData = {
              data: authData,
              fmt: authAudio,
              sabrUrl: aSabrUrl,
              ustreamerConfig: aUcfg,
            };
          }
        }
      } catch (e) {
        // Fall through to throw PlayabilityError below
      }
    }
  }

  if (authFallbackData) {
    const vd = authFallbackData.data.videoDetails || {};
    const oembed =
      !vd.title || !vd.author ? await oembedPromise : null;
    return storeAndReturn(
      formatResolvedContext({
        videoId,
        vd,
        oembed,
        fmt: authFallbackData.fmt,
        sabrUrl: authFallbackData.sabrUrl,
        ustreamerConfig: authFallbackData.ustreamerConfig,
        isGuest: false,
        mode: `TV_AUTH_SABR_${authFallbackData.fmt.itag}`,
        profileId: authInfo?.profileId || null,
      })
    );
  }

  if (!guestPlayable) {
    throw buildPlayabilityError(
      guestData?.playabilityStatus,
      videoId,
      authInfo
    );
  }
  if (!guestAudio) {
    throw new Error(`No audio format found for ${videoId}`);
  }
  throw new Error(`Missing SABR context for ${videoId}`);
}

/**
 * Resolves full adaptive video/audio formats, captions, and SABR context.
 * Uses authenticated TVHTML5 when a TV OAuth token is available (unlocking
 * Premium high-bitrate video & 774/141 audio), or Anonymous Guest TVHTML5.
 */
async function resolveMediaFormats(videoIdOrQuery, options = {}) {
  const normalizedInput = String(videoIdOrQuery || '').trim();
  const forceGuest = Boolean(options.guest);
  let videoId = extractVideoId(normalizedInput);
  if (!videoId) {
    const searchRes = await searchVideos(normalizedInput, 1);
    if (!searchRes.length) {
      throw new Error(
        `Could not resolve video for "${normalizedInput}"`
      );
    }
    videoId = searchRes[0].videoId;
  }

  const oembedPromise = fetchOembedMeta(videoId);
  const playerCtx = await getPlayerContext(false);
  const sts = playerCtx?.sts || 20732;
  const fallbackOnProfileErr = Boolean(
    options.fallbackToGuestOnProfileError
  );
  const fallbackProfileIds = resolveFallbackProfileIds(
    options.guestFallbackProfileId
  );
  const authInfo = !forceGuest
    ? await resolveAuthToken(options)
    : {
        accessToken: null,
        profileId: null,
        fallbackReason: null,
        authFallback: null,
        authFallbackReason: null,
      };
  const tvToken = authInfo.accessToken;

  let playerData = null;
  let isGuest = true;
  let profileId = null;
  let authFallback = null;
  let authFallbackReason = null;

  if (authInfo?.authFallback === 'guest') {
    authFallback = 'guest';
    authFallbackReason =
      authInfo.authFallbackReason ||
      authInfo.fallbackReason ||
      'PROFILE_ERROR';
  }

  if (tvToken && !forceGuest) {
    try {
      const authData = await fetchTvPlayer(videoId, {
        guest: false,
        accessToken: tvToken,
        sts,
        poTokenProvider: options.poTokenProvider,
      });
      if (
        authData?.playabilityStatus?.status === 'OK' &&
        authData.streamingData
      ) {
        playerData = authData;
        isGuest = false;
        profileId = authInfo.profileId || null;
        authFallback = null;
        authFallbackReason = null;
      } else if (
        fallbackOnProfileErr &&
        isNonAgeLoginRequired(authData?.playabilityStatus, videoId)
      ) {
        authFallback = 'guest';
        authFallbackReason = 'LOGIN_REQUIRED';
      }
    } catch (e) {
      if (fallbackOnProfileErr && e?.status === 401) {
        authFallback = 'guest';
        authFallbackReason = 'LOGIN_REQUIRED';
      }
    }
  }

  if (!playerData) {
    const guestData = await fetchGuestTvPlayerWithRetry(videoId, {
      sts,
      poTokenProvider: options.poTokenProvider,
    });
    if (
      guestData?.playabilityStatus?.status !== 'OK' ||
      !guestData.streamingData
    ) {
      if (
        fallbackProfileIds.length > 0 &&
        isNonAgeLoginRequired(guestData?.playabilityStatus, videoId)
      ) {
        const rescued = await tryGuestFallbackProfiles(
          videoId,
          fallbackProfileIds,
          {
            sts,
            profileStore: options.profileStore || null,
            poTokenProvider: options.poTokenProvider,
          }
        );
        if (rescued) {
          playerData = rescued.data;
          isGuest = false;
          profileId = rescued.profileId;
          authFallback = 'profile';
          authFallbackReason = 'GUEST_LOGIN_REQUIRED';
        }
      }
      if (!playerData) {
        throw buildPlayabilityError(
          guestData?.playabilityStatus,
          videoId,
          authInfo
        );
      }
    } else {
      playerData = guestData;
      isGuest = true;
      profileId = null;
    }
  }

  const allFormats = playerData.streamingData.adaptiveFormats || [];
  const videoFormats = allFormats
    .filter(f => String(f.mimeType || '').includes('video/'))
    .sort((a, b) => {
      const hDiff = (Number(b.height) || 0) - (Number(a.height) || 0);
      if (hDiff !== 0) return hDiff;
      const fpsDiff = (Number(b.fps) || 0) - (Number(a.fps) || 0);
      if (fpsDiff !== 0) return fpsDiff;
      return (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
    });
  const audioFormats = allFormats
    .filter(f => String(f.mimeType || '').includes('audio/'))
    .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));

  const sabrUrl = playerData.streamingData.serverAbrStreamingUrl || null;
  const ustreamerConfig = extractUstreamerConfig(playerData);

  const vd = playerData.videoDetails || {};
  const oembed = !vd.title || !vd.author ? await oembedPromise : null;
  const thumbs = vd.thumbnail?.thumbnails;
  const captions = (
    playerData.captions?.playerCaptionsTracklistRenderer
      ?.captionTracks || []
  ).map(c => ({
    languageCode: c.languageCode,
    name:
      c.name?.simpleText || c.name?.runs?.[0]?.text || c.languageCode,
    kind: c.kind || 'standard',
    isAutoGenerated: c.kind === 'asr',
    baseUrl: c.baseUrl,
  }));

  const hasPremiumAudio = audioFormats.some(
    f => f.itag === 774 || f.itag === 141
  );
  const hasPremiumVideo = videoFormats.some(
    f =>
      f.itag === 356 ||
      f.itag === 616 ||
      /premium/i.test(String(f.qualityLabel || ''))
  );
  const mf = playerData.microformat?.playerMicroformatRenderer || {};
  const durationSec = Number(vd.lengthSeconds || 0);
  const description = vd.shortDescription || '';

  return {
    videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    title: vd.title || oembed?.title || 'YouTube Video',
    author: vd.author || oembed?.author_name || '',
    channelId: vd.channelId || null,
    durationSec,
    durationMs: durationSec * 1000,
    isLive: Boolean(vd.isLive),
    viewCount: vd.viewCount ? Number(vd.viewCount) : null,
    publishDate: mf.publishDate || null,
    uploadDate: mf.uploadDate || null,
    category: mf.category || null,
    description,
    chapters: parseChapters(description, durationSec),
    keywords: Array.isArray(vd.keywords) ? vd.keywords : [],
    thumbnail:
      thumbs?.slice(-1)?.[0]?.url || oembed?.thumbnail_url || null,
    isGuest,
    profileId,
    authFallback,
    authFallbackReason: authFallback ? authFallbackReason : null,
    hasPremiumAudio,
    hasPremiumVideo,
    videoFormats,
    audioFormats,
    captions,
    sabrUrl,
    ustreamerConfig,
    clientVersion: TV_CLIENT_VERSION,
  };
}

module.exports = {
  PLAYABILITY_CODES,
  PlayabilityError,
  classifyPlayability,
  extractVideoId,
  extractPlaylistId,
  parseDurationText,
  parseChapters,
  sanitizeFilename,
  getGuestVisitorData,
  evictGuestVisitorData,
  setPoTokenProvider,
  resolveFallbackProfileIds,
  isNonAgeLoginRequired,
  loadStoredAuth,
  saveStoredAuth,
  clearStoredAuth,
  requestTvDeviceCode,
  pollTvDeviceToken,
  getValidTvAccessToken,
  resolveAuthToken,
  fetchTvPlayer,
  fetchIosPlayer,
  searchVideos,
  getPlaylist,
  getRelatedVideos,
  resolveSabrContext,
  resolveMediaFormats,
  clearContextCache,
  getContextCacheStats,
};
