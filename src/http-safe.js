'use strict';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const YT_API_HOSTS = new Set([
  'www.youtube.com',
  'youtube.com',
  'music.youtube.com',
  'oauth2.googleapis.com',
]);
const THUMB_EXACT_HOSTS = new Set([
  'i.ytimg.com',
  'yt3.ggpht.com',
  'yt3.googleusercontent.com',
]);
const THUMB_YTIMG_RE = /^i[1-9]\.ytimg\.com$/;
const THUMB_LH_RE = /^lh[3-6]\.googleusercontent\.com$/;

function isAllowedYouTubeApiUrl(candidate) {
  if (typeof candidate !== 'string') return false;
  if (candidate.length < 16 || candidate.length >= 4096) return false;
  try {
    const u = new URL(candidate);
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    if (u.port && u.port !== '443') return false;
    const host = u.hostname.toLowerCase();
    if (!host || host.startsWith('.') || host.endsWith('.')) return false;
    return YT_API_HOSTS.has(host);
  } catch (e) {
    return false;
  }
}

function isAllowedThumbnailHost(host) {
  if (typeof host !== 'string' || !host) return false;
  const h = host.toLowerCase();
  if (h.startsWith('.') || h.endsWith('.')) return false;
  if (THUMB_EXACT_HOSTS.has(h)) return true;
  if (THUMB_YTIMG_RE.test(h)) return true;
  return THUMB_LH_RE.test(h);
}

function cancelBodyQuietly(resp) {
  if (resp && resp.body && typeof resp.body.cancel === 'function') {
    resp.body.cancel().catch(() => {});
  }
}

async function fetchValidated(url, init = {}, validator = null, options = {}) {
  const maxRedirects =
    typeof options === 'number'
      ? Math.max(0, Math.floor(options))
      : Number.isInteger(options?.maxRedirects)
        ? Math.max(0, options.maxRedirects)
        : 5;

  let curUrl = String(url || '');
  if (typeof validator === 'function' && !validator(curUrl)) {
    throw new Error('Blocked URL');
  }

  let method = String(init?.method || 'GET').toUpperCase();
  let body = init?.body;
  const headers = new Headers(init?.headers || undefined);
  const signal = init?.signal;
  const seen = new Set([curUrl]);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const reqInit = {
      method,
      headers,
      redirect: 'manual',
    };
    if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
      reqInit.body = body;
    }
    if (signal) {
      reqInit.signal = signal;
    }

    const resp = await fetch(curUrl, reqInit);
    if (!REDIRECT_STATUSES.has(resp.status)) {
      return resp;
    }

    const loc = resp.headers && resp.headers.get('location');
    if (!loc) {
      return resp;
    }

    cancelBodyQuietly(resp);

    if (hop >= maxRedirects) {
      throw new Error('Too many HTTP redirects');
    }

    let nextUrl;
    let curOrigin;
    let nextOrigin;
    try {
      const curParsed = new URL(curUrl);
      const nextParsed = new URL(loc, curParsed);
      curOrigin = curParsed.origin;
      nextOrigin = nextParsed.origin;
      nextUrl = nextParsed.toString();
    } catch (e) {
      throw new Error('Invalid redirect Location URL');
    }

    if (typeof validator === 'function' && !validator(nextUrl)) {
      throw new Error('Blocked redirect URL');
    }
    if (seen.has(nextUrl)) {
      throw new Error('Redirect loop detected');
    }
    seen.add(nextUrl);

    if (nextOrigin !== curOrigin) {
      headers.delete('authorization');
      headers.delete('proxy-authorization');
      headers.delete('cookie');
    }

    if (resp.status === 303 && method !== 'GET' && method !== 'HEAD') {
      method = 'GET';
      body = undefined;
      headers.delete('content-type');
      headers.delete('content-length');
    }

    curUrl = nextUrl;
  }

  throw new Error('Too many HTTP redirects');
}

async function readResponseBytes(resp, maxBytes) {
  const limit = Number(maxBytes);
  if (!Number.isFinite(limit) || limit <= 0) {
    throw new Error('Invalid maxBytes limit');
  }

  const clHeader = resp?.headers && resp.headers.get('content-length');
  if (clHeader !== null && clHeader !== undefined && clHeader !== '') {
    const cl = Number(clHeader);
    if (Number.isFinite(cl) && cl > limit) {
      cancelBodyQuietly(resp);
      throw new Error('Response exceeds size limit');
    }
  }

  if (!resp || !resp.body || typeof resp.body.getReader !== 'function') {
    if (resp && typeof resp.arrayBuffer === 'function') {
      const ab = await resp.arrayBuffer();
      if (ab.byteLength > limit) {
        throw new Error('Response exceeds size limit');
      }
      return new Uint8Array(ab);
    }
    return new Uint8Array(0);
  }

  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const u8 = value instanceof Uint8Array
        ? value
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      total += u8.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new Error('Response exceeds size limit');
      }
      chunks.push(u8);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch (e) {}
  }

  if (total === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];

  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

async function readResponseText(resp, maxBytes) {
  const bytes = await readResponseBytes(resp, maxBytes);
  return new TextDecoder().decode(bytes);
}

async function readResponseJson(resp, maxBytes) {
  const text = await readResponseText(resp, maxBytes);
  return JSON.parse(text);
}

module.exports = {
  fetchValidated,
  readResponseBytes,
  readResponseText,
  readResponseJson,
  isAllowedYouTubeApiUrl,
  isAllowedThumbnailHost,
};
