'use strict';

const fs = require('fs');
const path = require('path');
const {
  pbDecodeBase64ToU8,
  pbConcatChunks,
  buildFormatIdMsg,
  buildClientInfoMsg,
  buildTrackAbrRequestBytes,
  isAllowedSabrRedirectUrl,
  demuxUmpTrack,
} = require('./protobuf');
const { decipherSabrUrl } = require('./decipher');
const {
  resolveMediaFormats,
  getPlaylist,
  sanitizeFilename,
} = require('./innertube');
const {
  muxWebmVideoAudio,
  muxFmp4VideoAudio,
  finalizeWebmSingleTrack,
  remuxWebmOpusToOggOpus,
} = require('./muxer');
const { downloadSabrAudio } = require('./sabr-stream');
const {
  fetchValidated,
  readResponseBytes,
  readResponseText,
  isAllowedThumbnailHost,
} = require('./http-safe');

const TRACK_FETCH_TIMEOUT_MS = 20000;
const MAX_SABR_REDIRECTS = 10;
const DIRECT_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_SUB_THUMB_BYTES = 10 * 1024 * 1024;
const MAX_MEDIA_CHUNK_BYTES = 64 * 1024 * 1024;
const MAX_TRACK_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const WIN_RESERVED_RE =
  /^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(\.|$)/i;
const AUDIO_ONLY_ITAGS = new Set([
  139, 140, 141, 171, 249, 250, 251, 256, 258, 328, 380, 773, 774,
]);
const ALLOWED_MEDIA_SUFFIXES = [
  '.googlevideo.com',
  '.youtube.com',
  '.ytimg.com',
  '.ggpht.com',
];

function isAllowedYouTubeMediaUrl(candidate) {
  if (typeof candidate !== 'string' || candidate.length < 16) return false;
  if (candidate.length >= 4096) return false;
  try {
    const u = new URL(candidate);
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    if (u.port && u.port !== '443') return false;
    const host = u.hostname.toLowerCase();
    if (!host || host.startsWith('.') || host.endsWith('.')) return false;
    if (isAllowedThumbnailHost(host)) return true;
    return ALLOWED_MEDIA_SUFFIXES.some(
      sfx => host.endsWith(sfx) || host === sfx.slice(1)
    );
  } catch (e) {
    return false;
  }
}

function isDirectUrl(url) {
  return (
    typeof url === 'string' &&
    url.startsWith('https://') &&
    !url.includes('sabr=1') &&
    isAllowedYouTubeMediaUrl(url)
  );
}

function decodeXtagsText(xtags) {
  const raw = String(xtags || '');
  if (!raw) return '';
  if (raw.includes(':') || /[^=]=[^=]/.test(raw)) {
    return raw.toLowerCase();
  }
  try {
    const b64 = raw.replace(/-/g, '+').replace(/_/g, '/');
    return Buffer.from(b64, 'base64').toString('utf8').toLowerCase();
  } catch (e) {
    return raw.toLowerCase();
  }
}

function isDrcAudioFormat(f) {
  return decodeXtagsText(f?.xtags).includes('drc');
}

function isOriginalAudioFormat(f) {
  const dec = decodeXtagsText(f?.xtags);
  const id = String(f?.audioTrack?.id || '').toLowerCase();
  const name = String(f?.audioTrack?.displayName || '').toLowerCase();
  if (dec.includes('original') || id.endsWith('.4')) return true;
  return (
    name.includes('original') ||
    name.includes('gốc') ||
    name.includes('оригинал')
  );
}

function isAutoDubbedAudioFormat(f) {
  const dec = decodeXtagsText(f?.xtags);
  if (dec.includes('dubbed-auto')) return true;
  return Boolean(f?.audioTrack?.isAutoDubbed);
}

function isPremiumVideoFormat(f) {
  if (!f) return false;
  if (f.itag === 356 || f.itag === 616) return true;
  return /premium/i.test(String(f.qualityLabel || ''));
}

function isPremiumAudioFormat(f) {
  return Boolean(f && (f.itag === 774 || f.itag === 141));
}

function getFormatQualityKey(f) {
  const h = Number(f?.height) || 0;
  const fps = Number(f?.fps) || 30;
  if (f?.qualityLabel) return String(f.qualityLabel);
  if (h > 0) return fps > 35 ? `${h}p${Math.round(fps)}` : `${h}p`;
  return `itag-${f?.itag || 0}`;
}

function getCodecShort(mimeType = '') {
  const m = String(mimeType).toLowerCase();
  if (m.includes('vp09') || m.includes('vp9')) return 'VP9';
  if (m.includes('av01')) return 'AV1';
  if (m.includes('avc1')) return 'H.264';
  if (m.includes('vp8')) return 'VP8';
  if (m.includes('opus')) return 'Opus';
  if (m.includes('mp4a')) return 'AAC';
  if (m.includes('ec-3')) return 'EC-3';
  if (m.includes('ac-3')) return 'AC-3';
  if (m.includes('iamf')) return 'IAMF';
  return m.includes('webm') ? 'WebM' : 'MP4';
}

function buildQualityOptions(videoFormats = []) {
  const groups = new Map();
  for (const f of videoFormats) {
    if (!f || !f.itag) continue;
    const mime = String(f.mimeType || '').toLowerCase();
    if (!mime.includes('video/')) continue;
    const height = Number(f.height) || 0;
    const width = Number(f.width) || 0;
    const fps = Number(f.fps) || 30;
    const key = getFormatQualityKey(f);
    const isWebm = mime.includes('webm');
    const isPrem = isPremiumVideoFormat(f);
    const br = Number(f.bitrate || 0);

    if (!groups.has(key)) {
      groups.set(key, {
        key,
        label: key,
        height,
        width,
        fps,
        hasWebm: isWebm,
        hasMp4: !isWebm,
        hasPremium: isPrem,
        bestCodec: getCodecShort(mime),
        bitrate: br,
      });
    } else {
      const g = groups.get(key);
      if (isWebm) g.hasWebm = true;
      else g.hasMp4 = true;
      if (isPrem) g.hasPremium = true;
      if (mime.includes('vp09') || mime.includes('vp9')) {
        g.bestCodec = 'VP9';
      } else if (mime.includes('av01') && g.bestCodec !== 'VP9') {
        g.bestCodec = 'AV1';
      }
      if (br > g.bitrate) g.bitrate = br;
    }
  }
  return Array.from(groups.values()).sort((a, b) => {
    if (b.height !== a.height) return b.height - a.height;
    if (b.fps !== a.fps) return b.fps - a.fps;
    if (b.hasPremium !== a.hasPremium) return b.hasPremium ? 1 : -1;
    return b.bitrate - a.bitrate;
  });
}

function buildAudioTrackOptions(audioFormats = []) {
  const byId = new Map();
  for (const f of audioFormats) {
    const at = f?.audioTrack;
    if (!at || !at.id) continue;
    const id = String(at.id);
    const isOrig = isOriginalAudioFormat(f);
    const isAutoDub = isAutoDubbedAudioFormat(f);
    const isDef = Boolean(at.audioIsDefault);
    const displayName = String(at.displayName || id).trim();
    if (!byId.has(id)) {
      byId.set(id, {
        id,
        displayName,
        isOriginal: isOrig,
        isDefault: isDef,
        isAutoDubbed: isAutoDub,
      });
    } else {
      const prev = byId.get(id);
      if (isOrig) prev.isOriginal = true;
      if (isDef) prev.isDefault = true;
      if (isAutoDub) prev.isAutoDubbed = true;
      if (displayName.length > prev.displayName.length) {
        prev.displayName = displayName;
      }
    }
  }
  return Array.from(byId.values()).sort((a, b) => {
    if (a.isOriginal !== b.isOriginal) return a.isOriginal ? -1 : 1;
    if (a.isAutoDubbed !== b.isAutoDubbed) return a.isAutoDubbed ? 1 : -1;
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return a.displayName.localeCompare(b.displayName);
  });
}

/**
 * Parses yt-dlp-style format expressions such as:
 *   "best", "highest", "worst", "bestvideo+bestaudio",
 *   "bestvideo[height<=1080]+bestaudio", "bestaudio",
 *   "248+251", "315+774", "137+140", "1080p", "4k", "mp4", "webm"
 */
function parseFormatExpression(expr) {
  const raw = String(expr || '').trim();
  if (!raw) {
    return { mode: 'video', quality: 'highest', includeAudio: true };
  }
  const low = raw.toLowerCase();

  if (low === 'best' || low === 'highest' || low === 'auto') {
    return { mode: 'video', quality: 'highest', includeAudio: true };
  }
  if (low === 'worst') {
    return { mode: 'video', quality: 'worst', includeAudio: true };
  }
  if (low === 'mp4' || low === 'webm') {
    return {
      mode: 'video',
      quality: 'highest',
      container: low,
      includeAudio: true,
    };
  }
  if (low === '4k') {
    return { mode: 'video', quality: '2160p', includeAudio: true };
  }
  if (low === '8k') {
    return { mode: 'video', quality: '4320p', includeAudio: true };
  }
  if (/^\d{3,4}p(?:60|50|30)?(?:\s+premium)?$/i.test(low)) {
    return { mode: 'video', quality: raw, includeAudio: true };
  }

  // Exact single numeric itag
  if (/^\d+$/.test(low)) {
    const id = Number(low);
    if (AUDIO_ONLY_ITAGS.has(id)) {
      return { mode: 'audio', audioItag: id, includeAudio: true };
    }
    return { mode: 'video', videoItag: id, includeAudio: true };
  }

  // Video+Audio combination: "248+251" or "bestvideo[...]+bestaudio[...]"
  if (low.includes('+')) {
    const [vPart, aPart] = low.split('+', 2).map(s => s.trim());
    const out = { mode: 'video', quality: 'highest', includeAudio: true };
    if (/^\d+$/.test(vPart)) {
      out.videoItag = Number(vPart);
    } else {
      const hMax = vPart.match(/height\s*<=\s*(\d+)/);
      const hEq = vPart.match(/height\s*=\s*(\d+)/);
      const extM = vPart.match(/ext\s*=\s*(mp4|webm)/);
      if (hMax) out.maxHeight = Number(hMax[1]);
      else if (hEq) out.quality = `${hEq[1]}p`;
      if (extM) out.container = extM[1];
      if (vPart.startsWith('worst')) out.quality = 'worst';
    }
    if (aPart) {
      if (/^\d+$/.test(aPart)) {
        out.audioItag = Number(aPart);
      } else {
        const aExt = aPart.match(/ext\s*=\s*(m4a|mp4|webm|opus)/);
        if (aExt && !out.container) {
          out.container = aExt[1] === 'm4a' || aExt[1] === 'mp4'
            ? 'mp4'
            : 'webm';
        }
      }
    }
    return out;
  }

  if (low.startsWith('bestaudio') || low.startsWith('worstaudio')) {
    const extM = low.match(/ext\s*=\s*(m4a|mp4|webm|opus)/);
    return {
      mode: 'audio',
      container: extM ? extM[1] : undefined,
      includeAudio: true,
    };
  }

  if (low.startsWith('bestvideo') || low.startsWith('worstvideo')) {
    const out = {
      mode: 'video',
      quality: low.startsWith('worst') ? 'worst' : 'highest',
      includeAudio: false,
    };
    const hMax = low.match(/height\s*<=\s*(\d+)/);
    const hEq = low.match(/height\s*=\s*(\d+)/);
    const extM = low.match(/ext\s*=\s*(mp4|webm)/);
    if (hMax) out.maxHeight = Number(hMax[1]);
    else if (hEq) out.quality = `${hEq[1]}p`;
    if (extM) out.container = extM[1];
    return out;
  }

  return { mode: 'video', quality: raw, includeAudio: true };
}

function pickVideoFormat(videoFormats, options = {}) {
  if (!Array.isArray(videoFormats) || videoFormats.length === 0) return null;
  const includeAudio = options.includeAudio !== false;
  const preferPremium = options.preferPremium !== false;
  const container = String(options.container || 'auto').toLowerCase();
  const maxHeight = Number(options.maxHeight) || 0;
  const requestedQuality = String(options.quality || 'highest').trim();
  const videoItag = Number(options.videoItag) || 0;

  if (videoItag > 0) {
    const exact = videoFormats.find(f => Number(f.itag) === videoItag);
    if (exact) return exact;
  }

  const isWebm = f => String(f.mimeType || '').toLowerCase().includes('webm');
  const isVp9 = f => /vp0?9/i.test(String(f.mimeType || ''));
  const isH264 = f => /avc1/i.test(String(f.mimeType || ''));

  let pool = videoFormats.slice();
  if (container === 'webm') {
    const sub = pool.filter(isWebm);
    if (sub.length > 0) pool = sub;
  } else if (container === 'mp4') {
    const sub = pool.filter(f => !isWebm(f));
    if (sub.length > 0) pool = sub;
  }

  if (maxHeight > 0) {
    const sub = pool.filter(f => {
      const h = Number(f.height) || 0;
      return h > 0 && h <= maxHeight;
    });
    if (sub.length > 0) pool = sub;
  }

  const scoreFmt = f => {
    let sc = 0;
    if (preferPremium && isPremiumVideoFormat(f)) sc += 20000;
    if (container === 'auto') {
      if (includeAudio) {
        // WebM VP9/AV1 muxes losslessly with Opus 774/251
        if (isWebm(f) && isVp9(f)) sc += 3000;
        else if (isWebm(f)) sc += 2200;
        else if (isH264(f)) sc += 1200;
      } else {
        if (isWebm(f) && isVp9(f)) sc += 2000;
        else if (isH264(f)) sc += 1500;
      }
    } else if (container === 'mp4' && isH264(f)) {
      sc += 1500;
    } else if (container === 'webm' && isVp9(f)) {
      sc += 1500;
    }
    if (isDirectUrl(f.url)) sc += 500;
    sc += Math.min(9999, Math.round((Number(f.bitrate) || 0) / 10000));
    return sc;
  };

  const reqLow = requestedQuality.toLowerCase();
  if (reqLow === 'worst') {
    const validH = pool.map(f => Number(f.height) || 0).filter(h => h > 0);
    if (validH.length > 0) {
      const minH = Math.min(...validH);
      pool = pool.filter(f => (Number(f.height) || 0) === minH);
    }
    pool.sort((a, b) => (Number(a.bitrate) || 0) - (Number(b.bitrate) || 0));
    return pool[0] || null;
  }

  if (reqLow && reqLow !== 'highest' && reqLow !== 'best') {
    const mapped = reqLow === '4k' ? '2160p' : (reqLow === '8k' ? '4320p' : reqLow);
    let exact = pool.filter(
      f => getFormatQualityKey(f).toLowerCase() === mapped
    );
    if (exact.length === 0) {
      const reqH = parseInt(mapped, 10);
      if (reqH > 0) {
        exact = pool.filter(f => Number(f.height) === reqH);
        if (exact.length === 0) {
          const lower = pool.filter(f => {
            const h = Number(f.height) || 0;
            return h > 0 && h <= reqH;
          });
          if (lower.length > 0) {
            const topH = Math.max(...lower.map(f => Number(f.height)));
            exact = lower.filter(f => Number(f.height) === topH);
          }
        }
      }
    }
    if (exact.length > 0) {
      pool = exact;
      const maxFps = Math.max(...pool.map(f => Number(f.fps) || 0));
      const topFps = pool.filter(f => (Number(f.fps) || 0) === maxFps);
      if (topFps.length > 0) pool = topFps;
    }
  } else {
    const maxH = Math.max(...pool.map(f => Number(f.height) || 0));
    pool = pool.filter(f => (Number(f.height) || 0) === maxH);
    const maxFps = Math.max(...pool.map(f => Number(f.fps) || 0));
    pool = pool.filter(f => (Number(f.fps) || 0) === maxFps);
  }

  pool.sort((a, b) => scoreFmt(b) - scoreFmt(a));
  return pool[0] || null;
}

function pickAudioFormat(audioFormats, options = {}) {
  if (!Array.isArray(audioFormats) || audioFormats.length === 0) return null;
  const wantWebm = options.wantWebm !== false;
  const preferPremium = options.preferPremium !== false;
  const audioItag = Number(options.audioItag) || 0;
  const requestedTrack = String(options.audioTrack || 'default').trim();
  const allowSurround = Boolean(options.allowSurround);

  if (audioItag > 0) {
    const exact = audioFormats.find(
      f => Number(f.itag) === audioItag && !isDrcAudioFormat(f)
    ) || audioFormats.find(f => Number(f.itag) === audioItag);
    if (exact) return exact;
  }

  const containerPool = audioFormats.filter(f => {
    const m = String(f.mimeType || '').toLowerCase();
    return wantWebm ? m.includes('webm') : m.includes('mp4');
  });
  if (containerPool.length === 0) return null;

  let pool = containerPool;
  if (requestedTrack && requestedTrack.toLowerCase() !== 'default') {
    const reqLow = requestedTrack.toLowerCase();
    const matched = containerPool.filter(f => {
      const tid = String(f.audioTrack?.id || '').toLowerCase();
      const tname = String(f.audioTrack?.displayName || '').toLowerCase();
      return (
        tid === reqLow ||
        tid.startsWith(`${reqLow}.`) ||
        tid.startsWith(`${reqLow}-`) ||
        tname.includes(reqLow)
      );
    });
    if (matched.length > 0) pool = matched;
  } else {
    const originals = containerPool.filter(isOriginalAudioFormat);
    if (originals.length > 0) {
      pool = originals;
    } else {
      const nonDub = containerPool.filter(f => !isAutoDubbedAudioFormat(f));
      if (nonDub.length > 0) pool = nonDub;
      const defs = pool.filter(f => f.audioTrack?.audioIsDefault === true);
      if (defs.length > 0) pool = defs;
    }
  }

  const byItag = (id, noDrc) =>
    pool.find(
      f => Number(f.itag) === id && (!noDrc || !isDrcAudioFormat(f))
    );

  if (wantWebm) {
    return (
      (preferPremium ? byItag(774, false) : null) ||
      byItag(251, true) ||
      byItag(251, false) ||
      byItag(250, true) ||
      byItag(250, false) ||
      byItag(249, false) ||
      pool[0]
    );
  }

  if (allowSurround) {
    const surr =
      byItag(773, false) ||
      byItag(258, false) ||
      byItag(328, false) ||
      byItag(380, false) ||
      byItag(256, false);
    if (surr) return surr;
  }

  return (
    (preferPremium ? byItag(141, false) : null) ||
    byItag(140, true) ||
    byItag(140, false) ||
    byItag(139, false) ||
    pool[0]
  );
}

async function downloadDirectTrackBytes(rawUrl, contentLength = 0, onProgress = null) {
  if (!isAllowedYouTubeMediaUrl(rawUrl)) {
    throw new Error('Blocked direct media URL');
  }
  const clen =
    Number(contentLength) ||
    Number((rawUrl.match(/[?&]clen=(\d+)/) || [])[1] || 0);
  if (clen > MAX_TRACK_TOTAL_BYTES) {
    throw new Error('Media exceeds size limit');
  }

  const fetchRange = async (start, end) => {
    const u = new URL(rawUrl);
    if (start !== undefined && end !== undefined) {
      u.searchParams.set('range', `${start}-${end}`);
    }
    const resp = await fetchValidated(
      u.toString(),
      { signal: AbortSignal.timeout(TRACK_FETCH_TIMEOUT_MS) },
      isAllowedYouTubeMediaUrl
    );
    if (!resp.ok) {
      throw new Error(`Direct media HTTP ${resp.status}`);
    }
    return await readResponseBytes(resp, MAX_MEDIA_CHUNK_BYTES);
  };

  if (clen > 0) {
    const parts = [];
    let downloaded = 0;
    while (downloaded < clen) {
      const end = Math.min(clen - 1, downloaded + DIRECT_CHUNK_BYTES - 1);
      const chunk = await fetchRange(downloaded, end);
      if (!chunk || chunk.length === 0) break;
      downloaded += chunk.length;
      if (downloaded > MAX_TRACK_TOTAL_BYTES) {
        throw new Error('Media exceeds size limit');
      }
      parts.push(chunk);
      if (typeof onProgress === 'function') {
        onProgress(Math.min(100, Math.round((downloaded / clen) * 100)));
      }
    }
    return pbConcatChunks(parts);
  }

  const full = await fetchRange(undefined, undefined);
  if (typeof onProgress === 'function') onProgress(100);
  return full;
}

async function downloadSabrTrackBytes(media, format, trackType = 'video', onProgress = null) {
  if (!media?.sabrUrl || !media?.ustreamerConfig) {
    throw new Error('Missing SABR context for track download');
  }
  if (!isAllowedSabrRedirectUrl(media.sabrUrl)) {
    throw new Error('Blocked SABR URL');
  }
  const ustreamerBytes = pbDecodeBase64ToU8(media.ustreamerConfig);
  if (!ustreamerBytes || ustreamerBytes.length < 16) {
    throw new Error('Invalid ustreamerConfig bytes');
  }

  const targetItag = Number(format.itag);
  const fmtMsg = buildFormatIdMsg(targetItag, format.lastModified, format.xtags);
  const clientInfoMsg = buildClientInfoMsg(media.clientVersion);
  let activeUrl = await decipherSabrUrl(media.sabrUrl);
  if (!isAllowedSabrRedirectUrl(activeUrl)) {
    throw new Error('Blocked SABR URL');
  }
  const durationMs =
    Number(format.approxDurationMs || 0) || Number(media.durationMs || 0);

  const session = {
    trackType,
    format,
    ustreamerBytes,
    fmtMsg,
    clientInfoMsg,
    playbackCookie: null,
    hasInit: false,
    rn: 0,
    maxContigSeq: 0,
    maxSeq: 0,
    contigEndMs: 0,
    maxSeenEndMs: 0,
    coveredEndMs: 0,
    redirectCount: 0,
  };

  let initSegment = null;
  const segBySeq = new Map();
  let emptyCount = 0;
  let errorCount = 0;
  let probeOffsetMs = 0;
  let totalTrackBytes = 0;

  const updateContiguous = () => {
    let s = 1;
    let endMs = 0;
    while (segBySeq.has(s)) {
      const it = segBySeq.get(s);
      endMs = Math.max(endMs, (it.startMs || 0) + (it.durMs || 0));
      s++;
    }
    session.maxContigSeq = s - 1;
    session.contigEndMs = endMs;
    session.coveredEndMs = endMs;
  };
  const hasSeqGap = () => session.maxSeq > session.maxContigSeq;

  for (let loop = 0; loop < 800; loop++) {
    if (
      durationMs > 0 &&
      session.contigEndMs >= durationMs - 250 &&
      !hasSeqGap() &&
      session.hasInit &&
      segBySeq.size > 0
    ) {
      break;
    }

    const reqTimeMs = session.contigEndMs + probeOffsetMs;
    const reqBytes = buildTrackAbrRequestBytes(session, reqTimeMs);
    const u = new URL(activeUrl);
    u.searchParams.set('alr', 'yes');
    u.searchParams.set('rn', String(++session.rn));

    let buf;
    try {
      const resp = await fetchValidated(
        u.toString(),
        {
          method: 'POST',
          body: reqBytes,
          signal: AbortSignal.timeout(TRACK_FETCH_TIMEOUT_MS),
        },
        isAllowedSabrRedirectUrl
      );
      if (!resp.ok) {
        errorCount++;
        if (errorCount >= 5) {
          throw new Error(`SABR ${trackType} HTTP ${resp.status}`);
        }
        await new Promise(r => setTimeout(r, 250));
        continue;
      }
      buf = await readResponseBytes(resp, MAX_MEDIA_CHUNK_BYTES);
    } catch (err) {
      if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        errorCount++;
        if (errorCount >= 5) {
          throw new Error(`SABR ${trackType} request timeout`);
        }
        await new Promise(r => setTimeout(r, 250));
        continue;
      }
      throw err;
    }

    const demuxed = demuxUmpTrack(buf, targetItag, format.xtags || null);
    if (demuxed.nextPlaybackCookie) {
      session.playbackCookie = demuxed.nextPlaybackCookie;
    }
    if (demuxed.redirectUrl) {
      if (!isAllowedSabrRedirectUrl(demuxed.redirectUrl)) {
        throw new Error('Blocked SABR redirect URL');
      }
      session.redirectCount++;
      if (session.redirectCount > MAX_SABR_REDIRECTS) {
        throw new Error('Too many SABR redirects');
      }
      activeUrl = demuxed.redirectUrl;
      continue;
    }

    if (demuxed.segments.length === 0) {
      if (demuxed.sabrError) {
        errorCount++;
        if (errorCount >= 5) {
          throw new Error(`SABR ${trackType} server error`);
        }
        await new Promise(r => setTimeout(r, 200));
        continue;
      }
      emptyCount++;
      const nearEnd =
        durationMs > 0 &&
        session.contigEndMs >= durationMs - 2000 &&
        !hasSeqGap();
      if (
        session.hasInit &&
        segBySeq.size > 0 &&
        ((emptyCount >= 2 && !hasSeqGap()) || emptyCount >= 3 || nearEnd)
      ) {
        break;
      }
      if (emptyCount >= 4) break;
      probeOffsetMs += 2000;
      continue;
    }

    errorCount = 0;
    session.redirectCount = 0;
    let newSegs = 0;
    for (const seg of demuxed.segments) {
      if (seg.isInit) {
        initSegment = seg.data;
        session.hasInit = true;
      } else {
        const k = seg.seq > 0 ? seg.seq : segBySeq.size + 1;
        if (k > session.maxSeq) session.maxSeq = k;
        if (!segBySeq.has(k)) {
          totalTrackBytes += seg.data.length;
          if (totalTrackBytes > MAX_TRACK_TOTAL_BYTES) {
            throw new Error('Media exceeds size limit');
          }
          segBySeq.set(k, seg);
          newSegs++;
        }
        const segEnd = (seg.startMs || 0) + (seg.durMs || 0);
        if (segEnd > session.maxSeenEndMs) session.maxSeenEndMs = segEnd;
      }
    }
    updateContiguous();

    if (typeof onProgress === 'function' && durationMs > 0) {
      onProgress(
        Math.min(100, Math.round((session.contigEndMs / durationMs) * 100))
      );
    }
    if (newSegs > 0) {
      emptyCount = 0;
      probeOffsetMs = 0;
    } else if (session.hasInit && segBySeq.size > 0) {
      emptyCount++;
      probeOffsetMs += 2000;
      if (emptyCount >= 3) break;
    }
  }

  if (!initSegment || segBySeq.size === 0) {
    throw new Error(`Empty SABR ${trackType} track (itag ${targetItag})`);
  }
  const ordered = Array.from(segBySeq.keys()).sort((a, b) => a - b);
  const chunks = [initSegment];
  for (const k of ordered) chunks.push(segBySeq.get(k).data);
  if (typeof onProgress === 'function') onProgress(100);
  return pbConcatChunks(chunks);
}

async function downloadTrackBytes(media, format, trackType, onProgress) {
  if (isDirectUrl(format.url)) {
    try {
      const bytes = await downloadDirectTrackBytes(
        format.url,
        Number(format.contentLength || 0),
        onProgress
      );
      if (bytes && bytes.length > 1024) return bytes;
    } catch (e) {
      if (!media?.sabrUrl) throw e;
    }
  }
  return downloadSabrTrackBytes(media, format, trackType, onProgress);
}

function trimDotsSpaces(str) {
  let s = 0;
  let e = str.length;
  while (s < e && (str[s] === '.' || /\s/.test(str[s]))) s++;
  while (e > s && (str[e - 1] === '.' || /\s/.test(str[e - 1]))) e--;
  return str.slice(s, e);
}

function trimTrailingDotsSpaces(str) {
  let e = str.length;
  while (e > 0 && (str[e - 1] === '.' || /\s/.test(str[e - 1]))) e--;
  return str.slice(0, e);
}

function sanitizeTemplateValue(val) {
  let out = String(val ?? '')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\uFEFF]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/\s+/g, ' ')
    .slice(0, 120);
  out = trimDotsSpaces(out);
  if (WIN_RESERVED_RE.test(out)) {
    out = `_${out}`;
  }
  return out;
}

/**
 * Renders yt-dlp-style output templates such as:
 *   "%(title)s [%(resolution)s].%(ext)s"
 *   "./downloads/%(uploader)s/%(title)s [%(id)s].%(ext)s"
 * Sanitizes every interpolated field to prevent path traversal.
 */
function renderOutputTemplate(template, meta = {}) {
  const rawExt = String(meta.ext || 'webm').trim().replace(/^\./, '');
  const safeExt = /^[a-z0-9]{1,10}$/i.test(rawExt) ? rawExt : 'webm';
  const vars = {
    title: meta.title || 'YouTube Video',
    author: meta.author || 'Unknown',
    uploader: meta.author || 'Unknown',
    id: meta.videoId || 'video',
    ext: safeExt,
    resolution: meta.resolution || '',
    height: meta.height ? String(meta.height) : '',
    fps: meta.fps ? String(meta.fps) : '',
    itag: meta.itag ? String(meta.itag) : '',
    audio_itag: meta.audioItag ? String(meta.audioItag) : '',
    vcodec: meta.vcodec || '',
    acodec: meta.acodec || '',
    playlist_index: meta.playlistIndex ? String(meta.playlistIndex) : '',
    playlist_title: meta.playlistTitle || '',
  };
  const parts = String(template).split(/([/\\])/);
  return parts
    .map(part => {
      if (part === '/' || part === '\\' || !part) return part;
      if (!/%\([a-z0-9_]+\)s/i.test(part)) return part;
      let seg = part.replace(/%\(([a-z0-9_]+)\)s/gi, (_, key) => {
        const k = key.toLowerCase();
        return sanitizeTemplateValue(vars[k] !== undefined ? vars[k] : '');
      });
      seg = trimTrailingDotsSpaces(seg);
      if (!seg || seg === '.' || seg === '..') {
        seg = '_';
      }
      if (WIN_RESERVED_RE.test(seg)) {
        seg = `_${seg}`;
      }
      return seg;
    })
    .join('');
}

function resolveFinalOutputPath(outputPath, meta) {
  if (!outputPath || outputPath === '-') return outputPath;
  if (outputPath.includes('%(')) {
    return renderOutputTemplate(outputPath, meta);
  }
  const endsWithSep = outputPath.endsWith('/') || outputPath.endsWith('\\');
  const isDir =
    endsWithSep ||
    (fs.existsSync(outputPath) && fs.statSync(outputPath).isDirectory());
  if (isDir) {
    const suffix = meta.resolution ? ` [${meta.resolution}]` : '';
    const fname = sanitizeFilename(
      `${meta.title || 'YouTube Video'}${suffix}`,
      meta.author || '',
      meta.itag || 251,
      meta.ext || 'webm'
    );
    return path.join(outputPath, fname);
  }
  return outputPath;
}

function formatMsTimestamp(ms, sep = ',') {
  const total = Math.max(0, Math.floor(Number(ms) || 0));
  const h = Math.floor(total / 3600000);
  const m = Math.floor((total % 3600000) / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const rem = total % 1000;
  const p2 = n => String(n).padStart(2, '0');
  const p3 = n => String(n).padStart(3, '0');
  return `${p2(h)}:${p2(m)}:${p2(s)}${sep}${p3(rem)}`;
}

function json3ToCueList(json3Data) {
  const events = Array.isArray(json3Data?.events) ? json3Data.events : [];
  const cues = [];
  for (const ev of events) {
    if (!Array.isArray(ev.segs)) continue;
    const text = ev.segs
      .map(s => s.utf8 || '')
      .join('')
      .replace(/\r/g, '')
      .trim();
    if (!text) continue;
    const startMs = Number(ev.tStartMs) || 0;
    const durMs = Math.max(100, Number(ev.dDurationMs) || 2000);
    cues.push({ startMs, endMs: startMs + durMs, text });
  }
  return cues;
}

function formatJson3ToSrt(json3Data) {
  const cues = json3ToCueList(json3Data);
  return cues
    .map((c, idx) => {
      const s = formatMsTimestamp(c.startMs, ',');
      const e = formatMsTimestamp(c.endMs, ',');
      const ts = `${s} --> ${e}`;
      return `${idx + 1}\n${ts}\n${c.text}`;
    })
    .join('\n\n') + (cues.length ? '\n' : '');
}

function formatJson3ToVtt(json3Data) {
  const cues = json3ToCueList(json3Data);
  const body = cues
    .map(c => {
      const s = formatMsTimestamp(c.startMs, '.');
      const e = formatMsTimestamp(c.endMs, '.');
      const ts = `${s} --> ${e}`;
      return `${ts}\n${c.text}`;
    })
    .join('\n\n');
  return `WEBVTT\n\n${body}${cues.length ? '\n' : ''}`;
}

async function getSubtitles(videoIdOrQuery, options = {}) {
  const media = options._media || (await resolveMediaFormats(videoIdOrQuery, options));
  const captions = media.captions || [];
  if (captions.length === 0) return [];

  const includeAuto = Boolean(options.includeAuto || options.writeAutoSubs);
  const rawFmt = String(options.format || 'srt').trim().toLowerCase();
  const format =
    rawFmt === 'vtt' || rawFmt === 'json3' || rawFmt === 'srt'
      ? rawFmt
      : 'srt';
  const rawLangs = options.langs !== undefined ? options.langs : options.lang;
  const wantLangs = Array.isArray(rawLangs)
    ? rawLangs.map(s => String(s).trim().toLowerCase()).filter(Boolean)
    : rawLangs
      ? String(rawLangs).split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
      : [];

  let selected = captions.filter(c => includeAuto || !c.isAutoGenerated);
  if (selected.length === 0 && includeAuto) selected = captions;
  if (wantLangs.length > 0 && !wantLangs.includes('all')) {
    selected = selected.filter(c => {
      const code = String(c.languageCode || '').toLowerCase();
      return wantLangs.some(w => code === w || code.startsWith(`${w}-`));
    });
  } else if (wantLangs.length === 0 && selected.length > 1) {
    selected = [selected[0]];
  }

  const out = [];
  for (const cap of selected) {
    if (!isAllowedYouTubeMediaUrl(cap.baseUrl)) continue;
    const u = new URL(cap.baseUrl);
    u.searchParams.set('fmt', 'json3');
    const resp = await fetchValidated(
      u.toString(),
      { signal: AbortSignal.timeout(15000) },
      isAllowedYouTubeMediaUrl
    );
    if (!resp.ok) continue;
    const rawText = (await readResponseText(resp, MAX_SUB_THUMB_BYTES)).trim();
    if (!rawText) continue;
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (e) {
      continue;
    }
    const content = format === 'json3'
      ? rawText
      : format === 'vtt'
        ? formatJson3ToVtt(parsed)
        : formatJson3ToSrt(parsed);
    out.push({
      languageCode: cap.languageCode,
      name: cap.name,
      isAutoGenerated: cap.isAutoGenerated,
      format,
      content,
    });
  }
  return out;
}

async function downloadSubtitles(videoIdOrQuery, outputBasePath, options = {}) {
  if (!outputBasePath || outputBasePath === '-') return [];
  const subs = await getSubtitles(videoIdOrQuery, options);
  const written = [];
  const usedPaths = new Set();
  const baseNoExt = outputBasePath.replace(/\.[^.\\/]+$/, '');
  for (const s of subs) {
    const safeLang = sanitizeTemplateValue(s.languageCode || 'sub') || 'sub';
    const safeFmt =
      s.format === 'vtt' || s.format === 'json3' ? s.format : 'srt';
    const autoTag = s.isAutoGenerated ? '.auto' : '';
    const filePath = `${baseNoExt}.${safeLang}${autoTag}.${safeFmt}`;
    if (usedPaths.has(filePath)) continue;
    usedPaths.add(filePath);
    fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
    fs.writeFileSync(filePath, s.content, 'utf8');
    written.push({ ...s, format: safeFmt, path: filePath });
  }
  return written;
}

async function downloadThumbnail(thumbnailUrl, outputBasePath) {
  if (!outputBasePath || outputBasePath === '-') return null;
  if (!isAllowedYouTubeMediaUrl(thumbnailUrl)) return null;
  const resp = await fetchValidated(
    thumbnailUrl,
    { signal: AbortSignal.timeout(15000) },
    isAllowedYouTubeMediaUrl
  );
  if (!resp.ok) return null;
  const ct = String(resp.headers.get('content-type') || '').toLowerCase();
  if (!ct.startsWith('image/')) return null;
  const ext = ct.includes('webp') ? 'webp' : (ct.includes('png') ? 'png' : 'jpg');
  const baseNoExt = outputBasePath.replace(/\.[^.\\/]+$/, '');
  const outPath = `${baseNoExt}.${ext}`;
  const rawBytes = await readResponseBytes(resp, MAX_SUB_THUMB_BYTES);
  const bytes = Buffer.from(
    rawBytes.buffer,
    rawBytes.byteOffset,
    rawBytes.byteLength
  );
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, bytes);
  return outPath;
}

async function writeSidecars(finalPath, media, options = {}) {
  const sidecars = {};
  if (!finalPath || finalPath === '-') return sidecars;
  const baseNoExt = finalPath.replace(/\.[^.\\/]+$/, '');

  if (options.writeInfoJson) {
    const infoPath = `${baseNoExt}.info.json`;
    const dump = {
      videoId: media.videoId,
      url: media.url,
      title: media.title,
      author: media.author,
      channelId: media.channelId,
      durationSec: media.durationSec,
      viewCount: media.viewCount,
      publishDate: media.publishDate,
      category: media.category,
      thumbnail: media.thumbnail,
      description: media.description,
      chapters: media.chapters || [],
      isGuest: media.isGuest,
      hasPremiumVideo: media.hasPremiumVideo,
      hasPremiumAudio: media.hasPremiumAudio,
      captions: (media.captions || []).map(c => ({
        languageCode: c.languageCode,
        name: c.name,
        isAutoGenerated: c.isAutoGenerated,
      })),
    };
    fs.writeFileSync(infoPath, JSON.stringify(dump, null, 2), 'utf8');
    sidecars.infoJsonPath = infoPath;
  }

  if (options.writeDescription && media.description) {
    const descPath = `${baseNoExt}.description`;
    fs.writeFileSync(descPath, media.description, 'utf8');
    sidecars.descriptionPath = descPath;
  }

  if (options.writeThumbnail && media.thumbnail) {
    sidecars.thumbnailPath = await downloadThumbnail(media.thumbnail, finalPath);
  }

  if (options.writeSubs || options.writeAutoSubs) {
    sidecars.subtitles = await downloadSubtitles(media.videoId, finalPath, {
      _media: media,
      langs: options.subLangs,
      includeAuto: Boolean(options.writeAutoSubs),
      format: options.subFormat || 'srt',
    });
  }

  return sidecars;
}

/**
 * Lists all available video formats, audio formats, audio tracks,
 * Premium flags, captions, and chapters for a video.
 */
async function listFormats(videoIdOrQuery, options = {}) {
  const media = await resolveMediaFormats(videoIdOrQuery, options);
  return {
    videoId: media.videoId,
    url: media.url,
    title: media.title,
    author: media.author,
    durationSec: media.durationSec,
    isGuest: media.isGuest,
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
      ext: String(f.mimeType || '').includes('webm') ? 'webm' : 'mp4',
      qualityLabel: getFormatQualityKey(f),
      width: Number(f.width) || 0,
      height: Number(f.height) || 0,
      fps: Number(f.fps) || 0,
      codec: getCodecShort(f.mimeType),
      bitrate: Number(f.bitrate) || 0,
      contentLength: Number(f.contentLength) || null,
      isPremium: isPremiumVideoFormat(f),
      transport: isDirectUrl(f.url) ? 'direct' : 'sabr',
    })),
    audioFormats: media.audioFormats.map(f => ({
      itag: f.itag,
      ext: String(f.mimeType || '').includes('webm') ? 'webm' : 'm4a',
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
      transport: isDirectUrl(f.url) ? 'direct' : 'sabr',
    })),
  };
}

function formatFormatsTable(info) {
  const modeLbl = info.isGuest ? 'Guest TVHTML5' : 'Auth TVHTML5';
  const pVid = info.hasPremiumVideo ? 'YES' : 'no';
  const pAud = info.hasPremiumAudio ? 'YES' : 'no';
  const hdr = `[info] ${info.videoId} | ` + `${info.title} (${info.durationSec}s)`;
  const modeLine =
    `Mode: ${modeLbl} | ` +
    `Premium Video: ${pVid} | ` +
    `Premium Audio: ${pAud}`;
  const lines = [
    hdr,
    modeLine,
    '',
    'ID    EXT   RESOLUTION   FPS  CODEC   BITRATE     NOTES',
    '----  ----  -----------  ---  ------  ----------  -----',
  ];
  for (const v of info.videoFormats || []) {
    const id = String(v.itag).padEnd(4);
    const ext = String(v.ext).padEnd(4);
    const res = String(v.qualityLabel).padEnd(11);
    const fps = String(v.fps || '-').padEnd(3);
    const cod = String(v.codec).padEnd(6);
    const kbps = `${Math.round((v.bitrate || 0) / 1000)}k`.padEnd(10);
    const tags = [v.isPremium ? 'PREMIUM' : '', v.transport]
      .filter(Boolean)
      .join(' ');
    lines.push(`${id}  ${ext}  ${res}  ${fps}  ${cod}  ${kbps}  ${tags}`);
  }
  lines.push('');
  lines.push('ID    EXT   TYPE         CH   CODEC   BITRATE     NOTES');
  lines.push('----  ----  -----------  ---  ------  ----------  -----');
  for (const a of info.audioFormats || []) {
    const id = String(a.itag).padEnd(4);
    const ext = String(a.ext).padEnd(4);
    const typ = 'audio only'.padEnd(11);
    const ch = String(a.channels || 2).padEnd(3);
    const cod = String(a.codec).padEnd(6);
    const kbps = `${Math.round((a.bitrate || 0) / 1000)}k`.padEnd(10);
    const tags = [
      a.isPremium ? 'PREMIUM' : '',
      a.isDrc ? 'DRC' : '',
      a.isOriginal ? 'orig' : '',
      a.isAutoDubbed ? 'auto-dub' : '',
      a.trackName || '',
      a.transport,
    ]
      .filter(Boolean)
      .join(' ');
    lines.push(`${id}  ${ext}  ${typ}  ${ch}  ${cod}  ${kbps}  ${tags}`);
  }
  if (info.captions && info.captions.length > 0) {
    const cList = info.captions
      .map(c => `${c.languageCode}${c.isAutoGenerated ? '(auto)' : ''}`)
      .join(', ');
    lines.push('', `Subtitles: ${cList}`);
  }
  return lines.join('\n');
}

/**
 * Downloads YouTube video (default: highest resolution + highest quality audio,
 * automatically preferring Premium enhanced bitrate video & Premium 774/141 audio
 * when authenticated) and losslessly muxes into .webm or .mp4 in pure JS.
 */
async function downloadVideo(videoIdOrQuery, outputPath = null, options = {}) {
  const parsedExpr = options.format
    ? parseFormatExpression(options.format)
    : {};
  if (parsedExpr.mode === 'audio' && !options.videoItag) {
    const msg = [
      'Audio-only format expression;',
      'use downloadAudio() instead',
    ].join(' ');
    throw new Error(msg);
  }
  const includeAudio =
    options.includeAudio !== undefined
      ? Boolean(options.includeAudio)
      : parsedExpr.includeAudio !== false;
  const quality = options.quality || parsedExpr.quality || 'highest';
  const container = options.container || parsedExpr.container || 'auto';
  const maxHeight = Number(options.maxHeight || parsedExpr.maxHeight || 0);
  const videoItag = Number(options.videoItag || parsedExpr.videoItag || 0);
  const audioItag = Number(options.audioItag || parsedExpr.audioItag || 0);
  const preferPremium = options.preferPremium !== false;

  const media = await resolveMediaFormats(videoIdOrQuery, options);
  if (!media.videoFormats || media.videoFormats.length === 0) {
    throw new Error(`No video formats found for ${media.videoId}`);
  }

  const chosenVideo = pickVideoFormat(media.videoFormats, {
    quality,
    container,
    maxHeight,
    videoItag,
    includeAudio,
    preferPremium,
  });
  if (!chosenVideo) {
    throw new Error(`No matching video format for ${media.videoId}`);
  }

  const isWebm = String(chosenVideo.mimeType || '').toLowerCase().includes('webm');
  const ext = isWebm ? 'webm' : 'mp4';
  const chosenAudio = includeAudio
    ? pickAudioFormat(media.audioFormats, {
        wantWebm: isWebm,
        preferPremium,
        audioItag,
        audioTrack: options.audioTrack || 'default',
        allowSurround: Boolean(options.allowSurround),
      })
    : null;

  if (includeAudio && !chosenAudio) {
    throw new Error(`No matching ${ext} audio track for ${media.videoId}`);
  }
  if (includeAudio && chosenAudio) {
    const audioMime = String(chosenAudio.mimeType || '').toLowerCase();
    const audioIsWebm = audioMime.includes('webm');
    const audioIsMp4 = audioMime.includes('mp4');
    const compatible = isWebm ? audioIsWebm : audioIsMp4;
    if (!compatible) {
      const aExt = audioIsWebm ? 'webm' : 'mp4';
      const msg = [
        `Incompatible containers: video ${chosenVideo.itag}`,
        `(${ext}) + audio ${chosenAudio.itag} (${aExt})`,
      ].join(' ');
      throw new Error(msg);
    }
  }

  let videoPct = 0;
  let audioPct = 0;
  const emitProgress = phase => {
    if (typeof options.onProgress !== 'function') return;
    const pct = includeAudio
      ? Math.round(videoPct * 0.72 + audioPct * 0.23)
      : Math.round(videoPct * 0.95);
    options.onProgress({
      phase,
      percent: Math.min(99, pct),
      videoPercent: videoPct,
      audioPercent: audioPct,
      videoItag: chosenVideo.itag,
      audioItag: chosenAudio?.itag || null,
    });
  };

  let videoBytes;
  let audioBytes = null;

  if (includeAudio) {
    [videoBytes, audioBytes] = await Promise.all([
      downloadTrackBytes(media, chosenVideo, 'video', p => {
        videoPct = p;
        emitProgress('downloading');
      }),
      downloadTrackBytes(media, chosenAudio, 'audio', p => {
        audioPct = p;
        emitProgress('downloading');
      }),
    ]);
  } else {
    videoBytes = await downloadTrackBytes(media, chosenVideo, 'video', p => {
      videoPct = p;
      emitProgress('downloading');
    });
  }

  emitProgress('muxing');
  let finalBytes;
  if (includeAudio) {
    const muxed = isWebm
      ? muxWebmVideoAudio(videoBytes, audioBytes)
      : muxFmp4VideoAudio(videoBytes, audioBytes);
    if (!muxed.ok || !muxed.bytes) {
      throw new Error(`Mux ${ext} failed: ${muxed.error || 'UNKNOWN'}`);
    }
    finalBytes = muxed.bytes;
  } else if (isWebm) {
    const fin = finalizeWebmSingleTrack(videoBytes);
    finalBytes = fin.ok && fin.bytes ? fin.bytes : videoBytes;
  } else {
    finalBytes = videoBytes;
  }

  const finalBuffer = Buffer.from(
    finalBytes.buffer,
    finalBytes.byteOffset,
    finalBytes.byteLength
  );

  const qLabel = getFormatQualityKey(chosenVideo);
  const meta = {
    videoId: media.videoId,
    title: media.title,
    author: media.author,
    ext,
    resolution: qLabel,
    height: chosenVideo.height,
    fps: chosenVideo.fps,
    itag: chosenVideo.itag,
    audioItag: chosenAudio?.itag || null,
    vcodec: getCodecShort(chosenVideo.mimeType),
    acodec: chosenAudio ? getCodecShort(chosenAudio.mimeType) : '',
    playlistIndex: options.playlistIndex,
    playlistTitle: options.playlistTitle,
  };

  const finalPath = resolveFinalOutputPath(outputPath, meta);
  if (finalPath === '-') {
    process.stdout.write(finalBuffer);
  } else if (finalPath) {
    fs.mkdirSync(path.dirname(path.resolve(finalPath)), { recursive: true });
    fs.writeFileSync(finalPath, finalBuffer);
  }

  const sidecars = await writeSidecars(finalPath, media, options);
  if (typeof options.onProgress === 'function') {
    options.onProgress({
      phase: 'done',
      percent: 100,
      videoPercent: 100,
      audioPercent: includeAudio ? 100 : 0,
      videoItag: chosenVideo.itag,
      audioItag: chosenAudio?.itag || null,
    });
  }

  return {
    info: {
      videoId: media.videoId,
      url: media.url,
      title: media.title,
      author: media.author,
      durationSec: media.durationSec,
      durationMs: media.durationMs,
      thumbnail: media.thumbnail,
      chapters: media.chapters,
      isGuest: media.isGuest,
      hasPremiumVideo: media.hasPremiumVideo,
      hasPremiumAudio: media.hasPremiumAudio,
    },
    buffer: finalBuffer,
    outputPath: finalPath,
    ext,
    qualityLabel: qLabel,
    includeAudio,
    videoFormat: {
      itag: chosenVideo.itag,
      width: Number(chosenVideo.width) || 0,
      height: Number(chosenVideo.height) || 0,
      fps: Number(chosenVideo.fps) || 0,
      codec: meta.vcodec,
      bitrate: Number(chosenVideo.bitrate) || 0,
      isPremium: isPremiumVideoFormat(chosenVideo),
    },
    audioFormat: chosenAudio
      ? {
          itag: chosenAudio.itag,
          codec: meta.acodec,
          bitrate: Number(chosenAudio.bitrate) || 0,
          isPremium: isPremiumAudioFormat(chosenAudio),
          trackId: chosenAudio.audioTrack?.id || null,
          trackName: chosenAudio.audioTrack?.displayName || null,
        }
      : null,
    sizeBytes: finalBuffer.length,
    sidecars,
  };
}

function parsePlaylistItems(spec, total) {
  if (!spec) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }
  const indices = new Set();
  for (const part of String(spec).split(',')) {
    const p = part.trim();
    if (!p) continue;
    const range = p.match(/^(\d*)\s*[-:]\s*(\d*)$/);
    if (range) {
      const start = Math.max(1, Number(range[1]) || 1);
      const end = Math.min(total, Number(range[2]) || total);
      for (let i = start; i <= end; i++) indices.add(i);
    } else if (/^\d+$/.test(p)) {
      const n = Number(p);
      if (n >= 1 && n <= total) indices.add(n);
    }
  }
  return Array.from(indices).sort((a, b) => a - b);
}

function loadDownloadArchive(archivePath) {
  const seen = new Set();
  if (!archivePath || !fs.existsSync(archivePath)) return seen;
  const content = fs.readFileSync(archivePath, 'utf8');
  for (const line of content.split(/\r?\n/)) {
    const m = line.trim().match(/^(?:youtube\s+)?([a-zA-Z0-9_-]{11})$/);
    if (m) seen.add(m[1]);
  }
  return seen;
}

function appendDownloadArchive(archivePath, videoId) {
  if (!archivePath || !videoId) return;
  fs.mkdirSync(path.dirname(path.resolve(archivePath)), { recursive: true });
  fs.appendFileSync(archivePath, `youtube ${videoId}\n`, 'utf8');
}

async function downloadPlaylist(playlistIdOrUrl, outputDirOrTemplate = '.', options = {}) {
  const limit = Number(options.limit) || 100;
  const playlist = await getPlaylist(playlistIdOrUrl, limit);
  const selectedIndices = parsePlaylistItems(options.playlistItems, playlist.items.length);
  const maxDownloads = Number(options.maxDownloads) || Infinity;
  const archiveSet = loadDownloadArchive(options.downloadArchive);
  const mode = options.mode === 'audio' ? 'audio' : 'video';
  const continueOnError = options.continueOnError !== false;

  const outTarget = outputDirOrTemplate;
  const isTemplate = typeof outTarget === 'string' && outTarget.includes('%(');
  if (outTarget && outTarget !== '-' && !isTemplate) {
    fs.mkdirSync(outTarget, { recursive: true });
  }

  const wantSidecars = Boolean(
    options.writeInfoJson ||
    options.writeDescription ||
    options.writeThumbnail ||
    options.writeSubs ||
    options.writeAutoSubs
  );

  const results = [];
  const skipped = [];
  const errors = [];
  let completed = 0;

  for (const idx of selectedIndices) {
    if (completed >= maxDownloads) break;
    const item = playlist.items[idx - 1];
    if (!item) continue;
    if (archiveSet.has(item.videoId)) {
      skipped.push({ index: idx, videoId: item.videoId, reason: 'archive' });
      continue;
    }
    if (typeof options.onItemStart === 'function') {
      options.onItemStart({ index: idx, total: selectedIndices.length, item });
    }
    try {
      const itemOpts = {
        ...options,
        playlistIndex: idx,
        playlistTitle: playlist.title,
      };
      let res;
      if (mode === 'audio') {
        res = await downloadSabrAudio(item.videoId, null, itemOpts);
        if (options.remuxOggOpus && res.buffer) {
          const remux = remuxWebmOpusToOggOpus(new Uint8Array(res.buffer), {
            title: res.info?.title,
            author: res.info?.author,
          });
          if (remux.ok && remux.bytes) {
            const oggBuf = Buffer.from(
              remux.bytes.buffer,
              remux.bytes.byteOffset,
              remux.bytes.byteLength
            );
            res.buffer = oggBuf;
            res.sizeBytes = oggBuf.length;
          }
        }
        const aItag = res.info?.itag || 251;
        const aExt =
          Number(aItag) === 141 || Number(aItag) === 140 ? 'm4a' : 'opus';
        const audioMeta = {
          videoId: res.info?.videoId || item.videoId,
          title: res.info?.title || item.title,
          author: res.info?.author || item.author,
          ext: aExt,
          itag: aItag,
          audioItag: aItag,
          acodec: aExt === 'm4a' ? 'AAC' : 'Opus',
          playlistIndex: idx,
          playlistTitle: playlist.title,
        };
        const finalPath = resolveFinalOutputPath(outTarget, audioMeta);
        res.outputPath = finalPath;
        if (finalPath === '-') {
          process.stdout.write(res.buffer);
        } else if (finalPath) {
          fs.mkdirSync(path.dirname(path.resolve(finalPath)), {
            recursive: true,
          });
          fs.writeFileSync(finalPath, res.buffer);
        }
        if (wantSidecars && finalPath && finalPath !== '-') {
          const mediaMeta = await resolveMediaFormats(item.videoId, itemOpts);
          res.sidecars = await writeSidecars(finalPath, mediaMeta, itemOpts);
        }
      } else {
        res = await downloadVideo(item.videoId, outTarget, itemOpts);
      }
      if (options.downloadArchive) {
        appendDownloadArchive(options.downloadArchive, item.videoId);
        archiveSet.add(item.videoId);
      }
      completed++;
      results.push({ index: idx, videoId: item.videoId, outputPath: res.outputPath, sizeBytes: res.sizeBytes });
      if (typeof options.onItemComplete === 'function') {
        options.onItemComplete({ index: idx, item, result: res });
      }
    } catch (err) {
      errors.push({ index: idx, videoId: item.videoId, error: err?.message || String(err) });
      if (typeof options.onItemError === 'function') {
        options.onItemError({ index: idx, item, error: err });
      }
      if (!continueOnError) throw err;
    }
  }

  return {
    playlistId: playlist.playlistId,
    title: playlist.title,
    total: playlist.items.length,
    downloaded: results.length,
    skipped,
    errors,
    results,
  };
}

module.exports = {
  isAllowedYouTubeMediaUrl,
  decodeXtagsText,
  isDrcAudioFormat,
  isOriginalAudioFormat,
  isAutoDubbedAudioFormat,
  isPremiumVideoFormat,
  isPremiumAudioFormat,
  getFormatQualityKey,
  getCodecShort,
  buildQualityOptions,
  buildAudioTrackOptions,
  parseFormatExpression,
  pickVideoFormat,
  pickAudioFormat,
  renderOutputTemplate,
  parsePlaylistItems,
  loadDownloadArchive,
  appendDownloadArchive,
  formatJson3ToSrt,
  formatJson3ToVtt,
  listFormats,
  formatFormatsTable,
  getSubtitles,
  downloadSubtitles,
  downloadThumbnail,
  downloadVideo,
  downloadPlaylist,
};
