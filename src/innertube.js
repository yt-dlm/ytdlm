'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { getPlayerContext } = require('./decipher');
const {
  fetchValidated,
  readResponseText,
  readResponseJson,
  isAllowedYouTubeApiUrl,
} = require('./http-safe');

const MAX_API_BYTES = 10 * 1024 * 1024;
const WIN_RESERVED_NAME_RE =
  /^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(\.|$)/i;

const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
const TV_CLIENT_VERSION = '7.20260728.17.00';
const TV_USER_AGENT = [
  'Mozilla/5.0 (SMART-TV; Linux; Tizen 5.0)',
  'AppleWebKit/538.1 (KHTML, like Gecko)',
  'Version/5.0 TV Safari/538.1',
].join(' ');

const WEB_USER_AGENT = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  'AppleWebKit/537.36',
].join(' ');

// Official YouTube on TV public OAuth 2.0 application credentials
// Publicly embedded across standard YouTube TV clients & open-source players
const TV_CLIENT_ID =
  process.env.YTDLM_OAUTH_CLIENT_ID ||
  [
    '861556708454-d6dlm3lh05idd8npek18',
    'k6be8ba3oc68.apps.googleusercontent.com',
  ].join('');

const TV_CLIENT_SECRET =
  process.env.YTDLM_OAUTH_CLIENT_SECRET ||
  'SboVhoG9s0rNafixCSGGKXAT';

const TV_OAUTH = {
  clientId: TV_CLIENT_ID,
  clientSecret: TV_CLIENT_SECRET,
  scope: [
    'http://gdata.youtube.com',
    'https://www.googleapis.com/auth/youtube-paid-content',
  ].join(' '),
};

const CONFIG_DIR = process.env.YTDLM_CONFIG_DIR || path.join(os.homedir(), '.ytdlm');
const AUTH_FILE = path.join(CONFIG_DIR, 'auth.json');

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
const guestVisitorPool = [];
let guestPoolRoundRobin = 0;

async function fetchFreshGuestVisitorData() {
  try {
    const resp = await fetchValidated(
      'https://www.youtube.com/sw.js_data',
      {
        method: 'GET',
        headers: {
          'User-Agent': TV_USER_AGENT,
          'Cache-Control': 'no-cache',
        },
        signal: AbortSignal.timeout(8000),
      },
      isAllowedYouTubeApiUrl
    );
    if (resp.ok) {
      const text = await readResponseText(resp, MAX_API_BYTES);
      const m = text.match(/(Cg[st][a-zA-Z0-9_-]+)/);
      if (m && m[1]) {
        const token = m[1];
        guestVisitorPool.push({ token, ts: Date.now() });
        while (guestVisitorPool.length > GUEST_POOL_MAX) {
          guestVisitorPool.shift();
        }
        return token;
      }
    }
  } catch (e) {}
  return null;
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
  } catch (e) {}
}

function clearStoredAuth() {
  try {
    if (fs.existsSync(AUTH_FILE)) fs.unlinkSync(AUTH_FILE);
  } catch (e) {}
}

async function requestTvDeviceCode() {
  const res = await fetchValidated(
    'https://www.youtube.com/o/oauth2/device/code',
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
      'https://www.youtube.com/o/oauth2/token',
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
      'https://www.youtube.com/o/oauth2/token',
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
async function fetchTvPlayer(videoId, { guest = true, accessToken = null, sts = 20732, hl = 'vi', gl = 'VN' } = {}) {
  const isGuest = Boolean(guest || !accessToken);
  const guestVd = isGuest ? await getGuestVisitorData(false) : null;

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
    throw new Error(`InnerTube TVHTML5 HTTP ${res.status}`);
  }
  return await readResponseJson(res, MAX_API_BYTES);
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

function clearContextCache() {
  sabrContextCache.clear();
}

function getCachedContext(key) {
  const entry = sabrContextCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > CONTEXT_CACHE_TTL_MS) {
    sabrContextCache.delete(key);
    return null;
  }
  sabrContextCache.delete(key);
  sabrContextCache.set(key, entry);
  return entry.value;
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

function formatResolvedContext({ videoId, vd, oembed, fmt, sabrUrl, ustreamerConfig, isGuest }) {
  const approxDur = Number(fmt.approxDurationMs || 0);
  const lengthSec = Number(vd.lengthSeconds || 0);
  const thumbs = vd.thumbnail?.thumbnails;
  const fallbackThumb = oembed?.thumbnail_url || null;
  return {
    videoId,
    title: vd.title || oembed?.title || 'YouTube Audio',
    author: vd.author || oembed?.author_name || '',
    durationSec: lengthSec || Math.round(approxDur / 1000),
    durationMs: approxDur || lengthSec * 1000,
    thumbnail: thumbs?.slice(-1)?.[0]?.url || fallbackThumb,
    itag: fmt.itag,
    mimeType: fmt.mimeType || 'audio/webm; codecs="opus"',
    bitrate: fmt.averageBitrate || fmt.bitrate || (isGuest ? 135000 : 256000),
    contentLength: Number(fmt.contentLength || 0),
    sampleRate: Number(fmt.audioSampleRate || 48000),
    channels: Number(fmt.audioChannels || 2),
    isGuest,
    mode: isGuest ? 'TV_GUEST_SABR_251' : 'TV_PREMIUM_SABR_774',
    format: fmt,
    sabrUrl,
    ustreamerConfig,
    clientVersion: TV_CLIENT_VERSION,
  };
}

/**
 * Resolves the SABR UMP streaming context and format metadata for a video.
 * - For itag 251 (or guest=true): Strictly uses Anonymous Guest TVHTML5 (never touches TV OAuth token).
 * - For itag 774 (or auto with TV OAuth token): Tries authenticated TVHTML5 for 774; if video has no 774,
 *   automatically falls back to Anonymous Guest TVHTML5 for 251 so 251 is NEVER downloaded with the main token.
 */
async function resolveSabrContext(videoIdOrQuery, options = {}) {
  const normalizedInput = String(videoIdOrQuery || '').trim();
  const requestedItag = options.itag ? Number(options.itag) : null;
  const forceGuest = Boolean(options.guest) || requestedItag === 251 || requestedItag === 250 || requestedItag === 249;
  const itagTag = requestedItag || 'auto';
  const modeTag = forceGuest ? 'guest' : (options.strictHq ? 'auth-strict' : 'auth');

  const extractedId = extractVideoId(normalizedInput);
  const inputCacheKey = `${normalizedInput}|${itagTag}|${modeTag}`;
  const idCacheKey = extractedId ? `${extractedId}|${itagTag}|${modeTag}` : null;

  if (!options.forceRefresh && !options.accessToken) {
    const cached = (idCacheKey && getCachedContext(idCacheKey)) || getCachedContext(inputCacheKey);
    if (cached) {
      return { ...cached };
    }
  }

  let videoId = extractedId;
  if (!videoId) {
    const searchRes = await searchVideos(normalizedInput, 1);
    if (!searchRes.length) {
      throw new Error(`Could not resolve video for "${normalizedInput}"`);
    }
    videoId = searchRes[0].videoId;
  }

  const oembedPromise = fetchOembedMeta(videoId);
  const playerCtx = await getPlayerContext(false);
  const sts = playerCtx?.sts || 20732;
  const tvToken = !forceGuest ? await getValidTvAccessToken(options.accessToken) : null;

  const storeAndReturn = ctx => {
    if (!options.accessToken) {
      const resolvedIdKey = `${videoId}|${itagTag}|${modeTag}`;
      setCachedContext(resolvedIdKey, ctx);
      if (inputCacheKey !== resolvedIdKey) {
        setCachedContext(inputCacheKey, ctx);
      }
    }
    return { ...ctx };
  };

  // 1. If TV OAuth token is present and user wants 774 or 'auto', check authenticated TVHTML5 for ITAG 774 ONLY
  if (tvToken && !forceGuest) {
    try {
      const authData = await fetchTvPlayer(videoId, { guest: false, accessToken: tvToken, sts });
      if (authData?.playabilityStatus?.status === 'OK' && authData.streamingData) {
        const allFormats = authData.streamingData.adaptiveFormats || [];
        const audioFmts = allFormats.filter(f => (f.mimeType || '').includes('audio/'));
        const fmt774 = audioFmts.find(f => f.itag === 774);
        const sabrUrl = authData.streamingData.serverAbrStreamingUrl;
        const ustreamerConfig =
          authData.streamingData.ustreamerConfig ||
          authData.playerConfig?.mediaCommonConfig?.mediaUstreamerRequestConfig?.videoPlaybackUstreamerConfig;

        if (fmt774 && sabrUrl && ustreamerConfig) {
          const vd = authData.videoDetails || {};
          const oembed = (!vd.title || !vd.author) ? await oembedPromise : null;
          return storeAndReturn(
            formatResolvedContext({
              videoId,
              vd,
              oembed,
              fmt: fmt774,
              sabrUrl,
              ustreamerConfig,
              isGuest: false,
            })
          );
        }
      }
    } catch (e) {
      if (requestedItag === 774 && options.strictHq) {
        throw e;
      }
    }

    if (requestedItag === 774 && options.strictHq) {
      throw new Error(`NO_774_STREAM: No ITAG 774 for ${videoId}`);
    }
  } else if (requestedItag === 774 && options.strictHq) {
    throw new Error('NO_TV_TOKEN: Run ytdlm auth login for ITAG 774');
  }

  // 2. Resolve ITAG 251 via Anonymous Guest TVHTML5 (Zero cookies, zero account tokens!)
  let guestData = await fetchTvPlayer(videoId, { guest: true, sts });
  if (guestData?.playabilityStatus?.status !== 'OK' || !guestData.streamingData) {
    await getGuestVisitorData(true);
    guestData = await fetchTvPlayer(videoId, { guest: true, sts });
  }

  if (guestData?.playabilityStatus?.status !== 'OK' || !guestData.streamingData) {
    const reason = guestData?.playabilityStatus?.reason || guestData?.playabilityStatus?.status || 'UNPLAYABLE';
    throw new Error(`Guest TVHTML5 failed for ${videoId}: ${reason}`);
  }

  const allFormats = guestData.streamingData.adaptiveFormats || [];
  const audioFmts = allFormats.filter(f => (f.mimeType || '').includes('audio/'));
  const bestOpus =
    audioFmts.find(f => f.itag === 251 && !String(f.xtags || '').includes('drc') && f.audioTrack?.audioIsDefault !== false) ||
    audioFmts.find(f => f.itag === 251 && !String(f.xtags || '').includes('drc')) ||
    audioFmts.find(f => f.itag === 251) ||
    audioFmts.find(f => f.itag === 250 && !String(f.xtags || '').includes('drc')) ||
    audioFmts.find(f => f.itag === 250) ||
    audioFmts.find(f => f.itag === 249);

  if (!bestOpus) {
    throw new Error(`No Opus format (251/250/249) for ${videoId}`);
  }

  const sabrUrl = guestData.streamingData.serverAbrStreamingUrl;
  const ustreamerConfig =
    guestData.streamingData.ustreamerConfig ||
    guestData.playerConfig?.mediaCommonConfig?.mediaUstreamerRequestConfig?.videoPlaybackUstreamerConfig;

  if (!sabrUrl || !ustreamerConfig) {
    throw new Error(`Missing SABR context for ${videoId}`);
  }

  const vd = guestData.videoDetails || {};
  const oembed = (!vd.title || !vd.author) ? await oembedPromise : null;
  return storeAndReturn(
    formatResolvedContext({
      videoId,
      vd,
      oembed,
      fmt: bestOpus,
      sabrUrl,
      ustreamerConfig,
      isGuest: true,
    })
  );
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
      throw new Error(`Could not resolve video for "${normalizedInput}"`);
    }
    videoId = searchRes[0].videoId;
  }

  const oembedPromise = fetchOembedMeta(videoId);
  const playerCtx = await getPlayerContext(false);
  const sts = playerCtx?.sts || 20732;
  const tvToken = !forceGuest ? await getValidTvAccessToken(options.accessToken) : null;

  let playerData = null;
  let isGuest = true;

  if (tvToken && !forceGuest) {
    try {
      const authData = await fetchTvPlayer(videoId, { guest: false, accessToken: tvToken, sts });
      if (authData?.playabilityStatus?.status === 'OK' && authData.streamingData) {
        playerData = authData;
        isGuest = false;
      }
    } catch (e) {}
  }

  if (!playerData) {
    let guestData = await fetchTvPlayer(videoId, { guest: true, sts });
    if (guestData?.playabilityStatus?.status !== 'OK' || !guestData.streamingData) {
      await getGuestVisitorData(true);
      guestData = await fetchTvPlayer(videoId, { guest: true, sts });
    }
    if (guestData?.playabilityStatus?.status !== 'OK' || !guestData.streamingData) {
      const reason =
        guestData?.playabilityStatus?.reason ||
        guestData?.playabilityStatus?.status ||
        'UNPLAYABLE';
      throw new Error(`Guest TVHTML5 failed for ${videoId}: ${reason}`);
    }
    playerData = guestData;
    isGuest = true;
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
  const ustreamerConfig =
    playerData.streamingData.ustreamerConfig ||
    playerData.playerConfig?.mediaCommonConfig?.mediaUstreamerRequestConfig
      ?.videoPlaybackUstreamerConfig ||
    null;

  const vd = playerData.videoDetails || {};
  const oembed = !vd.title || !vd.author ? await oembedPromise : null;
  const thumbs = vd.thumbnail?.thumbnails;
  const captions = (playerData.captions?.playerCaptionsTracklistRenderer?.captionTracks || []).map(
    c => ({
      languageCode: c.languageCode,
      name: c.name?.simpleText || c.name?.runs?.[0]?.text || c.languageCode,
      kind: c.kind || 'standard',
      isAutoGenerated: c.kind === 'asr',
      baseUrl: c.baseUrl,
    })
  );

  const hasPremiumAudio = audioFormats.some(f => f.itag === 774 || f.itag === 141);
  const hasPremiumVideo = videoFormats.some(
    f => f.itag === 356 || f.itag === 616 || /premium/i.test(String(f.qualityLabel || ''))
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
    viewCount: vd.viewCount ? Number(vd.viewCount) : null,
    publishDate: mf.publishDate || null,
    uploadDate: mf.uploadDate || null,
    category: mf.category || null,
    description,
    chapters: parseChapters(description, durationSec),
    keywords: Array.isArray(vd.keywords) ? vd.keywords : [],
    thumbnail: thumbs?.slice(-1)?.[0]?.url || oembed?.thumbnail_url || null,
    isGuest,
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
  extractVideoId,
  extractPlaylistId,
  parseDurationText,
  parseChapters,
  sanitizeFilename,
  getGuestVisitorData,
  loadStoredAuth,
  clearStoredAuth,
  requestTvDeviceCode,
  pollTvDeviceToken,
  getValidTvAccessToken,
  searchVideos,
  getPlaylist,
  resolveSabrContext,
  resolveMediaFormats,
  clearContextCache,
};
