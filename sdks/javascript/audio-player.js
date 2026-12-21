'use strict';

/**
 * Node.js Audio Player Example using `ytdlm`
 * ==========================================
 * Demonstrates the core Node.js streaming and management APIs:
 * 1. `AudioQueue` — unlimited or bounded FIFO queue, auto-queue refill,
 *    and runtime toggling of personalized recommendations (`setPersonalized`).
 * 2. `streamQueue(..., { smooth: true })` — continuous audio streaming with
 *    smooth packet pacing and automatic `trackSkipped` handling for unplayable
 *    or age-restricted tracks.
 * 3. `watchLive(..., { smooth: true })` — gapless fMP4/AAC live stream listening.
 * 4. `ProfileStore` — encrypted multi-profile storage, user-to-profile mapping,
 *    and scoped `deleteOwnProfile` ownership enforcement.
 *
 * Usage:
 *   node sdks/javascript/audio-player.js queue <videoIdOrUrl> [moreTracks...]
 *   node sdks/javascript/audio-player.js live <liveVideoIdOrUrl>
 *   node sdks/javascript/audio-player.js profiles
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  AudioQueue,
  QueueManager,
  ProfileStore,
  PLAYABILITY_CODES,
  streamQueue,
  watchLive,
  normalizePlaybackSpeed,
} = require('../../src/index');

/**
 * Creates a configured AudioQueue demonstrating FIFO capping, unlimited mode,
 * and dynamic personalization toggling.
 */
function createSessionQueue(options = {}) {
  const queue = new AudioQueue({
    autoQueue: options.autoQueue ?? true,
    maxSize: options.maxSize ?? 25, // Set 0 or Infinity for an unlimited queue
    personalized: Boolean(options.personalized),
    userId: options.userId || null,
    profileId: options.profileId || null,
    profileStore: options.profileStore || null,
    skipLive: options.skipLive ?? true,
    prefetchNext: options.prefetchNext ?? true,
    tracks: options.tracks || [],
  });

  queue.on('enqueued', (added, { evicted = [], size } = {}) => {
    if (evicted.length > 0) {
      console.error(`[queue] FIFO evicted ${evicted.length} oldest item(s); size=${size}`);
    } else {
      console.error(`[queue] Enqueued ${added.length} item(s); size=${size}`);
    }
  });

  queue.on('autoQueued', items => {
    console.error(`[queue] Auto-queued ${items.length} related track(s)`);
  });

  return queue;
}

/**
 * Streams an AudioQueue continuously with smooth pacing and automatic skipping
 * for unplayable, unavailable, or age-restricted items.
 *
 * Pass `writable` (such as `process.stdout`, an FFmpeg stdin pipe, or a file
 * write stream) to consume the audio bytes.
 */
function playQueueToSink(queue, writable, options = {}) {
  const speed = normalizePlaybackSpeed(options.speed ?? 1.0);
  const audioStream = streamQueue(queue, {
    smooth: options.smooth !== false,
    speed,
    itag: options.itag,
    guest: options.guest,
    profileId: options.profileId,
    userId: options.userId,
    profileStore: options.profileStore,
    maxConsecutiveSkips: options.maxConsecutiveSkips ?? 15,
  });

  audioStream.on('trackStart', info => {
    console.error(
      `[player] Playing: ${info.title} (${info.author || 'Unknown'}) ` +
        `[${info.mode}, container=${info.container || 'webm'}]`
    );
  });

  audioStream.on('trackSkipped', skipped => {
    const loginHint =
      skipped.code === PLAYABILITY_CODES.AGE_RESTRICTED_LOGIN_REQUIRED ||
      skipped.requiresLogin
        ? ' (authenticated profile required)'
        : '';
    console.error(
      `[player] Skipped ${skipped.videoId || skipped.target}: ` +
        `${skipped.code} — ${skipped.reason}${loginHint}`
    );
  });

  audioStream.on('trackEnd', target => {
    console.error(`[player] Finished: ${target}`);
  });

  audioStream.on('error', err => {
    console.error(`[player] Stream error: ${err.message}`);
  });

  if (writable) {
    audioStream.pipe(writable);
  }
  return audioStream;
}

/**
 * Listens to a YouTube livestream as a gapless, smooth-paced fMP4/AAC byte stream.
 */
async function listenToLiveStream(urlOrQuery, writable, options = {}) {
  const liveStream = watchLive(urlOrQuery, {
    smooth: options.smooth !== false,
    profileId: options.profileId || null,
    userId: options.userId || null,
    profileStore: options.profileStore || null,
  });

  liveStream.on('liveSegment', ({ seq, bytes, totalBytes }) => {
    console.error(`[live] Segment #${seq}: +${bytes} B (total ${totalBytes} B)`);
  });

  liveStream.on('error', err => {
    console.error(`[live] Stream error: ${err.message}`);
  });

  const info = await liveStream.getInfo();
  console.error(
    `[live] Connected: ${info.title} (${info.author || 'Unknown'}) ` +
      `[itag=${info.itag}, mode=${info.mode}]`
  );

  if (writable) {
    liveStream.pipe(writable);
  }
  return { info, stream: liveStream };
}

/**
 * Demonstrates isolated ProfileStore workflows:
 * - Creating a profile, mapping a user to it (N:1), and enforcing single-profile locks
 * - Scoped self-service removal via `deleteOwnProfile` (prevents deleting another user's profile)
 */
async function demonstrateProfileWorkflow() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlm-demo-'));
  const store = new ProfileStore({
    configDir: tmpDir,
    masterKey: 'demo-only-master-key-change-me',
  });

  try {
    // In production, obtain tokens interactively via startProfileLogin() + completeProfileLogin().
    const aliceProfile = await store.createProfileFromTokens({
      profileId: 'alice_hq',
      label: 'Alice Primary',
      ownerUserId: 'user:alice',
      tokens: {
        access_token: 'demo_access_token_placeholder',
        refresh_token: 'demo_refresh_token_placeholder',
        expires_at: Date.now() + 3600 * 1000,
      },
    });

    await store.mapUserToProfile('user:alice', aliceProfile.id);
    await store.lockUserProfile('user:alice', aliceProfile.id);

    const profiles = await store.listProfiles();
    console.log('[profiles] Stored metadata (tokens are never returned):', profiles);

    // Scoped deletion enforces ownership: user:bob cannot delete user:alice's profile.
    try {
      await store.deleteOwnProfile('user:bob', aliceProfile.id, { revokeRemote: false });
    } catch (err) {
      console.log(`[profiles] Ownership guard rejected user:bob -> ${err.code}`);
    }

    // Owner self-deletion succeeds and automatically clears the user's mapping and lock.
    await store.deleteOwnProfile('user:alice', aliceProfile.id, { revokeRemote: false });
    console.log('[profiles] Owner deleted profile cleanly; remaining:', (await store.listProfiles()).length);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runCli() {
  const [mode = 'help', ...rest] = process.argv.slice(2);

  if (mode === 'profiles') {
    await demonstrateProfileWorkflow();
    return;
  }

  if (mode === 'live' && rest[0]) {
    const { stream } = await listenToLiveStream(rest[0], process.stdout, { smooth: true });
    process.on('SIGINT', () => stream.destroy());
    return;
  }

  if (mode === 'queue' && rest.length > 0) {
    const manager = new QueueManager();
    const queue = manager.create('main', {
      autoQueue: true,
      maxSize: 20, // Switch to 0 anytime with queue.setMaxSize(0) for unlimited mode
      personalized: false,
      tracks: rest,
    });

    // Toggle personalization or queue limits dynamically at runtime:
    queue.setPersonalized(false);
    queue.setMaxSize(0); // Unlimited queue capacity

    const audioStream = playQueueToSink(queue, process.stdout, { smooth: true });
    const shutdown = () => {
      audioStream.destroy();
      manager.close();
    };
    process.on('SIGINT', shutdown);
    audioStream.on('close', () => manager.close());
    return;
  }

  console.log('Usage:');
  console.log('  node sdks/javascript/audio-player.js queue <videoIdOrUrl> [moreTracks...]');
  console.log('  node sdks/javascript/audio-player.js live <liveVideoIdOrUrl>');
  console.log('  node sdks/javascript/audio-player.js profiles');
}

if (require.main === module) {
  runCli().catch(err => {
    console.error(`[audio-player] Fatal: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  createSessionQueue,
  playQueueToSink,
  listenToLiveStream,
  demonstrateProfileWorkflow,
};
