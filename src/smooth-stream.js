'use strict';

const { Transform } = require('stream');

const DEFAULT_BITRATE = 160000;
const DEFAULT_SPEED = 1.0;
const DEFAULT_HEADROOM = 1.2;
const DEFAULT_INTERVAL_MS = 20;
const DEFAULT_PREBUFFER_BYTES = 24576;
const DEFAULT_MAX_BUFFER_BYTES = 1024 * 1024;

const MIN_SPEED = 0.1;
const MAX_SPEED = 4.0;
const MIN_HEADROOM = 1.0;
const MAX_HEADROOM = 4.0;
const MIN_INTERVAL_MS = 10;
const MAX_INTERVAL_MS = 250;
const MIN_CHUNK_SIZE = 256;
const MAX_CHUNK_SIZE = 16384;
const MIN_COMPUTED_BPS = 4096;
const MIN_EXPLICIT_BPS = 256;
const MAX_BPS = 200 * 1024 * 1024;
const MIN_MAX_BUFFER_BYTES = 16384;
const MAX_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_ELAPSED_NS = 1_000_000_000_000n;

const FORWARDED_EVENTS = [
  'info',
  'trackStart',
  'trackEnd',
  'trackSkipped',
  'trackError',
  'loop',
  'liveSegment',
];

function clamp(val, min, max) {
  if (val < min) return min;
  if (val > max) return max;
  return val;
}

function parsePositive(val, fallback) {
  if (val === undefined || val === null || val === '') {
    return fallback;
  }
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return num;
}

function parseNonNegativeInt(val, fallback) {
  if (val === undefined || val === null || val === '') {
    return fallback;
  }
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.floor(num);
}

function parseSpeed(val, fallback) {
  if (val === undefined || val === null || val === '') {
    return fallback;
  }
  const raw = typeof val === 'string'
    ? val.trim().replace(',', '.')
    : val;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return clamp(num, MIN_SPEED, MAX_SPEED);
}

function computeBytesPerSecond(bitrate, speed, headroom) {
  const raw = Math.round((bitrate / 8) * speed * headroom);
  return clamp(raw, MIN_COMPUTED_BPS, MAX_BPS);
}

function computeChunkSize(bytesPerSecond, intervalMs) {
  const raw = Math.round((bytesPerSecond * intervalMs) / 1000);
  return clamp(raw, MIN_CHUNK_SIZE, MAX_CHUNK_SIZE);
}

function toBuffer(chunk, encoding) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) {
    return Buffer.from(
      chunk.buffer,
      chunk.byteOffset,
      chunk.byteLength
    );
  }
  const enc = encoding && encoding !== 'buffer'
    ? encoding
    : 'utf8';
  return Buffer.from(String(chunk), enc);
}

/**
 * Monotonic drift-compensated token-bucket stream pacer.
 * Smooths bursty SABR/HLS media streams into steady packets
 * with O(1) bounded memory and strict bidirectional backpressure.
 */
class SmoothStreamPacer extends Transform {
  /**
   * @param {object} [options]
   * @param {number} [options.bitrate=160000]
   * @param {number|string} [options.speed=1.0]
   * @param {number|string} [options.maxSpeed]
   * @param {number} [options.headroom=1.20]
   * @param {number} [options.bytesPerSecond]
   * @param {number} [options.intervalMs=20]
   * @param {number} [options.chunkSize]
   * @param {number} [options.prebufferBytes=24576]
   * @param {number} [options.maxBufferBytes=1048576]
   * @param {boolean} [options.drainOnEnd=false]
   * @param {number} [options.highWaterMark]
   */
  constructor(options = {}) {
    const opts = options && typeof options === 'object'
      ? options
      : {};

    const bitrate = parsePositive(opts.bitrate, DEFAULT_BITRATE);
    const speed = parseSpeed(opts.speed, DEFAULT_SPEED);
    const maxSpeed = parseSpeed(opts.maxSpeed, null);
    const effectiveSpeed = Math.max(speed, maxSpeed || speed);
    const headroom = clamp(
      parsePositive(opts.headroom, DEFAULT_HEADROOM),
      MIN_HEADROOM,
      MAX_HEADROOM
    );
    const intervalMs = Math.round(
      clamp(
        parsePositive(opts.intervalMs, DEFAULT_INTERVAL_MS),
        MIN_INTERVAL_MS,
        MAX_INTERVAL_MS
      )
    );
    const maxBufferBytes = Math.round(
      clamp(
        parsePositive(opts.maxBufferBytes, DEFAULT_MAX_BUFFER_BYTES),
        MIN_MAX_BUFFER_BYTES,
        MAX_MAX_BUFFER_BYTES
      )
    );
    const explicitBps = parsePositive(opts.bytesPerSecond, null);
    const bytesPerSecond = explicitBps !== null
      ? clamp(Math.round(explicitBps), MIN_EXPLICIT_BPS, MAX_BPS)
      : computeBytesPerSecond(bitrate, effectiveSpeed, headroom);

    const explicitChunkRaw = parsePositive(opts.chunkSize, null);
    const explicitChunkSize = explicitChunkRaw !== null
      ? clamp(Math.floor(explicitChunkRaw), 1, 1024 * 1024)
      : null;
    const chunkSize = explicitChunkSize !== null
      ? explicitChunkSize
      : computeChunkSize(bytesPerSecond, intervalMs);

    const customHwm = parsePositive(opts.highWaterMark, null);
    const readableHwm = customHwm !== null
      ? Math.floor(customHwm)
      : Math.max(4096, chunkSize * 4);
    const writableHwm = customHwm !== null
      ? Math.min(Math.floor(customHwm), maxBufferBytes)
      : Math.min(16384, Math.max(4096, Math.floor(maxBufferBytes / 4)));

    super({
      readableHighWaterMark: readableHwm,
      writableHighWaterMark: writableHwm,
    });

    this.bitrate = bitrate;
    this.speed = speed;
    this.maxSpeed = maxSpeed;
    this.headroom = headroom;
    this.intervalMs = intervalMs;
    this.bytesPerSecond = bytesPerSecond;
    this.chunkSize = chunkSize;
    this.prebufferBytes = parseNonNegativeInt(
      opts.prebufferBytes,
      DEFAULT_PREBUFFER_BYTES
    );
    this.maxBufferBytes = maxBufferBytes;
    this.drainOnEnd = opts.drainOnEnd === true;

    this._explicitChunkSize = explicitChunkSize;
    this._resumeThreshold = Math.floor(maxBufferBytes * 0.75);
    this._prebufferRemaining = this.prebufferBytes;

    // O(1) amortized FIFO queue over Buffer slices
    this._queue = [];
    this._headIdx = 0;
    this._headOffset = 0;
    this._bufferedBytes = 0;

    // Monotonic token-bucket and timer state
    this._tokens = 0;
    this._lastTickNs = 0n;
    this._nextTickNs = 0n;
    this._timer = null;

    // Flow-control and lifecycle state
    this._downstreamPaused = false;
    this._flushing = false;
    this._destroyed = false;
    this._pendingTransformCb = null;
    this._pendingFlushCb = null;

    // Telemetry counters
    this._emittedBytes = 0;
    this._packetsEmitted = 0;
    this._underruns = 0;
  }

  _getEffectiveSpeed() {
    return Math.max(this.speed, this.maxSpeed || this.speed);
  }

  /**
   * Dynamically updates pacing bitrate and optional playback speed.
   *
   * @param {number} bitrate - Target stream bitrate in bits/sec
   * @param {number|string} [speed=this.speed] - Playback multiplier
   * @returns {SmoothStreamPacer}
   */
  setBitrate(bitrate, speed = this.speed) {
    const parsedBitrate = parsePositive(bitrate, null);
    if (parsedBitrate !== null) {
      this.bitrate = parsedBitrate;
    }
    this.speed = parseSpeed(speed, this.speed);
    const nextBps = computeBytesPerSecond(
      this.bitrate,
      this._getEffectiveSpeed(),
      this.headroom
    );
    this._applyRate(nextBps);
    return this;
  }

  /**
   * Dynamically updates playback speed multiplier (0.1..4.0).
   *
   * @param {number|string} speed - Playback speed multiplier
   * @returns {SmoothStreamPacer}
   */
  setSpeed(speed) {
    const parsed = parseSpeed(speed, null);
    if (parsed === null) return this;
    this.speed = parsed;
    const nextBps = computeBytesPerSecond(
      this.bitrate,
      this._getEffectiveSpeed(),
      this.headroom
    );
    this._applyRate(nextBps);
    return this;
  }

  /**
   * Dynamically updates throughput headroom multiplier (1.0..4.0).
   *
   * @param {number} headroom - Throughput headroom factor
   * @returns {SmoothStreamPacer}
   */
  setHeadroom(headroom) {
    const parsed = parsePositive(headroom, null);
    if (parsed === null) return this;
    this.headroom = clamp(parsed, MIN_HEADROOM, MAX_HEADROOM);
    const nextBps = computeBytesPerSecond(
      this.bitrate,
      this._getEffectiveSpeed(),
      this.headroom
    );
    this._applyRate(nextBps);
    return this;
  }

  /**
   * Dynamically overrides pacing rate in bytes per second.
   *
   * @param {number} bps - Target pacing rate in bytes/sec
   * @returns {SmoothStreamPacer}
   */
  setBytesPerSecond(bps) {
    const parsed = parsePositive(bps, null);
    if (parsed === null) return this;
    const nextBps = clamp(
      Math.round(parsed),
      MIN_EXPLICIT_BPS,
      MAX_BPS
    );
    this._applyRate(nextBps);
    return this;
  }

  /**
   * Returns current pacer telemetry and configuration snapshot.
   */
  getStats() {
    const avgPacketBytes = this._packetsEmitted > 0
      ? Math.round((this._emittedBytes / this._packetsEmitted) * 100) / 100
      : 0;
    return {
      bufferedBytes: this._bufferedBytes,
      emittedBytes: this._emittedBytes,
      packetsEmitted: this._packetsEmitted,
      underruns: this._underruns,
      bytesPerSecond: this.bytesPerSecond,
      intervalMs: this.intervalMs,
      chunkSize: this.chunkSize,
      avgPacketBytes,
      speed: this.speed,
      maxSpeed: this.maxSpeed,
      effectiveSpeed: this._getEffectiveSpeed(),
      headroom: this.headroom,
    };
  }

  _getMaxTokens() {
    const perTick = Math.ceil(
      (this.bytesPerSecond * this.intervalMs) / 1000
    );
    return Math.max(this.chunkSize * 2, perTick);
  }

  _applyRate(nextBps) {
    if (this._lastTickNs !== 0n && this._timer) {
      this._replenishTokens(process.hrtime.bigint());
    }
    this.bytesPerSecond = nextBps;
    if (this._explicitChunkSize === null) {
      this.chunkSize = computeChunkSize(
        this.bytesPerSecond,
        this.intervalMs
      );
    }
    this._tokens = Math.min(this._tokens, this._getMaxTokens());
  }

  _replenishTokens(nowNs) {
    if (this._lastTickNs === 0n) {
      this._lastTickNs = nowNs;
      return;
    }
    let elapsedNs = nowNs > this._lastTickNs
      ? (nowNs - this._lastTickNs)
      : 0n;
    this._lastTickNs = nowNs;
    if (elapsedNs > MAX_ELAPSED_NS) {
      elapsedNs = MAX_ELAPSED_NS;
    }
    const added = (Number(elapsedNs) * this.bytesPerSecond) / 1e9;
    this._tokens = Math.min(
      this._getMaxTokens(),
      this._tokens + added
    );
  }

  _enqueue(buf) {
    if (!buf || buf.length === 0) return;
    this._queue.push(buf);
    this._bufferedBytes += buf.length;
  }

  _compactQueue() {
    if (this._headIdx >= this._queue.length) {
      this._queue.length = 0;
      this._headIdx = 0;
      this._headOffset = 0;
      return;
    }
    if (this._headIdx >= 64 && this._headIdx * 2 >= this._queue.length) {
      this._queue = this._queue.slice(this._headIdx);
      this._headIdx = 0;
    }
  }

  _dequeue(maxBytes) {
    const want = Math.min(maxBytes, this._bufferedBytes);
    if (want <= 0) return null;

    const head = this._queue[this._headIdx];
    const headAvail = head.length - this._headOffset;

    // Fast path: zero-copy slice from current head buffer
    if (headAvail >= want) {
      const start = this._headOffset;
      const out = start === 0 && headAvail === want
        ? head
        : head.subarray(start, start + want);
      this._headOffset = start + want;
      if (this._headOffset >= head.length) {
        this._queue[this._headIdx] = null;
        this._headIdx++;
        this._headOffset = 0;
      }
      this._bufferedBytes -= want;
      this._compactQueue();
      return out;
    }

    // Multi-buffer boundary span: copy exact packet bytes once
    const out = Buffer.allocUnsafe(want);
    let written = 0;
    while (written < want && this._headIdx < this._queue.length) {
      const cur = this._queue[this._headIdx];
      const avail = cur.length - this._headOffset;
      const take = Math.min(avail, want - written);
      cur.copy(
        out,
        written,
        this._headOffset,
        this._headOffset + take
      );
      written += take;
      this._headOffset += take;
      if (this._headOffset >= cur.length) {
        this._queue[this._headIdx] = null;
        this._headIdx++;
        this._headOffset = 0;
      }
    }

    this._bufferedBytes -= written;
    this._compactQueue();
    return out;
  }

  _emitPacket(buf) {
    if (!buf || buf.length === 0 || this._destroyed) return true;
    this._emittedBytes += buf.length;
    this._packetsEmitted++;
    const canContinue = this.push(buf);
    if (!canContinue) {
      this._downstreamPaused = true;
      this._clearTimer();
    }
    return canContinue;
  }

  _releaseUpstreamIfReady() {
    if (
      this._pendingTransformCb &&
      this._bufferedBytes < this._resumeThreshold
    ) {
      const cb = this._pendingTransformCb;
      this._pendingTransformCb = null;
      cb();
    }
  }

  _finishFlushIfReady() {
    if (!this._flushing || this._bufferedBytes > 0) return false;
    this._clearTimer();
    const cb = this._pendingFlushCb;
    this._pendingFlushCb = null;
    if (cb) cb();
    return true;
  }

  _clearTimer() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this._nextTickNs = 0n;
  }

  _scheduleTick() {
    if (this._destroyed || this._downstreamPaused || this._timer) {
      return;
    }
    const nowNs = process.hrtime.bigint();
    const intervalNs = BigInt(this.intervalMs) * 1_000_000n;
    if (this._lastTickNs === 0n) {
      this._lastTickNs = nowNs;
    }
    if (
      this._nextTickNs === 0n ||
      this._nextTickNs < nowNs - intervalNs
    ) {
      this._nextTickNs = nowNs + intervalNs;
    }
    const remainNs = this._nextTickNs > nowNs
      ? (this._nextTickNs - nowNs)
      : 0n;
    const delayMs = remainNs === 0n
      ? 1
      : Math.max(1, Math.ceil(Number(remainNs) / 1e6));

    this._timer = setTimeout(() => {
      this._timer = null;
      this._tick();
    }, delayMs);
  }

  _tick() {
    if (this._destroyed || this._downstreamPaused) return;

    const nowNs = process.hrtime.bigint();
    this._replenishTokens(nowNs);

    if (this._bufferedBytes === 0) {
      if (this._finishFlushIfReady()) return;
      // Active stream starved on scheduled tick; go idle cleanly
      this._underruns++;
      this._clearTimer();
      return;
    }

    while (
      !this._destroyed &&
      !this._downstreamPaused &&
      this._bufferedBytes >= this.chunkSize &&
      this._tokens >= this.chunkSize
    ) {
      const packet = this._dequeue(this.chunkSize);
      if (!packet) break;
      this._tokens -= packet.length;
      this._emitPacket(packet);
    }

    if (
      !this._destroyed &&
      !this._downstreamPaused &&
      this._bufferedBytes > 0 &&
      this._bufferedBytes < this.chunkSize &&
      this._tokens >= this._bufferedBytes
    ) {
      const tail = this._dequeue(this._bufferedBytes);
      if (tail) {
        this._tokens -= tail.length;
        this._emitPacket(tail);
      }
    }

    if (this._destroyed) return;

    this._releaseUpstreamIfReady();

    if (this._finishFlushIfReady()) return;
    if (this._downstreamPaused) return;

    const intervalNs = BigInt(this.intervalMs) * 1_000_000n;
    if (this._nextTickNs > 0n) {
      this._nextTickNs += intervalNs;
    }
    this._scheduleTick();
  }

  _transform(chunk, encoding, cb) {
    if (this._destroyed) {
      cb();
      return;
    }
    const buf = toBuffer(chunk, encoding);
    if (buf.length === 0) {
      cb();
      return;
    }

    let remaining = buf;
    if (
      this._prebufferRemaining > 0 &&
      this._bufferedBytes === 0 &&
      !this._downstreamPaused
    ) {
      const passLen = Math.min(buf.length, this._prebufferRemaining);
      const immediate = passLen === buf.length
        ? buf
        : buf.subarray(0, passLen);
      remaining = passLen === buf.length
        ? null
        : buf.subarray(passLen);
      this._prebufferRemaining -= passLen;
      this._emitPacket(immediate);
    }

    if (remaining && remaining.length > 0 && !this._destroyed) {
      this._enqueue(remaining);
    }

    if (this._destroyed) {
      cb();
      return;
    }

    if (
      this._bufferedBytes > 0 &&
      !this._downstreamPaused &&
      !this._timer
    ) {
      if (this._lastTickNs === 0n) {
        this._lastTickNs = process.hrtime.bigint();
      }
      this._scheduleTick();
    }

    if (this._bufferedBytes >= this.maxBufferBytes) {
      this._pendingTransformCb = cb;
      return;
    }
    cb();
  }

  _read(size) {
    if (this._downstreamPaused) {
      this._downstreamPaused = false;
      if (!this._destroyed && (this._bufferedBytes > 0 || this._flushing)) {
        this._lastTickNs = process.hrtime.bigint();
        this._scheduleTick();
      }
    }
    super._read(size);
  }

  _flush(cb) {
    if (this._destroyed) {
      cb();
      return;
    }
    this._flushing = true;

    if (this._bufferedBytes === 0) {
      this._clearTimer();
      cb();
      return;
    }

    if (this.drainOnEnd) {
      this._clearTimer();
      while (this._bufferedBytes > 0 && !this._destroyed) {
        const packet = this._dequeue(this.chunkSize);
        if (!packet) break;
        this._emitPacket(packet);
      }
      cb();
      return;
    }

    this._pendingFlushCb = cb;
    if (!this._downstreamPaused && !this._timer) {
      if (this._lastTickNs === 0n) {
        this._lastTickNs = process.hrtime.bigint();
      }
      this._scheduleTick();
    }
  }

  _destroy(err, cb) {
    this._destroyed = true;
    this._clearTimer();
    this._queue.length = 0;
    this._headIdx = 0;
    this._headOffset = 0;
    this._bufferedBytes = 0;
    this._tokens = 0;

    const transformCb = this._pendingTransformCb;
    this._pendingTransformCb = null;
    if (transformCb) {
      transformCb();
    }

    const flushCb = this._pendingFlushCb;
    this._pendingFlushCb = null;
    if (flushCb) {
      flushCb();
    }

    cb(err);
  }
}

/**
 * Factory helper returning a configured SmoothStreamPacer.
 *
 * @param {object} [options]
 * @returns {SmoothStreamPacer}
 */
function createSmoothStream(options = {}) {
  return new SmoothStreamPacer(options);
}

/**
 * Pipes a media Readable stream through SmoothStreamPacer,
 * forwarding domain events, metadata helpers, dynamic bitrate
 * retuning, bidirectional error propagation, and teardown.
 *
 * @param {import('stream').Readable} sourceStream
 * @param {object} [options]
 * @returns {SmoothStreamPacer}
 */
function pipeSmooth(sourceStream, options = {}) {
  if (!sourceStream || typeof sourceStream.pipe !== 'function') {
    throw new TypeError('sourceStream must be a readable stream');
  }

  const opts = options && typeof options === 'object'
    ? { ...options }
    : {};
  if (opts.speed === undefined && sourceStream.speed !== undefined) {
    opts.speed = sourceStream.speed;
  }

  const pacer = new SmoothStreamPacer(opts);
  const hasExplicitBps = parsePositive(opts.bytesPerSecond, null) !== null;
  const autoRetune = opts.autoRetune !== false && !hasExplicitBps;

  if (typeof sourceStream.getInfo === 'function') {
    pacer.getInfo = () => sourceStream.getInfo();
  }
  if (sourceStream.preservePitch !== undefined) {
    pacer.preservePitch = sourceStream.preservePitch;
  }
  if (sourceStream.atempoFilter !== undefined) {
    pacer.atempoFilter = sourceStream.atempoFilter;
  }

  let propagating = false;
  let awaitingSourceClose = false;
  let sourceCloseEmitted = false;
  let eventsCleaned = false;
  let allCleaned = false;
  const boundEvents = [];

  const retuneFromContext = ctx => {
    if (!autoRetune || !ctx || typeof ctx !== 'object') return;
    const nested = ctx.info && typeof ctx.info === 'object'
      ? ctx.info
      : null;
    const br = ctx.bitrate ||
      ctx.averageBitrate ||
      (nested && (nested.bitrate || nested.averageBitrate));
    const sp = ctx.speed !== undefined
      ? ctx.speed
      : (nested ? nested.speed : undefined);
    if (br || sp !== undefined) {
      pacer.setBitrate(
        br || pacer.bitrate,
        sp !== undefined ? sp : pacer.speed
      );
    }
  };

  for (const ev of FORWARDED_EVENTS) {
    const handler = (...args) => {
      if (ev === 'info' || ev === 'trackStart') {
        retuneFromContext(args[0]);
      }
      pacer.emit(ev, ...args);
    };
    sourceStream.on(ev, handler);
    boundEvents.push([ev, handler]);
  }

  const safeUnpipe = () => {
    if (typeof sourceStream.unpipe === 'function') {
      try {
        sourceStream.unpipe(pacer);
      } catch (e) {
        // Ignore if already unpiped during teardown
      }
    }
  };

  const cleanupEvents = () => {
    if (eventsCleaned) return;
    eventsCleaned = true;
    for (const [ev, handler] of boundEvents) {
      sourceStream.removeListener(ev, handler);
    }
    boundEvents.length = 0;
  };

  const cleanupAll = () => {
    if (allCleaned) return;
    allCleaned = true;
    cleanupEvents();
    sourceStream.removeListener('error', onSourceError);
    sourceStream.removeListener('close', onSourceClose);
    pacer.removeListener('error', onPacerError);
    pacer.removeListener('close', onPacerClose);
  };

  const onSourceError = err => {
    if (propagating) return;
    propagating = true;
    safeUnpipe();
    cleanupEvents();
    if (!pacer.destroyed) {
      pacer.destroy(err);
    }
  };

  const onPacerError = err => {
    if (propagating) return;
    propagating = true;
    safeUnpipe();
    cleanupEvents();
    if (
      typeof sourceStream.destroy === 'function' &&
      !sourceStream.destroyed
    ) {
      awaitingSourceClose = true;
      sourceStream.destroy(err);
    }
  };

  const onPacerClose = () => {
    safeUnpipe();
    cleanupEvents();
    const shouldDestroySource =
      !propagating &&
      typeof sourceStream.destroy === 'function' &&
      !sourceStream.destroyed &&
      (!sourceStream.readableEnded || !pacer.readableEnded);
    if (shouldDestroySource) {
      propagating = true;
      awaitingSourceClose = true;
      sourceStream.destroy();
    }
    if (!awaitingSourceClose || sourceCloseEmitted) {
      cleanupAll();
    }
  };

  const onSourceClose = () => {
    sourceCloseEmitted = true;
    awaitingSourceClose = false;
    cleanupEvents();
    if (pacer.destroyed || pacer.closed || pacer.readableEnded) {
      cleanupAll();
    }
  };

  sourceStream.on('error', onSourceError);
  sourceStream.on('close', onSourceClose);
  pacer.on('error', onPacerError);
  pacer.on('close', onPacerClose);

  sourceStream.pipe(pacer);
  return pacer;
}

module.exports = {
  SmoothStreamPacer,
  createSmoothStream,
  pipeSmooth,
  DEFAULT_BITRATE,
  DEFAULT_SPEED,
  DEFAULT_HEADROOM,
  DEFAULT_INTERVAL_MS,
  DEFAULT_PREBUFFER_BYTES,
  DEFAULT_MAX_BUFFER_BYTES,
  MIN_SPEED,
  MAX_SPEED,
  MIN_HEADROOM,
  MAX_HEADROOM,
};
