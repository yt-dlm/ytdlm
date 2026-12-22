'use strict';

const {
  createSabrAudioStream,
  createContinuousAudioStream,
  streamQueue,
  downloadSabrAudio,
} = require('./sabr-stream');
const {
  PLAYABILITY_CODES,
  PlayabilityError,
  classifyPlayability,
  extractVideoId,
  extractPlaylistId,
  parseDurationText,
  parseChapters,
  sanitizeFilename,
  getGuestVisitorData,
  loadStoredAuth,
  saveStoredAuth,
  clearStoredAuth,
  requestTvDeviceCode,
  pollTvDeviceToken,
  getValidTvAccessToken,
  fetchTvPlayer,
  fetchIosPlayer,
  searchVideos,
  getPlaylist,
  getRelatedVideos,
  resolveSabrContext,
  resolveMediaFormats,
  clearContextCache,
  getContextCacheStats,
  setPoTokenProvider,
} = require('./innertube');
const {
  decipherSabrUrl,
  getPlayerContext,
  clearDecipherCache,
  getDecipherCacheStats,
} = require('./decipher');
const {
  fetchTextLargeHeaders,
  isTransientNetworkError,
  isTransientHttpStatus,
} = require('./http-safe');
const { startServer } = require('./server');
const {
  MIN_PLAYBACK_SPEED,
  MAX_PLAYBACK_SPEED,
  normalizePlaybackSpeed,
  buildAtempoFilter,
  parseAndPatchWebmInit,
  buildStreamingWebmInit,
  buildSeekableWebmFile,
  WebmClusterAssembler,
} = require('./webm');
const {
  buildFormatIdMsg,
  buildClientInfoMsg,
  buildAbrRequestBytes,
  buildTrackAbrRequestBytes,
  isAllowedSabrRedirectUrl,
  demuxUmp,
  demuxUmpTrack,
} = require('./protobuf');
const {
  parseWebmContainer,
  remuxWebmOpusToOggOpus,
  muxWebmVideoAudio,
  muxFmp4VideoAudio,
  finalizeWebmSingleTrack,
} = require('./muxer');
const {
  downloadVideo,
  listFormats,
  formatFormatsTable,
  getSubtitles,
  downloadSubtitles,
  downloadThumbnail,
  downloadPlaylist,
  pickVideoFormat,
  pickAudioFormat,
  parseFormatExpression,
  renderOutputTemplate,
  parsePlaylistItems,
  loadDownloadArchive,
  appendDownloadArchive,
  formatJson3ToSrt,
  formatJson3ToVtt,
  buildQualityOptions,
  buildAudioTrackOptions,
} = require('./video-downloader');

let _profileStoreMod = null;
function getProfileStoreMod() {
  if (!_profileStoreMod) {
    _profileStoreMod = require('./profile-store');
  }
  return _profileStoreMod;
}

let _smoothStreamMod = null;
function getSmoothStreamMod() {
  if (!_smoothStreamMod) {
    _smoothStreamMod = require('./smooth-stream');
  }
  return _smoothStreamMod;
}

let _queueMod = null;
function getQueueMod() {
  if (!_queueMod) {
    _queueMod = require('./queue');
  }
  return _queueMod;
}

let _watchLiveMod = null;
function getWatchLiveMod() {
  if (!_watchLiveMod) {
    _watchLiveMod = require('./watchlive');
  }
  return _watchLiveMod;
}

let _opusFrameMod = null;
function getOpusFrameMod() {
  if (!_opusFrameMod) {
    _opusFrameMod = require('./opus-frame-stream');
  }
  return _opusFrameMod;
}

/**
 * High-level helper to get clean track metadata + SABR stream info.
 */
async function getInfo(videoIdOrQuery, options = {}) {
  const ctx = await resolveSabrContext(videoIdOrQuery, options);
  const speed = normalizePlaybackSpeed(options.speed);
  const preservePitch = options.preservePitch !== false;
  const atempoFilter = buildAtempoFilter(speed, { preservePitch });
  const ext = ctx.container === 'mp4' ? 'm4a' : 'opus';
  return {
    videoId: ctx.videoId,
    url: `https://www.youtube.com/watch?v=${ctx.videoId}`,
    title: ctx.title,
    author: ctx.author,
    durationSec: ctx.durationSec,
    durationMs: ctx.durationMs,
    effectiveDurationMs: Math.round((ctx.durationMs || 0) / speed),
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
          authFallbackReason: ctx.authFallbackReason || null,
        }
      : {}),
    isLive: Boolean(ctx.isLive),
    mode: ctx.mode,
    speed,
    preservePitch,
    atempoFilter,
    filename: sanitizeFilename(ctx.title, ctx.author, ctx.itag, ext),
  };
}

class Ytdlm {
  constructor(defaultOptions = {}) {
    this.defaultOptions = defaultOptions;
  }

  stream(videoIdOrQuery, options = {}) {
    return createSabrAudioStream(videoIdOrQuery, {
      ...this.defaultOptions,
      ...options,
    });
  }

  streamContinuous(tracksOrProvider, options = {}) {
    return createContinuousAudioStream(tracksOrProvider, {
      ...this.defaultOptions,
      ...options,
    });
  }

  createOpusFrameStream(videoIdOrQuery, options = {}) {
    return getOpusFrameMod().createOpusFrameStream(videoIdOrQuery, {
      ...this.defaultOptions,
      ...options,
    });
  }

  opusFrames(videoIdOrQuery, options = {}) {
    return this.createOpusFrameStream(videoIdOrQuery, options);
  }

  watchLive(target, opts = {}) {
    return getWatchLiveMod().watchLive(target, {
      ...this.defaultOptions,
      ...opts,
    });
  }

  watchlive(target, opts = {}) {
    return this.watchLive(target, opts);
  }

  getRelated(target, opts = {}) {
    return getRelatedVideos(target, {
      ...this.defaultOptions,
      ...opts,
    });
  }

  createQueue(opts = {}) {
    return getQueueMod().createAudioQueue({
      ...this.defaultOptions,
      ...opts,
    });
  }

  streamQueue(queue, opts = {}) {
    return streamQueue(queue, {
      ...this.defaultOptions,
      ...opts,
    });
  }

  createSmoothStream(opts = {}) {
    return getSmoothStreamMod().createSmoothStream(opts);
  }

  getProfileStore() {
    if (this.defaultOptions && this.defaultOptions.profileStore) {
      return this.defaultOptions.profileStore;
    }
    return getProfileStoreMod().getDefaultProfileStore();
  }

  download(videoIdOrQuery, outputPath = null, options = {}) {
    return downloadSabrAudio(videoIdOrQuery, outputPath, {
      ...this.defaultOptions,
      ...options,
    });
  }

  downloadVideo(videoIdOrQuery, outputPath = null, options = {}) {
    return downloadVideo(videoIdOrQuery, outputPath, {
      ...this.defaultOptions,
      ...options,
    });
  }

  listFormats(videoIdOrQuery, options = {}) {
    return listFormats(videoIdOrQuery, {
      ...this.defaultOptions,
      ...options,
    });
  }

  getPlaylist(playlistIdOrUrl, limit = 100) {
    return getPlaylist(playlistIdOrUrl, limit);
  }

  downloadPlaylist(
    playlistIdOrUrl,
    outputDirOrTemplate = '.',
    options = {}
  ) {
    return downloadPlaylist(
      playlistIdOrUrl,
      outputDirOrTemplate,
      { ...this.defaultOptions, ...options }
    );
  }

  getSubtitles(videoIdOrQuery, options = {}) {
    return getSubtitles(videoIdOrQuery, {
      ...this.defaultOptions,
      ...options,
    });
  }

  downloadSubtitles(videoIdOrQuery, outputBasePath, options = {}) {
    return downloadSubtitles(
      videoIdOrQuery,
      outputBasePath,
      { ...this.defaultOptions, ...options }
    );
  }

  getInfo(videoIdOrQuery, options = {}) {
    return getInfo(videoIdOrQuery, {
      ...this.defaultOptions,
      ...options,
    });
  }

  search(query, limit = 5) {
    return searchVideos(query, limit);
  }

  serve(options = {}) {
    return startServer({ ...this.defaultOptions, ...options });
  }

  normalizeSpeed(speed) {
    return normalizePlaybackSpeed(speed);
  }

  buildAtempoFilter(speed, options = {}) {
    return buildAtempoFilter(speed, options);
  }

  clearCache() {
    clearContextCache();
    clearDecipherCache();
  }
}

const api = {
  Ytdlm,
  streamAudio: createSabrAudioStream,
  createSabrAudioStream,
  streamContinuous: createContinuousAudioStream,
  createContinuousAudioStream,
  streamQueue,
  downloadAudio: downloadSabrAudio,
  downloadSabrAudio,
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
  parsePlaylistItems,
  loadDownloadArchive,
  appendDownloadArchive,
  formatJson3ToSrt,
  formatJson3ToVtt,
  buildQualityOptions,
  buildAudioTrackOptions,
  parseDurationText,
  parseChapters,
  extractPlaylistId,
  getInfo,
  resolveSabrContext,
  clearContextCache,
  getContextCacheStats,
  setPoTokenProvider,
  clearDecipherCache,
  getDecipherCacheStats,
  fetchTextLargeHeaders,
  isTransientNetworkError,
  isTransientHttpStatus,
  searchVideos,
  getRelatedVideos,
  extractVideoId,
  sanitizeFilename,
  getGuestVisitorData,
  PLAYABILITY_CODES,
  PlayabilityError,
  classifyPlayability,
  fetchTvPlayer,
  fetchIosPlayer,
  saveStoredAuth,
  normalizePlaybackSpeed,
  buildAtempoFilter,
  MIN_PLAYBACK_SPEED,
  MAX_PLAYBACK_SPEED,
  startServer,
  auth: {
    loadStoredAuth,
    saveStoredAuth,
    clearStoredAuth,
    requestTvDeviceCode,
    pollTvDeviceToken,
    getValidTvAccessToken,
  },
  webm: {
    MIN_PLAYBACK_SPEED,
    MAX_PLAYBACK_SPEED,
    normalizePlaybackSpeed,
    buildAtempoFilter,
    parseAndPatchWebmInit,
    buildStreamingWebmInit,
    buildSeekableWebmFile,
    WebmClusterAssembler,
  },
  muxer: {
    parseWebmContainer,
    remuxWebmOpusToOggOpus,
    muxWebmVideoAudio,
    muxFmp4VideoAudio,
    finalizeWebmSingleTrack,
  },
  protobuf: {
    buildFormatIdMsg,
    buildClientInfoMsg,
    buildAbrRequestBytes,
    buildTrackAbrRequestBytes,
    isAllowedSabrRedirectUrl,
    demuxUmp,
    demuxUmpTrack,
  },
  decipher: {
    decipherSabrUrl,
    getPlayerContext,
    clearDecipherCache,
    getDecipherCacheStats,
  },
};

function defineLazyExports(target, loader, names) {
  for (const name of names) {
    Object.defineProperty(target, name, {
      enumerable: true,
      configurable: true,
      get() {
        return loader()[name];
      },
    });
  }
}

defineLazyExports(api, getProfileStoreMod, [
  'ProfileStore',
  'SqliteAdapter',
  'EncryptedFileAdapter',
  'ProfileStoreError',
  'PROFILE_ERROR_CODES',
  'getDefaultProfileStore',
  'resetDefaultProfileStore',
  'isSqliteAvailable',
]);

defineLazyExports(api, getSmoothStreamMod, [
  'SmoothStreamPacer',
  'createSmoothStream',
  'pipeSmooth',
]);

defineLazyExports(api, getQueueMod, [
  'AudioQueue',
  'QueueManager',
  'createAudioQueue',
  'createQueueManager',
]);

defineLazyExports(api, getWatchLiveMod, [
  'watchLive',
  'watchlive',
  'resolveLiveContext',
  'parseLiveFmp4Segment',
]);

defineLazyExports(api, getOpusFrameMod, [
  'OpusFrameCache',
  'OpusFrameStream',
  'createOpusFrameStream',
  'createOpusFramesWireTransform',
  'extractOpusFramesFromCluster',
  'encodeOpusWireFrame',
  'encodeOpusKeepalive',
  'encodeOpusControlFrame',
  'parseOpusWireFrames',
  'OPUS_FRAMES_CONTENT_TYPE',
  'OPUS_FRAME_KEEPALIVE',
  'OPUS_FRAME_CONTROL',
  'OPUS_SILENCE_FRAME',
]);

module.exports = api;
