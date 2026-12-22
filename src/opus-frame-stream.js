'use strict';

const { Readable, Transform } = require('stream');
const {
  pbDecodeBase64ToU8,
  buildFormatIdMsg,
  buildClientInfoMsg,
  buildAbrRequestBytes,
  isAllowedSabrRedirectUrl,
  demuxUmp,
} = require('./protobuf');
const {
  normalizePlaybackSpeed,
  readEbmlId,
  readEbmlVint,
  parseAndPatchWebmInit,
  WebmClusterAssembler,
} = require('./webm');
const {
  parseBlockFrames,
  getOpusPacketSamples48k,
} = require('./muxer');
const { decipherSabrUrl } = require('./decipher');
const { resolveSabrContext } = require('./innertube');
const httpSafe = require('./http-safe');

const { fetchValidated, readResponseBytes } = httpSafe;

const OPUS_FRAMES_CONTENT_TYPE =
  'application/vnd.ytdlm.opus-frames';
const OPUS_FRAME_KEEPALIVE = 0x0000;
const OPUS_FRAME_CONTROL = 0xffff;
const OPUS_SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);

const MIN_MAX_BUFFER_SEC = 5;
const MAX_MAX_BUFFER_SEC = 600;
const DEFAULT_MAX_BUFFER_SEC = 180;

const MIN_KEEP_HISTORY_SEC = 0;
const MAX_KEEP_HISTORY_SEC = 180;
const DEFAULT_KEEP_HISTORY_SEC = 0;

const MAX_CONTROL_JSON_BYTES = 16384;
const SABR_FETCH_TIMEOUT_MS = 20000;
const MAX_SABR_REDIRECTS = 10;
const MAX_SABR_RESPONSE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_TRANSIENT_RETRIES = 12;
const DEFAULT_MAX_RETRY_BACKOFF_MS = 8000;
const DEFAULT_MAX_REFRESH_COUNT = 8;
const PRODUCER_RESUME_RATIO = 0.8;
const PACE_EARLY_TOLERANCE_NS = 500_000n;
const MAX_CATCHUP_FRAMES = 4;

const LEVEL1_STOP_IDS = new Set([
  0x1f43b675,
  0x1c53bb6b,
  0x1549a966,
  0x1654ae6b,
  0x114d9b74,
  0x1254c367,
]);

const TRANSIENT_HTTP_STATUSES = new Set([
  408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524,
]);

const TRANSIENT_NET_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'ERR_SOCKET_CLOSED',
]);

function localIsTransientHttpStatus(status) {
  return TRANSIENT_HTTP_STATUSES.has(Number(status));
}

function localIsTransientNetworkError(err) {
  if (!err) return false;
  const code = err.code || (err.cause && err.cause.code);
  if (code && TRANSIENT_NET_CODES.has(String(code))) {
    return true;
  }
  const msg = String(err.message || '').toLowerCase();
  if (msg.includes('fetch failed') || msg.includes('timeout')) {
    return true;
  }
  if (msg.includes('socket') || msg.includes('network')) {
    return true;
  }
  return false;
}

const isTransientHttpStatus =
  typeof httpSafe.isTransientHttpStatus === 'function'
    ? httpSafe.isTransientHttpStatus
    : localIsTransientHttpStatus;

const isTransientNetworkError =
  typeof httpSafe.isTransientNetworkError === 'function'
    ? httpSafe.isTransientNetworkError
    : localIsTransientNetworkError;

function clamp(val, min, max) {
  if (val < min) return min;
  if (val > max) return max;
  return val;
}

function cancelBodyQuietly(resp) {
  if (resp && resp.body && typeof resp.body.cancel === 'function') {
    resp.body.cancel().catch(() => {});
  }
}

function parseClampedNum(val, fallback, min, max) {
  if (val === undefined || val === null || val === '') {
    return clamp(fallback, min, max);
  }
  const num = Number(val);
  if (!Number.isFinite(num)) return clamp(fallback, min, max);
  return clamp(num, min, max);
}

function parseNonNegInt(val, fallback) {
  if (val === undefined || val === null || val === '') {
    return fallback;
  }
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.floor(num);
}

function readEbmlUInt(bytes, start, end) {
  let val = 0;
  for (let i = start; i < end; i++) {
    val = (val * 256) + bytes[i];
  }
  return val;
}

function isSilenceOpusFrame(pkt) {
  if (!pkt || pkt.length === 0) return true;
  if (pkt.length === 1) return true;
  return (
    pkt.length === 3 &&
    pkt[0] === 0xf8 &&
    pkt[1] === 0xff &&
    pkt[2] === 0xfe
  );
}

function pushParsedBlock(out, blk, clusterTc, scaleNs) {
  if (!blk || !blk.frames || blk.frames.length === 0) return;
  const rawBaseMs = ((clusterTc + blk.relTc) * scaleNs) / 1000000;
  if (!Number.isFinite(rawBaseMs)) return;
  const baseTsMs = Math.max(0, Math.round(rawBaseMs));
  let offsetMs = 0;

  for (let i = 0; i < blk.frames.length; i++) {
    const pkt = blk.frames[i];
    if (!pkt || pkt.length === 0) continue;
    const samples = getOpusPacketSamples48k(pkt);
    const rawDur = samples > 0 ? (samples / 48) : 20;
    const durationMs =
      Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 20;
    // Copy frame out so large Cluster buffers can be GCd immediately
    const frame = Buffer.from(pkt);
    const timestampMs =
      Math.round((baseTsMs + offsetMs) * 1000) / 1000;
    out.push({
      frame,
      timestampMs,
      durationMs,
      byteLength: frame.length,
      isSilence: isSilenceOpusFrame(frame),
    });
    offsetMs += durationMs;
  }
}

/**
 * Extracts raw Opus frames from a complete WebM Cluster element.
 * Supports SimpleBlock (0xA3), BlockGroup -> Block (0xA0 -> 0xA1),
 * and all Matroska lacing modes (none, Xiph, fixed, EBML).
 *
 * @param {Uint8Array|Buffer} clusterU8
 * @param {number} [timecodeScaleNs=1000000]
 * @returns {Array<{frame: Buffer, timestampMs: number, durationMs: number, byteLength: number, isSilence: boolean}>}
 */
function extractOpusFramesFromCluster(
  clusterU8,
  timecodeScaleNs = 1000000
) {
  if (!clusterU8 || clusterU8.length < 6) return [];
  const bytes =
    clusterU8 instanceof Uint8Array
      ? clusterU8
      : new Uint8Array(clusterU8);

  const scaleRaw = Number(timecodeScaleNs);
  const scaleNs =
    Number.isFinite(scaleRaw) && scaleRaw > 0 ? scaleRaw : 1000000;

  const clusterId = readEbmlId(bytes, 0);
  if (!clusterId || clusterId.id !== 0x1f43b675) return [];
  const clusterSz = readEbmlVint(bytes, clusterId.length);
  if (!clusterSz) return [];

  let pos = clusterId.length + clusterSz.length;
  const end = clusterSz.isUnknown
    ? bytes.length
    : Math.min(bytes.length, pos + clusterSz.value);

  let clusterTc = 0;
  const out = [];

  while (pos < end) {
    const elId = readEbmlId(bytes, pos);
    if (!elId) break;
    if (clusterSz.isUnknown && LEVEL1_STOP_IDS.has(elId.id)) {
      break;
    }
    const elSz = readEbmlVint(bytes, pos + elId.length);
    if (!elSz) break;
    const dataStart = pos + elId.length + elSz.length;
    const dataEnd = elSz.isUnknown
      ? end
      : Math.min(end, dataStart + elSz.value);

    if (elId.id === 0xe7) {
      clusterTc = readEbmlUInt(bytes, dataStart, dataEnd);
    } else if (elId.id === 0xa3) {
      const blk = parseBlockFrames(bytes, dataStart, dataEnd);
      pushParsedBlock(out, blk, clusterTc, scaleNs);
    } else if (elId.id === 0xa0) {
      let bgPos = dataStart;
      while (bgPos < dataEnd) {
        const bgId = readEbmlId(bytes, bgPos);
        if (!bgId) break;
        const bgSz = readEbmlVint(bytes, bgPos + bgId.length);
        if (!bgSz) break;
        const bgStart = bgPos + bgId.length + bgSz.length;
        const bgEnd = bgSz.isUnknown
          ? dataEnd
          : Math.min(dataEnd, bgStart + bgSz.value);
        if (bgId.id === 0xa1) {
          const blk = parseBlockFrames(bytes, bgStart, bgEnd);
          pushParsedBlock(out, blk, clusterTc, scaleNs);
        }
        if (bgEnd <= bgPos) break;
        bgPos = bgEnd;
      }
    }

    if (dataEnd <= pos) break;
    pos = dataEnd;
  }

  return out;
}

/**
 * Bounded O(1)-pruned frame ring buffer with deduplication for
 * seamless re-stitching and 0ms binary-search cache seeking.
 */
class OpusFrameCache {
  /**
   * @param {object} [options]
   * @param {number} [options.maxBufferSec=180]
   * @param {number} [options.keepHistorySec=0]
   */
  constructor(options = {}) {
    const opts = options && typeof options === 'object'
      ? options
      : {};
    const maxSec = parseClampedNum(
      opts.maxBufferSec,
      DEFAULT_MAX_BUFFER_SEC,
      MIN_MAX_BUFFER_SEC,
      MAX_MAX_BUFFER_SEC
    );
    const histSec = parseClampedNum(
      opts.keepHistorySec,
      DEFAULT_KEEP_HISTORY_SEC,
      MIN_KEEP_HISTORY_SEC,
      MAX_KEEP_HISTORY_SEC
    );

    this.maxBufferSec = maxSec;
    this.maxBufferMs = Math.round(maxSec * 1000);
    this.keepHistorySec = histSec;
    this.keepHistoryMs = Math.round(histSec * 1000);

    this._frames = [];
    this._head = 0;
    this._cursor = 0;
    this._bufferedMs = 0;
    this._historyMs = 0;
    this._cachedBytes = 0;
    this._currentTimestampMs = 0;

    this._hasAppended = false;
    this._lastAppendedTsMs = 0;
    this._lastAppendedDurMs = 0;
    this._lastAppendedEndMs = 0;

    this._totalAppended = 0;
    this._totalPopped = 0;
    this._duplicatesSkipped = 0;
  }

  get bufferedFrames() {
    return this._frames.length - this._cursor;
  }

  get bufferedMs() {
    return Math.round(this._bufferedMs * 1000) / 1000;
  }

  get historyFrames() {
    return this._cursor - this._head;
  }

  get historyMs() {
    return Math.round(this._historyMs * 1000) / 1000;
  }

  get currentTimestampMs() {
    return this._currentTimestampMs;
  }

  get lastCachedTimestampMs() {
    return this._hasAppended ? this._lastAppendedTsMs : 0;
  }

  get lastAppendedEndMs() {
    return this._hasAppended ? this._lastAppendedEndMs : 0;
  }

  get cachedBytes() {
    return this._cachedBytes;
  }

  get totalAppended() {
    return this._totalAppended;
  }

  isFull() {
    return this._bufferedMs >= this.maxBufferMs;
  }

  shouldResumeProducer(ratio = PRODUCER_RESUME_RATIO) {
    return this._bufferedMs < this.maxBufferMs * ratio;
  }

  appendFrame(entry) {
    if (!entry || !entry.frame || entry.frame.length === 0) {
      return false;
    }
    const ts = Number(entry.timestampMs);
    if (!Number.isFinite(ts) || ts < 0) return false;
    const rawDur = Number(entry.durationMs);
    const dur = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 20;

    if (this._hasAppended) {
      // Scale dedup tolerance for short frames while keeping 10ms at 20ms
      const tol = Math.min(10, Math.max(0, this._lastAppendedDurMs * 0.5));
      if (
        ts <= this._lastAppendedTsMs + tol ||
        ts < this._lastAppendedEndMs - tol
      ) {
        this._duplicatesSkipped++;
        return false;
      }
    }

    const frameBuf = Buffer.isBuffer(entry.frame)
      ? entry.frame
      : Buffer.from(entry.frame);
    const normalized = {
      frame: frameBuf,
      timestampMs: ts,
      durationMs: dur,
      byteLength: frameBuf.length,
      isSilence:
        entry.isSilence !== undefined
          ? Boolean(entry.isSilence)
          : isSilenceOpusFrame(frameBuf),
    };

    this._frames.push(normalized);
    this._bufferedMs += dur;
    this._cachedBytes += normalized.byteLength;
    this._hasAppended = true;
    this._lastAppendedTsMs = ts;
    this._lastAppendedDurMs = dur;
    this._lastAppendedEndMs = ts + dur;
    this._totalAppended++;
    return true;
  }

  pop() {
    if (this._cursor >= this._frames.length) return null;
    const entry = this._frames[this._cursor];
    this._cursor++;
    this._bufferedMs =
      this._cursor >= this._frames.length
        ? 0
        : Math.max(0, this._bufferedMs - entry.durationMs);
    this._historyMs += entry.durationMs;
    this._currentTimestampMs = entry.timestampMs;
    this._totalPopped++;
    this._pruneHistory();
    return entry;
  }

  seek(targetMs) {
    const t = Number(targetMs);
    if (!Number.isFinite(t) || t < 0) return false;
    const len = this._frames.length;
    if (this._head >= len) return false;

    const first = this._frames[this._head];
    const last = this._frames[len - 1];
    const minRetainedMs = first.timestampMs;
    const maxRetainedMs = last.timestampMs + last.durationMs;

    // Allow seeking to 0 when track starts with small Opus pre-skip
    const withinStartPreskip =
      t < minRetainedMs &&
      minRetainedMs <= first.durationMs;
    if (t < minRetainedMs && !withinStartPreskip) return false;
    if (t > maxRetainedMs) return false;

    let found = this._head;
    if (!withinStartPreskip) {
      let lo = this._head;
      let hi = len - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (this._frames[mid].timestampMs <= t) {
          found = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
    }

    let histMs = 0;
    for (let i = this._head; i < found; i++) {
      histMs += this._frames[i].durationMs;
    }
    let bufMs = 0;
    for (let i = found; i < len; i++) {
      bufMs += this._frames[i].durationMs;
    }

    this._cursor = found;
    this._historyMs = histMs;
    this._bufferedMs = bufMs;
    this._currentTimestampMs = this._frames[found].timestampMs;
    this._pruneHistory();
    return true;
  }

  clear() {
    this._frames.length = 0;
    this._head = 0;
    this._cursor = 0;
    this._bufferedMs = 0;
    this._historyMs = 0;
    this._cachedBytes = 0;
    this._currentTimestampMs = 0;
    this._hasAppended = false;
    this._lastAppendedTsMs = 0;
    this._lastAppendedDurMs = 0;
    this._lastAppendedEndMs = 0;
  }

  getStats() {
    return {
      bufferedFrames: this.bufferedFrames,
      bufferedMs: this.bufferedMs,
      historyFrames: this.historyFrames,
      historyMs: this.historyMs,
      currentTimestampMs: this._currentTimestampMs,
      lastCachedTimestampMs: this.lastCachedTimestampMs,
      cachedBytes: this._cachedBytes,
      totalAppended: this._totalAppended,
      totalPopped: this._totalPopped,
      duplicatesSkipped: this._duplicatesSkipped,
    };
  }

  _pruneHistory() {
    if (this.keepHistoryMs <= 0) {
      while (this._head < this._cursor) {
        const old = this._frames[this._head];
        this._frames[this._head] = null;
        this._head++;
        this._cachedBytes = Math.max(
          0,
          this._cachedBytes - old.byteLength
        );
      }
      this._historyMs = 0;
      this._compact();
      return;
    }

    const minAllowedTs = this._currentTimestampMs - this.keepHistoryMs;
    while (this._head < this._cursor) {
      const old = this._frames[this._head];
      if (old.timestampMs >= minAllowedTs) break;
      this._frames[this._head] = null;
      this._head++;
      this._historyMs = Math.max(0, this._historyMs - old.durationMs);
      this._cachedBytes = Math.max(
        0,
        this._cachedBytes - old.byteLength
      );
    }
    if (this._head === this._cursor) {
      this._historyMs = 0;
    }
    this._compact();
  }

  _compact() {
    if (this._head >= this._frames.length) {
      this._frames.length = 0;
      this._head = 0;
      this._cursor = 0;
      return;
    }
    if (this._head >= 256 && this._head * 2 >= this._frames.length) {
      this._frames = this._frames.slice(this._head);
      this._cursor -= this._head;
      this._head = 0;
    }
  }
}

function encodeOpusWireFrame(frameBuf) {
  if (!(frameBuf instanceof Uint8Array)) {
    throw new TypeError('frameBuf must be a Buffer or Uint8Array');
  }
  const len = frameBuf.byteLength;
  if (len === 0 || len >= OPUS_FRAME_CONTROL) {
    throw new RangeError('Opus frame length out of range');
  }
  const out = Buffer.allocUnsafe(2 + len);
  out.writeUInt16BE(len, 0);
  if (Buffer.isBuffer(frameBuf)) {
    frameBuf.copy(out, 2);
  } else {
    out.set(frameBuf, 2);
  }
  return out;
}

function encodeOpusKeepalive() {
  return Buffer.from([0x00, 0x00]);
}

function encodeOpusControlFrame(obj) {
  const json = JSON.stringify(obj === undefined ? {} : obj);
  const jsonBuf = Buffer.from(json, 'utf8');
  if (jsonBuf.length > MAX_CONTROL_JSON_BYTES) {
    throw new RangeError('Control frame exceeds 16KB limit');
  }
  const out = Buffer.allocUnsafe(4 + jsonBuf.length);
  out.writeUInt16BE(OPUS_FRAME_CONTROL, 0);
  out.writeUInt16BE(jsonBuf.length, 2);
  jsonBuf.copy(out, 4);
  return out;
}

/**
 * Parses length-prefixed Opus wire frames, keepalives, and JSON
 * control frames from a Buffer, returning any incomplete tail.
 *
 * @param {Buffer|Uint8Array} buffer
 * @returns {{frames: Array<object>, remainder: Buffer, bytesConsumed: number}}
 */
function parseOpusWireFrames(buffer) {
  if (!buffer || buffer.byteLength === 0) {
    return {
      frames: [],
      remainder: Buffer.alloc(0),
      bytesConsumed: 0,
    };
  }
  const buf = Buffer.isBuffer(buffer)
    ? buffer
    : Buffer.from(
        buffer.buffer,
        buffer.byteOffset,
        buffer.byteLength
      );

  const frames = [];
  let offset = 0;

  while (offset + 2 <= buf.length) {
    const hdr = buf.readUInt16BE(offset);
    if (hdr === OPUS_FRAME_KEEPALIVE) {
      frames.push({ type: 'keepalive' });
      offset += 2;
      continue;
    }
    if (hdr === OPUS_FRAME_CONTROL) {
      if (offset + 4 > buf.length) break;
      const jsonLen = buf.readUInt16BE(offset + 2);
      if (jsonLen > MAX_CONTROL_JSON_BYTES) {
        throw new RangeError('Control frame exceeds 16KB limit');
      }
      if (offset + 4 + jsonLen > buf.length) break;
      const text = buf
        .subarray(offset + 4, offset + 4 + jsonLen)
        .toString('utf8');
      let data;
      try {
        data = JSON.parse(text);
      } catch (e) {
        throw new SyntaxError('Invalid control frame JSON');
      }
      frames.push({ type: 'control', data });
      offset += 4 + jsonLen;
      continue;
    }
    if (offset + 2 + hdr > buf.length) break;
    const frame = Buffer.from(
      buf.subarray(offset + 2, offset + 2 + hdr)
    );
    frames.push({ type: 'frame', frame, byteLength: hdr });
    offset += 2 + hdr;
  }

  return {
    frames,
    remainder:
      offset < buf.length
        ? Buffer.from(buf.subarray(offset))
        : Buffer.alloc(0),
    bytesConsumed: offset,
  };
}

/**
 * Transform stream converting OpusFrameStream objects/Buffers into
 * a [uint16 BE][Opus] byte stream with optional control frames.
 *
 * @param {object} [options]
 * @param {boolean} [options.emitControlFrames=true]
 * @returns {Transform}
 */
function createOpusFramesWireTransform(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const emitControlFrames = opts.emitControlFrames !== false;

  const transform = new Transform({
    writableObjectMode: true,
    readableObjectMode: false,
    transform(chunk, _enc, cb) {
      try {
        if (!chunk) {
          cb();
          return;
        }
        if (chunk instanceof Uint8Array) {
          if (chunk.byteLength > 0) {
            this.push(encodeOpusWireFrame(chunk));
          }
          cb();
          return;
        }
        if (typeof chunk === 'object') {
          if (chunk.frame instanceof Uint8Array) {
            if (chunk.frame.byteLength > 0) {
              this.push(encodeOpusWireFrame(chunk.frame));
            }
            cb();
            return;
          }
          if (chunk.type === 'keepalive') {
            this.push(encodeOpusKeepalive());
            cb();
            return;
          }
          if (chunk.type === 'control' && emitControlFrames) {
            this.push(encodeOpusControlFrame(chunk.data));
            cb();
            return;
          }
          if (chunk.control !== undefined && emitControlFrames) {
            this.push(encodeOpusControlFrame(chunk.control));
            cb();
            return;
          }
        }
        cb(new TypeError('Unsupported Opus wire chunk'));
      } catch (err) {
        cb(err);
      }
    },
    flush(cb) {
      try {
        if (emitControlFrames) {
          this.push(encodeOpusControlFrame({ type: 'eof' }));
        }
        cb();
      } catch (err) {
        cb(err);
      }
    },
  });

  transform.pushControl = obj => {
    if (!emitControlFrames || transform.destroyed) return false;
    return transform.push(encodeOpusControlFrame(obj));
  };

  transform.pushKeepalive = () => {
    if (transform.destroyed) return false;
    return transform.push(encodeOpusKeepalive());
  };

  return transform;
}

/**
 * Readable stream delivering extracted Opus frames from OpusFrameCache
 * with optional monotonic drift-compensated pacing and 0ms cache seek.
 */
class OpusFrameStream extends Readable {
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const rawBuffer = opts.rawBuffer === true;
    const objectMode = rawBuffer ? true : opts.objectMode !== false;
    const customHwm = parseNonNegInt(opts.highWaterMark, null);
    const highWaterMark =
      customHwm !== null
        ? customHwm
        : objectMode
          ? 0
          : 16384;

    super({ objectMode, highWaterMark });

    this._objectMode = objectMode;
    this._rawBuffer = rawBuffer;
    this._paced = opts.paced === true;
    this._speed = normalizePlaybackSpeed(opts.speed);
    this.speed = this._speed;

    this.cache = new OpusFrameCache({
      maxBufferSec: opts.maxBufferSec,
      keepHistorySec: opts.keepHistorySec,
    });

    this._onConsumerDrain =
      typeof opts.onConsumerDrain === 'function'
        ? opts.onConsumerDrain
        : null;
    this._onStreamDestroy =
      typeof opts.onStreamDestroy === 'function'
        ? opts.onStreamDestroy
        : null;

    this._reading = false;
    this._draining = false;
    this._producerDone = false;
    this._streamEnded = false;
    this._destroyed = false;
    this._paceTimer = null;
    this._nextFrameDueNs = 0n;
  }

  get paced() {
    return this._paced;
  }

  getCacheStats() {
    return this.cache.getStats();
  }

  setPaced(enabled) {
    const next = Boolean(enabled);
    if (this._paced === next) return this;
    this._paced = next;
    this._clearPaceTimer();
    this._nextFrameDueNs = 0n;
    if (this._reading && !this._destroyed) {
      this._drain();
    }
    return this;
  }

  setSpeed(newSpeed) {
    this._speed = normalizePlaybackSpeed(newSpeed);
    this.speed = this._speed;
    if (this._paced && this._paceTimer) {
      this._clearPaceTimer();
      this._nextFrameDueNs = 0n;
      if (this._reading && !this._destroyed) {
        this._drain();
      }
    }
    return this;
  }

  seekInCache(targetMs) {
    if (this._destroyed || this._streamEnded) return false;
    const ok = this.cache.seek(targetMs);
    if (!ok) return false;
    this._clearPaceTimer();
    this._nextFrameDueNs = 0n;
    if (this._onConsumerDrain) {
      this._onConsumerDrain();
    }
    if (this._reading && !this._destroyed) {
      this._drain();
    }
    return true;
  }

  appendFrame(entry) {
    if (this._destroyed) return false;
    const ok = this.cache.appendFrame(entry);
    if (ok && this._reading && !this._destroyed) {
      this._drain();
    }
    return ok;
  }

  pushCluster(clusterU8, timecodeScaleNs = 1000000, startOffsetMs = 0) {
    if (this._destroyed) {
      return { extracted: 0, appended: 0, isFull: false };
    }
    const frames = extractOpusFramesFromCluster(
      clusterU8,
      timecodeScaleNs
    );
    let appended = 0;
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      if (
        startOffsetMs > 0 &&
        f.timestampMs + f.durationMs <= startOffsetMs
      ) {
        continue;
      }
      if (this.cache.appendFrame(f)) {
        appended++;
      }
    }
    if (appended > 0 && this._reading && !this._destroyed) {
      this._drain();
    }
    return {
      extracted: frames.length,
      appended,
      isFull: this.cache.isFull(),
    };
  }

  endInput() {
    if (this._producerDone || this._destroyed) return;
    this._producerDone = true;
    if (this._reading && !this._destroyed) {
      this._drain();
    }
  }

  _clearPaceTimer() {
    if (this._paceTimer) {
      clearTimeout(this._paceTimer);
      this._paceTimer = null;
    }
  }

  _pushEntry(entry) {
    const payload =
      this._rawBuffer || !this._objectMode ? entry.frame : entry;
    return this.push(payload);
  }

  _maybeEndStream() {
    if (
      !this._streamEnded &&
      this._producerDone &&
      this.cache.bufferedFrames === 0
    ) {
      this._streamEnded = true;
      this._clearPaceTimer();
      this.push(null);
      return true;
    }
    return false;
  }

  _drain() {
    if (
      this._draining ||
      this._destroyed ||
      this._streamEnded ||
      !this._reading
    ) {
      return;
    }
    this._draining = true;
    try {
      if (this._paced) {
        this._drainPaced();
      } else {
        this._drainUnpaced();
      }
    } finally {
      this._draining = false;
    }
  }

  _drainUnpaced() {
    while (
      this._reading &&
      !this._destroyed &&
      !this._streamEnded &&
      !this._paced
    ) {
      const entry = this.cache.pop();
      if (!entry) {
        this._maybeEndStream();
        return;
      }
      if (this._onConsumerDrain) {
        this._onConsumerDrain();
      }
      const canContinue = this._pushEntry(entry);
      if (!canContinue) {
        this._reading = false;
        return;
      }
    }
  }

  _drainPaced() {
    if (this._paceTimer || !this._reading || this._destroyed) {
      return;
    }
    if (this.cache.bufferedFrames === 0) {
      this._nextFrameDueNs = 0n;
      this._maybeEndStream();
      return;
    }

    const nowNs = process.hrtime.bigint();
    if (
      this._nextFrameDueNs === 0n ||
      nowNs - this._nextFrameDueNs > 250_000_000n
    ) {
      this._nextFrameDueNs = nowNs;
    }

    let emitted = 0;
    while (
      emitted < MAX_CATCHUP_FRAMES &&
      this._reading &&
      this._paced &&
      !this._destroyed &&
      !this._streamEnded &&
      this.cache.bufferedFrames > 0
    ) {
      if (nowNs + PACE_EARLY_TOLERANCE_NS < this._nextFrameDueNs) {
        break;
      }
      const entry = this.cache.pop();
      if (!entry) break;
      if (this._onConsumerDrain) {
        this._onConsumerDrain();
      }
      emitted++;

      const stepNs = BigInt(
        Math.max(
          1_000_000,
          Math.round((entry.durationMs / this._speed) * 1e6)
        )
      );
      this._nextFrameDueNs += stepNs;

      const canContinue = this._pushEntry(entry);
      if (!canContinue) {
        this._reading = false;
        return;
      }
    }

    if (this._destroyed || !this._reading || !this._paced) {
      return;
    }
    if (this.cache.bufferedFrames === 0) {
      this._nextFrameDueNs = 0n;
      this._maybeEndStream();
      return;
    }

    const afterNs = process.hrtime.bigint();
    const waitNs =
      this._nextFrameDueNs > afterNs
        ? this._nextFrameDueNs - afterNs
        : 0n;
    const delayMs =
      waitNs === 0n
        ? 1
        : Math.max(1, Math.round(Number(waitNs) / 1e6));

    this._paceTimer = setTimeout(() => {
      this._paceTimer = null;
      this._drain();
    }, delayMs);
  }

  _read() {
    if (this._destroyed || this._streamEnded) return;
    this._reading = true;
    this._drain();
  }

  _destroy(err, cb) {
    this._destroyed = true;
    this._reading = false;
    this._clearPaceTimer();
    this._nextFrameDueNs = 0n;
    this.cache.clear();
    if (this._onStreamDestroy) {
      try {
        this._onStreamDestroy(err);
      } catch (e) {
        // Ignore teardown hook error during destroy
      }
    }
    cb(err);
  }
}

function buildOpusResolveOptions(options, extra = null) {
  const src = options && typeof options === 'object' ? options : {};
  const out = {};
  const keys = [
    'itag',
    'guest',
    'accessToken',
    'profileId',
    'userId',
    'profileStore',
    'fallbackToGuest',
    'fallbackToGuestOnProfileError',
    'guestFallbackProfileId',
    'poTokenProvider',
    'strictHq',
  ];
  for (const k of keys) {
    if (src[k] !== undefined) out[k] = src[k];
  }
  out.webmOnly = true;
  if (extra) Object.assign(out, extra);
  return out;
}

/**
 * Creates a decoupled SABR WebM Opus frame stream backed by
 * OpusFrameCache with automatic seamless re-stitching on network
 * errors, 0ms cache seeking, and optional drift-compensated pacing.
 *
 * @param {string} videoIdOrQuery
 * @param {object} [options]
 * @returns {OpusFrameStream & {getInfo: () => Promise<object>}}
 */
function createOpusFrameStream(videoIdOrQuery, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const startOffsetMs = Math.max(
    0,
    Number(
      opts.startTimeMs !== undefined
        ? opts.startTimeMs
        : (Number(opts.startSec) || 0) * 1000
    ) || 0
  );
  const maxTransientRetries = parseNonNegInt(
    opts.maxTransientRetries,
    DEFAULT_MAX_TRANSIENT_RETRIES
  );
  const maxRetryBackoffMs = Math.max(
    500,
    parseNonNegInt(opts.maxRetryBackoffMs, DEFAULT_MAX_RETRY_BACKOFF_MS)
  );
  const maxRefreshCount = parseNonNegInt(
    opts.maxRefreshCount,
    DEFAULT_MAX_REFRESH_COUNT
  );

  let session = null;
  let aborted = false;
  let producerPaused = false;
  let timecodeScaleNs = 1000000;
  let consecutiveErrors = 0;
  let retrying = false;
  let restitchPending = false;
  let restitchResumeMs = startOffsetMs;
  let retryTimer = null;
  let reqTimer = null;
  let pumpImmediate = null;

  let infoSettled = false;
  let infoResolve;
  let infoReject;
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

  function clearProducerTimers() {
    retrying = false;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (reqTimer) {
      clearTimeout(reqTimer);
      reqTimer = null;
    }
    if (pumpImmediate) {
      clearImmediate(pumpImmediate);
      pumpImmediate = null;
    }
  }

  function schedulePump() {
    if (
      aborted ||
      producerPaused ||
      retrying ||
      retryTimer ||
      pumpImmediate ||
      !session ||
      session.inFlight ||
      session.reachedEof
    ) {
      return;
    }
    pumpImmediate = setImmediate(() => {
      pumpImmediate = null;
      pump();
    });
  }

  const stream = new OpusFrameStream({
    maxBufferSec: opts.maxBufferSec,
    keepHistorySec: opts.keepHistorySec,
    objectMode: opts.objectMode,
    rawBuffer: opts.rawBuffer,
    paced: opts.paced,
    speed: opts.speed,
    highWaterMark: opts.highWaterMark,
    onConsumerDrain() {
      if (
        producerPaused &&
        !aborted &&
        session &&
        !session.reachedEof &&
        stream.cache.shouldResumeProducer(PRODUCER_RESUME_RATIO)
      ) {
        producerPaused = false;
        schedulePump();
      }
    },
    onStreamDestroy(err) {
      aborted = true;
      clearProducerTimers();
      if (!infoSettled) {
        const abortErr = err || new Error('Stream destroyed');
        if (!err) abortErr.name = 'AbortError';
        settleInfoReject(abortErr);
      }
      if (session && session.abortCtrl) {
        try {
          session.abortCtrl.abort();
        } catch (e) {
          // Ignore already-aborted controller
        }
      }
    },
  });

  stream.getInfo = () => infoPromise;

  function makeAssembler(offsetMs) {
    return new WebmClusterAssembler({
      retainClusters: false,
      startOffsetMs: offsetMs,
      onInit(initU8) {
        if (aborted) return;
        const parsed = parseAndPatchWebmInit(initU8, 0, 1.0);
        if (parsed && parsed.timecodeScaleNs > 0) {
          timecodeScaleNs = parsed.timecodeScaleNs;
        }
      },
      onCluster(_tc, clusterU8) {
        if (aborted) return;
        const res = stream.pushCluster(
          clusterU8,
          timecodeScaleNs,
          startOffsetMs
        );
        if (res.isFull) {
          producerPaused = true;
        }
        if (typeof opts.onProgress === 'function' && session) {
          const stats = stream.cache.getStats();
          const durMs = session.durationMs || 0;
          const curMs =
            durMs > 0
              ? Math.min(durMs, stats.lastCachedTimestampMs)
              : stats.lastCachedTimestampMs;
          const pct =
            durMs > 0
              ? Math.min(100, Math.round((curMs / durMs) * 100))
              : 0;
          opts.onProgress({
            bufferedMs: stats.bufferedMs,
            cachedTimestampMs: stats.lastCachedTimestampMs,
            durationMs: durMs,
            percent: pct,
            frames: stats.totalAppended,
            bytes: stats.cachedBytes,
            itag: session.targetItag,
          });
        }
      },
    });
  }

  let assembler = makeAssembler(startOffsetMs);

  function computeResumeMs() {
    if (stream.cache.totalAppended > 0) {
      return stream.cache.lastCachedTimestampMs + 20;
    }
    return startOffsetMs;
  }

  function finishProducer() {
    if (!session || session.reachedEof || aborted) return;
    session.reachedEof = true;
    assembler.flush();
    stream.endInput();
  }

  async function refreshSabrSession() {
    if (!session || aborted) return false;
    try {
      const ctx = await resolveSabrContext(
        session.videoId,
        buildOpusResolveOptions(opts, {
          itag: session.targetItag,
          forceRefresh: true,
        })
      );
      if (aborted) return false;
      if (ctx.container === 'mp4') return false;
      const ustreamerBytes = pbDecodeBase64ToU8(ctx.ustreamerConfig);
      if (!ustreamerBytes || ustreamerBytes.length < 16) return false;
      if (!isAllowedSabrRedirectUrl(ctx.sabrUrl)) return false;
      const nextUrl = await decipherSabrUrl(ctx.sabrUrl);
      if (aborted) return false;
      if (!isAllowedSabrRedirectUrl(nextUrl)) return false;

      session.ctx = ctx;
      session.ustreamerBytes = ustreamerBytes;
      session.fmtMsg = buildFormatIdMsg(
        ctx.itag,
        ctx.format.lastModified,
        ctx.format.xtags
      );
      session.clientInfoMsg = buildClientInfoMsg(ctx.clientVersion);
      session.decipheredUrl = nextUrl;
      session.playbackCookie = null;
      session.emptyCount = 0;
      session.redirectCount = 0;
      session.refreshCount = (session.refreshCount || 0) + 1;
      return true;
    } catch (e) {
      return false;
    }
  }

  async function scheduleRetryWithRestitch(err, allowRefreshNow) {
    if (aborted || !session) return;
    retrying = true;
    consecutiveErrors++;
    if (consecutiveErrors > maxTransientRetries) {
      retrying = false;
      stream.destroy(err);
      return;
    }

    const resumeMs = computeResumeMs();
    restitchPending = true;
    restitchResumeMs = resumeMs;
    assembler = makeAssembler(resumeMs);
    session.nextTargetMs = resumeMs;
    session.lastMissingMs = undefined;

    const shouldRefresh =
      (consecutiveErrors % 3 === 0 || allowRefreshNow) &&
      (session.refreshCount || 0) < maxRefreshCount;
    if (shouldRefresh) {
      await refreshSabrSession();
      if (aborted) return;
    }

    const pow = Math.min(consecutiveErrors - 1, 10);
    const backoffMs = Math.min(
      maxRetryBackoffMs,
      500 * Math.pow(2, pow)
    );
    clearProducerTimers();
    retrying = true;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      retrying = false;
      pump();
    }, backoffMs);
  }

  async function initSession() {
    try {
      const ctx = await resolveSabrContext(
        videoIdOrQuery,
        buildOpusResolveOptions(opts)
      );
      if (aborted) return;
      if (ctx.container === 'mp4') {
        throw new Error('Opus frame stream requires WebM Opus');
      }

      const ustreamerBytes = pbDecodeBase64ToU8(ctx.ustreamerConfig);
      if (!ustreamerBytes || ustreamerBytes.length < 16) {
        throw new Error('Invalid ustreamerConfig in SABR context');
      }
      if (!isAllowedSabrRedirectUrl(ctx.sabrUrl)) {
        throw new Error('Blocked SABR URL');
      }

      const fmtMsg = buildFormatIdMsg(
        ctx.itag,
        ctx.format.lastModified,
        ctx.format.xtags
      );
      const clientInfoMsg = buildClientInfoMsg(ctx.clientVersion);
      const decipheredUrl = await decipherSabrUrl(ctx.sabrUrl);
      if (aborted) return;
      if (!isAllowedSabrRedirectUrl(decipheredUrl)) {
        throw new Error('Blocked SABR URL');
      }

      session = {
        ctx,
        videoId: ctx.videoId,
        targetItag: ctx.itag,
        durationMs: ctx.durationMs,
        ustreamerBytes,
        fmtMsg,
        clientInfoMsg,
        decipheredUrl,
        playbackCookie: null,
        hasInit: false,
        inFlight: false,
        reachedEof: false,
        rn: 0,
        nextTargetMs: startOffsetMs,
        lastMissingMs: undefined,
        emptyCount: 0,
        redirectCount: 0,
        refreshCount: 0,
        abortCtrl: null,
      };

      ctx.speed = stream.speed;
      ctx.contentType = OPUS_FRAMES_CONTENT_TYPE;
      ctx.maxBufferSec = stream.cache.maxBufferSec;
      ctx.keepHistorySec = stream.cache.keepHistorySec;

      settleInfoResolve(ctx);
      stream.emit('info', ctx);
      schedulePump();
    } catch (err) {
      settleInfoReject(err);
      if (!aborted) stream.destroy(err);
    }
  }

  async function pump() {
    if (
      !session ||
      aborted ||
      producerPaused ||
      retrying ||
      retryTimer ||
      session.inFlight ||
      session.reachedEof
    ) {
      return;
    }

    if (stream.cache.isFull()) {
      producerPaused = true;
      return;
    }

    const durMs = session.durationMs || 0;
    let targetMs = 0;

    if (!session.hasInit) {
      targetMs = 0;
    } else if (restitchPending) {
      targetMs = restitchResumeMs;
    } else {
      const missingMs = assembler.getNextMissingTimeMs(durMs);
      if (
        missingMs === null &&
        durMs > 0 &&
        (assembler.clustersCount > 0 || stream.cache.totalAppended > 0)
      ) {
        finishProducer();
        return;
      }
      if (missingMs !== null) {
        if (
          session.lastMissingMs !== undefined &&
          Math.abs(missingMs - session.lastMissingMs) < 50
        ) {
          targetMs = Math.max(missingMs, session.nextTargetMs || 0);
        } else {
          session.lastMissingMs = missingMs;
          targetMs = Math.max(missingMs, startOffsetMs);
        }
      } else {
        targetMs = Math.max(startOffsetMs, session.nextTargetMs || 0);
      }

      if (durMs > 0 && targetMs >= durMs - 200) {
        const checkMissing = assembler.getNextMissingTimeMs(durMs);
        if (checkMissing === null || checkMissing >= durMs - 500) {
          finishProducer();
          return;
        }
        targetMs = checkMissing;
      }
    }

    session.inFlight = true;
    const abortCtrl = new AbortController();
    session.abortCtrl = abortCtrl;
    let timedOut = false;
    reqTimer = setTimeout(() => {
      timedOut = true;
      abortCtrl.abort();
    }, SABR_FETCH_TIMEOUT_MS);

    let scheduledRetry = false;
    try {
      const reqBytes = buildAbrRequestBytes(session, targetMs);
      const u = new URL(session.decipheredUrl);
      u.searchParams.set('alr', 'yes');
      u.searchParams.set('rn', String(++session.rn));

      const resp = await fetchValidated(
        u.toString(),
        {
          method: 'POST',
          body: reqBytes,
          signal: abortCtrl.signal,
        },
        isAllowedSabrRedirectUrl
      );
      if (aborted) {
        cancelBodyQuietly(resp);
        return;
      }

      if (!resp.ok) {
        cancelBodyQuietly(resp);
        const status = resp.status;
        const httpErr = new Error(`SABR HTTP ${status}`);
        const retryable =
          isTransientHttpStatus(status) || status === 403;
        if (!retryable && consecutiveErrors >= 3) {
          stream.destroy(httpErr);
          return;
        }
        scheduledRetry = true;
        session.inFlight = false;
        await scheduleRetryWithRestitch(httpErr, status === 403);
        return;
      }

      const buf = await readResponseBytes(
        resp,
        MAX_SABR_RESPONSE_BYTES
      );
      if (aborted) return;

      const demuxed = demuxUmp(buf, session.targetItag);
      if (demuxed.nextPlaybackCookie) {
        session.playbackCookie = demuxed.nextPlaybackCookie;
      }
      if (demuxed.redirectUrl) {
        if (!isAllowedSabrRedirectUrl(demuxed.redirectUrl)) {
          throw new Error('Blocked SABR redirect URL');
        }
        session.redirectCount = (session.redirectCount || 0) + 1;
        if (session.redirectCount > MAX_SABR_REDIRECTS) {
          throw new Error('Too many SABR redirects');
        }
        session.decipheredUrl = demuxed.redirectUrl;
        return;
      }

      if (demuxed.segments.length === 0) {
        if (demuxed.sabrError) {
          scheduledRetry = true;
          session.inFlight = false;
          await scheduleRetryWithRestitch(
            new Error('SABR UMP SabrError (part 43)'),
            false
          );
          return;
        }
        session.emptyCount = (session.emptyCount || 0) + 1;
        assembler.flush();
        if (
          session.hasInit &&
          (assembler.clustersCount > 0 ||
            stream.cache.totalAppended > 0) &&
          (session.emptyCount >= 2 || targetMs > 5000)
        ) {
          finishProducer();
          return;
        }
        if (session.emptyCount >= 5) {
          scheduledRetry = true;
          session.inFlight = false;
          await scheduleRetryWithRestitch(
            new Error('Empty SABR response'),
            false
          );
          return;
        }
        scheduledRetry = true;
        retryTimer = setTimeout(() => {
          retryTimer = null;
          pump();
        }, 150);
        return;
      }

      consecutiveErrors = 0;
      session.emptyCount = 0;
      session.redirectCount = 0;

      if (restitchPending) {
        const info = {
          resumeMs: restitchResumeMs,
          refreshCount: session.refreshCount || 0,
        };
        restitchPending = false;
        stream.emit('restitch', info);
        if (typeof opts.onRestitch === 'function') {
          opts.onRestitch(info);
        }
      }

      const prevAppended = stream.cache.totalAppended;
      let sawMedia = false;
      for (const seg of demuxed.segments) {
        if (aborted) break;
        if (seg.isInit) {
          session.hasInit = true;
          assembler.feed(seg.data, seg);
        } else {
          sawMedia = true;
          assembler.feed(seg.data, seg);
          const segEnd = (seg.startMs || 0) + (seg.durMs || 0);
          if (segEnd > 0) {
            session.nextTargetMs = Math.max(
              session.nextTargetMs || 0,
              segEnd + 20
            );
          } else {
            session.nextTargetMs = Math.max(
              session.nextTargetMs || 0,
              targetMs + 5000
            );
          }
        }
      }
      if (
        sawMedia &&
        stream.cache.totalAppended === prevAppended &&
        assembler.activeClusterCurrentLen === 0 &&
        (session.nextTargetMs || 0) <= targetMs
      ) {
        session.nextTargetMs = targetMs + 2000;
      }
      if (stream.cache.isFull()) {
        producerPaused = true;
      }
    } catch (err) {
      if (aborted) return;
      const retryable = timedOut || isTransientNetworkError(err);
      if (retryable) {
        scheduledRetry = true;
        session.inFlight = false;
        const netErr = timedOut ? new Error('SABR POST timeout') : err;
        await scheduleRetryWithRestitch(netErr, false);
        return;
      }
      if (err && err.name !== 'AbortError') {
        stream.destroy(err);
        return;
      }
    } finally {
      if (reqTimer) {
        clearTimeout(reqTimer);
        reqTimer = null;
      }
      if (session) {
        session.abortCtrl = null;
        session.inFlight = false;
      }
    }

    if (!scheduledRetry) {
      schedulePump();
    }
  }

  initSession();
  return stream;
}

module.exports = {
  OPUS_FRAMES_CONTENT_TYPE,
  OPUS_FRAME_KEEPALIVE,
  OPUS_FRAME_CONTROL,
  OPUS_SILENCE_FRAME,
  MIN_MAX_BUFFER_SEC,
  MAX_MAX_BUFFER_SEC,
  DEFAULT_MAX_BUFFER_SEC,
  MIN_KEEP_HISTORY_SEC,
  MAX_KEEP_HISTORY_SEC,
  DEFAULT_KEEP_HISTORY_SEC,
  isSilenceOpusFrame,
  extractOpusFramesFromCluster,
  OpusFrameCache,
  OpusFrameStream,
  encodeOpusWireFrame,
  encodeOpusKeepalive,
  encodeOpusControlFrame,
  parseOpusWireFrames,
  createOpusFramesWireTransform,
  createOpusFrameStream,
};
