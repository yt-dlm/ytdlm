'use strict';

const http = require('http');
const https = require('https');
const zlib = require('zlib');

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TRANSIENT_NET_CODES = new Set([
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNRESET',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ERR_SOCKET_TIMEOUT',
  'HPE_HEADER_OVERFLOW',
]);
const TRANSIENT_MSG_PATTERNS = [
  'fetch failed',
  'network',
  'socket hang up',
  'other side closed',
  'terminated',
  'timed out',
];
const MIN_LARGE_HEADER_SIZE = 16384;
const MAX_LARGE_HEADER_SIZE = 262144;
const DEFAULT_LARGE_HEADER_SIZE = 65536;
const DEFAULT_LARGE_TIMEOUT_MS = 12000;
const DEFAULT_LARGE_MAX_BYTES = 10 * 1024 * 1024;
const MAX_CONTENT_ENCODINGS = 3;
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

function isTransientHttpStatus(status) {
  const s = Number(status);
  return s === 408 || s === 429 || (s >= 500 && s <= 599);
}

function isTransientErrorNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (typeof node.code === 'string') {
    if (
      TRANSIENT_NET_CODES.has(node.code) ||
      node.code.startsWith('UND_ERR_')
    ) {
      return true;
    }
  }
  if (node.name === 'TimeoutError') return true;
  if (typeof node.message === 'string' && node.message) {
    const msg = node.message.toLowerCase();
    for (const pat of TRANSIENT_MSG_PATTERNS) {
      if (msg.includes(pat)) return true;
    }
  }
  return false;
}

function isTransientNetworkError(err) {
  if (!err || typeof err !== 'object') return false;
  const seen = new Set();
  const stack = [err];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) {
      continue;
    }
    seen.add(cur);
    if (isTransientErrorNode(cur)) return true;
    if (cur.cause && typeof cur.cause === 'object') {
      stack.push(cur.cause);
    }
    if (Array.isArray(cur.errors)) {
      for (const sub of cur.errors) {
        if (sub && typeof sub === 'object') stack.push(sub);
      }
    }
  }
  return false;
}

function cloneRequestHeaders(input) {
  const out = {};
  if (input && typeof input === 'object') {
    if (typeof input.forEach === 'function') {
      input.forEach((v, k) => {
        if (v === undefined || v === null) return;
        if (
          k === '__proto__' ||
          k === 'constructor' ||
          k === 'prototype'
        ) {
          return;
        }
        out[k] = String(v);
      });
    } else {
      for (const [k, v] of Object.entries(input)) {
        if (v === undefined || v === null) continue;
        if (
          k === '__proto__' ||
          k === 'constructor' ||
          k === 'prototype'
        ) {
          continue;
        }
        out[k] = String(v);
      }
    }
  }
  const hasAcceptEnc = Object.keys(out).some(
    k => k.toLowerCase() === 'accept-encoding'
  );
  if (!hasAcceptEnc) {
    out['Accept-Encoding'] = 'gzip, deflate, br';
  }
  return out;
}

function stripCrossOriginHeaders(headers) {
  for (const k of Object.keys(headers)) {
    const lk = k.toLowerCase();
    if (
      lk === 'authorization' ||
      lk === 'proxy-authorization' ||
      lk === 'cookie'
    ) {
      delete headers[k];
    }
  }
}

function makeAbortError(signal) {
  const reason = signal && signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error('Request aborted');
  err.name = 'AbortError';
  return err;
}

function makeTimeoutError() {
  const err = new Error('Request timed out');
  err.name = 'TimeoutError';
  err.code = 'ERR_SOCKET_TIMEOUT';
  return err;
}

function buildDecompressors(encodingHeader) {
  const raw = String(encodingHeader || '').trim();
  if (!raw) return [];
  const tokens = raw
    .split(',')
    .map(t => t.trim().toLowerCase())
    .filter(t => t && t !== 'identity');
  if (tokens.length === 0) return [];
  if (tokens.length > MAX_CONTENT_ENCODINGS) {
    throw new Error('Too many content encodings');
  }
  const out = [];
  for (let i = tokens.length - 1; i >= 0; i--) {
    const tok = tokens[i];
    if (tok === 'gzip' || tok === 'x-gzip') {
      out.push(zlib.createGunzip());
    } else if (tok === 'deflate') {
      out.push(zlib.createInflate());
    } else if (tok === 'br') {
      out.push(zlib.createBrotliDecompress());
    } else {
      for (const s of out) {
        try {
          s.destroy();
        } catch (e) {}
      }
      return [];
    }
  }
  return out;
}

function requestSingleLargeHeaderHop(parsedUrl, cfg) {
  const transport =
    parsedUrl.protocol === 'https:'
      ? https
      : parsedUrl.protocol === 'http:'
        ? http
        : null;
  if (!transport) {
    return Promise.reject(new Error('Unsupported URL protocol'));
  }

  return new Promise((resolve, reject) => {
    if (cfg.signal && cfg.signal.aborted) {
      reject(makeAbortError(cfg.signal));
      return;
    }

    let settled = false;
    let req = null;
    const streams = [];
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (cfg.signal) {
        cfg.signal.removeEventListener('abort', onAbort);
      }
    };

    const destroyStreams = () => {
      for (let i = 0; i < streams.length; i++) {
        const s = streams[i];
        if (s && typeof s.unpipe === 'function') {
          try {
            s.unpipe();
          } catch (e) {}
        }
      }
      for (let i = streams.length - 1; i >= 0; i--) {
        const s = streams[i];
        if (s && typeof s.destroy === 'function') {
          try {
            s.destroy();
          } catch (e) {}
        }
      }
      if (req && typeof req.destroy === 'function') {
        try {
          req.destroy();
        } catch (e) {}
      }
    };

    const fail = err => {
      if (settled) return;
      settled = true;
      cleanup();
      destroyStreams();
      reject(err);
    };

    const succeed = val => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    function onAbort() {
      fail(makeAbortError(cfg.signal));
    }

    if (cfg.signal) {
      cfg.signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      fail(makeTimeoutError());
    }, cfg.timeoutMs);

    try {
      req = transport.get(
        parsedUrl,
        {
          maxHeaderSize: cfg.maxHeaderSize,
          headers: cfg.headers,
        },
        res => {
          if (settled) {
            try {
              res.destroy();
            } catch (e) {}
            return;
          }

          streams.push(res);
          res.on('error', fail);

          const status = Number(res.statusCode) || 0;
          const headers = { ...res.headers };
          const rawLoc = res.headers['location'];
          const loc = Array.isArray(rawLoc) ? rawLoc[0] : rawLoc;

          if (REDIRECT_STATUSES.has(status) && loc) {
            succeed({
              isRedirect: true,
              status,
              headers,
              location: String(loc),
            });
            try {
              res.destroy();
            } catch (e) {}
            return;
          }

          res.on('close', () => {
            if (!settled && !res.complete) {
              const err = new Error('Socket closed prematurely');
              err.code = 'ECONNRESET';
              fail(err);
            }
          });

          let decompressors = [];
          if (status !== 204 && status !== 304) {
            try {
              decompressors = buildDecompressors(
                res.headers['content-encoding']
              );
            } catch (err) {
              fail(err);
              return;
            }
          }

          if (decompressors.length === 0) {
            const clHeader = res.headers['content-length'];
            if (clHeader !== undefined && clHeader !== '') {
              const cl = Number(clHeader);
              if (Number.isFinite(cl) && cl > cfg.maxBytes) {
                fail(new Error('Response exceeds size limit'));
                return;
              }
            }
          }

          let outStream = res;
          for (const d of decompressors) {
            streams.push(d);
            d.on('error', fail);
            outStream = outStream.pipe(d);
          }

          const chunks = [];
          let total = 0;

          outStream.on('data', chunk => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk)
              ? chunk
              : Buffer.from(chunk);
            total += buf.length;
            if (total > cfg.maxBytes) {
              fail(new Error('Response exceeds size limit'));
              return;
            }
            chunks.push(buf);
          });

          outStream.on('end', () => {
            if (settled) return;
            const text =
              total === 0
                ? ''
                : Buffer.concat(chunks, total).toString('utf8');
            succeed({
              isRedirect: false,
              ok: status >= 200 && status < 300,
              status,
              headers,
              text,
            });
          });
        }
      );
      req.on('error', fail);
    } catch (err) {
      fail(err);
    }
  });
}

async function fetchTextLargeHeaders(
  url,
  validator = null,
  options = {}
) {
  const opts = options || {};
  const rawHeaderSize = Number(opts.maxHeaderSize);
  const maxHeaderSize = Number.isFinite(rawHeaderSize)
    ? Math.min(
        MAX_LARGE_HEADER_SIZE,
        Math.max(MIN_LARGE_HEADER_SIZE, Math.floor(rawHeaderSize))
      )
    : DEFAULT_LARGE_HEADER_SIZE;

  const rawTimeout = Number(opts.timeoutMs);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.floor(rawTimeout)
      : DEFAULT_LARGE_TIMEOUT_MS;

  const maxBytes =
    opts.maxBytes === undefined
      ? DEFAULT_LARGE_MAX_BYTES
      : Number(opts.maxBytes);
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error('Invalid maxBytes limit');
  }

  const maxRedirects = Number.isInteger(opts.maxRedirects)
    ? Math.max(0, opts.maxRedirects)
    : 5;

  const signal = opts.signal || null;
  if (signal && signal.aborted) {
    throw makeAbortError(signal);
  }

  let curUrl = String(url || '');
  if (typeof validator === 'function' && !validator(curUrl)) {
    throw new Error('Blocked URL');
  }

  const reqHeaders = cloneRequestHeaders(opts.headers);
  const seen = new Set([curUrl]);
  const deadline = Date.now() + timeoutMs;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    let curParsed;
    try {
      curParsed = new URL(curUrl);
    } catch (e) {
      throw new Error('Invalid request URL');
    }

    const remMs = deadline - Date.now();
    if (remMs <= 0) {
      throw makeTimeoutError();
    }

    const res = await requestSingleLargeHeaderHop(curParsed, {
      maxHeaderSize,
      timeoutMs: remMs,
      maxBytes,
      headers: reqHeaders,
      signal,
    });

    if (!res.isRedirect) {
      return {
        ok: res.ok,
        status: res.status,
        headers: res.headers,
        text: res.text,
      };
    }

    if (hop >= maxRedirects) {
      throw new Error('Too many HTTP redirects');
    }

    let nextParsed;
    let nextUrl;
    try {
      nextParsed = new URL(res.location, curParsed);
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

    if (nextParsed.origin !== curParsed.origin) {
      stripCrossOriginHeaders(reqHeaders);
    }

    curUrl = nextUrl;
  }

  throw new Error('Too many HTTP redirects');
}

module.exports = {
  fetchValidated,
  fetchTextLargeHeaders,
  readResponseBytes,
  readResponseText,
  readResponseJson,
  isAllowedYouTubeApiUrl,
  isAllowedThumbnailHost,
  isTransientHttpStatus,
  isTransientNetworkError,
};
