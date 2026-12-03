'use strict';

const http = require('http');
const crypto = require('crypto');
const { createSabrAudioStream, createContinuousAudioStream } = require('./sabr-stream');
const { resolveSabrContext, searchVideos, getPlaylist } = require('./innertube');
const { normalizePlaybackSpeed, buildAtempoFilter } = require('./webm');
const { listFormats, getSubtitles } = require('./video-downloader');
const { version } = require('../package.json');

const MAX_URL_LEN = 4096;
const MAX_PARAM_LEN = 2048;
const MAX_TRACK_LIST = 50;
const DEFAULT_MAX_STREAMS = 64;
const JSON_CT = 'application/json; charset=utf-8';
const CSP_VAL = "default-src 'none'; frame-ancestors 'none'";

function safeHeaderVal(v) {
  return String(v ?? '').replace(/[^\x20-\x7e]/g, '').trim();
}

function formatUrlHost(host) {
  const h = String(host || '127.0.0.1');
  return h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
}

function timingSafeMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function sendJson(req, res, statusCode, payload) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(statusCode, { 'Content-Type': JSON_CT });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(JSON.stringify(payload));
}

/**
 * Starts a local HTTP streaming & metadata gateway server for multi-language media applications
 * (Node.js, Python, Java, Rust, Go, C#).
 *
 * Endpoints:
 *   GET /stream?v=<url_or_id_or_query>&itag=251&guest=1&start=0&speed=1.0
 *   GET /info?v=<url_or_id_or_query>&itag=251&guest=1&speed=1.0
 *   GET /search?q=<query>&limit=5
 *   GET /formats?v=<id_or_url>&guest=0|1
 *   GET /playlist?list=<id_or_url>&limit=50
 *   GET /subtitles?v=<id_or_url>&lang=en&format=srt|vtt|json3&auto=0|1
 *   GET /health
 */
async function startServer(options = {}) {
  const port = options.port !== undefined
    ? Number(options.port)
    : Number(process.env.YTDLM_PORT || 8787);
  const host = options.host || process.env.YTDLM_HOST || '127.0.0.1';
  const urlHost = formatUrlHost(host);
  const apiKey = options.apiKey || process.env.YTDLM_API_KEY || null;

  const rawCors = options.corsOrigin !== undefined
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

  const rawMax = options.maxConcurrentStreams !== undefined
    ? Number(options.maxConcurrentStreams)
    : DEFAULT_MAX_STREAMS;
  const maxConcurrentStreams =
    Number.isFinite(rawMax) && rawMax > 0
      ? Math.floor(rawMax)
      : DEFAULT_MAX_STREAMS;

  let activeStreams = 0;
  let boundPort = port;

  async function handleRequest(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', CSP_VAL);
    res.setHeader('Cache-Control', 'no-store');
    if (corsOrigin) {
      res.setHeader('Access-Control-Allow-Origin', corsOrigin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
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

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(req, res, 405, { error: 'Method Not Allowed' });
      return;
    }

    if (apiKey) {
      const rawKey = req.headers['x-api-key'] || req.headers['authorization'] || '';
      const provided = String(rawKey).replace(/^Bearer\s+/i, '');
      if (!timingSafeMatch(provided, String(apiKey))) {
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
      const baseHost = req.headers.host || `${urlHost}:${boundPort}`;
      parsedUrl = new URL(rawReqUrl, `http://${baseHost}`);
    } catch (e) {
      sendJson(req, res, 400, { error: 'Invalid URL' });
      return;
    }

    const pathname = parsedUrl.pathname;

    if (pathname === '/health' || pathname === '/') {
      sendJson(req, res, 200, {
        ok: true,
        service: 'ytdlm',
        version,
        endpoints: [
          '/stream?v=<id_or_url>&speed=1.0',
          '/info?v=<id_or_url>',
          '/search?q=<query>',
          '/formats?v=<id_or_url>',
          '/playlist?list=<id_or_url>&limit=50',
          '/subtitles?v=<id_or_url>&lang=en&format=srt',
        ],
      });
      return;
    }

    if (pathname === '/search') {
      const q = parsedUrl.searchParams.get('q') || parsedUrl.searchParams.get('query') || '';
      const rawLim = Number(parsedUrl.searchParams.get('limit') || 5);
      const limit = Math.min(20, Math.max(1, Number.isFinite(rawLim) ? Math.floor(rawLim) : 5));
      if (!q.trim() || q.length > MAX_PARAM_LEN) {
        sendJson(req, res, 400, { error: 'Invalid query parameter ?q=' });
        return;
      }
      try {
        const results = await searchVideos(q, limit);
        sendJson(req, res, 200, { query: q, results });
      } catch (err) {
        sendJson(req, res, 500, { error: 'Internal Server Error' });
      }
      return;
    }

    if (pathname === '/formats') {
      const v = parsedUrl.searchParams.get('v') || parsedUrl.searchParams.get('url') || '';
      const guestParam = parsedUrl.searchParams.get('guest');
      const guest = guestParam === null ? undefined : guestParam !== '0' && guestParam !== 'false';
      if (!v.trim() || v.length > MAX_PARAM_LEN) {
        sendJson(req, res, 400, { error: 'Invalid parameter ?v=' });
        return;
      }
      try {
        const data = await listFormats(v, { guest });
        sendJson(req, res, 200, data);
      } catch (err) {
        sendJson(req, res, 500, { error: 'Internal Server Error' });
      }
      return;
    }

    if (pathname === '/playlist') {
      const list =
        parsedUrl.searchParams.get('list') ||
        parsedUrl.searchParams.get('url') ||
        parsedUrl.searchParams.get('id') ||
        '';
      const rawLim = Number(parsedUrl.searchParams.get('limit') || 50);
      const limit = Math.min(100, Math.max(1, Number.isFinite(rawLim) ? Math.floor(rawLim) : 50));
      if (!list.trim() || list.length > MAX_PARAM_LEN) {
        sendJson(req, res, 400, { error: 'Invalid parameter ?list=' });
        return;
      }
      try {
        const data = await getPlaylist(list, limit);
        sendJson(req, res, 200, data);
      } catch (err) {
        sendJson(req, res, 500, { error: 'Internal Server Error' });
      }
      return;
    }

    if (pathname === '/subtitles') {
      const v = parsedUrl.searchParams.get('v') || parsedUrl.searchParams.get('url') || '';
      const lang = parsedUrl.searchParams.get('lang') || '';
      const rawFmt = String(parsedUrl.searchParams.get('format') || 'srt').toLowerCase();
      const format = rawFmt === 'vtt' || rawFmt === 'json3' ? rawFmt : 'srt';
      const autoParam = parsedUrl.searchParams.get('auto');
      const includeAuto = autoParam === '1' || autoParam === 'true';
      const guestParam = parsedUrl.searchParams.get('guest');
      const guest = guestParam === null ? undefined : guestParam !== '0' && guestParam !== 'false';

      if (!v.trim() || v.length > MAX_PARAM_LEN) {
        sendJson(req, res, 400, { error: 'Invalid parameter ?v=' });
        return;
      }
      if (lang.length > MAX_PARAM_LEN) {
        sendJson(req, res, 400, { error: 'Invalid parameter ?lang=' });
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
        sendJson(req, res, 500, { error: 'Internal Server Error' });
      }
      return;
    }

    if (pathname === '/info') {
      const v = parsedUrl.searchParams.get('v') || parsedUrl.searchParams.get('url') || '';
      const itag = parsedUrl.searchParams.get('itag') || undefined;
      const guestParam = parsedUrl.searchParams.get('guest');
      const guest = guestParam === null ? undefined : guestParam !== '0' && guestParam !== 'false';
      const speed = normalizePlaybackSpeed(parsedUrl.searchParams.get('speed') || parsedUrl.searchParams.get('rate') || 1.0);
      const pitchParam = parsedUrl.searchParams.get('preservePitch');
      const tapeParam = parsedUrl.searchParams.get('tape');
      const preservePitch = tapeParam === '1' || tapeParam === 'true' ? false : pitchParam !== '0' && pitchParam !== 'false';
      const atempoFilter = buildAtempoFilter(speed, { preservePitch });

      if (!v.trim() || v.length > MAX_PARAM_LEN) {
        sendJson(req, res, 400, { error: 'Invalid parameter ?v=' });
        return;
      }

      try {
        const ctx = await resolveSabrContext(v, { itag, guest });
        const qs = new URLSearchParams({ v: ctx.videoId, itag: String(ctx.itag) });
        if (speed !== 1.0) qs.set('speed', String(speed));
        if (!preservePitch) qs.set('preservePitch', '0');
        const streamUrl =
          `http://${urlHost}:${boundPort}/stream?${qs.toString()}`;
        sendJson(req, res, 200, {
          videoId: ctx.videoId,
          url: `https://www.youtube.com/watch?v=${ctx.videoId}`,
          title: ctx.title,
          author: ctx.author,
          durationSec: ctx.durationSec,
          durationMs: ctx.durationMs,
          effectiveDurationMs: Math.round((ctx.durationMs || 0) / speed),
          thumbnail: ctx.thumbnail,
          itag: ctx.itag,
          mimeType: ctx.mimeType,
          bitrate: ctx.bitrate,
          sampleRate: ctx.sampleRate,
          channels: ctx.channels,
          isGuest: ctx.isGuest,
          mode: ctx.mode,
          speed,
          preservePitch,
          atempoFilter,
          streamUrl,
        });
      } catch (err) {
        sendJson(req, res, 500, { error: 'Internal Server Error' });
      }
      return;
    }

    if (pathname === '/stream') {
      const v = parsedUrl.searchParams.get('v') || parsedUrl.searchParams.get('url') || '';
      const itag = parsedUrl.searchParams.get('itag') || undefined;
      const guestParam = parsedUrl.searchParams.get('guest');
      const guest = guestParam === null ? undefined : guestParam !== '0' && guestParam !== 'false';
      const rawStart = Number(parsedUrl.searchParams.get('start') || parsedUrl.searchParams.get('startTimeMs') || 0);
      const startTimeMs = Number.isFinite(rawStart) ? Math.max(0, Math.floor(rawStart)) : 0;
      const loopParam = parsedUrl.searchParams.get('loop');
      const loop = loopParam === '1' || loopParam === 'true';
      const speed = normalizePlaybackSpeed(parsedUrl.searchParams.get('speed') || parsedUrl.searchParams.get('rate') || 1.0);
      const pitchParam = parsedUrl.searchParams.get('preservePitch');
      const tapeParam = parsedUrl.searchParams.get('tape');
      const preservePitch = tapeParam === '1' || tapeParam === 'true' ? false : pitchParam !== '0' && pitchParam !== 'false';
      const atempoFilter = buildAtempoFilter(speed, { preservePitch });

      if (!v.trim() || v.length > MAX_PARAM_LEN) {
        sendJson(req, res, 400, { error: 'Invalid parameter ?v=' });
        return;
      }

      const trackList = v.includes(',') && !/^https?:\/\//i.test(v)
        ? v.split(',').map(s => s.trim()).filter(Boolean)
        : null;

      if (trackList && trackList.length > MAX_TRACK_LIST) {
        sendJson(req, res, 400, { error: `Too many tracks (max ${MAX_TRACK_LIST})` });
        return;
      }

      if (activeStreams >= maxConcurrentStreams) {
        sendJson(req, res, 503, { error: 'Too many active streams' });
        return;
      }

      activeStreams++;
      let streamReleased = false;
      const releaseStream = () => {
        if (streamReleased) return;
        streamReleased = true;
        activeStreams = Math.max(0, activeStreams - 1);
      };

      const streamOpts = {
        itag,
        guest,
        startTimeMs,
        loop,
        speed,
        preservePitch,
      };
      let audioStream;
      try {
        audioStream = trackList && trackList.length > 1
          ? createContinuousAudioStream(trackList, streamOpts)
          : createSabrAudioStream(v, streamOpts);
      } catch (err) {
        releaseStream();
        throw err;
      }
      if (typeof audioStream.getInfo === 'function') {
        audioStream.getInfo().catch(() => {});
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
          const durMs = Number(ctx.durationMs) || 0;
          const effMs = Math.round(durMs / speed);
          res.writeHead(200, {
            'Content-Type': 'audio/webm; codecs="opus"',
            'X-Video-Id': safeHeaderVal(ctx.videoId),
            'X-Audio-Itag': safeHeaderVal(ctx.itag),
            'X-Audio-Mode': safeHeaderVal(ctx.mode),
            'X-Duration-Ms': String(durMs),
            'X-Effective-Duration-Ms': String(effMs),
            'X-Audio-Bitrate': String(Number(ctx.bitrate) || 0),
            'X-Audio-Speed': String(speed),
            'X-Audio-Preserve-Pitch': String(preservePitch),
            'X-Audio-Atempo-Filter': safeHeaderVal(atempoFilter),
          });
          if (req.method === 'HEAD') {
            audioStream.destroy();
            res.end();
            releaseStream();
          }
        } catch (err) {
          audioStream.destroy();
          releaseStream();
          if (!res.headersSent && !res.writableEnded && !res.destroyed) {
            sendJson(req, res, 500, { error: 'Internal Server Error' });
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
        } else if (!audioStream.readableEnded) {
          res.destroy();
        }
      };

      audioStream.once('info', onInfo);
      audioStream.once('trackStart', onInfo);
      audioStream.once('end', onEarlyEnd);
      audioStream.once('close', onStreamClose);

      audioStream.on('error', () => {
        releaseStream();
        if (
          !clientClosed &&
          !headersSent &&
          !res.headersSent &&
          !res.writableEnded &&
          !res.destroyed
        ) {
          headersSent = true;
          sendJson(req, res, 500, { error: 'Internal Server Error' });
        } else if (!res.writableEnded && !res.destroyed) {
          res.destroy();
        }
      });

      res.once('finish', releaseStream);
      res.once('close', () => {
        clientClosed = true;
        audioStream.destroy();
        releaseStream();
      });

      if (req.method === 'HEAD') {
        audioStream.resume();
      } else {
        audioStream.pipe(res);
      }
      return;
    }

    sendJson(req, res, 404, { error: 'Not Found' });
  }

  const server = http.createServer(async (req, res) => {
    try {
      await handleRequest(req, res);
    } catch (err) {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        sendJson(req, res, 500, { error: 'Internal Server Error' });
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
      boundPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve({
        server,
        host,
        port: boundPort,
        url: `http://${urlHost}:${boundPort}`,
        close: () => new Promise(res => server.close(res)),
      });
    });
  });
}

module.exports = {
  startServer,
};
