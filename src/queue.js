'use strict';

const { EventEmitter } = require('events');
const {
  extractVideoId,
  getRelatedVideos,
  resolveSabrContext,
} = require('./innertube');

const DEFAULT_MAX_HISTORY = 200;
const MIN_MAX_HISTORY = 10;
const MAX_MAX_HISTORY = 2000;
const DEFAULT_MAX_QUEUES = 500;
const DEFAULT_IDLE_TTL_MS = 30 * 60 * 1000;
const WATCH_URL_PREFIX = 'https://www.youtube.com/watch?v=';

function clampInt(val, fallback, min, max) {
  if (val === undefined || val === null || val === '') {
    return fallback;
  }
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const floored = Math.floor(n);
  if (floored < min) return min;
  if (floored > max) return max;
  return floored;
}

function normalizeMaxSize(val) {
  if (
    val === undefined ||
    val === null ||
    val === '' ||
    val === Infinity
  ) {
    return 0;
  }
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

function normalizeDurationLimit(val) {
  if (val === undefined || val === null || val === '') {
    return 0;
  }
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

function normalizeOptionalId(val) {
  if (val === undefined || val === null) return null;
  const str = String(val).trim();
  return str.length > 0 ? str : null;
}

function normalizeTrack(raw, defaultAutoQueued = false) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const videoId = extractVideoId(trimmed);
    const url = videoId
      ? `${WATCH_URL_PREFIX}${videoId}`
      : trimmed;
    return {
      videoId: videoId || null,
      url,
      title: videoId ? '' : trimmed,
      author: '',
      durationSec: 0,
      isLive: false,
      addedBy: null,
      autoQueued: Boolean(defaultAutoQueued),
      thumbnail: null,
      addedAt: Date.now(),
    };
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const rawId =
    typeof raw.videoId === 'string' ? raw.videoId.trim() : '';
  const rawUrl =
    typeof raw.url === 'string' ? raw.url.trim() : '';
  const rawQuery =
    typeof raw.query === 'string' ? raw.query.trim() : '';

  const videoId =
    extractVideoId(rawId) || extractVideoId(rawUrl) || null;
  const url = videoId
    ? `${WATCH_URL_PREFIX}${videoId}`
    : rawUrl || rawQuery || rawId || '';

  if (!videoId && !url) return null;

  const rawDur = Number(raw.durationSec);
  const durationSec =
    Number.isFinite(rawDur) && rawDur > 0
      ? Math.floor(rawDur)
      : 0;
  const rawAddedAt = Number(raw.addedAt);
  const addedAt =
    Number.isFinite(rawAddedAt) && rawAddedAt > 0
      ? rawAddedAt
      : Date.now();

  return {
    videoId,
    url,
    title: typeof raw.title === 'string' ? raw.title : '',
    author: typeof raw.author === 'string' ? raw.author : '',
    durationSec,
    isLive: Boolean(raw.isLive),
    addedBy: normalizeOptionalId(raw.addedBy),
    autoQueued:
      raw.autoQueued !== undefined
        ? Boolean(raw.autoQueued)
        : Boolean(defaultAutoQueued),
    thumbnail:
      typeof raw.thumbnail === 'string' ? raw.thumbnail : null,
    addedAt,
  };
}

function cloneTrack(track) {
  return track ? { ...track } : null;
}

/**
 * Bounded or unlimited FIFO audio track queue with optional
 * YouTube auto-queue refill, personalized recommendations,
 * bounded history deduplication, and metadata-only prefetch.
 */
class AudioQueue extends EventEmitter {
  /**
   * @param {object} [options]
   * @param {boolean} [options.autoQueue=true]
   * @param {number} [options.maxSize=0]
   * @param {boolean} [options.personalized]
   * @param {string|null} [options.userId=null]
   * @param {string|null} [options.profileId=null]
   * @param {object|null} [options.profileStore=null]
   * @param {number} [options.maxHistory=200]
   * @param {number} [options.minDurationSec=0]
   * @param {number} [options.maxDurationSec=0]
   * @param {boolean} [options.skipLive=true]
   * @param {boolean} [options.prefetchNext=true]
   * @param {boolean} [options.useRadioMix=true]
   * @param {Array<string|object>} [options.tracks]
   */
  constructor(options = {}) {
    super();
    const opts =
      options && typeof options === 'object' ? options : {};

    this.autoQueue = opts.autoQueue !== false;
    this.maxSize = normalizeMaxSize(opts.maxSize);
    this.userId = normalizeOptionalId(opts.userId);
    this.profileId = normalizeOptionalId(opts.profileId);
    this.profileStore = opts.profileStore || null;
    this.personalized =
      opts.personalized !== undefined
        ? Boolean(opts.personalized)
        : Boolean(this.userId || this.profileId);
    this.maxHistory = clampInt(
      opts.maxHistory,
      DEFAULT_MAX_HISTORY,
      MIN_MAX_HISTORY,
      MAX_MAX_HISTORY
    );
    this.minDurationSec = normalizeDurationLimit(
      opts.minDurationSec
    );
    this.maxDurationSec = normalizeDurationLimit(
      opts.maxDurationSec
    );
    this.skipLive = opts.skipLive !== false;
    this.prefetchNext = opts.prefetchNext !== false;
    this.useRadioMix = opts.useRadioMix !== false;

    this._getRelated =
      typeof opts.getRelatedVideos === 'function'
        ? opts.getRelatedVideos
        : getRelatedVideos;
    this._resolveContext =
      typeof opts.resolveSabrContext === 'function'
        ? opts.resolveSabrContext
        : resolveSabrContext;

    this._items = [];
    this._history = [];
    this._historySet = new Set();
    this.currentTrack = null;
    this.lastSeedVideoId = null;

    this._refillPromise = null;
    this._refillSeed = null;

    if (Array.isArray(opts.tracks) && opts.tracks.length > 0) {
      this.enqueue(opts.tracks);
    }
  }

  get size() {
    return this._items.length;
  }

  setAutoQueue(enabled) {
    this.autoQueue = Boolean(enabled);
    return this;
  }

  isAutoQueueEnabled() {
    return this.autoQueue;
  }

  setPersonalized(enabled) {
    this.personalized = Boolean(enabled);
    return this;
  }

  isPersonalized() {
    return this.personalized;
  }

  setMaxSize(maxSize) {
    this.maxSize = normalizeMaxSize(maxSize);
    const evicted = [];
    if (this.maxSize > 0) {
      while (this._items.length > this.maxSize) {
        const removed = this._items.shift();
        evicted.push(removed);
        this.emit('evicted', cloneTrack(removed), {
          reason: 'setMaxSize',
          maxSize: this.maxSize,
        });
      }
    }
    return evicted.map(cloneTrack);
  }

  setUser(userId) {
    this.userId = normalizeOptionalId(userId);
    return this;
  }

  setProfile(profileId) {
    this.profileId = normalizeOptionalId(profileId);
    return this;
  }

  _recordHistory(videoId) {
    if (!videoId || typeof videoId !== 'string') return;
    if (this._historySet.has(videoId)) {
      const idx = this._history.indexOf(videoId);
      if (idx !== -1) this._history.splice(idx, 1);
      this._historySet.delete(videoId);
    }
    this._history.push(videoId);
    this._historySet.add(videoId);
    while (this._history.length > this.maxHistory) {
      const oldest = this._history.shift();
      this._historySet.delete(oldest);
    }
  }

  enqueue(itemOrItems) {
    const rawList = Array.isArray(itemOrItems)
      ? itemOrItems
      : [itemOrItems];
    const added = [];
    const evicted = [];

    for (const raw of rawList) {
      const track = normalizeTrack(raw, false);
      if (!track) continue;
      this._items.push(track);
      added.push(track);
    }

    if (this.maxSize > 0) {
      while (this._items.length > this.maxSize) {
        const removed = this._items.shift();
        evicted.push(removed);
        this.emit('evicted', cloneTrack(removed), {
          reason: 'maxSize',
          maxSize: this.maxSize,
        });
      }
    }

    const result = {
      added: added.map(cloneTrack),
      evicted: evicted.map(cloneTrack),
      size: this._items.length,
    };

    if (added.length > 0) {
      this.emit('enqueued', result.added, {
        evicted: result.evicted,
        size: result.size,
      });
    }

    return result;
  }

  enqueueNext(item) {
    const rawList = Array.isArray(item) ? item : [item];
    const added = [];
    const evicted = [];

    for (const raw of rawList) {
      const track = normalizeTrack(raw, false);
      if (track) added.push(track);
    }

    if (added.length === 0) {
      return { added: [], evicted: [], size: this._items.length };
    }

    for (let i = added.length - 1; i >= 0; i--) {
      this._items.unshift(added[i]);
    }

    if (this.maxSize > 0) {
      while (this._items.length > this.maxSize) {
        const removed = this._items.pop();
        evicted.push(removed);
        this.emit('evicted', cloneTrack(removed), {
          reason: 'maxSize',
          maxSize: this.maxSize,
        });
      }
    }

    const result = {
      added: added.map(cloneTrack),
      evicted: evicted.map(cloneTrack),
      size: this._items.length,
    };

    this.emit('enqueued', result.added, {
      evicted: result.evicted,
      size: result.size,
      priority: true,
    });

    return result;
  }

  remove(indexOrVideoId) {
    if (typeof indexOrVideoId === 'number') {
      if (
        !Number.isInteger(indexOrVideoId) ||
        indexOrVideoId < 0 ||
        indexOrVideoId >= this._items.length
      ) {
        return null;
      }
      const [removed] = this._items.splice(indexOrVideoId, 1);
      return cloneTrack(removed);
    }

    if (typeof indexOrVideoId === 'string') {
      const raw = indexOrVideoId.trim();
      if (!raw) return null;
      const vid = extractVideoId(raw);
      const idx = this._items.findIndex(
        t => (vid && t.videoId === vid) || t.url === raw
      );
      if (idx === -1) return null;
      const [removed] = this._items.splice(idx, 1);
      return cloneTrack(removed);
    }

    return null;
  }

  move(fromIdx, toIdx) {
    const len = this._items.length;
    if (
      !Number.isInteger(fromIdx) ||
      !Number.isInteger(toIdx) ||
      fromIdx < 0 ||
      fromIdx >= len ||
      toIdx < 0 ||
      toIdx >= len
    ) {
      return false;
    }
    if (fromIdx === toIdx) return true;
    const [item] = this._items.splice(fromIdx, 1);
    this._items.splice(toIdx, 0, item);
    return true;
  }

  shuffle() {
    for (let i = this._items.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = this._items[i];
      this._items[i] = this._items[j];
      this._items[j] = tmp;
    }
    return this.getItems();
  }

  clear(options = {}) {
    const count = this._items.length;
    this._items.length = 0;
    if (options && options.clearHistory === true) {
      this._history.length = 0;
      this._historySet.clear();
    }
    if (count > 0) {
      this.emit('cleared', count);
    }
    return count;
  }

  peek() {
    return this._items.length > 0
      ? cloneTrack(this._items[0])
      : null;
  }

  getItems() {
    return this._items.map(cloneTrack);
  }

  getHistory() {
    return this._history.slice();
  }

  getState() {
    return {
      size: this._items.length,
      maxSize: this.maxSize,
      unlimited: this.maxSize === 0,
      autoQueue: this.autoQueue,
      personalized: this.personalized,
      userId: this.userId,
      profileId: this.profileId,
      maxHistory: this.maxHistory,
      historySize: this._history.length,
      minDurationSec: this.minDurationSec,
      maxDurationSec: this.maxDurationSec,
      skipLive: this.skipLive,
      prefetchNext: this.prefetchNext,
      useRadioMix: this.useRadioMix,
      currentTrack: cloneTrack(this.currentTrack),
      lastSeedVideoId: this.lastSeedVideoId,
      nextTrack: this.peek(),
    };
  }

  snapshot() {
    return {
      version: 1,
      autoQueue: this.autoQueue,
      maxSize: this.maxSize,
      personalized: this.personalized,
      userId: this.userId,
      profileId: this.profileId,
      maxHistory: this.maxHistory,
      minDurationSec: this.minDurationSec,
      maxDurationSec: this.maxDurationSec,
      skipLive: this.skipLive,
      prefetchNext: this.prefetchNext,
      useRadioMix: this.useRadioMix,
      currentTrack: cloneTrack(this.currentTrack),
      lastSeedVideoId: this.lastSeedVideoId,
      items: this._items.map(cloneTrack),
      history: this._history.slice(),
    };
  }

  restore(snap) {
    if (!snap || typeof snap !== 'object' || Array.isArray(snap)) {
      throw new TypeError('Invalid queue snapshot');
    }
    if (snap.version !== undefined && snap.version !== 1) {
      throw new Error('Unsupported queue snapshot version');
    }
    if (snap.items !== undefined && !Array.isArray(snap.items)) {
      throw new TypeError('Snapshot items must be an array');
    }
    if (
      snap.history !== undefined &&
      !Array.isArray(snap.history)
    ) {
      throw new TypeError('Snapshot history must be an array');
    }

    const nextAutoQueue =
      snap.autoQueue !== undefined
        ? Boolean(snap.autoQueue)
        : this.autoQueue;
    const nextMaxSize =
      snap.maxSize !== undefined
        ? normalizeMaxSize(snap.maxSize)
        : this.maxSize;
    const nextUserId =
      snap.userId !== undefined
        ? normalizeOptionalId(snap.userId)
        : this.userId;
    const nextProfileId =
      snap.profileId !== undefined
        ? normalizeOptionalId(snap.profileId)
        : this.profileId;
    const nextPersonalized =
      snap.personalized !== undefined
        ? Boolean(snap.personalized)
        : this.personalized;
    const nextMaxHistory =
      snap.maxHistory !== undefined
        ? clampInt(
            snap.maxHistory,
            this.maxHistory,
            MIN_MAX_HISTORY,
            MAX_MAX_HISTORY
          )
        : this.maxHistory;
    const nextMinDur =
      snap.minDurationSec !== undefined
        ? normalizeDurationLimit(snap.minDurationSec)
        : this.minDurationSec;
    const nextMaxDur =
      snap.maxDurationSec !== undefined
        ? normalizeDurationLimit(snap.maxDurationSec)
        : this.maxDurationSec;
    const nextSkipLive =
      snap.skipLive !== undefined
        ? Boolean(snap.skipLive)
        : this.skipLive;
    const nextPrefetch =
      snap.prefetchNext !== undefined
        ? Boolean(snap.prefetchNext)
        : this.prefetchNext;
    const nextRadioMix =
      snap.useRadioMix !== undefined
        ? Boolean(snap.useRadioMix)
        : this.useRadioMix;

    let nextItems = [];
    if (Array.isArray(snap.items)) {
      for (const raw of snap.items) {
        const track = normalizeTrack(raw, false);
        if (track) nextItems.push(track);
      }
    }
    if (nextMaxSize > 0 && nextItems.length > nextMaxSize) {
      nextItems = nextItems.slice(nextItems.length - nextMaxSize);
    }

    const nextHistory = [];
    const nextHistorySet = new Set();
    if (Array.isArray(snap.history)) {
      for (const rawId of snap.history) {
        if (typeof rawId !== 'string') continue;
        const vid = extractVideoId(rawId.trim());
        if (!vid) continue;
        if (nextHistorySet.has(vid)) {
          const prevIdx = nextHistory.indexOf(vid);
          if (prevIdx !== -1) nextHistory.splice(prevIdx, 1);
          nextHistorySet.delete(vid);
        }
        nextHistory.push(vid);
        nextHistorySet.add(vid);
      }
      while (nextHistory.length > nextMaxHistory) {
        const old = nextHistory.shift();
        nextHistorySet.delete(old);
      }
    }

    const nextCurrent = snap.currentTrack
      ? normalizeTrack(snap.currentTrack, false)
      : null;
    const rawSeed =
      typeof snap.lastSeedVideoId === 'string'
        ? extractVideoId(snap.lastSeedVideoId.trim())
        : null;
    const nextSeed = rawSeed || nextCurrent?.videoId || null;

    this.autoQueue = nextAutoQueue;
    this.maxSize = nextMaxSize;
    this.userId = nextUserId;
    this.profileId = nextProfileId;
    this.personalized = nextPersonalized;
    this.maxHistory = nextMaxHistory;
    this.minDurationSec = nextMinDur;
    this.maxDurationSec = nextMaxDur;
    this.skipLive = nextSkipLive;
    this.prefetchNext = nextPrefetch;
    this.useRadioMix = nextRadioMix;
    this._items = nextItems;
    this._history = nextHistory;
    this._historySet = nextHistorySet;
    this.currentTrack = nextCurrent;
    this.lastSeedVideoId = nextSeed;

    this.emit('restored', this.getState());
    return this;
  }

  async refill(seedVideoId = null) {
    if (!this.autoQueue) return [];
    if (this.maxSize > 0 && this._items.length >= this.maxSize) {
      return [];
    }

    const lastHist =
      this._history.length > 0
        ? this._history[this._history.length - 1]
        : null;
    const rawSeed =
      seedVideoId ||
      this.currentTrack?.videoId ||
      this.lastSeedVideoId ||
      lastHist;
    if (!rawSeed) return [];

    const seedStr = String(rawSeed).trim();
    const seed = extractVideoId(seedStr) || seedStr;
    if (!seed) return [];

    if (
      this._refillPromise &&
      (!seedVideoId || this._refillSeed === seed)
    ) {
      return await this._refillPromise;
    }

    const remaining =
      this.maxSize > 0
        ? Math.max(0, this.maxSize - this._items.length)
        : 20;
    const limit = Math.min(50, Math.max(20, remaining * 2));

    const run = async () => {
      const res = await this._getRelated(seed, {
        limit,
        personalized: this.personalized,
        userId: this.userId,
        profileId: this.profileId,
        profileStore: this.profileStore,
        includeLive: !this.skipLive,
        useRadioMix: this.useRadioMix,
      });

      if (!this.autoQueue) return [];
      if (
        this.maxSize > 0 &&
        this._items.length >= this.maxSize
      ) {
        return [];
      }

      if (res?.seedVideoId) {
        this.lastSeedVideoId = res.seedVideoId;
      } else {
        const extractedSeed = extractVideoId(seed);
        if (extractedSeed) this.lastSeedVideoId = extractedSeed;
      }

      const queuedIds = new Set();
      for (const existing of this._items) {
        if (existing.videoId) queuedIds.add(existing.videoId);
      }
      if (this.currentTrack?.videoId) {
        queuedIds.add(this.currentTrack.videoId);
      }

      const rawCandidates = Array.isArray(res?.items)
        ? res.items
        : [];
      const filtered = [];
      const seenBatch = new Set();

      for (const candidate of rawCandidates) {
        const track = normalizeTrack(candidate, true);
        if (!track || !track.videoId) continue;
        if (seenBatch.has(track.videoId)) continue;
        if (queuedIds.has(track.videoId)) continue;
        if (this._historySet.has(track.videoId)) continue;
        if (this.skipLive && track.isLive) continue;
        if (track.durationSec > 0) {
          if (
            this.minDurationSec > 0 &&
            track.durationSec < this.minDurationSec
          ) {
            continue;
          }
          if (
            this.maxDurationSec > 0 &&
            track.durationSec > this.maxDurationSec
          ) {
            continue;
          }
        }
        seenBatch.add(track.videoId);
        filtered.push(track);
      }

      const cap =
        this.maxSize > 0
          ? Math.max(0, this.maxSize - this._items.length)
          : filtered.length;
      const toAdd = filtered.slice(0, cap);

      for (const track of toAdd) {
        this._items.push(track);
      }

      const addedCopies = toAdd.map(cloneTrack);
      if (addedCopies.length > 0) {
        this.emit('autoQueued', addedCopies, {
          seedVideoId: this.lastSeedVideoId || seed,
          personalized: Boolean(res?.personalized),
          profileId: res?.profileId || null,
        });
      }
      return addedCopies;
    };

    this._refillSeed = seed;
    const p = run().finally(() => {
      if (this._refillPromise === p) {
        this._refillPromise = null;
        this._refillSeed = null;
      }
    });
    this._refillPromise = p;
    return await p;
  }

  async next() {
    if (this._items.length === 0 && this.autoQueue) {
      await this.refill();
    }

    if (this._items.length === 0) {
      this.currentTrack = null;
      return null;
    }

    const item = this._items.shift();
    if (item.videoId) {
      this._recordHistory(item.videoId);
      this.lastSeedVideoId = item.videoId;
    }
    this.currentTrack = item;

    const itemCopy = cloneTrack(item);
    this.emit('next', itemCopy);

    if (
      this.autoQueue &&
      this._items.length === 0 &&
      (item.videoId || this.lastSeedVideoId)
    ) {
      this.refill(item.videoId || null).catch(() => {});
    }

    return itemCopy;
  }

  prefetchNextTrack(streamOpts = {}) {
    if (!this.prefetchNext) return false;
    const nextItem = this.peek();
    if (!nextItem) return false;
    const target = nextItem.videoId || nextItem.url;
    if (!target) return false;

    const base =
      streamOpts && typeof streamOpts === 'object'
        ? streamOpts
        : {};
    const opts = {
      ...base,
      profileId:
        base.profileId !== undefined
          ? base.profileId
          : this.profileId,
      userId:
        base.userId !== undefined ? base.userId : this.userId,
      profileStore:
        base.profileStore !== undefined
          ? base.profileStore
          : this.profileStore,
    };

    try {
      const p = this._resolveContext(target, opts);
      if (p && typeof p.catch === 'function') {
        p.catch(() => {});
      }
      return true;
    } catch (e) {
      return false;
    }
  }
}

const QUEUE_ACTIVITY_EVENTS = [
  'enqueued',
  'next',
  'autoQueued',
  'restored',
];

/**
 * Multi-session concurrent AudioQueue manager with lazy idle
 * reaping and zero leaked timers when empty or closed.
 */
class QueueManager extends EventEmitter {
  /**
   * @param {object} [options]
   * @param {number} [options.maxQueues=500]
   * @param {number} [options.idleTtlMs=1800000]
   * @param {number} [options.reapIntervalMs]
   * @param {object} [options.defaultQueueOptions]
   */
  constructor(options = {}) {
    super();
    const opts =
      options && typeof options === 'object' ? options : {};

    this.maxQueues = clampInt(
      opts.maxQueues,
      DEFAULT_MAX_QUEUES,
      1,
      100000
    );
    const rawTtl =
      opts.idleTtlMs !== undefined
        ? Number(opts.idleTtlMs)
        : DEFAULT_IDLE_TTL_MS;
    this.idleTtlMs =
      Number.isFinite(rawTtl) && rawTtl >= 0
        ? Math.floor(rawTtl)
        : DEFAULT_IDLE_TTL_MS;

    const rawInterval = Number(opts.reapIntervalMs);
    if (Number.isFinite(rawInterval) && rawInterval > 0) {
      this.reapIntervalMs = Math.max(10, Math.floor(rawInterval));
    } else if (this.idleTtlMs > 0) {
      this.reapIntervalMs = Math.min(
        60000,
        Math.max(20, Math.floor(this.idleTtlMs / 2))
      );
    } else {
      this.reapIntervalMs = 0;
    }

    this.defaultQueueOptions =
      opts.defaultQueueOptions &&
      typeof opts.defaultQueueOptions === 'object'
        ? { ...opts.defaultQueueOptions }
        : {};

    this._entries = new Map();
    this._reapTimer = null;
    this._closed = false;
  }

  get size() {
    return this._entries.size;
  }

  _normalizeSessionId(id) {
    if (typeof id !== 'string' || !id.trim()) {
      throw new TypeError('sessionId must be a non-empty string');
    }
    return id.trim();
  }

  _ensureReaper() {
    if (
      this._closed ||
      this._reapTimer ||
      this._entries.size === 0 ||
      this.idleTtlMs <= 0 ||
      this.reapIntervalMs <= 0
    ) {
      return;
    }
    this._reapTimer = setInterval(() => {
      this._reapIdle();
    }, this.reapIntervalMs);
    if (typeof this._reapTimer.unref === 'function') {
      this._reapTimer.unref();
    }
  }

  _stopReaper() {
    if (this._reapTimer) {
      clearInterval(this._reapTimer);
      this._reapTimer = null;
    }
  }

  _detachEntry(entry) {
    if (!entry || !entry.queue || !entry.touchHandler) return;
    for (const ev of QUEUE_ACTIVITY_EVENTS) {
      entry.queue.removeListener(ev, entry.touchHandler);
    }
    entry.touchHandler = null;
  }

  _reapIdle() {
    if (this.idleTtlMs <= 0 || this._entries.size === 0) {
      this._stopReaper();
      return 0;
    }
    const now = Date.now();
    let reaped = 0;
    for (const [id, entry] of this._entries.entries()) {
      if (now - entry.lastActiveAt >= this.idleTtlMs) {
        this._detachEntry(entry);
        this._entries.delete(id);
        reaped++;
        this.emit('reaped', id, entry.queue);
      }
    }
    if (this._entries.size === 0) {
      this._stopReaper();
    }
    return reaped;
  }

  create(id, opts = {}) {
    if (this._closed) {
      throw new Error('QueueManager is closed');
    }
    const sessionId = this._normalizeSessionId(id);
    if (this._entries.has(sessionId)) {
      const existing = this._entries.get(sessionId);
      if (
        this.idleTtlMs > 0 &&
        Date.now() - existing.lastActiveAt >= this.idleTtlMs
      ) {
        this._detachEntry(existing);
        this._entries.delete(sessionId);
        this.emit('reaped', sessionId, existing.queue);
      } else {
        throw new Error(`Queue already exists: ${sessionId}`);
      }
    }

    if (this._entries.size >= this.maxQueues) {
      this._reapIdle();
      if (this._entries.size >= this.maxQueues) {
        throw new Error('Maximum concurrent queues reached');
      }
    }

    const merged = {
      ...this.defaultQueueOptions,
      ...(opts && typeof opts === 'object' ? opts : {}),
    };
    const queue = new AudioQueue(merged);
    const now = Date.now();
    const entry = {
      id: sessionId,
      queue,
      createdAt: now,
      lastActiveAt: now,
      touchHandler: null,
    };
    entry.touchHandler = () => {
      entry.lastActiveAt = Date.now();
    };
    for (const ev of QUEUE_ACTIVITY_EVENTS) {
      queue.on(ev, entry.touchHandler);
    }

    this._entries.set(sessionId, entry);
    this._ensureReaper();
    return queue;
  }

  get(id) {
    if (typeof id !== 'string' || !id.trim()) return null;
    const sessionId = id.trim();
    const entry = this._entries.get(sessionId);
    if (!entry) return null;
    if (
      this.idleTtlMs > 0 &&
      Date.now() - entry.lastActiveAt >= this.idleTtlMs
    ) {
      this._detachEntry(entry);
      this._entries.delete(sessionId);
      if (this._entries.size === 0) this._stopReaper();
      this.emit('reaped', sessionId, entry.queue);
      return null;
    }
    entry.lastActiveAt = Date.now();
    return entry.queue;
  }

  getOrCreate(id, opts = {}) {
    const existing = this.get(id);
    if (existing) return existing;
    return this.create(id, opts);
  }

  has(id) {
    if (typeof id !== 'string' || !id.trim()) return false;
    const sessionId = id.trim();
    const entry = this._entries.get(sessionId);
    if (!entry) return false;
    if (
      this.idleTtlMs > 0 &&
      Date.now() - entry.lastActiveAt >= this.idleTtlMs
    ) {
      this._detachEntry(entry);
      this._entries.delete(sessionId);
      if (this._entries.size === 0) this._stopReaper();
      this.emit('reaped', sessionId, entry.queue);
      return false;
    }
    return true;
  }

  delete(id) {
    if (typeof id !== 'string' || !id.trim()) return false;
    const sessionId = id.trim();
    const entry = this._entries.get(sessionId);
    if (!entry) return false;
    this._detachEntry(entry);
    this._entries.delete(sessionId);
    if (this._entries.size === 0) {
      this._stopReaper();
    }
    this.emit('deleted', sessionId);
    return true;
  }

  list() {
    if (this.idleTtlMs > 0) this._reapIdle();
    const out = [];
    for (const [id, entry] of this._entries.entries()) {
      out.push({
        id,
        size: entry.queue.size,
        maxSize: entry.queue.maxSize,
        autoQueue: entry.queue.autoQueue,
        personalized: entry.queue.personalized,
        userId: entry.queue.userId,
        profileId: entry.queue.profileId,
        currentTrack: cloneTrack(entry.queue.currentTrack),
        createdAt: entry.createdAt,
        lastActiveAt: entry.lastActiveAt,
      });
    }
    return out;
  }

  clear() {
    for (const entry of this._entries.values()) {
      this._detachEntry(entry);
    }
    this._entries.clear();
    this._stopReaper();
  }

  close() {
    this._closed = true;
    this.clear();
  }
}

function createAudioQueue(options = {}) {
  return new AudioQueue(options);
}

function createQueueManager(options = {}) {
  return new QueueManager(options);
}

module.exports = {
  AudioQueue,
  QueueManager,
  createAudioQueue,
  createQueueManager,
};
