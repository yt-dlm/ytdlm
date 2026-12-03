'use strict';

const {
  createSabrAudioStream,
  createContinuousAudioStream,
  downloadSabrAudio,
} = require('./sabr-stream');
const {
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
} = require('./innertube');
const { decipherSabrUrl, getPlayerContext, clearDecipherCache } = require('./decipher');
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

/**
 * High-level helper to get clean track metadata + SABR stream info.
 */
async function getInfo(videoIdOrQuery, options = {}) {
  const ctx = await resolveSabrContext(videoIdOrQuery, options);
  const speed = normalizePlaybackSpeed(options.speed);
  const preservePitch = options.preservePitch !== false;
  const atempoFilter = buildAtempoFilter(speed, { preservePitch });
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
    mimeType: ctx.mimeType,
    bitrate: ctx.bitrate,
    sampleRate: ctx.sampleRate,
    channels: ctx.channels,
    isGuest: ctx.isGuest,
    mode: ctx.mode,
    speed,
    preservePitch,
    atempoFilter,
    filename: sanitizeFilename(ctx.title, ctx.author, ctx.itag),
  };
}

class Ytdlm {
  constructor(defaultOptions = {}) {
    this.defaultOptions = defaultOptions;
  }

  stream(videoIdOrQuery, options = {}) {
    return createSabrAudioStream(videoIdOrQuery, { ...this.defaultOptions, ...options });
  }

  streamContinuous(tracksOrProvider, options = {}) {
    return createContinuousAudioStream(tracksOrProvider, { ...this.defaultOptions, ...options });
  }

  download(videoIdOrQuery, outputPath = null, options = {}) {
    return downloadSabrAudio(videoIdOrQuery, outputPath, { ...this.defaultOptions, ...options });
  }

  downloadVideo(videoIdOrQuery, outputPath = null, options = {}) {
    return downloadVideo(videoIdOrQuery, outputPath, { ...this.defaultOptions, ...options });
  }

  listFormats(videoIdOrQuery, options = {}) {
    return listFormats(videoIdOrQuery, { ...this.defaultOptions, ...options });
  }

  getPlaylist(playlistIdOrUrl, limit = 100) {
    return getPlaylist(playlistIdOrUrl, limit);
  }

  downloadPlaylist(playlistIdOrUrl, outputDirOrTemplate = '.', options = {}) {
    return downloadPlaylist(
      playlistIdOrUrl,
      outputDirOrTemplate,
      { ...this.defaultOptions, ...options }
    );
  }

  getSubtitles(videoIdOrQuery, options = {}) {
    return getSubtitles(videoIdOrQuery, { ...this.defaultOptions, ...options });
  }

  downloadSubtitles(videoIdOrQuery, outputBasePath, options = {}) {
    return downloadSubtitles(
      videoIdOrQuery,
      outputBasePath,
      { ...this.defaultOptions, ...options }
    );
  }

  getInfo(videoIdOrQuery, options = {}) {
    return getInfo(videoIdOrQuery, { ...this.defaultOptions, ...options });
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

module.exports = {
  Ytdlm,
  streamAudio: createSabrAudioStream,
  createSabrAudioStream,
  streamContinuous: createContinuousAudioStream,
  createContinuousAudioStream,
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
  clearDecipherCache,
  searchVideos,
  extractVideoId,
  sanitizeFilename,
  getGuestVisitorData,
  normalizePlaybackSpeed,
  buildAtempoFilter,
  MIN_PLAYBACK_SPEED,
  MAX_PLAYBACK_SPEED,
  startServer,
  auth: {
    loadStoredAuth,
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
  },
};
