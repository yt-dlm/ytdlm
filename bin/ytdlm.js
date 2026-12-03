#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const pkg = require('../package.json');
const {
  streamAudio,
  downloadAudio,
  downloadVideo,
  listFormats,
  formatFormatsTable,
  resolveMediaFormats,
  getPlaylist,
  downloadPlaylist,
  getSubtitles,
  downloadSubtitles,
  downloadThumbnail,
  pickVideoFormat,
  pickAudioFormat,
  parseFormatExpression,
  renderOutputTemplate,
  extractVideoId,
  extractPlaylistId,
  getInfo,
  searchVideos,
  sanitizeFilename,
  startServer,
  auth,
  muxer,
} = require('../src/index');

const AUDIO_ITAG_STRS = new Set([
  '139', '140', '141', '171', '249', '250', '251',
  '256', '258', '328', '380', '773', '774',
]);
const VALID_SUB_FORMATS = new Set(['srt', 'vtt', 'json3']);
const VALID_AUDIO_FORMATS = new Set(['webm', 'opus', 'ogg', 'm4a']);
const VALID_CONTAINERS = new Set(['auto', 'webm', 'mp4']);

function parseStrictInt(raw, flagName, min, max) {
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) {
    throw new Error(`Invalid integer for ${flagName}: ${raw}`);
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`Out of range for ${flagName}: ${raw}`);
  }
  return n;
}

function printHelp() {
  const lines = [
    `ytdlm v${pkg.version} - Pure-JS YouTube Media Tool`,
    '================================================',
    '',
    'USAGE:',
    '  ytdlm video <url_or_query> [options]',
    '  ytdlm download <url_or_query> [options]',
    '  ytdlm audio <url_or_query> [options]',
    '  ytdlm stream <url_or_query> [options]',
    '  ytdlm <url_or_query> -o - [options]',
    '  ytdlm formats <url_or_query> [-j]',
    '  ytdlm playlist <playlist_url> [options]',
    '  ytdlm subs <url_or_query> [--sub-langs en,vi]',
    '  ytdlm info <url_or_query> [-j]',
    '  ytdlm search <query> [-n 5] [-j]',
    '  ytdlm serve [--port 8787] [--host 127.0.0.1]',
    '  ytdlm auth <login|status|logout>',
    '',
    'VIDEO & FORMAT OPTIONS:',
    '  -F, --list-formats     List all formats & tracks',
    '  -f, --format <expr>    Format/itag (248+251, 251)',
    '  -Q, --quality <q>      highest|4k|1080p|720p|worst',
    '  --container <fmt>      auto|webm|mp4',
    '  --merge-output-format  Alias for --container',
    '  --no-audio             Download video only',
    '  -x, --extract-audio    Download audio only',
    '  --audio-format <fmt>   webm|opus|ogg',
    '  --ogg-opus             Remux audio to Ogg Opus',
    '  --audio-track <lang>   Select audio track/lang',
    '  --no-premium           Disable Premium priority',
    '',
    'SUBTITLES, PLAYLIST & METADATA:',
    '  --write-subs           Download manual subtitles',
    '  --write-auto-subs      Include auto subtitles',
    '  --sub-langs <en,vi>    Subtitle languages',
    '  --sub-format <fmt>     srt|vtt|json3 (def: srt)',
    '  --write-thumbnail      Save video thumbnail',
    '  --write-info-json      Save metadata .info.json',
    '  --write-description    Save .description file',
    '  --playlist-items <s>   Item spec (e.g. 1-5,8)',
    '  --download-archive <f> Skip IDs listed in file',
    '  --yes-playlist         Download full playlist',
    '  --no-playlist          Download single video only',
    '  --get-title/--get-id   Print field, skip media',
    '  --get-duration         Print duration',
    '  --get-thumbnail        Print thumbnail URL',
    '  --get-filename         Print resolved filename',
    '  --skip-download        Do not download media',
    '',
    'STREAM & GENERAL OPTIONS:',
    '  -o, --output <path>    File, dir, template, or -',
    '  --guest                Force Guest TVHTML5 mode',
    '  --start <ms>           Stream start offset (ms)',
    '  --speed <0.10..4.00>   Audio speed (e.g. 1.25)',
    '  --no-preserve-pitch    Tape resampling mode',
    '  -j, --dump-json        Output JSON metadata',
    '  -n, --limit <num>      Max search/playlist items',
    '  -p, --port <port>      Server port (def: 8787)',
    '  --host <host>          Server host (127.0.0.1)',
    '  -q, --quiet            Suppress stderr logs',
    '  -v, --version          Show version number',
    '  -h, --help             Show this help message',
    '',
    'LEGAL: Provided AS-IS (see DISCLAIMER.md).',
    'No party (authors or users) assumes any liability.',
    '',
  ];
  process.stderr.write(lines.join('\n'));
}

function hasAnyGetFlag(args) {
  return Boolean(
    args.getTitle ||
    args.getId ||
    args.getDuration ||
    args.getThumbnail ||
    args.getFilename
  );
}

function hasAnySidecarFlag(args) {
  return Boolean(
    args.writeSubs ||
    args.writeAutoSubs ||
    args.writeThumbnail ||
    args.writeInfoJson ||
    args.writeDescription
  );
}

function parseArgs(argv) {
  const args = {
    command: null,
    positional: [],
    output: null,
    itag: null,
    formatExpr: null,
    listFormats: false,
    quality: null,
    container: 'auto',
    includeAudio: true,
    audioOnly: false,
    audioFormat: null,
    remuxOggOpus: false,
    audioTrack: null,
    preferPremium: true,
    writeSubs: false,
    writeAutoSubs: false,
    subLangs: null,
    subFormat: 'srt',
    writeThumbnail: false,
    writeInfoJson: false,
    writeDescription: false,
    playlistItems: null,
    downloadArchive: null,
    yesPlaylist: false,
    noPlaylist: false,
    getTitle: false,
    getId: false,
    getDuration: false,
    getThumbnail: false,
    getFilename: false,
    skipDownload: false,
    guest: false,
    loop: false,
    startMs: 0,
    speed: 1.0,
    preservePitch: true,
    json: false,
    quiet: false,
    limit: 5,
    limitSet: false,
    maxDownloads: null,
    port: undefined,
    host: undefined,
    help: false,
    version: false,
  };

  const knownCommands = new Set([
    'stream',
    'download',
    'video',
    'dl-video',
    'audio',
    'formats',
    'playlist',
    'subs',
    'info',
    'search',
    'serve',
    'auth',
  ]);
  let endOfOptions = false;

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (endOfOptions) {
      args.positional.push(raw);
      continue;
    }
    if (raw === '--') {
      endOfOptions = true;
      continue;
    }

    let a = raw;
    let inlineVal = null;
    if (raw.startsWith('--') && raw.includes('=')) {
      const idx = raw.indexOf('=');
      a = raw.slice(0, idx);
      inlineVal = raw.slice(idx + 1);
    }
    const takeVal = (flagName, allowDash = false) => {
      if (inlineVal !== null) {
        if (
          inlineVal === '' ||
          inlineVal === '--' ||
          (inlineVal.startsWith('-') && !(allowDash && inlineVal === '-'))
        ) {
          throw new Error(`Missing value for ${flagName}`);
        }
        return inlineVal;
      }
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${flagName}`);
      }
      const next = argv[i + 1];
      if (
        next === '--' ||
        (next.startsWith('-') && !(allowDash && next === '-'))
      ) {
        throw new Error(`Missing value for ${flagName}`);
      }
      i++;
      return next;
    };

    if (a === '-h' || a === '--help') {
      args.help = true;
    } else if (a === '-v' || a === '--version') {
      args.version = true;
    } else if (a === '-j' || a === '--dump-json' || a === '--json') {
      args.json = true;
    } else if (a === '-q' || a === '--quiet' || a === '--no-warnings') {
      args.quiet = true;
    } else if (a === '-F' || a === '--list-formats') {
      args.listFormats = true;
    } else if (a === '--guest') {
      args.guest = true;
    } else if (a === '--loop' || a === '--infinite') {
      args.loop = true;
    } else if (a === '--no-preserve-pitch' || a === '--tape') {
      args.preservePitch = false;
    } else if (a === '--no-audio' || a === '--video-only') {
      args.includeAudio = false;
    } else if (a === '-x' || a === '--extract-audio' || a === '--audio-only') {
      args.audioOnly = true;
    } else if (a === '--ogg-opus') {
      args.remuxOggOpus = true;
    } else if (a === '--no-premium') {
      args.preferPremium = false;
    } else if (a === '--write-subs' || a === '--write-sub') {
      args.writeSubs = true;
    } else if (a === '--write-auto-subs' || a === '--write-auto-sub') {
      args.writeAutoSubs = true;
    } else if (a === '--write-thumbnail') {
      args.writeThumbnail = true;
    } else if (a === '--write-info-json') {
      args.writeInfoJson = true;
    } else if (a === '--write-description') {
      args.writeDescription = true;
    } else if (a === '--yes-playlist') {
      args.yesPlaylist = true;
    } else if (a === '--no-playlist') {
      args.noPlaylist = true;
    } else if (a === '--get-title') {
      args.getTitle = true;
    } else if (a === '--get-id') {
      args.getId = true;
    } else if (a === '--get-duration') {
      args.getDuration = true;
    } else if (a === '--get-thumbnail') {
      args.getThumbnail = true;
    } else if (a === '--get-filename') {
      args.getFilename = true;
    } else if (a === '--skip-download') {
      args.skipDownload = true;
    } else if (a === '-o' || a === '--output') {
      args.output = takeVal(a, true);
    } else if (a === '-f' || a === '--format' || a === '--itag') {
      const val = takeVal(a);
      args.formatExpr = val;
      args.itag = AUDIO_ITAG_STRS.has(val) ? Number(val) : null;
    } else if (a === '-Q' || a === '--quality') {
      args.quality = takeVal(a);
    } else if (a === '--container' || a === '--merge-output-format') {
      const ct = takeVal(a).toLowerCase();
      if (!VALID_CONTAINERS.has(ct)) {
        throw new Error(`Invalid --container: ${ct}`);
      }
      args.container = ct;
    } else if (a === '--audio-format') {
      const af = takeVal(a).toLowerCase();
      if (!VALID_AUDIO_FORMATS.has(af)) {
        throw new Error(`Invalid --audio-format: ${af}`);
      }
      args.audioFormat = af;
      if (af === 'opus' || af === 'ogg') args.remuxOggOpus = true;
    } else if (a === '--audio-track') {
      args.audioTrack = takeVal(a);
    } else if (a === '--sub-langs' || a === '--sub-lang') {
      const sl = takeVal(a);
      const parts = sl.split(',').map(s => s.trim()).filter(Boolean);
      args.subLangs = parts.length > 0 ? parts : null;
    } else if (a === '--sub-format') {
      const sf = takeVal(a).toLowerCase();
      if (!VALID_SUB_FORMATS.has(sf)) {
        throw new Error(`Invalid --sub-format: ${sf}`);
      }
      args.subFormat = sf;
    } else if (a === '--playlist-items') {
      args.playlistItems = takeVal(a);
    } else if (a === '--download-archive') {
      args.downloadArchive = takeVal(a);
    } else if (a === '--start' || a === '--start-ms') {
      args.startMs = parseStrictInt(takeVal(a), a, 0, Number.MAX_SAFE_INTEGER);
    } else if (a === '--speed' || a === '--rate') {
      args.speed = takeVal(a);
    } else if (a === '-n' || a === '--limit') {
      args.limit = parseStrictInt(takeVal(a), a, 1, 10000);
      args.limitSet = true;
    } else if (a === '--max-downloads') {
      const md = parseStrictInt(takeVal(a), a, 1, 100000);
      args.maxDownloads = md;
      if (!args.limitSet) args.limit = md;
    } else if (a === '-p' || a === '--port') {
      args.port = parseStrictInt(takeVal(a), a, 0, 65535);
    } else if (a === '--host') {
      args.host = takeVal(a);
    } else if (raw.startsWith('-')) {
      continue;
    } else if (
      !args.command &&
      args.positional.length === 0 &&
      knownCommands.has(raw.toLowerCase())
    ) {
      const low = raw.toLowerCase();
      args.command = low === 'dl-video' ? 'video' : low;
    } else {
      args.positional.push(raw);
    }
  }

  if (!args.command) {
    if (args.listFormats) {
      args.command = 'formats';
    } else if (args.json && !hasAnyGetFlag(args) && !args.skipDownload) {
      args.command = 'info';
    } else if (args.output === '-') {
      args.command = 'stream';
    } else if (args.positional.length > 0) {
      args.command = 'download';
    }
  }

  return args;
}

function formatDurationClock(sec) {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p2 = n => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${p2(m)}:${p2(s)}` : `${m}:${p2(s)}`;
}

function isDirPath(p) {
  if (!p) return false;
  if (p.endsWith('/') || p.endsWith('\\')) return true;
  return fs.existsSync(p) && fs.statSync(p).isDirectory();
}

function resolveCliPath(outSpec, meta) {
  if (!outSpec) {
    const suffix = meta.resolution ? ` [${meta.resolution}]` : '';
    const fname = sanitizeFilename(
      `${meta.title || 'YouTube Video'}${suffix}`,
      meta.author || '',
      meta.itag || 251,
      meta.ext || 'webm'
    );
    return path.resolve(process.cwd(), fname);
  }
  if (outSpec === '-') return '-';
  if (outSpec.includes('%(')) return renderOutputTemplate(outSpec, meta);
  if (isDirPath(outSpec)) {
    const suffix = meta.resolution ? ` [${meta.resolution}]` : '';
    const fname = sanitizeFilename(
      `${meta.title || 'YouTube Video'}${suffix}`,
      meta.author || '',
      meta.itag || 251,
      meta.ext || 'webm'
    );
    return path.join(outSpec, fname);
  }
  return outSpec;
}

async function writeCliSidecars(finalPath, media, args) {
  if (!finalPath || finalPath === '-' || !hasAnySidecarFlag(args)) return;
  const baseNoExt = finalPath.replace(/\.[^.\\/]+$/, '');
  fs.mkdirSync(path.dirname(path.resolve(finalPath)), { recursive: true });

  if (args.writeInfoJson) {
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
    };
    fs.writeFileSync(`${baseNoExt}.info.json`, JSON.stringify(dump, null, 2), 'utf8');
  }
  if (args.writeDescription && media.description) {
    fs.writeFileSync(`${baseNoExt}.description`, media.description, 'utf8');
  }
  if (args.writeThumbnail && media.thumbnail) {
    await downloadThumbnail(media.thumbnail, finalPath);
  }
  if (args.writeSubs || args.writeAutoSubs) {
    await downloadSubtitles(media.videoId, finalPath, {
      _media: media,
      langs: args.subLangs || undefined,
      includeAuto: Boolean(args.writeAutoSubs),
      format: args.subFormat || 'srt',
    });
  }
}

function isAudioModeSelected(args) {
  if (args.command === 'audio' || args.audioOnly) return true;
  if (args.formatExpr) {
    return parseFormatExpression(args.formatExpr).mode === 'audio';
  }
  return false;
}

function buildVideoOptions(args, log) {
  return {
    format: args.formatExpr || undefined,
    quality: args.quality || undefined,
    container: args.container && args.container !== 'auto'
      ? args.container
      : undefined,
    includeAudio: args.includeAudio ? undefined : false,
    audioTrack: args.audioTrack || undefined,
    preferPremium: args.preferPremium,
    guest: args.guest,
    writeSubs: args.writeSubs,
    writeAutoSubs: args.writeAutoSubs,
    subLangs: args.subLangs || undefined,
    subFormat: args.subFormat || 'srt',
    writeThumbnail: args.writeThumbnail,
    writeInfoJson: args.writeInfoJson,
    writeDescription: args.writeDescription,
    onProgress(p) {
      if (!args.quiet && args.output !== '-') {
        const tag = `${p.phase} ${p.percent}%`;
        process.stderr.write(`\r[ytdlm] [video ${p.videoItag}] ${tag}`);
      }
    },
  };
}

async function runAudioDownload(target, args, log) {
  if (args.audioFormat === 'm4a') {
    throw new Error('m4a audio-only unsupported; use webm/opus/ogg');
  }
  const wantRemux = Boolean(
    args.remuxOggOpus ||
    args.audioFormat === 'opus' ||
    args.audioFormat === 'ogg'
  );
  const ext = args.audioFormat === 'ogg'
    ? 'ogg'
    : args.audioFormat === 'webm'
      ? 'webm'
      : 'opus';

  let outTarget = args.output;
  if (!outTarget || outTarget.includes('%(') || isDirPath(outTarget)) {
    const info = await getInfo(target, {
      itag: args.itag,
      guest: args.guest,
      speed: args.speed,
      preservePitch: args.preservePitch,
    });
    const meta = {
      videoId: info.videoId,
      title: info.title,
      author: info.author,
      ext,
      itag: info.itag,
      audioItag: info.itag,
      acodec: 'Opus',
    };
    outTarget = resolveCliPath(outTarget, meta);
  }
  if (outTarget && outTarget !== '-') {
    fs.mkdirSync(path.dirname(path.resolve(outTarget)), { recursive: true });
  }

  log(`[ytdlm] Resolving SABR UMP audio for: ${target}`);
  const passPath = wantRemux ? null : outTarget;
  const res = await downloadAudio(target, passPath, {
    itag: args.itag,
    guest: args.guest,
    speed: args.speed,
    preservePitch: args.preservePitch,
    onProgress(p) {
      if (!args.quiet && outTarget !== '-') {
        const mb = (p.bytes / 1024 / 1024).toFixed(2);
        const mode = resInfoMode(p.itag);
        process.stderr.write(`\r[ytdlm] [${mode}] ${p.percent}% (${mb} MB)`);
      }
    },
  });
  if (!args.quiet && outTarget !== '-') process.stderr.write('\n');

  let finalPath = res.outputPath || outTarget;
  let finalBytes = res.buffer;

  if (wantRemux && res.buffer) {
    finalPath = resolveCliPath(outTarget, {
      videoId: res.info?.videoId,
      title: res.info?.title,
      author: res.info?.author,
      ext,
      itag: res.info?.itag || 251,
    });
    const remux = muxer.remuxWebmOpusToOggOpus(new Uint8Array(res.buffer), {
      title: res.info?.title,
      author: res.info?.author,
    });
    if (remux.ok && remux.bytes) {
      finalBytes = Buffer.from(remux.bytes);
      log('[ytdlm] Remuxed WebM/Opus -> RFC 7845 Ogg Opus');
    } else {
      log(`[ytdlm] Ogg Opus remux fallback: ${remux.error}`);
    }
    if (finalPath === '-') {
      process.stdout.write(finalBytes);
    } else if (finalPath) {
      fs.mkdirSync(path.dirname(path.resolve(finalPath)), { recursive: true });
      fs.writeFileSync(finalPath, finalBytes);
    }
  }

  if (hasAnySidecarFlag(args) && finalPath && finalPath !== '-') {
    const media = await resolveMediaFormats(target, { guest: args.guest });
    await writeCliSidecars(finalPath, media, args);
  }

  const mb = (finalBytes.length / 1024 / 1024).toFixed(2);
  const spd = res.speed || 1;
  const stats = `${res.clustersCount} clusters, ${spd}x, ${mb} MB`;
  log(`[ytdlm] Saved (${stats}) -> ${finalPath}`);
}

async function runVideoDownload(target, args, log) {
  const outTarget = args.output || '.';
  log(`[ytdlm] Resolving video & audio for: ${target}`);
  const res = await downloadVideo(target, outTarget, buildVideoOptions(args, log));
  if (!args.quiet && outTarget !== '-') process.stderr.write('\n');

  const mb = (res.sizeBytes / 1024 / 1024).toFixed(2);
  const vTag = `${res.qualityLabel} ${res.videoFormat.codec}`;
  const aTag = res.audioFormat ? `+${res.audioFormat.codec}` : 'no-audio';
  const infoTag = `${vTag} ${aTag}, ${mb} MB`;
  log(`[ytdlm] Saved (${infoTag}) -> ${res.outputPath}`);
}

async function runGetOrSkip(target, args, log) {
  const media = await resolveMediaFormats(target, { guest: args.guest });
  const parsedExpr = args.formatExpr ? parseFormatExpression(args.formatExpr) : {};
  const audioMode = isAudioModeSelected(args);
  let meta;

  if (audioMode) {
    const af = pickAudioFormat(media.audioFormats, {
      wantWebm: args.audioFormat !== 'm4a',
      preferPremium: args.preferPremium,
      audioItag: args.itag || parsedExpr.audioItag || 0,
      audioTrack: args.audioTrack || 'default',
    });
    const ext = args.audioFormat === 'ogg'
      ? 'ogg'
      : args.audioFormat === 'webm'
        ? 'webm'
        : args.audioFormat === 'm4a'
          ? 'm4a'
          : 'opus';
    meta = {
      videoId: media.videoId,
      title: media.title,
      author: media.author,
      ext,
      itag: af?.itag || 251,
      audioItag: af?.itag || 251,
    };
  } else {
    const vf = pickVideoFormat(media.videoFormats, {
      quality: args.quality || parsedExpr.quality || 'highest',
      container: args.container !== 'auto'
        ? args.container
        : (parsedExpr.container || 'auto'),
      maxHeight: parsedExpr.maxHeight || 0,
      videoItag: parsedExpr.videoItag || 0,
      includeAudio: args.includeAudio ? parsedExpr.includeAudio !== false : false,
      preferPremium: args.preferPremium,
    });
    const isWebm = String(vf?.mimeType || '').includes('webm');
    const qLabel = vf?.qualityLabel || (vf?.height ? `${vf.height}p` : '');
    meta = {
      videoId: media.videoId,
      title: media.title,
      author: media.author,
      ext: isWebm ? 'webm' : 'mp4',
      resolution: qLabel,
      height: vf?.height,
      fps: vf?.fps,
      itag: vf?.itag || 0,
    };
  }

  const outPath = resolveCliPath(args.output, meta);
  if (args.getTitle) console.log(media.title);
  if (args.getId) console.log(media.videoId);
  if (args.getDuration) console.log(formatDurationClock(media.durationSec));
  if (args.getThumbnail) console.log(media.thumbnail || '');
  if (args.getFilename) console.log(outPath);

  if (hasAnySidecarFlag(args) && outPath !== '-') {
    await writeCliSidecars(outPath, media, args);
    log(`[ytdlm] Wrote sidecars for ${media.videoId}`);
  }
}

async function runPlaylistCommand(target, args, log) {
  const plLimit = args.limitSet ? args.limit : 100;
  if (args.command === 'playlist' && (args.json || args.skipDownload)) {
    const pl = await getPlaylist(target, plLimit);
    if (args.json) {
      console.log(JSON.stringify(pl, null, 2));
    } else {
      console.log(`Playlist: ${pl.title} (${pl.items.length} items)`);
      for (const [idx, item] of pl.items.entries()) {
        const dur = item.durationText ? ` (${item.durationText})` : '';
        console.log(`${idx + 1}. [${item.videoId}] ${item.title}${dur}`);
      }
    }
    return;
  }

  const mode = isAudioModeSelected(args) ? 'audio' : 'video';
  const outDir = args.output || '.';
  log(`[ytdlm] Downloading playlist (${mode}): ${target}`);
  const res = await downloadPlaylist(target, outDir, {
    ...buildVideoOptions(args, log),
    limit: plLimit,
    playlistItems: args.playlistItems || undefined,
    maxDownloads: args.maxDownloads || undefined,
    downloadArchive: args.downloadArchive || undefined,
    mode,
    remuxOggOpus: args.remuxOggOpus,
    itag: args.itag,
    speed: args.speed,
    preservePitch: args.preservePitch,
    onItemStart({ index, total, item }) {
      log(`[ytdlm] [${index}/${total}] ${item.videoId} ${item.title}`);
    },
    onItemError({ index, item, error }) {
      const msg = error?.message || String(error);
      log(`[ytdlm] [error #${index}] ${item.videoId}: ${msg}`);
    },
  });
  if (args.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    const ok = res.downloaded;
    const sk = res.skipped.length;
    const er = res.errors.length;
    log(`[ytdlm] Playlist done: ${ok} ok, ${sk} skipped, ${er} err`);
  }
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`\n[ytdlm error] ${err.message || err}\n`);
    process.exit(1);
  }
  if (args.version) {
    console.log(`v${pkg.version}`);
    process.exit(0);
  }
  if (args.help || !args.command) {
    printHelp();
    process.exit(args.help ? 0 : 1);
  }

  const log = msg => {
    if (!args.quiet) process.stderr.write(`${msg}\n`);
  };

  try {
    if (args.command === 'auth') {
      const sub = (args.positional[0] || 'status').toLowerCase();
      if (sub === 'logout' || sub === 'clear') {
        auth.clearStoredAuth();
        console.log('Cleared stored TV OAuth token.');
        return;
      }
      if (sub === 'status') {
        const stored = auth.loadStoredAuth();
        if (!stored || !stored.access_token) {
          console.log(JSON.stringify({ authenticated: false, mode: 'TV_GUEST_SABR_251' }, null, 2));
        } else {
          console.log(
            JSON.stringify(
              {
                authenticated: true,
                mode: 'TV_PREMIUM_SABR_774',
                expiresAt: new Date(stored.expires_at || 0).toISOString(),
              },
              null,
              2
            )
          );
        }
        return;
      }
      if (sub === 'login') {
        const dc = await auth.requestTvDeviceCode();
        console.log('\n=== YouTube TV OAuth Login (ITAG 774) ===');
        console.log(`1. Open URL : ${dc.verification_url}`);
        console.log(`2. Enter Code: ${dc.user_code}`);
        console.log('Waiting for authorization...');
        await auth.pollTvDeviceToken(dc.device_code, dc.interval || 5, dc.expires_in || 300);
        console.log('Login ok! Saved to ~/.ytdlm/auth.json');
        return;
      }
      throw new Error(`Unknown auth subcommand: ${sub}`);
    }

    if (args.command === 'serve') {
      const srvOpts = {};
      if (args.port !== undefined) srvOpts.port = args.port;
      if (args.host !== undefined) srvOpts.host = args.host;
      const srv = await startServer(srvOpts);
      log(`[ytdlm] Server listening on ${srv.url}`);
      log(`  - Stream   : ${srv.url}/stream?v=aqz-KE-bpKQ`);
      log(`  - Info     : ${srv.url}/info?v=aqz-KE-bpKQ`);
      log(`  - Formats  : ${srv.url}/formats?v=aqz-KE-bpKQ`);
      log(`  - Playlist : ${srv.url}/playlist?list=<id>`);
      log(`  - Subtitles: ${srv.url}/subtitles?v=jNQXAC9IVRw`);
      log(`  - Search   : ${srv.url}/search?q=Big+Buck+Bunny`);
      return;
    }

    const target = args.positional.join(' ').trim();
    if (!target) {
      printHelp();
      process.exit(1);
    }

    if (args.command === 'search') {
      const lim = args.limitSet ? args.limit : (args.maxDownloads || args.limit);
      const results = await searchVideos(target, lim);
      if (args.json) {
        console.log(JSON.stringify(results, null, 2));
      } else {
        for (const [idx, r] of results.entries()) {
          const meta = `(${r.durationText || 'N/A'}) - ${r.author}`;
          console.log(`${idx + 1}. [${r.videoId}] ${r.title} ${meta}`);
        }
      }
      return;
    }

    if (args.listFormats || args.command === 'formats') {
      const info = await listFormats(target, { guest: args.guest });
      if (args.json) {
        console.log(JSON.stringify(info, null, 2));
      } else {
        console.log(formatFormatsTable(info));
      }
      return;
    }

    if (args.command === 'playlist') {
      await runPlaylistCommand(target, args, log);
      return;
    }

    if (args.command === 'subs') {
      const subOpts = {
        langs: args.subLangs || undefined,
        includeAuto: Boolean(args.writeAutoSubs),
        format: args.subFormat || 'srt',
        guest: args.guest,
      };
      const writeSubsStdout = async media => {
        const subs = await getSubtitles(media ? media.videoId : target, {
          ...subOpts,
          ...(media ? { _media: media } : {}),
        });
        if (args.json) {
          console.log(JSON.stringify(subs, null, 2));
        } else if (subs.length > 0) {
          process.stdout.write(subs.map(s => s.content).join('\n'));
        } else {
          log('[ytdlm] No matching subtitles found.');
        }
      };
      if (args.output === '-') {
        await writeSubsStdout(null);
        return;
      }
      const media = await resolveMediaFormats(target, { guest: args.guest });
      const basePath = resolveCliPath(args.output, {
        videoId: media.videoId,
        title: media.title,
        author: media.author,
        ext: subOpts.format,
        itag: 0,
      });
      if (basePath === '-') {
        await writeSubsStdout(media);
        return;
      }
      const written = await downloadSubtitles(media.videoId, basePath, {
        ...subOpts,
        _media: media,
      });
      if (args.json) {
        console.log(JSON.stringify(written, null, 2));
      } else if (written.length === 0) {
        log('[ytdlm] No matching subtitles found.');
      } else {
        for (const w of written) {
          log(`[ytdlm] Saved subtitle (${w.languageCode}) -> ${w.path}`);
        }
      }
      return;
    }

    if (
      (hasAnyGetFlag(args) || args.skipDownload) &&
      args.command !== 'stream'
    ) {
      await runGetOrSkip(target, args, log);
      return;
    }

    if (args.command === 'info') {
      const info = await getInfo(target, {
        itag: args.itag,
        guest: args.guest,
        speed: args.speed,
        preservePitch: args.preservePitch,
      });
      const ytDlpCompat = {
        id: info.videoId,
        videoId: info.videoId,
        title: info.title,
        uploader: info.author,
        author: info.author,
        duration: info.durationSec,
        durationMs: info.durationMs,
        effectiveDurationMs: info.effectiveDurationMs,
        webpage_url: info.url,
        thumbnail: info.thumbnail,
        format_id: String(info.itag),
        itag: info.itag,
        ext: 'opus',
        acodec: 'opus',
        abr: Math.round((info.bitrate || 135000) / 1000),
        asr: info.sampleRate,
        audio_channels: info.channels,
        isGuest: info.isGuest,
        mode: info.mode,
        speed: info.speed,
        preservePitch: info.preservePitch,
        atempoFilter: info.atempoFilter,
        filename: info.filename,
      };
      console.log(JSON.stringify(ytDlpCompat, null, 2));
      return;
    }

    if (args.command === 'stream') {
      const outPath = args.output || '-';
      const liveStream = streamAudio(target, {
        itag: args.itag,
        guest: args.guest,
        startTimeMs: args.startMs,
        loop: args.loop,
        speed: args.speed,
        preservePitch: args.preservePitch,
        onProgress(p) {
          if (!args.quiet && outPath !== '-') {
            const kb = (p.bytes / 1024).toFixed(0);
            const spd = liveStream.speed || 1;
            const stat = `${p.percent}% (${kb} KB)`;
            process.stderr.write(`\r[ytdlm] ${p.itag} (${spd}x): ${stat}`);
          }
        },
      });

      if (typeof liveStream.getInfo === 'function') {
        liveStream.getInfo().catch(() => {});
      }

      liveStream.once('info', ctx => {
        const kbps = Math.round(ctx.bitrate / 1000);
        const meta = `${ctx.durationSec}s, itag=${ctx.itag}`;
        const spd = `speed=${ctx.speed || 1}x, ~${kbps}kbps`;
        log(`[ytdlm] [${ctx.mode}] "${ctx.title}" (${meta}, ${spd})`);
      });

      await new Promise((resolve, reject) => {
        liveStream.on('error', reject);
        if (outPath === '-') {
          process.stdout.on('error', err => {
            if (err.code === 'EPIPE') {
              liveStream.destroy();
              resolve();
            } else {
              reject(err);
            }
          });
          liveStream.on('end', resolve);
          liveStream.pipe(process.stdout);
        } else {
          const resolvedOut = path.resolve(outPath);
          fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
          const fileStream = fs.createWriteStream(resolvedOut);
          fileStream.on('error', reject);
          fileStream.on('finish', () => {
            if (!args.quiet) process.stderr.write('\n');
            resolve();
          });
          liveStream.pipe(fileStream);
        }
      });
      return;
    }

    const plId = extractPlaylistId(target);
    const shouldRunPlaylist =
      !args.noPlaylist &&
      plId &&
      (args.yesPlaylist || !extractVideoId(target));
    if (shouldRunPlaylist) {
      await runPlaylistCommand(target, args, log);
      return;
    }

    if (args.command === 'video') {
      await runVideoDownload(target, args, log);
      return;
    }

    if (args.command === 'audio') {
      await runAudioDownload(target, args, log);
      return;
    }

    if (args.command === 'download') {
      if (isAudioModeSelected(args)) {
        await runAudioDownload(target, args, log);
      } else {
        await runVideoDownload(target, args, log);
      }
      return;
    }
  } catch (err) {
    process.stderr.write(`\n[ytdlm error] ${err.message || err}\n`);
    process.exit(1);
  }
}

function resInfoMode(itag) {
  return itag === 774 ? 'TV_PREMIUM_774' : `TV_GUEST_${itag}`;
}

if (require.main === module) {
  main();
}

module.exports = { parseArgs };
