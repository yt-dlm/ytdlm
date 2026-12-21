# Profiles, User Mapping & Security Guide

`ytdlm` works out of the box in anonymous Guest mode with zero accounts or cookies. When you want YouTube Premium Enhanced Bitrate video (`356`/`616`), High-Quality Audio (`774` Opus ~256k / `141` AAC ~256k), age-gated playback, or personalized recommendations, `ProfileStore` lets you store multiple encrypted OAuth profiles and map them cleanly to application users.

This guide explains how profile login, AES-256-GCM encryption, custom database adapters, N:1 user mapping, locks, self-service deletion, and HTTP gateway security work.

---

## 1. How Multi-Profile Auth Works

### Immutable Profiles (No Editing — Delete = Logout)

Profiles in `ProfileStore` are intentionally **immutable**:
- You can **create** a profile (via TV OAuth device login or existing OAuth tokens), **list/inspect** its safe metadata, **check its health**, or **delete** it.
- There are **no edit or update methods**. Changing an account means deleting the old profile and logging in fresh.
- **Deleting a profile acts as a complete logout**: `deleteProfile()` decrypts the token long enough to send a best-effort revocation request to `https://oauth2.googleapis.com/revoke`, removes all `user_mappings` pointing to that profile in a single transaction, and deletes the profile row.

### Safe Metadata Only

`listProfiles()`, `getProfile()`, `GET /profiles`, and `ytdlm profile list` **never** return `access_token`, `refresh_token`, or raw ciphertext. They only return safe metadata:

```json
{
  "id": "prof_a1b2c3d4e5f6",
  "label": "Studio Account",
  "ownerUserId": "user_alice",
  "createdAt": 1735000000000,
  "updatedAt": 1735000000000,
  "expiresAt": 1735003600000,
  "status": "active",
  "mappedUsersCount": 3
}
```

### Strict Guest Isolation Still Applies

When streaming audio with a profile (`profileId` or `userId`), `ytdlm` uses the authenticated token to request Premium HQ audio (`774` Opus ~256k, then `141` AAC ~256k unless `webmOnly: true`). If the track doesn't offer HQ formats, `ytdlm` switches to an **anonymous Guest session** for standard `251`/`250`/`249`/`140`/`139` playback—only falling back to authenticated playback if Guest mode hits an age or login gate.

---

## 2. Logging In with TV OAuth Device Code

### In Node.js

```javascript
const { ProfileStore } = require('@ytdlm/ytdlm');

const store = new ProfileStore();

// Step 1: Request a Google TV device code
const pending = await store.startProfileLogin({
  profileId: 'studio_main', // optional; auto-generated as prof_<hex> if omitted
  label: 'Studio Account',
  ownerUserId: 'user_alice', // optional; enables deleteOwnProfile() for this user
});

console.log(`Go to ${pending.verificationUrl} and enter code: ${pending.userCode}`);

// Step 2: Poll until the user authorizes (supports AbortSignal and maxWaitSec)
const profile = await store.completeProfileLogin(pending, {
  maxWaitSec: 300,
  autoMapUser: true, // automatically maps ownerUserId -> profile.id
});

console.log('Logged in profile:', profile);
```

### From the CLI

```bash
# Interactive TV device-code login
ytdlm profile login --id studio_main --label "Studio Account" --owner user_alice

# List profiles (add -j for JSON)
ytdlm profile list

# Check whether a profile's OAuth token is active, refreshable, or revoked
ytdlm profile health studio_main

# Admin logout/delete (revokes token + unmaps all users)
ytdlm profile delete studio_main

# User self-service logout/delete (succeeds ONLY if user_alice owns the profile)
ytdlm profile delete --owner user_alice studio_main
```

### Over HTTP (when `allowMutations` + `apiKey` are enabled)

```bash
# 1. Start login — returns an opaque loginId, userCode, and verificationUrl
curl -X POST http://127.0.0.1:8787/profiles/login/start \
  -H "X-API-Key: $YTDLM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"label":"Studio Account","ownerUserId":"user_alice"}'

# 2. After user authorizes at https://www.google.com/device, complete login
curl -X POST http://127.0.0.1:8787/profiles/login/complete \
  -H "X-API-Key: $YTDLM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"loginId":"<loginId_from_step_1>","maxWaitSec":120}'
```

Pending device codes are held in a bounded in-memory map (max 32 concurrent logins, 15-minute TTL) so raw Google `device_code` secrets never have to bounce back and forth across HTTP clients.

---

## 3. AES-256-GCM Encryption & Master Key Rotation

Every profile's OAuth token JSON (`access_token`, `refresh_token`, `expires_at`) is encrypted before it ever reaches disk or a database adapter:

| Layer | Implementation |
| :--- | :--- |
| **Master Key Source** | 1. `options.masterKey` (explicit)<br>2. `process.env.YTDLM_MASTER_KEY`<br>3. Auto-generated 32-byte hex key at `<configDir>/.master.key` (`0o600`, never stored inside the DB) |
| **Key Derivation (KDF)** | `crypto.scryptSync(masterKey, kdfSalt, 32, { N: 16384, r: 8, p: 1 })` with a random 16-byte `kdf_salt` stored in the `meta` table |
| **Authenticated Cipher** | `aes-256-gcm` with a fresh random **12-byte IV** per write and **16-byte auth tag** |
| **Per-Profile AAD Binding** | `ytdlm:v1:<profileId>` — binds each ciphertext to its exact profile ID so swapping encrypted blobs between rows fails immediately with `DECRYPTION_FAILED` |
| **Memory Hygiene** | `store.close()` zeroes the derived key buffer (`_encKey.fill(0)`) |

### Setting a Custom Master Key

For server deployments, inject `YTDLM_MASTER_KEY` from your secret manager rather than relying on the local `.master.key` file:

```bash
# PowerShell
$env:YTDLM_MASTER_KEY = "<at-least-8-chars-prefer-64-hex-chars>"
```

```javascript
const store = new ProfileStore({
  masterKey: process.env.YTDLM_MASTER_KEY,
  configDir: '/var/lib/ytdlm',
});
```

### Rotating the Master Key (`rotateMasterKey`)

`rotateMasterKey(newMasterKey)` generates a fresh 16-byte KDF salt, derives the new AES-256 key, decrypts every profile, re-encrypts them all under the new key inside a single database transaction, and atomically swaps `.master.key` (when using a local key file). If any step fails, the database transaction rolls back cleanly and the previous key remains intact.

```javascript
const result = await store.rotateMasterKey(process.env.YTDLM_NEW_MASTER_KEY);
// { rotated: true, profilesReencrypted: 4 }
```

From the CLI, pass the new key via **`YTDLM_NEW_MASTER_KEY`** (never via shell arguments, which would expose secrets to process listings and shell history):

```bash
# PowerShell
$env:YTDLM_NEW_MASTER_KEY = "<new-strong-secret>"
ytdlm profile rotate-key
```

---

## 4. Storage Backends & Custom `StorageAdapter`

`ProfileStore` supports three storage backends with zero external npm dependencies:

1. **`SqliteAdapter` (`backend: 'sqlite'`, default on Node >= 22.5)**:
   - Uses Node's built-in `node:sqlite` (`DatabaseSync`).
   - Stores data in `<configDir>/profiles.sqlite` (`0o600`), with `PRAGMA foreign_keys = ON`, `PRAGMA journal_mode = WAL`, `PRAGMA busy_timeout = 5000`, parameterized queries only, and a serialized async transaction queue.
   - Check runtime availability via `isSqliteAvailable()`.
2. **`EncryptedFileAdapter` (`backend: 'file'`, automatic fallback on Node 18–22.4)**:
   - Pure-JS JSON store at `<configDir>/profiles.enc.json` (`0o600`), written via atomic temp-file + rename, with in-memory snapshot rollback if a transaction throws.
   - Tokens inside the file are still individually AES-256-GCM encrypted with per-profile AAD.
3. **Custom `StorageAdapter` (`options.adapter`)**:
   - Plug in PostgreSQL, MySQL, MongoDB, Redis, or any existing application database. `ProfileStore` handles all AES-256-GCM encryption/decryption, OAuth device login, token refresh, and locking rules while delegating row persistence to your adapter.

### Custom `StorageAdapter` Contract

Pass any object implementing these 16 methods (sync or `async`; include `init()` if your adapter needs async table setup, and omit `isSync` or set `isSync: false` for async adapters):

```javascript
const customAdapter = {
  isSync: false, // omit or false for async adapters

  async init() { /* optional: create tables / connect */ },
  async getMeta(key) { /* -> string | null */ },
  async setMeta(key, value) { /* upsert meta (k, v) */ },

  async getProfileRow(profileId) { /* -> row | null */ },
  async listProfileRows() { /* -> row[] */ },
  async insertProfileRow(row) { /* insert { id, label, owner_user_id, enc_tokens, created_at, updated_at, expires_at, status } */ },
  async updateProfileTokens(id, encTokens, expiresAt, status, updatedAt) {},
  async deleteProfileRow(profileId) {},

  async getUserMapping(userId) { /* -> { user_id, profile_id, locked, updated_at } | null */ },
  async listUserMappings() { /* -> mapping[] */ },
  async upsertUserMapping(mapping) { /* upsert { user_id, profile_id, locked, updated_at } */ },
  async deleteUserMapping(userId) {},
  async deleteMappingsByProfile(profileId) {},
  async countUserMappingsByProfile(profileId) { /* -> number */ },
  async countOwnedProfiles(ownerUserId) { /* -> number */ },

  async transaction(fn) { /* begin tx -> await fn() -> commit, or rollback on throw */ },
  close() { /* release pool/connection */ },
};

const store = new ProfileStore({
  adapter: customAdapter,
  masterKey: process.env.YTDLM_MASTER_KEY,
});
```

---

## 5. User-to-Profile N:1 Mapping, Locks & `deleteOwnProfile`

### N:1 User Mapping

Many application users can share a single stored profile (for example, a household or team Premium account), or each user can map to their own profile:

```javascript
// Map multiple users to one shared profile
await store.mapUserToProfile('user_alice', 'prof_shared');
await store.mapUserToProfile('user_bob', 'prof_shared');

// Look up a user's active profile metadata
const meta = await store.getUserProfile('user_alice');
console.log(meta.id, meta.locked, meta.mappedUsersCount); // prof_shared, false, 2

// Stream audio using userId (ProfileStore resolves & refreshes the token automatically)
const stream = streamAudio('aqz-KE-bpKQ', { userId: 'user_alice', smooth: true });
```

### Single-Profile Locks (Global & Per-User)

You can prevent users from hoarding multiple profiles or switching away from an assigned profile at two levels:

1. **Global single-profile mode (`singleProfilePerUser`)**:
   - Enabled via `new ProfileStore({ singleProfilePerUser: true })`, `await store.setSingleProfileMode(true)`, or `ytdlm map single-mode on`.
   - Enforces at most **1 owned profile per user** (`PROFILE_LIMIT_LOCKED`) and blocks switching an already-mapped user to a different profile (`USER_MAPPING_LOCKED`).
2. **Per-user lock (`lockUserProfile` / `unlockUserProfile`)**:
   - Pins one specific user to a profile even when global single-profile mode is off.
   - Blocks `mapUserToProfile()` to another profile, blocks creating a second owned profile, and blocks `unmapUser(userId)` unless `{ force: true }` is passed by an admin.

```javascript
// Pin user_alice to prof_alice
await store.lockUserProfile('user_alice', 'prof_alice');

// Trying to switch or unmap now throws ProfileStoreError('USER_MAPPING_LOCKED')
// Admin can unlock later:
await store.unlockUserProfile('user_alice');
```

CLI equivalents:

```bash
ytdlm map set user_alice prof_shared
ytdlm map get user_alice
ytdlm map list
ytdlm map lock user_alice prof_shared
ytdlm map unlock user_alice
ytdlm map remove user_alice
ytdlm map single-mode on   # or: off
```

### Scoped Self-Service Deletion (`deleteOwnProfile` — IDOR-Safe)

When letting end users log out or delete their own linked account, **always call `deleteOwnProfile(userId, profileId)`** instead of admin `deleteProfile(profileId)`:

- `deleteOwnProfile` verifies `row.owner_user_id === userId`.
- If `user_bob` tries to delete `user_alice`'s profile—or a shared profile with `ownerUserId: null`—it throws `ProfileStoreError` with code `FORBIDDEN_PROFILE_ACCESS` (HTTP `403`).
- If `profileId` is omitted, `deleteOwnProfile(userId)` deletes the user's mapped profile (or their sole owned profile) only if they own it.
- Deleting their own profile also cascades removal of their mapping and lock, so even under `singleProfilePerUser: true` a user can cleanly log out and log into a new account.

### Token Refresh, Revocation & Guest Fallback

- Concurrent calls to `getValidAccessTokenForProfile(profileId)` are deduplicated per profile so only one OAuth refresh request is sent at a time.
- If Google responds with `invalid_grant` or `unauthorized_client`, the profile is marked `status: 'revoked'` and `PROFILE_TOKEN_REVOKED` is thrown.
- Use `resolveAccessToken({ profileId, userId, fallbackToGuest: true })` to gracefully fall back to Guest mode while surfacing `fallbackReason: 'PROFILE_TOKEN_REVOKED'` so your app can notify the user.
- Use `checkProfileHealth(profileId)` (or `ytdlm profile health <id>`) to verify token health without exposing secrets.

---

## 6. `PROFILE_ERROR_CODES` & HTTP Status Mapping

Every validation, authorization, crypto, or OAuth failure throws a `ProfileStoreError` with a stable `.code`:

| Code | Meaning | HTTP Status |
| :--- | :--- | :---: |
| `PROFILE_NOT_FOUND` | Profile ID or user's profile does not exist | `404` |
| `PROFILE_ALREADY_EXISTS` | Profile ID is already taken | `409` |
| `PROFILE_LIMIT_LOCKED` | User already owns their 1 allowed profile (single-profile mode or lock) | `409` |
| `USER_MAPPING_LOCKED` | User mapping is locked and cannot be reassigned or unmapped | `409` |
| `FORBIDDEN_PROFILE_ACCESS` | `deleteOwnProfile` called for a profile not owned by that user | `403` |
| `INVALID_PROFILE_ID` | Profile ID fails `/^[a-zA-Z0-9._:@-]{1,128}$/` or contains `..` | `400` |
| `INVALID_USER_ID` | User ID fails `/^[a-zA-Z0-9._:@-]{1,128}$/` or contains `..` | `400` |
| `INVALID_MASTER_KEY` | Master key is missing, blank, or shorter than 8 characters | `400` |
| `DECRYPTION_FAILED` | Wrong master key, tampered ciphertext, or AAD profile ID mismatch | `500` |
| `PROFILE_TOKEN_REVOKED` | Google revoked or expired the refresh token (re-login required) | `401` |
| `AUTH_POLL_TIMEOUT` | TV OAuth device-code login timed out, expired, or was aborted | `408` |

---

## 7. HTTP Gateway Mutation Security

By default, `ytdlm serve` is strictly **read-only**:
- Only `GET` and `HEAD` are accepted (`POST` and `DELETE` return `405 Method Not Allowed`).
- Profile, mapping, and queue management routes are disabled so local processes cannot enumerate profiles by default.
- CORS headers are **omitted by default**; opt in explicitly with `YTDLM_CORS_ORIGIN=https://your-app.example`.

To enable mutating routes, you **must** supply both `allowMutations` and a non-empty `apiKey`:

```javascript
const { startServer } = require('@ytdlm/ytdlm');

// Throws Error('allowMutations requires apiKey') if apiKey is missing!
const server = await startServer({
  port: 8787,
  host: '127.0.0.1',
  allowMutations: true,
  apiKey: process.env.YTDLM_API_KEY,
});
```

Or via environment variables:

```bash
# PowerShell
$env:YTDLM_ALLOW_MUTATIONS = "1"
$env:YTDLM_API_KEY = "strong-random-secret"
ytdlm serve --port 8787 --host 127.0.0.1
```

Built-in protections on the HTTP gateway:
- **Fail-closed startup**: `allowMutations` without `apiKey` refuses to start.
- **Timing-safe API key verification**: compares `X-API-Key` or `Authorization: Bearer` in constant time (`crypto.timingSafeEqual`).
- **16 KB JSON body limit**: oversized payloads immediately fail with `413 Payload Too Large`; invalid JSON returns `400`.
- **Masked 500 errors**: internal stack traces and file paths are never leaked to HTTP clients.
- **Lazy initialization**: `ProfileStore` and `QueueManager` are only instantiated when a route actually needs them, and cleaned up on `server.close()`.

### Mutating & Management Endpoints (Require `allowMutations` + `apiKey`)

| Method & Path | Purpose |
| :--- | :--- |
| `GET /profiles` | List stored profiles (optional `?ownerUserId=...`; safe metadata only) |
| `POST /profiles/login/start` | Start TV device-code login (`{ profileId?, label?, ownerUserId? }`) -> `201` with `loginId`, `userCode`, `verificationUrl` |
| `POST /profiles/login/complete` | Finish device-code login (`{ loginId, maxWaitSec? }`) -> `{ profile }` |
| `DELETE /profiles/:id` | Admin logout/delete (`deleteProfile`) |
| `DELETE /users/:userId/profile` | Scoped self-service delete (`deleteOwnProfile`, returns `403` on non-owner) |
| `GET /mappings` | Return `{ singleProfilePerUser, mappings }` |
| `POST /mappings` | Map user to profile (`{ userId, profileId }`) |
| `DELETE /mappings/:userId` | Remove user mapping |
| `POST /mappings/:userId/lock` | Lock user to a profile (`{ profileId? }`) |
| `DELETE /mappings/:userId/lock` | Unlock user mapping |
| `GET /queues` | List active managed queues |
| `POST /queues/:id` | Create or configure a queue (`autoQueue`, `maxSize`, `personalized`, `tracks`, etc.) |
| `GET /queues/:id` | Inspect queue state (`q.getState()`) |
| `POST /queues/:id/enqueue` | Add `{ track }` or `{ tracks }` (pass `next: true` for priority insert) |
| `GET /queues/:id/stream` | Stream a queue continuously (`?smooth=1` supported, counted in `maxConcurrentStreams`) |
| `DELETE /queues/:id` | Destroy a managed queue |

---

## 8. Core Security Architecture

In addition to `ProfileStore` encryption and HTTP fail-closed guards, the rest of `ytdlm` enforces defense-in-depth (see [`SECURITY.md`](../SECURITY.md) for the vulnerability disclosure policy):

- **Zero `child_process` and zero external npm dependencies** in `src/` and `bin/`.
- **Isolated V8 VM sandbox (`src/decipher.js`)**: YouTube's `base.js` challenge runs purely in memory with `codeGeneration: { strings: false }` and `microtaskMode: 'afterEvaluate'`, blocking host realm access and disk writes.
- **Redirect-aware SSRF allowlist (`src/http-safe.js`, `src/protobuf.js`)**: Outbound API, media, subtitle, livestream, and SABR Part 43 redirect URLs must use HTTPS on allowlisted YouTube/Google media hosts—private, loopback, and link-local addresses are blocked.
- **Path-traversal & CLI flag-injection guards**: Output templates strip path separators and `..` sequences; SDKs separate positional targets with `--` and reject control characters or leading `-` on option values.
