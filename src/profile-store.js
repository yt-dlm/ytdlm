'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const {
  fetchValidated,
  readResponseJson,
  isAllowedYouTubeApiUrl,
} = require('./http-safe');

const MAX_API_BYTES = 10 * 1024 * 1024;
const ID_RE = /^[a-zA-Z0-9._:@-]{1,128}$/;
const RESERVED_IDS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);
const FORBIDDEN_MAP_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const SCRYPT_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1 });
const KEY_LEN = 32;
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const AAD_PREFIX = 'ytdlm:v1:';
const REFRESH_BUFFER_MS = 60000;

const OAUTH_DEVICE_URL =
  'https://www.youtube.com/o/oauth2/device/code';
const OAUTH_TOKEN_URL =
  'https://www.youtube.com/o/oauth2/token';
const OAUTH_REVOKE_URL =
  'https://oauth2.googleapis.com/revoke';
const DEFAULT_VERIFY_URL = 'https://www.google.com/device';
const ACTIVATE_URL = 'https://www.youtube.com/activate';
const DEVICE_GRANT_TYPE =
  'http://oauth.net/grant_type/device/1.0';

const TV_CLIENT_ID =
  process.env.YTDLM_OAUTH_CLIENT_ID ||
  [
    '861556708454-d6dlm3lh05idd8npek18',
    'k6be8ba3oc68.apps.googleusercontent.com',
  ].join('');

const TV_CLIENT_SECRET =
  process.env.YTDLM_OAUTH_CLIENT_SECRET ||
  'SboVhoG9s0rNafixCSGGKXAT';

const TV_OAUTH = Object.freeze({
  clientId: TV_CLIENT_ID,
  clientSecret: TV_CLIENT_SECRET,
  scope: [
    'http://gdata.youtube.com',
    'https://www.googleapis.com/auth/youtube-paid-content',
  ].join(' '),
});

const PROFILE_ERROR_CODES = Object.freeze({
  PROFILE_NOT_FOUND: 'PROFILE_NOT_FOUND',
  PROFILE_ALREADY_EXISTS: 'PROFILE_ALREADY_EXISTS',
  PROFILE_LIMIT_LOCKED: 'PROFILE_LIMIT_LOCKED',
  USER_MAPPING_LOCKED: 'USER_MAPPING_LOCKED',
  FORBIDDEN_PROFILE_ACCESS: 'FORBIDDEN_PROFILE_ACCESS',
  INVALID_PROFILE_ID: 'INVALID_PROFILE_ID',
  INVALID_USER_ID: 'INVALID_USER_ID',
  DECRYPTION_FAILED: 'DECRYPTION_FAILED',
  PROFILE_TOKEN_REVOKED: 'PROFILE_TOKEN_REVOKED',
  INVALID_MASTER_KEY: 'INVALID_MASTER_KEY',
  AUTH_POLL_TIMEOUT: 'AUTH_POLL_TIMEOUT',
});

const PROFILE_FALLBACK_CODES = new Set([
  PROFILE_ERROR_CODES.PROFILE_NOT_FOUND,
  PROFILE_ERROR_CODES.PROFILE_TOKEN_REVOKED,
  PROFILE_ERROR_CODES.DECRYPTION_FAILED,
  PROFILE_ERROR_CODES.INVALID_PROFILE_ID,
]);

const REQUIRED_ADAPTER_METHODS = [
  'getMeta',
  'setMeta',
  'getProfileRow',
  'listProfileRows',
  'insertProfileRow',
  'updateProfileTokens',
  'deleteProfileRow',
  'getUserMapping',
  'listUserMappings',
  'upsertUserMapping',
  'deleteUserMapping',
  'deleteMappingsByProfile',
  'countUserMappingsByProfile',
  'countOwnedProfiles',
  'transaction',
  'close',
];

class ProfileStoreError extends Error {
  constructor(code, message, details = null) {
    super(message || code);
    this.name = 'ProfileStoreError';
    this.code = code;
    if (details !== null && details !== undefined) {
      this.details = details;
    }
  }
}

let cachedDatabaseSync = null;

function loadDatabaseSync() {
  if (cachedDatabaseSync !== null) {
    return cachedDatabaseSync || null;
  }
  try {
    const mod = require('node:sqlite');
    cachedDatabaseSync =
      mod && typeof mod.DatabaseSync === 'function'
        ? mod.DatabaseSync
        : false;
  } catch (e) {
    cachedDatabaseSync = false;
  }
  return cachedDatabaseSync || null;
}

function isSqliteAvailable() {
  return loadDatabaseSync() !== null;
}

function getDefaultConfigDir() {
  return (
    process.env.YTDLM_CONFIG_DIR ||
    path.join(os.homedir(), '.ytdlm')
  );
}

function chmodQuiet(filePath, mode) {
  try {
    fs.chmodSync(filePath, mode);
  } catch (e) {
    // Windows and some filesystems ignore POSIX mode bits
  }
}

function writeFileAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), {
    recursive: true,
    mode: 0o700,
  });
  const rand = crypto.randomBytes(6).toString('hex');
  const tmp = `${filePath}.${process.pid}.${rand}.tmp`;
  try {
    fs.writeFileSync(tmp, content, {
      encoding: 'utf8',
      mode: 0o600,
    });
    chmodQuiet(tmp, 0o600);
    fs.renameSync(tmp, filePath);
    chmodQuiet(filePath, 0o600);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch (e) {
      // Best-effort cleanup of temp file
    }
    throw err;
  }
}

function hasOwn(obj, key) {
  return (
    obj !== null &&
    obj !== undefined &&
    Object.prototype.hasOwnProperty.call(obj, key)
  );
}

function toNullMap(obj) {
  const out = Object.create(null);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return out;
  }
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_MAP_KEYS.has(key)) continue;
    out[key] = obj[key];
  }
  return out;
}

function normalizeStoreState(parsed) {
  return {
    version: 1,
    meta: toNullMap(parsed && parsed.meta),
    profiles: toNullMap(parsed && parsed.profiles),
    user_mappings: toNullMap(parsed && parsed.user_mappings),
  };
}

function validateSafeId(val, errorCode, kind) {
  if (typeof val !== 'string' || !ID_RE.test(val)) {
    throw new ProfileStoreError(
      errorCode,
      `Invalid ${kind} format`
    );
  }
  if (val === '.' || val === '..' || val.includes('..')) {
    throw new ProfileStoreError(
      errorCode,
      `Invalid ${kind} sequence`
    );
  }
  if (RESERVED_IDS.has(val)) {
    throw new ProfileStoreError(
      errorCode,
      `Reserved ${kind} value`
    );
  }
  return val;
}

function validateProfileId(id) {
  return validateSafeId(
    id,
    PROFILE_ERROR_CODES.INVALID_PROFILE_ID,
    'profileId'
  );
}

function validateUserId(id) {
  return validateSafeId(
    id,
    PROFILE_ERROR_CODES.INVALID_USER_ID,
    'userId'
  );
}

function validateMasterKey(key) {
  if (
    typeof key !== 'string' ||
    key.length < 8 ||
    key.trim().length === 0
  ) {
    throw new ProfileStoreError(
      PROFILE_ERROR_CODES.INVALID_MASTER_KEY,
      'Master key must be a string >= 8 chars'
    );
  }
  return key;
}

function deriveKey(masterKey, saltBuf) {
  return crypto.scryptSync(
    masterKey,
    saltBuf,
    KEY_LEN,
    SCRYPT_PARAMS
  );
}

function generateProfileId() {
  return `prof_${crypto.randomBytes(6).toString('hex')}`;
}

function normalizeLabel(label, fallbackId) {
  if (typeof label !== 'string') return fallbackId;
  const trimmed = label.trim().slice(0, 200);
  return trimmed.length > 0 ? trimmed : fallbackId;
}

function loadOrCreateLocalKey(keyPath) {
  fs.mkdirSync(path.dirname(keyPath), {
    recursive: true,
    mode: 0o700,
  });
  if (fs.existsSync(keyPath)) {
    const existing = fs.readFileSync(keyPath, 'utf8').trim();
    chmodQuiet(keyPath, 0o600);
    return validateMasterKey(existing);
  }
  const generated = crypto.randomBytes(KEY_LEN).toString('hex');
  try {
    fs.writeFileSync(keyPath, `${generated}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    chmodQuiet(keyPath, 0o600);
    return generated;
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      const existing = fs.readFileSync(keyPath, 'utf8').trim();
      return validateMasterKey(existing);
    }
    throw err;
  }
}

function encryptWithKey(keyBuf, plaintextJson, profileId) {
  validateProfileId(profileId);
  const raw =
    typeof plaintextJson === 'string'
      ? plaintextJson
      : JSON.stringify(plaintextJson);
  const iv = crypto.randomBytes(IV_LEN);
  const aad = Buffer.from(AAD_PREFIX + profileId, 'utf8');
  const cipher = crypto.createCipheriv(
    'aes-256-gcm',
    keyBuf,
    iv,
    { authTagLength: TAG_LEN }
  );
  cipher.setAAD(aad);
  const ct = Buffer.concat([
    cipher.update(raw, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64'),
  };
}

function decryptWithKey(keyBuf, encObj, profileId) {
  validateProfileId(profileId);
  let parsed = encObj;
  if (typeof encObj === 'string') {
    try {
      parsed = JSON.parse(encObj);
    } catch (e) {
      throw new ProfileStoreError(
        PROFILE_ERROR_CODES.DECRYPTION_FAILED,
        'Malformed encrypted payload'
      );
    }
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.v !== 1 ||
    typeof parsed.iv !== 'string' ||
    typeof parsed.tag !== 'string' ||
    typeof parsed.ct !== 'string'
  ) {
    throw new ProfileStoreError(
      PROFILE_ERROR_CODES.DECRYPTION_FAILED,
      'Invalid encrypted envelope'
    );
  }
  const iv = Buffer.from(parsed.iv, 'base64');
  const tag = Buffer.from(parsed.tag, 'base64');
  const ct = Buffer.from(parsed.ct, 'base64');
  if (iv.length !== IV_LEN || tag.length !== TAG_LEN) {
    throw new ProfileStoreError(
      PROFILE_ERROR_CODES.DECRYPTION_FAILED,
      'Invalid AES-GCM nonce or tag length'
    );
  }
  try {
    const aad = Buffer.from(AAD_PREFIX + profileId, 'utf8');
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      keyBuf,
      iv,
      { authTagLength: TAG_LEN }
    );
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([
      decipher.update(ct),
      decipher.final(),
    ]);
    return plain.toString('utf8');
  } catch (e) {
    throw new ProfileStoreError(
      PROFILE_ERROR_CODES.DECRYPTION_FAILED,
      'Profile secret decryption failed'
    );
  }
}

function formatProfileMeta(row, mappedUsersCount) {
  if (!row) return null;
  return {
    id: row.id,
    label: row.label,
    ownerUserId: row.owner_user_id ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    expiresAt:
      row.expires_at != null ? Number(row.expires_at) : null,
    status: row.status || 'active',
    mappedUsersCount: Number(mappedUsersCount) || 0,
  };
}

function isRevocationResponse(status, data) {
  if (status !== 400 && status !== 401) return false;
  const errCode = String(data?.error || '').toLowerCase();
  const desc = String(
    data?.error_description || ''
  ).toLowerCase();
  if (errCode === 'invalid_grant') return true;
  if (errCode === 'unauthorized_client') return true;
  if (desc.includes('expired or revoked')) return true;
  if (desc.includes('revoked')) return true;
  return false;
}

function sleepMs(ms, signal) {
  return new Promise(resolve => {
    if (signal && signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function isUniqueConstraintError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return (
    msg.includes('unique constraint') ||
    msg.includes('primary key') ||
    err?.errcode === 1555 ||
    err?.errcode === 2067
  );
}

// SQLite storage backend using built-in node:sqlite
class SqliteAdapter {
  constructor(dbPath) {
    const DbSync = loadDatabaseSync();
    if (!DbSync) {
      throw new Error('node:sqlite DatabaseSync unavailable');
    }
    this.isSync = true;
    this.dbPath = dbPath;
    this._inTx = false;
    this._txChain = Promise.resolve();
    this._closed = false;

    const isMem = dbPath === ':memory:';
    if (!isMem) {
      fs.mkdirSync(path.dirname(dbPath), {
        recursive: true,
        mode: 0o700,
      });
    }
    this._db = new DbSync(dbPath);
    if (!isMem) {
      chmodQuiet(dbPath, 0o600);
    }
    this._initSchema();
    if (!isMem) {
      chmodQuiet(dbPath, 0o600);
      chmodQuiet(`${dbPath}-wal`, 0o600);
      chmodQuiet(`${dbPath}-shm`, 0o600);
    }
  }

  _assertOpen() {
    if (this._closed || !this._db) {
      throw new Error('SqliteAdapter is closed');
    }
  }

  _initSchema() {
    this._db.exec('PRAGMA foreign_keys = ON;');
    this._db.exec('PRAGMA journal_mode = WAL;');
    this._db.exec('PRAGMA busy_timeout = 5000;');

    const sqlMeta = [
      'CREATE TABLE IF NOT EXISTS meta (',
      'k TEXT PRIMARY KEY,',
      'v TEXT NOT NULL',
      ');',
    ].join(' ');
    this._db.exec(sqlMeta);

    const sqlProfiles = [
      'CREATE TABLE IF NOT EXISTS profiles (',
      'id TEXT PRIMARY KEY,',
      'label TEXT NOT NULL,',
      'owner_user_id TEXT,',
      'enc_tokens TEXT NOT NULL,',
      'created_at INTEGER NOT NULL,',
      'updated_at INTEGER NOT NULL,',
      'expires_at INTEGER,',
      "status TEXT NOT NULL DEFAULT 'active'",
      ');',
    ].join(' ');
    this._db.exec(sqlProfiles);

    const sqlMappings = [
      'CREATE TABLE IF NOT EXISTS user_mappings (',
      'user_id TEXT PRIMARY KEY,',
      'profile_id TEXT NOT NULL,',
      'locked INTEGER NOT NULL DEFAULT 0,',
      'updated_at INTEGER NOT NULL,',
      'FOREIGN KEY(profile_id)',
      'REFERENCES profiles(id) ON DELETE CASCADE',
      ');',
    ].join(' ');
    this._db.exec(sqlMappings);

    const idxOwner = [
      'CREATE INDEX IF NOT EXISTS idx_profiles_owner',
      'ON profiles(owner_user_id);',
    ].join(' ');
    this._db.exec(idxOwner);

    const idxProfile = [
      'CREATE INDEX IF NOT EXISTS idx_mappings_profile',
      'ON user_mappings(profile_id);',
    ].join(' ');
    this._db.exec(idxProfile);
  }

  getMeta(k) {
    this._assertOpen();
    const row = this._db
      .prepare('SELECT v FROM meta WHERE k = ?')
      .get(k);
    return row ? row.v : null;
  }

  setMeta(k, v) {
    this._assertOpen();
    const sql = [
      'INSERT INTO meta (k, v) VALUES (?, ?)',
      'ON CONFLICT(k) DO UPDATE SET v = excluded.v',
    ].join(' ');
    this._db.prepare(sql).run(k, String(v));
  }

  getProfileRow(id) {
    this._assertOpen();
    const row = this._db
      .prepare('SELECT * FROM profiles WHERE id = ?')
      .get(id);
    return row ? { ...row } : null;
  }

  listProfileRows() {
    this._assertOpen();
    const rows = this._db
      .prepare('SELECT * FROM profiles ORDER BY created_at ASC')
      .all();
    return rows.map(r => ({ ...r }));
  }

  insertProfileRow(row) {
    this._assertOpen();
    const sql = [
      'INSERT INTO profiles (',
      'id, label, owner_user_id, enc_tokens,',
      'created_at, updated_at, expires_at, status',
      ') VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ].join(' ');
    try {
      this._db
        .prepare(sql)
        .run(
          row.id,
          row.label,
          row.owner_user_id ?? null,
          row.enc_tokens,
          row.created_at,
          row.updated_at,
          row.expires_at ?? null,
          row.status || 'active'
        );
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ProfileStoreError(
          PROFILE_ERROR_CODES.PROFILE_ALREADY_EXISTS,
          'Profile already exists'
        );
      }
      throw err;
    }
  }

  updateProfileTokens(id, enc, expiresAt, status, updatedAt) {
    this._assertOpen();
    if (enc !== null && enc !== undefined) {
      const sql = [
        'UPDATE profiles SET enc_tokens = ?,',
        'expires_at = ?, status = ?, updated_at = ?',
        'WHERE id = ?',
      ].join(' ');
      this._db
        .prepare(sql)
        .run(enc, expiresAt ?? null, status, updatedAt, id);
      return;
    }
    const sql = [
      'UPDATE profiles SET',
      'expires_at = ?, status = ?, updated_at = ?',
      'WHERE id = ?',
    ].join(' ');
    this._db
      .prepare(sql)
      .run(expiresAt ?? null, status, updatedAt, id);
  }

  deleteProfileRow(id) {
    this._assertOpen();
    const res = this._db
      .prepare('DELETE FROM profiles WHERE id = ?')
      .run(id);
    return Number(res?.changes || 0) > 0;
  }

  getUserMapping(userId) {
    this._assertOpen();
    const row = this._db
      .prepare('SELECT * FROM user_mappings WHERE user_id = ?')
      .get(userId);
    return row ? { ...row } : null;
  }

  listUserMappings() {
    this._assertOpen();
    const sql = [
      'SELECT * FROM user_mappings',
      'ORDER BY updated_at ASC',
    ].join(' ');
    const rows = this._db.prepare(sql).all();
    return rows.map(r => ({ ...r }));
  }

  upsertUserMapping(row) {
    this._assertOpen();
    const sql = [
      'INSERT INTO user_mappings (',
      'user_id, profile_id, locked, updated_at',
      ') VALUES (?, ?, ?, ?)',
      'ON CONFLICT(user_id) DO UPDATE SET',
      'profile_id = excluded.profile_id,',
      'locked = excluded.locked,',
      'updated_at = excluded.updated_at',
    ].join(' ');
    this._db
      .prepare(sql)
      .run(
        row.user_id,
        row.profile_id,
        row.locked ? 1 : 0,
        row.updated_at
      );
  }

  deleteUserMapping(userId) {
    this._assertOpen();
    const res = this._db
      .prepare('DELETE FROM user_mappings WHERE user_id = ?')
      .run(userId);
    return Number(res?.changes || 0) > 0;
  }

  deleteMappingsByProfile(profileId) {
    this._assertOpen();
    const selectSql = [
      'SELECT user_id FROM user_mappings',
      'WHERE profile_id = ?',
    ].join(' ');
    const rows = this._db.prepare(selectSql).all(profileId);
    const delSql = [
      'DELETE FROM user_mappings',
      'WHERE profile_id = ?',
    ].join(' ');
    this._db.prepare(delSql).run(profileId);
    return rows.map(r => r.user_id);
  }

  countUserMappingsByProfile(profileId) {
    this._assertOpen();
    const sql = [
      'SELECT COUNT(*) AS cnt FROM user_mappings',
      'WHERE profile_id = ?',
    ].join(' ');
    const row = this._db.prepare(sql).get(profileId);
    return Number(row?.cnt || 0);
  }

  countOwnedProfiles(userId) {
    this._assertOpen();
    const sql = [
      'SELECT COUNT(*) AS cnt FROM profiles',
      'WHERE owner_user_id = ?',
    ].join(' ');
    const row = this._db.prepare(sql).get(userId);
    return Number(row?.cnt || 0);
  }

  async transaction(fn) {
    const prev = this._txChain;
    let release;
    this._txChain = new Promise(resolve => {
      release = resolve;
    });
    await prev;
    let begun = false;
    try {
      this._assertOpen();
      this._inTx = true;
      this._db.exec('BEGIN IMMEDIATE');
      begun = true;
      const result = await fn();
      this._db.exec('COMMIT');
      begun = false;
      return result;
    } catch (err) {
      if (begun && this._db) {
        try {
          this._db.exec('ROLLBACK');
        } catch (e) {
          // Ignore secondary rollback error
        }
      }
      throw err;
    } finally {
      this._inTx = false;
      release();
    }
  }

  close() {
    if (this._db) {
      try {
        this._db.close();
      } finally {
        this._db = null;
        this._closed = true;
      }
    } else {
      this._closed = true;
    }
  }
}

// Pure-JS JSON file adapter with atomic 0600 writes
class EncryptedFileAdapter {
  constructor(filePath) {
    this.isSync = true;
    this.dbPath = filePath;
    this._filePath = filePath;
    this._inTx = false;
    this._txChain = Promise.resolve();
    this._closed = false;
    this._state = this._loadState();
  }

  _assertOpen() {
    if (this._closed) {
      throw new Error('EncryptedFileAdapter is closed');
    }
  }

  _loadState() {
    const empty = normalizeStoreState(null);
    if (!fs.existsSync(this._filePath)) {
      return empty;
    }
    const raw = fs.readFileSync(this._filePath, 'utf8');
    if (!raw.trim()) return empty;
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      throw new Error('Corrupt profile store file');
    }
    return normalizeStoreState(parsed);
  }

  _persistIfNeeded() {
    if (this._inTx) return;
    this._persistNow();
  }

  _persistNow() {
    const payload = JSON.stringify(this._state, null, 2);
    writeFileAtomic(this._filePath, payload);
  }

  getMeta(k) {
    this._assertOpen();
    return hasOwn(this._state.meta, k)
      ? this._state.meta[k]
      : null;
  }

  setMeta(k, v) {
    this._assertOpen();
    if (FORBIDDEN_MAP_KEYS.has(k)) {
      throw new Error('Reserved metadata key');
    }
    this._state.meta[k] = String(v);
    this._persistIfNeeded();
  }

  getProfileRow(id) {
    this._assertOpen();
    if (!hasOwn(this._state.profiles, id)) return null;
    const row = this._state.profiles[id];
    return row ? { ...row } : null;
  }

  listProfileRows() {
    this._assertOpen();
    return Object.values(this._state.profiles)
      .sort((a, b) => Number(a.created_at) - Number(b.created_at))
      .map(r => ({ ...r }));
  }

  insertProfileRow(row) {
    this._assertOpen();
    if (FORBIDDEN_MAP_KEYS.has(row.id)) {
      throw new ProfileStoreError(
        PROFILE_ERROR_CODES.INVALID_PROFILE_ID,
        'Reserved profileId value'
      );
    }
    if (hasOwn(this._state.profiles, row.id)) {
      throw new ProfileStoreError(
        PROFILE_ERROR_CODES.PROFILE_ALREADY_EXISTS,
        'Profile already exists'
      );
    }
    this._state.profiles[row.id] = {
      id: row.id,
      label: row.label,
      owner_user_id: row.owner_user_id ?? null,
      enc_tokens: row.enc_tokens,
      created_at: row.created_at,
      updated_at: row.updated_at,
      expires_at: row.expires_at ?? null,
      status: row.status || 'active',
    };
    this._persistIfNeeded();
  }

  updateProfileTokens(id, enc, expiresAt, status, updatedAt) {
    this._assertOpen();
    if (!hasOwn(this._state.profiles, id)) return;
    const row = this._state.profiles[id];
    if (!row) return;
    if (enc !== null && enc !== undefined) {
      row.enc_tokens = enc;
    }
    row.expires_at = expiresAt ?? null;
    row.status = status;
    row.updated_at = updatedAt;
    this._persistIfNeeded();
  }

  deleteProfileRow(id) {
    this._assertOpen();
    if (!hasOwn(this._state.profiles, id)) return false;
    delete this._state.profiles[id];
    for (const [uid, m] of Object.entries(
      this._state.user_mappings
    )) {
      if (m.profile_id === id) {
        delete this._state.user_mappings[uid];
      }
    }
    this._persistIfNeeded();
    return true;
  }

  getUserMapping(userId) {
    this._assertOpen();
    if (!hasOwn(this._state.user_mappings, userId)) {
      return null;
    }
    const row = this._state.user_mappings[userId];
    return row ? { ...row } : null;
  }

  listUserMappings() {
    this._assertOpen();
    return Object.values(this._state.user_mappings)
      .sort((a, b) => Number(a.updated_at) - Number(b.updated_at))
      .map(r => ({ ...r }));
  }

  upsertUserMapping(row) {
    this._assertOpen();
    if (FORBIDDEN_MAP_KEYS.has(row.user_id)) {
      throw new ProfileStoreError(
        PROFILE_ERROR_CODES.INVALID_USER_ID,
        'Reserved userId value'
      );
    }
    if (!hasOwn(this._state.profiles, row.profile_id)) {
      throw new ProfileStoreError(
        PROFILE_ERROR_CODES.PROFILE_NOT_FOUND,
        'Target profile does not exist'
      );
    }
    this._state.user_mappings[row.user_id] = {
      user_id: row.user_id,
      profile_id: row.profile_id,
      locked: row.locked ? 1 : 0,
      updated_at: row.updated_at,
    };
    this._persistIfNeeded();
  }

  deleteUserMapping(userId) {
    this._assertOpen();
    if (!hasOwn(this._state.user_mappings, userId)) {
      return false;
    }
    delete this._state.user_mappings[userId];
    this._persistIfNeeded();
    return true;
  }

  deleteMappingsByProfile(profileId) {
    this._assertOpen();
    const removed = [];
    for (const [uid, m] of Object.entries(
      this._state.user_mappings
    )) {
      if (m.profile_id === profileId) {
        removed.push(uid);
        delete this._state.user_mappings[uid];
      }
    }
    if (removed.length > 0) {
      this._persistIfNeeded();
    }
    return removed;
  }

  countUserMappingsByProfile(profileId) {
    this._assertOpen();
    let count = 0;
    for (const m of Object.values(this._state.user_mappings)) {
      if (m.profile_id === profileId) count++;
    }
    return count;
  }

  countOwnedProfiles(userId) {
    this._assertOpen();
    let count = 0;
    for (const p of Object.values(this._state.profiles)) {
      if (p.owner_user_id === userId) count++;
    }
    return count;
  }

  async transaction(fn) {
    const prev = this._txChain;
    let release;
    this._txChain = new Promise(resolve => {
      release = resolve;
    });
    await prev;
    let begun = false;
    let snapshot = null;
    try {
      this._assertOpen();
      snapshot = normalizeStoreState(
        JSON.parse(JSON.stringify(this._state))
      );
      this._inTx = true;
      begun = true;
      const result = await fn();
      this._persistNow();
      begun = false;
      return result;
    } catch (err) {
      if (begun) {
        this._state = snapshot;
      }
      throw err;
    } finally {
      this._inTx = false;
      release();
    }
  }

  close() {
    this._closed = true;
  }
}

function validateCustomAdapter(adapter) {
  for (const name of REQUIRED_ADAPTER_METHODS) {
    if (typeof adapter[name] !== 'function') {
      throw new Error(`Custom adapter missing ${name}()`);
    }
  }
}

class ProfileStore {
  constructor(options = {}) {
    const opts = options || {};
    this._configDir = opts.configDir || getDefaultConfigDir();
    this._keyPath =
      opts.keyPath || path.join(this._configDir, '.master.key');
    this._initialSingleProfile =
      typeof opts.singleProfilePerUser === 'boolean'
        ? opts.singleProfilePerUser
        : undefined;
    this._refreshInFlight = new Map();
    this._keyLock = Promise.resolve();
    this._encKey = null;
    this._saltHex = null;
    this._readyPromise = null;
    this._closed = false;

    const hasExplicitKey =
      opts.masterKey !== undefined && opts.masterKey !== null;
    const envKey = process.env.YTDLM_MASTER_KEY;
    const hasEnvKey =
      typeof envKey === 'string' && envKey.length > 0;

    if (hasExplicitKey) {
      this._rawMasterKey = validateMasterKey(opts.masterKey);
      this._usesKeyFile = false;
    } else if (hasEnvKey) {
      this._rawMasterKey = validateMasterKey(envKey);
      this._usesKeyFile = false;
    } else {
      this._rawMasterKey = loadOrCreateLocalKey(this._keyPath);
      this._usesKeyFile = true;
    }

    if (opts.adapter) {
      validateCustomAdapter(opts.adapter);
      this._adapter = opts.adapter;
      this.backend = 'custom';
      this.dbPath = opts.dbPath || null;
    } else {
      const requested = opts.backend || 'auto';
      const useSqlite =
        requested === 'sqlite' ||
        (requested === 'auto' && isSqliteAvailable());
      if (useSqlite) {
        const dbPath =
          opts.dbPath ||
          path.join(this._configDir, 'profiles.sqlite');
        this._adapter = new SqliteAdapter(dbPath);
        this.backend = 'sqlite';
        this.dbPath = dbPath;
      } else {
        const dbPath =
          opts.dbPath ||
          path.join(this._configDir, 'profiles.enc.json');
        this._adapter = new EncryptedFileAdapter(dbPath);
        this.backend = 'file';
        this.dbPath = dbPath;
      }
    }
  }

  _assertOpen() {
    if (this._closed) {
      throw new Error('ProfileStore is closed');
    }
  }

  async _withKeyLock(fn) {
    const prev = this._keyLock;
    let release;
    this._keyLock = new Promise(resolve => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  _ensureReadySync() {
    this._assertOpen();
    if (this._encKey) return;
    if (!this._adapter.isSync) {
      throw new Error('Async adapter requires await init first');
    }
    let saltHex = this._adapter.getMeta('kdf_salt');
    if (!saltHex) {
      saltHex = crypto.randomBytes(SALT_LEN).toString('hex');
      this._adapter.setMeta('kdf_salt', saltHex);
    }
    const saltBuf = Buffer.from(saltHex, 'hex');
    if (saltBuf.length !== SALT_LEN) {
      throw new ProfileStoreError(
        PROFILE_ERROR_CODES.DECRYPTION_FAILED,
        'Invalid KDF salt metadata'
      );
    }
    this._saltHex = saltHex;
    this._encKey = deriveKey(this._rawMasterKey, saltBuf);
    if (typeof this._initialSingleProfile === 'boolean') {
      this._adapter.setMeta(
        'single_profile_per_user',
        this._initialSingleProfile ? '1' : '0'
      );
    }
  }

  async _ensureReady() {
    this._assertOpen();
    if (this._encKey) return;
    if (this._adapter.isSync) {
      this._ensureReadySync();
      return;
    }
    if (!this._readyPromise) {
      this._readyPromise = this._initAsync().catch(err => {
        this._readyPromise = null;
        throw err;
      });
    }
    await this._readyPromise;
  }

  async _initAsync() {
    if (typeof this._adapter.init === 'function') {
      await this._adapter.init();
    }
    let saltHex = await this._adapter.getMeta('kdf_salt');
    if (!saltHex) {
      saltHex = crypto.randomBytes(SALT_LEN).toString('hex');
      await this._adapter.setMeta('kdf_salt', saltHex);
    }
    const saltBuf = Buffer.from(saltHex, 'hex');
    if (saltBuf.length !== SALT_LEN) {
      throw new ProfileStoreError(
        PROFILE_ERROR_CODES.DECRYPTION_FAILED,
        'Invalid KDF salt metadata'
      );
    }
    this._saltHex = saltHex;
    this._encKey = deriveKey(this._rawMasterKey, saltBuf);
    if (typeof this._initialSingleProfile === 'boolean') {
      await this._adapter.setMeta(
        'single_profile_per_user',
        this._initialSingleProfile ? '1' : '0'
      );
    }
  }

  encryptSecret(plaintextJson, profileId) {
    this._ensureReadySync();
    return encryptWithKey(this._encKey, plaintextJson, profileId);
  }

  decryptSecret(encObj, profileId) {
    this._ensureReadySync();
    return decryptWithKey(this._encKey, encObj, profileId);
  }

  _encryptTokens(tokenObj, profileId) {
    const enc = encryptWithKey(
      this._encKey,
      JSON.stringify(tokenObj),
      profileId
    );
    return JSON.stringify(enc);
  }

  _decryptTokens(encStr, profileId) {
    const json = decryptWithKey(this._encKey, encStr, profileId);
    try {
      const obj = JSON.parse(json);
      if (!obj || typeof obj !== 'object') {
        throw new Error('Bad token object');
      }
      return obj;
    } catch (e) {
      throw new ProfileStoreError(
        PROFILE_ERROR_CODES.DECRYPTION_FAILED,
        'Decrypted token payload is corrupt'
      );
    }
  }

  async rotateMasterKey(newMasterKey) {
    await this._ensureReady();
    validateMasterKey(newMasterKey);

    const nextSalt = crypto.randomBytes(SALT_LEN);
    const nextSaltHex = nextSalt.toString('hex');
    const nextKey = deriveKey(newMasterKey, nextSalt);

    return await this._withKeyLock(async () => {
      let keyTmp = null;
      let rotatedCount = 0;
      try {
        this._assertOpen();
        if (this._usesKeyFile) {
          fs.mkdirSync(path.dirname(this._keyPath), {
            recursive: true,
            mode: 0o700,
          });
          const rand = crypto.randomBytes(6).toString('hex');
          keyTmp = `${this._keyPath}.${process.pid}.${rand}.tmp`;
          fs.writeFileSync(keyTmp, `${newMasterKey}\n`, {
            encoding: 'utf8',
            mode: 0o600,
          });
          chmodQuiet(keyTmp, 0o600);
        }

        rotatedCount = await this._adapter.transaction(
          async () => {
            const rows = await this._adapter.listProfileRows();
            const decrypted = rows.map(row => ({
              row,
              plain: decryptWithKey(
                this._encKey,
                row.enc_tokens,
                row.id
              ),
            }));
            const now = Date.now();
            await this._adapter.setMeta('kdf_salt', nextSaltHex);
            for (const { row, plain } of decrypted) {
              const encStr = JSON.stringify(
                encryptWithKey(nextKey, plain, row.id)
              );
              await this._adapter.updateProfileTokens(
                row.id,
                encStr,
                row.expires_at ?? null,
                row.status || 'active',
                now
              );
            }
            return decrypted.length;
          }
        );
      } catch (err) {
        nextKey.fill(0);
        if (keyTmp) {
          try {
            if (fs.existsSync(keyTmp)) fs.unlinkSync(keyTmp);
          } catch (e) {
            // Ignore temp cleanup failure
          }
        }
        throw err;
      }

      if (keyTmp) {
        fs.renameSync(keyTmp, this._keyPath);
        chmodQuiet(this._keyPath, 0o600);
      }

      const oldKey = this._encKey;
      this._rawMasterKey = newMasterKey;
      this._encKey = nextKey;
      this._saltHex = nextSaltHex;
      if (oldKey) oldKey.fill(0);

      return {
        rotated: true,
        profilesReencrypted: rotatedCount,
      };
    });
  }

  async getSingleProfileMode() {
    await this._ensureReady();
    const val = await this._adapter.getMeta(
      'single_profile_per_user'
    );
    return val === '1' || val === 'true';
  }

  async setSingleProfileMode(enabled) {
    await this._ensureReady();
    const flag = Boolean(enabled);
    await this._adapter.setMeta(
      'single_profile_per_user',
      flag ? '1' : '0'
    );
    return flag;
  }

  async _assertCanCreateProfile(
    profileId,
    ownerUserId,
    autoMapUser
  ) {
    const existingRow =
      await this._adapter.getProfileRow(profileId);
    if (existingRow) {
      throw new ProfileStoreError(
        PROFILE_ERROR_CODES.PROFILE_ALREADY_EXISTS,
        'Profile already exists'
      );
    }
    if (ownerUserId === null || ownerUserId === undefined) {
      return;
    }
    validateUserId(ownerUserId);

    const singleMode =
      (await this._adapter.getMeta('single_profile_per_user')) ===
      '1';
    const ownedCount = Number(
      await this._adapter.countOwnedProfiles(ownerUserId)
    );
    const existingMap =
      await this._adapter.getUserMapping(ownerUserId);

    if (singleMode && ownedCount >= 1) {
      throw new ProfileStoreError(
        PROFILE_ERROR_CODES.PROFILE_LIMIT_LOCKED,
        'User already owns maximum allowed profile'
      );
    }
    if (existingMap && existingMap.locked && ownedCount >= 1) {
      throw new ProfileStoreError(
        PROFILE_ERROR_CODES.PROFILE_LIMIT_LOCKED,
        'User profile limit is locked'
      );
    }
    if (
      autoMapUser !== false &&
      existingMap &&
      existingMap.profile_id !== profileId
    ) {
      if (existingMap.locked || singleMode) {
        throw new ProfileStoreError(
          PROFILE_ERROR_CODES.USER_MAPPING_LOCKED,
          'User mapping is locked to another profile'
        );
      }
    }
  }

  async startProfileLogin({
    profileId,
    label,
    ownerUserId = null,
  } = {}) {
    await this._ensureReady();
    const id = profileId
      ? validateProfileId(profileId)
      : generateProfileId();
    const owner =
      ownerUserId !== undefined && ownerUserId !== null
        ? validateUserId(ownerUserId)
        : null;
    const cleanLabel = normalizeLabel(label, id);

    await this._assertCanCreateProfile(id, owner, true);

    const res = await fetchValidated(
      OAUTH_DEVICE_URL,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({
          client_id: TV_OAUTH.clientId,
          scope: TV_OAUTH.scope,
          device_id: crypto.randomUUID(),
          device_model: 'YtTv',
        }),
      },
      isAllowedYouTubeApiUrl
    );
    if (!res.ok) {
      throw new Error(`OAuth device code failed: ${res.status}`);
    }
    const data = await readResponseJson(res, MAX_API_BYTES);
    return {
      profileId: id,
      label: cleanLabel,
      ownerUserId: owner,
      deviceCode: data.device_code,
      userCode: data.user_code,
      verificationUrl:
        data.verification_url || DEFAULT_VERIFY_URL,
      activateUrl: ACTIVATE_URL,
      expiresIn: Number(data.expires_in) || 1800,
      interval: Number(data.interval) || 5,
    };
  }

  async completeProfileLogin(pendingOrDeviceCode, opts = {}) {
    await this._ensureReady();
    const isPendingObj =
      pendingOrDeviceCode &&
      typeof pendingOrDeviceCode === 'object';
    const deviceCode = isPendingObj
      ? pendingOrDeviceCode.deviceCode
      : pendingOrDeviceCode;
    if (typeof deviceCode !== 'string' || !deviceCode.trim()) {
      throw new Error('deviceCode is required');
    }

    const rawProfileId =
      opts.profileId ||
      (isPendingObj ? pendingOrDeviceCode.profileId : null);
    const id = rawProfileId
      ? validateProfileId(rawProfileId)
      : generateProfileId();
    const label =
      opts.label !== undefined
        ? opts.label
        : isPendingObj
          ? pendingOrDeviceCode.label
          : undefined;
    const ownerUserId =
      opts.ownerUserId !== undefined
        ? opts.ownerUserId
        : isPendingObj
          ? (pendingOrDeviceCode.ownerUserId ?? null)
          : null;
    const autoMapUser = opts.autoMapUser !== false;

    await this._assertCanCreateProfile(id, ownerUserId, autoMapUser);

    let curIntervalSec = Math.max(
      0.01,
      Number(
        opts.intervalSec ??
          (isPendingObj ? pendingOrDeviceCode.interval : 5)
      ) || 5
    );
    const maxWaitSec = Math.max(
      0.01,
      Number(
        opts.maxWaitSec ??
          (isPendingObj ? pendingOrDeviceCode.expiresIn : 300)
      ) || 300
    );
    const deadline = Date.now() + maxWaitSec * 1000;

    while (Date.now() < deadline) {
      const rem = Math.max(0, deadline - Date.now());
      const waitMs = Math.min(curIntervalSec * 1000, rem);
      if (waitMs > 0) {
        await sleepMs(waitMs, opts.signal);
      }
      if (opts.signal && opts.signal.aborted) {
        throw new ProfileStoreError(
          PROFILE_ERROR_CODES.AUTH_POLL_TIMEOUT,
          'OAuth login polling aborted'
        );
      }

      const res = await fetchValidated(
        OAUTH_TOKEN_URL,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(15000),
          body: JSON.stringify({
            client_id: TV_OAUTH.clientId,
            client_secret: TV_OAUTH.clientSecret,
            code: deviceCode,
            grant_type: DEVICE_GRANT_TYPE,
          }),
        },
        isAllowedYouTubeApiUrl
      );
      const data = await readResponseJson(res, MAX_API_BYTES);
      if (data && data.access_token) {
        const tokens = {
          access_token: data.access_token,
          refresh_token: data.refresh_token || null,
          expires_at:
            Date.now() + (Number(data.expires_in) || 3600) * 1000,
        };
        return await this.createProfileFromTokens({
          profileId: id,
          label,
          ownerUserId,
          tokens,
          autoMapUser,
        });
      }
      if (data && data.error === 'slow_down') {
        curIntervalSec += 5;
      } else if (data && data.error === 'expired_token') {
        throw new ProfileStoreError(
          PROFILE_ERROR_CODES.AUTH_POLL_TIMEOUT,
          'OAuth device code expired'
        );
      } else if (
        data &&
        data.error &&
        data.error !== 'authorization_pending'
      ) {
        throw new Error(`OAuth error: ${data.error}`);
      }
      if (Date.now() >= deadline) break;
    }

    throw new ProfileStoreError(
      PROFILE_ERROR_CODES.AUTH_POLL_TIMEOUT,
      'OAuth polling timed out'
    );
  }

  async createProfileFromTokens({
    profileId,
    label,
    ownerUserId = null,
    tokens,
    autoMapUser = true,
  } = {}) {
    await this._ensureReady();
    if (!tokens || typeof tokens !== 'object') {
      throw new Error('tokens object is required');
    }
    const hasAccess =
      typeof tokens.access_token === 'string' &&
      tokens.access_token.length > 0;
    const hasRefresh =
      typeof tokens.refresh_token === 'string' &&
      tokens.refresh_token.length > 0;
    if (!hasAccess && !hasRefresh) {
      throw new Error('tokens must include access or refresh');
    }

    const id = profileId
      ? validateProfileId(profileId)
      : generateProfileId();
    const owner =
      ownerUserId !== undefined && ownerUserId !== null
        ? validateUserId(ownerUserId)
        : null;
    const cleanLabel = normalizeLabel(label, id);
    const expiresAt = Number.isFinite(Number(tokens.expires_at))
      ? Number(tokens.expires_at)
      : Date.now() + (Number(tokens.expires_in) || 3600) * 1000;

    const payload = {
      access_token: hasAccess ? tokens.access_token : null,
      refresh_token: hasRefresh ? tokens.refresh_token : null,
      expires_at: expiresAt,
    };

    return await this._withKeyLock(() =>
      this._adapter.transaction(async () => {
        this._assertOpen();
        await this._assertCanCreateProfile(
          id,
          owner,
          autoMapUser
        );
        const encStr = this._encryptTokens(payload, id);
        const now = Date.now();
        const row = {
          id,
          label: cleanLabel,
          owner_user_id: owner,
          enc_tokens: encStr,
          created_at: now,
          updated_at: now,
          expires_at: expiresAt,
          status: 'active',
        };
        await this._adapter.insertProfileRow(row);
        let mappedCount = 0;
        if (owner !== null && autoMapUser !== false) {
          await this._adapter.upsertUserMapping({
            user_id: owner,
            profile_id: id,
            locked: 0,
            updated_at: now,
          });
          mappedCount = 1;
        }
        return formatProfileMeta(row, mappedCount);
      })
    );
  }

  async listProfiles({ ownerUserId } = {}) {
    await this._ensureReady();
    let filterOwner = null;
    if (ownerUserId !== undefined && ownerUserId !== null) {
      filterOwner = validateUserId(ownerUserId);
    }
    const rows = await this._adapter.listProfileRows();
    const mappings = await this._adapter.listUserMappings();
    const counts = new Map();
    for (const m of mappings) {
      counts.set(m.profile_id, (counts.get(m.profile_id) || 0) + 1);
    }
    const filtered =
      filterOwner !== null
        ? rows.filter(r => r.owner_user_id === filterOwner)
        : rows;
    return filtered.map(r =>
      formatProfileMeta(r, counts.get(r.id) || 0)
    );
  }

  async getProfile(profileId) {
    await this._ensureReady();
    validateProfileId(profileId);
    const row = await this._adapter.getProfileRow(profileId);
    if (!row) return null;
    const count =
      await this._adapter.countUserMappingsByProfile(profileId);
    return formatProfileMeta(row, count);
  }

  async _revokeRemoteTokens(tokens) {
    const token =
      tokens?.refresh_token || tokens?.access_token || null;
    if (!token) return false;
    try {
      const body = new URLSearchParams({ token }).toString();
      const res = await fetchValidated(
        OAUTH_REVOKE_URL,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          signal: AbortSignal.timeout(10000),
          body,
        },
        isAllowedYouTubeApiUrl
      );
      return Boolean(res && res.ok);
    } catch (e) {
      return false;
    }
  }

  async deleteProfile(profileId, { revokeRemote = true } = {}) {
    await this._ensureReady();
    validateProfileId(profileId);
    const tokens = await this._withKeyLock(async () => {
      this._assertOpen();
      const found = await this._adapter.getProfileRow(profileId);
      if (!found) {
        throw new ProfileStoreError(
          PROFILE_ERROR_CODES.PROFILE_NOT_FOUND,
          'Profile not found'
        );
      }
      if (!revokeRemote) return null;
      try {
        return this._decryptTokens(found.enc_tokens, profileId);
      } catch (e) {
        return null;
      }
    });

    let revoked = false;
    if (revokeRemote && tokens) {
      revoked = await this._revokeRemoteTokens(tokens);
    }

    const unmappedUsers = await this._withKeyLock(() =>
      this._adapter.transaction(async () => {
        this._assertOpen();
        const allMaps = await this._adapter.listUserMappings();
        const mapped = allMaps
          .filter(m => m.profile_id === profileId)
          .map(m => m.user_id);
        await this._adapter.deleteMappingsByProfile(profileId);
        await this._adapter.deleteProfileRow(profileId);
        return mapped;
      })
    );

    return {
      deleted: true,
      profileId,
      unmappedUsers,
      revoked,
    };
  }

  async deleteOwnProfile(
    userId,
    profileId = null,
    { revokeRemote = true } = {}
  ) {
    await this._ensureReady();
    validateUserId(userId);

    let targetId = null;
    if (profileId !== null && profileId !== undefined) {
      targetId = validateProfileId(profileId);
    } else {
      const mapping = await this._adapter.getUserMapping(userId);
      if (mapping) {
        targetId = mapping.profile_id;
      } else {
        const owned = (
          await this._adapter.listProfileRows()
        ).filter(r => r.owner_user_id === userId);
        if (owned.length === 1) {
          targetId = owned[0].id;
        } else if (owned.length === 0) {
          throw new ProfileStoreError(
            PROFILE_ERROR_CODES.PROFILE_NOT_FOUND,
            'No profile found for user'
          );
        } else {
          throw new ProfileStoreError(
            PROFILE_ERROR_CODES.INVALID_PROFILE_ID,
            'Multiple profiles owned; pass profileId'
          );
        }
      }
    }

    const row = await this._adapter.getProfileRow(targetId);
    if (!row) {
      throw new ProfileStoreError(
        PROFILE_ERROR_CODES.PROFILE_NOT_FOUND,
        'Profile not found'
      );
    }
    if (!row.owner_user_id || row.owner_user_id !== userId) {
      throw new ProfileStoreError(
        PROFILE_ERROR_CODES.FORBIDDEN_PROFILE_ACCESS,
        'User does not own this profile'
      );
    }

    return await this.deleteProfile(targetId, { revokeRemote });
  }

  async mapUserToProfile(userId, profileId) {
    await this._ensureReady();
    validateUserId(userId);
    validateProfileId(profileId);

    return await this._adapter.transaction(async () => {
      const row = await this._adapter.getProfileRow(profileId);
      if (!row) {
        throw new ProfileStoreError(
          PROFILE_ERROR_CODES.PROFILE_NOT_FOUND,
          'Profile not found'
        );
      }
      const existing = await this._adapter.getUserMapping(userId);
      const singleMode =
        (await this._adapter.getMeta('single_profile_per_user')) ===
        '1';
      if (existing && existing.profile_id !== profileId) {
        if (existing.locked) {
          throw new ProfileStoreError(
            PROFILE_ERROR_CODES.USER_MAPPING_LOCKED,
            'User mapping is locked'
          );
        }
        if (singleMode) {
          throw new ProfileStoreError(
            PROFILE_ERROR_CODES.USER_MAPPING_LOCKED,
            'Single profile mode blocks switching'
          );
        }
      }
      const keepLock =
        existing && existing.profile_id === profileId
          ? existing.locked
            ? 1
            : 0
          : 0;
      const now = Date.now();
      await this._adapter.upsertUserMapping({
        user_id: userId,
        profile_id: profileId,
        locked: keepLock,
        updated_at: now,
      });
      return {
        userId,
        profileId,
        locked: Boolean(keepLock),
        updatedAt: now,
      };
    });
  }

  async lockUserProfile(userId, profileId = null) {
    await this._ensureReady();
    validateUserId(userId);
    if (profileId !== null && profileId !== undefined) {
      validateProfileId(profileId);
    }

    return await this._adapter.transaction(async () => {
      const existing = await this._adapter.getUserMapping(userId);
      const targetId =
        profileId !== null && profileId !== undefined
          ? profileId
          : existing
            ? existing.profile_id
            : null;
      if (!targetId) {
        throw new ProfileStoreError(
          PROFILE_ERROR_CODES.PROFILE_NOT_FOUND,
          'No profile specified or mapped to lock'
        );
      }
      const row = await this._adapter.getProfileRow(targetId);
      if (!row) {
        throw new ProfileStoreError(
          PROFILE_ERROR_CODES.PROFILE_NOT_FOUND,
          'Profile not found'
        );
      }
      if (
        existing &&
        existing.locked &&
        existing.profile_id !== targetId
      ) {
        throw new ProfileStoreError(
          PROFILE_ERROR_CODES.USER_MAPPING_LOCKED,
          'User already locked to another profile'
        );
      }
      const now = Date.now();
      await this._adapter.upsertUserMapping({
        user_id: userId,
        profile_id: targetId,
        locked: 1,
        updated_at: now,
      });
      return {
        userId,
        profileId: targetId,
        locked: true,
        updatedAt: now,
      };
    });
  }

  async unlockUserProfile(userId) {
    await this._ensureReady();
    validateUserId(userId);

    return await this._adapter.transaction(async () => {
      const existing = await this._adapter.getUserMapping(userId);
      if (!existing) {
        return {
          userId,
          profileId: null,
          locked: false,
          unlocked: false,
        };
      }
      const now = Date.now();
      await this._adapter.upsertUserMapping({
        user_id: userId,
        profile_id: existing.profile_id,
        locked: 0,
        updated_at: now,
      });
      return {
        userId,
        profileId: existing.profile_id,
        locked: false,
        unlocked: true,
        updatedAt: now,
      };
    });
  }

  async unmapUser(userId, { force = false } = {}) {
    await this._ensureReady();
    validateUserId(userId);

    return await this._adapter.transaction(async () => {
      const existing = await this._adapter.getUserMapping(userId);
      if (!existing) {
        return {
          unmapped: false,
          userId,
          profileId: null,
        };
      }
      if (existing.locked && !force) {
        throw new ProfileStoreError(
          PROFILE_ERROR_CODES.USER_MAPPING_LOCKED,
          'User mapping is locked'
        );
      }
      await this._adapter.deleteUserMapping(userId);
      return {
        unmapped: true,
        userId,
        profileId: existing.profile_id,
      };
    });
  }

  async getUserProfile(userId) {
    await this._ensureReady();
    validateUserId(userId);
    const mapping = await this._adapter.getUserMapping(userId);
    if (!mapping) return null;
    const row = await this._adapter.getProfileRow(
      mapping.profile_id
    );
    if (!row) return null;
    const count =
      await this._adapter.countUserMappingsByProfile(row.id);
    return {
      ...formatProfileMeta(row, count),
      locked: Boolean(mapping.locked),
      mappedAt: Number(mapping.updated_at),
    };
  }

  async listUserMappings() {
    await this._ensureReady();
    const rows = await this._adapter.listUserMappings();
    return rows.map(r => ({
      userId: r.user_id,
      profileId: r.profile_id,
      locked: Boolean(r.locked),
      updatedAt: Number(r.updated_at),
    }));
  }

  async getValidAccessTokenForProfile(profileId) {
    await this._ensureReady();
    validateProfileId(profileId);
    const { row, tokens } = await this._withKeyLock(async () => {
      this._assertOpen();
      const found = await this._adapter.getProfileRow(profileId);
      if (!found) {
        throw new ProfileStoreError(
          PROFILE_ERROR_CODES.PROFILE_NOT_FOUND,
          'Profile not found'
        );
      }
      if (found.status === 'revoked') {
        throw new ProfileStoreError(
          PROFILE_ERROR_CODES.PROFILE_TOKEN_REVOKED,
          'Profile token has been revoked'
        );
      }
      return {
        row: found,
        tokens: this._decryptTokens(found.enc_tokens, profileId),
      };
    });

    const now = Date.now();
    const exp = Number(tokens.expires_at);
    if (
      tokens.access_token &&
      Number.isFinite(exp) &&
      now < exp - REFRESH_BUFFER_MS
    ) {
      return {
        accessToken: tokens.access_token,
        profileId,
        status: 'active',
        expiresAt: exp,
      };
    }

    if (!tokens.refresh_token) {
      if (
        tokens.access_token &&
        (!Number.isFinite(exp) || now < exp)
      ) {
        return {
          accessToken: tokens.access_token,
          profileId,
          status: 'active',
          expiresAt: Number.isFinite(exp) ? exp : null,
        };
      }
      await this._withKeyLock(() =>
        this._adapter.transaction(async () => {
          this._assertOpen();
          await this._adapter.updateProfileTokens(
            profileId,
            null,
            row.expires_at ?? null,
            'revoked',
            now
          );
        })
      );
      throw new ProfileStoreError(
        PROFILE_ERROR_CODES.PROFILE_TOKEN_REVOKED,
        'Token expired with no refresh token'
      );
    }

    const inFlight = this._refreshInFlight.get(profileId);
    if (inFlight) return await inFlight;

    const promise = this._refreshProfileToken(
      profileId,
      row,
      tokens
    ).finally(() => {
      this._refreshInFlight.delete(profileId);
    });
    this._refreshInFlight.set(profileId, promise);
    return await promise;
  }

  async _refreshProfileToken(profileId, row, tokens) {
    const res = await fetchValidated(
      OAUTH_TOKEN_URL,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({
          client_id: TV_OAUTH.clientId,
          client_secret: TV_OAUTH.clientSecret,
          refresh_token: tokens.refresh_token,
          grant_type: 'refresh_token',
        }),
      },
      isAllowedYouTubeApiUrl
    );

    let data = null;
    try {
      data = await readResponseJson(res, MAX_API_BYTES);
    } catch (e) {
      data = null;
    }

    if (res.ok && data && data.access_token) {
      const nextExp =
        Date.now() + (Number(data.expires_in) || 3600) * 1000;
      const updated = {
        access_token: data.access_token,
        refresh_token: data.refresh_token || tokens.refresh_token,
        expires_at: nextExp,
      };
      await this._withKeyLock(() =>
        this._adapter.transaction(async () => {
          this._assertOpen();
          const encStr = this._encryptTokens(updated, profileId);
          const ts = Date.now();
          await this._adapter.updateProfileTokens(
            profileId,
            encStr,
            nextExp,
            'active',
            ts
          );
        })
      );
      return {
        accessToken: updated.access_token,
        profileId,
        status: 'active',
        expiresAt: nextExp,
      };
    }

    if (isRevocationResponse(res.status, data)) {
      await this._withKeyLock(() =>
        this._adapter.transaction(async () => {
          this._assertOpen();
          await this._adapter.updateProfileTokens(
            profileId,
            null,
            row.expires_at ?? null,
            'revoked',
            Date.now()
          );
        })
      );
      throw new ProfileStoreError(
        PROFILE_ERROR_CODES.PROFILE_TOKEN_REVOKED,
        'Profile OAuth token has been revoked',
        {
          httpStatus: res.status,
          oauthError: data?.error || null,
        }
      );
    }

    throw new Error(`OAuth token refresh failed: ${res.status}`);
  }

  async resolveAccessToken({
    profileId = null,
    userId = null,
    fallbackToGuest = false,
    fallbackToGuestOnProfileError = false,
  } = {}) {
    await this._ensureReady();
    const fallbackOnErr = fallbackToGuestOnProfileError === true;
    const allowRevoked = fallbackToGuest === true || fallbackOnErr;
    const makeFallback = (reason, revokedId = null) => {
      const out = {
        accessToken: null,
        profileId: null,
        isGuest: true,
        authFallback: 'guest',
        authFallbackReason: reason,
        fallbackReason: reason,
      };
      if (revokedId) {
        out.revokedProfileId = revokedId;
      }
      return out;
    };

    let targetId = null;

    if (profileId !== null && profileId !== undefined) {
      try {
        targetId = validateProfileId(profileId);
      } catch (err) {
        if (
          fallbackOnErr &&
          err instanceof ProfileStoreError &&
          err.code === PROFILE_ERROR_CODES.INVALID_PROFILE_ID
        ) {
          return makeFallback(err.code);
        }
        throw err;
      }
    } else if (userId !== null && userId !== undefined) {
      validateUserId(userId);
      const mapping = await this._adapter.getUserMapping(userId);
      if (!mapping) {
        if (fallbackOnErr) {
          return makeFallback(
            PROFILE_ERROR_CODES.PROFILE_NOT_FOUND
          );
        }
        return {
          accessToken: null,
          profileId: null,
          isGuest: true,
          authFallback: null,
        };
      }
      targetId = mapping.profile_id;
    } else {
      return {
        accessToken: null,
        profileId: null,
        isGuest: true,
        authFallback: null,
      };
    }

    try {
      const res =
        await this.getValidAccessTokenForProfile(targetId);
      return {
        accessToken: res.accessToken,
        profileId: targetId,
        isGuest: false,
        authFallback: null,
      };
    } catch (err) {
      if (err instanceof ProfileStoreError) {
        const isRevoked =
          err.code === PROFILE_ERROR_CODES.PROFILE_TOKEN_REVOKED;
        const canFallback =
          (fallbackOnErr &&
            PROFILE_FALLBACK_CODES.has(err.code)) ||
          (allowRevoked && isRevoked);
        if (canFallback) {
          return makeFallback(
            err.code,
            isRevoked ? targetId : null
          );
        }
      }
      throw err;
    }
  }

  async getStats() {
    await this._ensureReady();
    const rows = await this._adapter.listProfileRows();
    const mappings = await this._adapter.listUserMappings();
    const singleVal = await this._adapter.getMeta(
      'single_profile_per_user'
    );
    let activeProfiles = 0;
    let revokedProfiles = 0;
    for (const row of rows) {
      if (row.status === 'revoked') {
        revokedProfiles++;
      } else {
        activeProfiles++;
      }
    }
    return {
      totalProfiles: rows.length,
      activeProfiles,
      revokedProfiles,
      mappedUsers: mappings.length,
      singleProfilePerUser:
        singleVal === '1' || singleVal === 'true',
      backend: this.backend,
    };
  }

  async checkProfileHealth(profileId) {
    await this._ensureReady();
    validateProfileId(profileId);
    const row = await this._adapter.getProfileRow(profileId);
    if (!row) {
      return {
        profileId,
        ok: false,
        status: 'missing',
        expiresAt: null,
        errorCode: PROFILE_ERROR_CODES.PROFILE_NOT_FOUND,
      };
    }
    try {
      const res =
        await this.getValidAccessTokenForProfile(profileId);
      return {
        profileId,
        ok: true,
        status: res.status || 'active',
        expiresAt:
          res.expiresAt != null
            ? res.expiresAt
            : row.expires_at != null
              ? Number(row.expires_at)
              : null,
        errorCode: null,
      };
    } catch (err) {
      const latest = await this._adapter.getProfileRow(profileId);
      return {
        profileId,
        ok: false,
        status: latest ? latest.status : row.status,
        expiresAt:
          latest && latest.expires_at != null
            ? Number(latest.expires_at)
            : null,
        errorCode: err && err.code ? err.code : 'REFRESH_FAILED',
      };
    }
  }

  close() {
    this._closed = true;
    if (this._encKey) {
      this._encKey.fill(0);
      this._encKey = null;
    }
    if (this._adapter && typeof this._adapter.close === 'function') {
      this._adapter.close();
    }
  }
}

let defaultStoreInstance = null;

function getDefaultProfileStore(options = null) {
  if (
    options &&
    typeof options === 'object' &&
    Object.keys(options).length > 0
  ) {
    if (defaultStoreInstance) {
      try {
        defaultStoreInstance.close();
      } catch (e) {
        // Ignore close error on replacement
      }
    }
    defaultStoreInstance = new ProfileStore(options);
    return defaultStoreInstance;
  }
  if (!defaultStoreInstance) {
    defaultStoreInstance = new ProfileStore();
  }
  return defaultStoreInstance;
}

function resetDefaultProfileStore() {
  if (defaultStoreInstance) {
    try {
      defaultStoreInstance.close();
    } catch (e) {
      // Ignore close error on reset
    }
    defaultStoreInstance = null;
  }
}

module.exports = {
  ProfileStore,
  SqliteAdapter,
  EncryptedFileAdapter,
  ProfileStoreError,
  PROFILE_ERROR_CODES,
  getDefaultProfileStore,
  resetDefaultProfileStore,
  isSqliteAvailable,
  TV_OAUTH,
  OAUTH_DEVICE_CODE_URL: OAUTH_DEVICE_URL,
  OAUTH_TOKEN_URL,
  getDefaultConfigDir,
};
