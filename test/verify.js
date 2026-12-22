'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const vm = require('vm');
const zlib = require('zlib');
const { createIsolatedVmContext } = require('../src/decipher');
const {
  pbWrapLengthDelimited,
  pbEncodeVarint,
  pbConcatChunks,
  pbParseMessage,
} = require('../src/protobuf');
const {
  isAllowedYouTubeMediaUrl,
  isDrcAudioFormat,
  isOriginalAudioFormat,
} = require('../src/video-downloader');
const {
  fetchValidated,
  fetchTextLargeHeaders,
  readResponseBytes,
  isAllowedYouTubeApiUrl,
  isAllowedThumbnailHost,
  isTransientNetworkError,
  isTransientHttpStatus,
} = require('../src/http-safe');
const { parseIsoBoxes, createSpliceState } = require('../src/watchlive');
const { parseArgs } = require('../bin/ytdlm');
const {
  streamAudio,
  streamQueue,
  getInfo,
  searchVideos,
  getRelatedVideos,
  resolveSabrContext,
  clearContextCache,
  getContextCacheStats,
  clearDecipherCache,
  getDecipherCacheStats,
  startServer,
  extractVideoId,
  sanitizeFilename,
  normalizePlaybackSpeed,
  buildAtempoFilter,
  downloadVideo,
  listFormats,
  formatFormatsTable,
  getSubtitles,
  getPlaylist,
  parseChapters,
  parseFormatExpression,
  pickVideoFormat,
  pickAudioFormat,
  renderOutputTemplate,
  parsePlaylistItems,
  formatJson3ToSrt,
  formatJson3ToVtt,
  ProfileStore,
  SqliteAdapter,
  EncryptedFileAdapter,
  ProfileStoreError,
  PROFILE_ERROR_CODES,
  isSqliteAvailable,
  SmoothStreamPacer,
  createSmoothStream,
  pipeSmooth,
  AudioQueue,
  QueueManager,
  createAudioQueue,
  createQueueManager,
  watchLive,
  watchlive,
  resolveLiveContext,
  parseLiveFmp4Segment,
  OpusFrameCache,
  OpusFrameStream,
  createOpusFrameStream,
  createOpusFramesWireTransform,
  extractOpusFramesFromCluster,
  encodeOpusWireFrame,
  encodeOpusKeepalive,
  encodeOpusControlFrame,
  parseOpusWireFrames,
  OPUS_FRAMES_CONTENT_TYPE,
  OPUS_FRAME_CONTROL,
  PlayabilityError,
  PLAYABILITY_CODES,
  classifyPlayability,
  muxer,
  protobuf,
  webm,
} = require('../src/index');

function parseVerifyCliArgs(argv) {
  const opts = {
    offline: false,
    live: false,
    profileId: null,
    userId: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--offline') {
      opts.offline = true;
    } else if (arg === '--live') {
      opts.live = true;
    } else if (arg === '--profile-id') {
      const next = argv[++i];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --profile-id');
      }
      opts.profileId = next;
    } else if (arg.startsWith('--profile-id=')) {
      const val = arg.slice('--profile-id='.length);
      if (!val) throw new Error('Missing value for --profile-id');
      opts.profileId = val;
    } else if (arg === '--user-id') {
      const next = argv[++i];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --user-id');
      }
      opts.userId = next;
    } else if (arg.startsWith('--user-id=')) {
      const val = arg.slice('--user-id='.length);
      if (!val) throw new Error('Missing value for --user-id');
      opts.userId = val;
    }
  }
  return opts;
}

const unhandledRejections = [];
process.on('unhandledRejection', reason => {
  unhandledRejections.push(reason);
});

async function runOfflineUnitTests() {
  console.log('=== [0/5] Running Deterministic Offline Engine Tests (Protobuf / UMP / WebM / ProfileStore / Smooth / Queue / WatchLive / Security) ===');
  const fmtMsg = protobuf.buildFormatIdMsg(251, '1700000000000000');
  assert(fmtMsg && fmtMsg.length > 4, 'Expected valid FormatId protobuf bytes');

  const clientInfoMsg = protobuf.buildClientInfoMsg('7.20260728.17.00', 'en', 'US', 85);
  const abrPayload = protobuf.buildAbrRequestBytes(
    {
      fmtMsg,
      ustreamerBytes: new Uint8Array([0x08, 0x01]),
      clientInfoMsg,
      hasInit: false,
    },
    15000
  );
  assert(abrPayload && abrPayload.length > 10, 'Expected valid ABR protobuf payload');

  const assembler = new webm.WebmClusterAssembler({ retainClusters: false });
  assert.strictEqual(assembler.retainClusters, false);

  // Playback speed normalization & atempo filter decomposition (0.10x to 4.00x)
  assert.strictEqual(normalizePlaybackSpeed('0,10'), 0.1);
  assert.strictEqual(normalizePlaybackSpeed('0,11'), 0.11);
  assert.strictEqual(normalizePlaybackSpeed(0.05), 0.1);
  assert.strictEqual(normalizePlaybackSpeed(1.256), 1.26);
  assert.strictEqual(normalizePlaybackSpeed(4.0), 4.0);
  assert.strictEqual(normalizePlaybackSpeed(9.5), 4.0);
  assert.strictEqual(buildAtempoFilter('0,10'), 'atempo=0.5,atempo=0.5,atempo=0.5,atempo=0.8');
  assert.strictEqual(buildAtempoFilter('0,11'), 'atempo=0.5,atempo=0.5,atempo=0.5,atempo=0.88');
  assert.strictEqual(buildAtempoFilter(1.25), 'atempo=1.25');
  assert.strictEqual(buildAtempoFilter(4.0), 'atempo=2.0,atempo=2');
  assert.strictEqual(
    buildAtempoFilter('1,25', { preservePitch: false }),
    'asetrate=60000,aresample=48000'
  );
  assert.strictEqual(
    buildAtempoFilter('0,10', { preservePitch: false }),
    'asetrate=4800,aresample=48000'
  );

  // Video ID extractor tests
  assert.strictEqual(extractVideoId('aqz-KE-bpKQ'), 'aqz-KE-bpKQ');
  assert.strictEqual(extractVideoId('https://www.youtube.com/watch?v=aqz-KE-bpKQ'), 'aqz-KE-bpKQ');
  assert.strictEqual(extractVideoId('https://music.youtube.com/watch?v=aqz-KE-bpKQ&feature=share'), 'aqz-KE-bpKQ');
  assert.strictEqual(extractVideoId('https://youtu.be/aqz-KE-bpKQ?t=10'), 'aqz-KE-bpKQ');
  assert.strictEqual(extractVideoId('youtu.be/aqz-KE-bpKQ'), 'aqz-KE-bpKQ');
  assert.strictEqual(extractVideoId('https://www.youtube.com/shorts/aqz-KE-bpKQ'), 'aqz-KE-bpKQ');
  assert.strictEqual(extractVideoId('https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ'), 'aqz-KE-bpKQ');

  // Security: Zero child_process/async_hooks/AbortSignal.any across src/ and bin/, zero transcode.js, zero long string literals
  assert(!fs.existsSync(path.join(__dirname, '../src/transcode.js')), 'src/transcode.js must not exist');
  for (const dir of ['src', 'bin']) {
    const dirPath = path.join(__dirname, '..', dir);
    for (const file of fs.readdirSync(dirPath)) {
      if (!file.endsWith('.js') && !file.endsWith('.mjs')) continue;
      const content = fs.readFileSync(path.join(dirPath, file), 'utf8');
      assert(!content.includes('child_process'), `${dir}/${file} must not reference child_process`);
      assert(!content.includes('async_hooks'), `${dir}/${file} must not reference async_hooks`);
      assert(!content.includes('AbortSignal.any'), `${dir}/${file} must not reference AbortSignal.any (Node 18 compat)`);
      const lines = content.split('\n');
      lines.forEach((line, idx) => {
        const matches = line.match(/(['"`])(?:(?=(\\?))\2.)*?\1/g);
        if (matches) {
          for (const lit of matches) {
            assert(lit.length <= 60, `${dir}/${file}:${idx + 1} has string literal length ${lit.length} > 60`);
          }
        }
      });
    }
  }

  // Security & Socket.dev hygiene: innertube.js must not contain base64 credentials or duplicate OAuth/config env reads
  const innertubeSrc = fs.readFileSync(path.join(__dirname, '../src/innertube.js'), 'utf8');
  assert(!innertubeSrc.includes("Buffer.from('ODYxNTU2NzA4NDU0"), 'innertube.js should not contain base64 credentials');
  assert(!innertubeSrc.includes('YTDLM_OAUTH_CLIENT_ID'), 'innertube.js must import TV_OAUTH from profile-store');
  assert(!innertubeSrc.includes('YTDLM_OAUTH_CLIENT_SECRET'), 'innertube.js must import TV_OAUTH from profile-store');
  assert(!innertubeSrc.includes('YTDLM_CONFIG_DIR'), 'innertube.js must import getDefaultConfigDir from profile-store');
  assert(!innertubeSrc.includes('oauth2/device/code'), 'innertube.js must import OAUTH_DEVICE_CODE_URL from profile-store');
  assert(!innertubeSrc.includes('oauth2/token'), 'innertube.js must import OAUTH_TOKEN_URL from profile-store');

  // Security: Check that decipher.js does not use fs/os.tmpdir or expose host Function
  const decipherSrc = fs.readFileSync(path.join(__dirname, '../src/decipher.js'), 'utf8');
  assert(!decipherSrc.includes("require('fs')"), 'decipher.js should not write temp files');
  assert(!decipherSrc.includes('tmpdir'), 'decipher.js should not use os.tmpdir');
  assert(decipherSrc.includes('codeGeneration'), 'decipher.js must restrict VM codeGeneration');

  // Security: Pure-realm VM isolation (no host Function escape, no string codegen)
  const vmCtx = createIsolatedVmContext();
  assert.notStrictEqual(
    vm.runInContext('this.constructor.constructor', vmCtx),
    Function,
    'VM must not expose host Function constructor'
  );
  assert.notStrictEqual(
    vm.runInContext('atob.constructor', vmCtx),
    Function,
    'VM shims must not expose host Function constructor'
  );
  assert.strictEqual(vm.runInContext('typeof process', vmCtx), 'undefined');
  assert.throws(
    () => vm.runInContext('new Function("return 1")()', vmCtx),
    { name: 'EvalError' }
  );

  // Security: CLI `--` option terminator blocks flag injection & supports hyphen video IDs
  const parsedInject = parseArgs(['stream', '-f', '251', '-o', '-', '-q', '--', '-o', '/tmp/pwned']);
  assert.strictEqual(parsedInject.command, 'stream');
  assert.strictEqual(parsedInject.output, '-');
  assert.deepStrictEqual(parsedInject.positional, ['-o', '/tmp/pwned']);
  const parsedHyphenId = parseArgs(['info', '-f', '251', '--', '-2RAq5o5pwc']);
  assert.strictEqual(parsedHyphenId.command, 'info');
  assert.deepStrictEqual(parsedHyphenId.positional, ['-2RAq5o5pwc']);

  // Security: SabrRedirect strict hostname & scheme allowlist
  assert.strictEqual(
    protobuf.isAllowedSabrRedirectUrl('https://rr1---sn-oxun-h55e.googlevideo.com/videoplayback?expire=1'),
    true
  );
  assert.strictEqual(
    protobuf.isAllowedSabrRedirectUrl('https://redirector.googlevideo.com/videoplayback?id=abc'),
    true
  );
  for (const badUrl of [
    'http://rr1.googlevideo.com/videoplayback?a=1',
    'https://127.0.0.1/videoplayback?a=1',
    'https://evil.com/videoplayback?a=1',
    'https://evil-googlevideo.com/videoplayback?a=1',
    'https://.googlevideo.com/videoplayback?a=1',
    'https://rr1.googlevideo.com:8443/videoplayback?a=1',
    'https://user:pass@rr1.googlevideo.com/videoplayback?a=1',
    'https://rr1.googlevideo.com/otherpath?a=1',
  ]) {
    assert.strictEqual(protobuf.isAllowedSabrRedirectUrl(badUrl), false, `Should reject ${badUrl}`);
  }
  const makeRedirectUmp = url => {
    const pb = pbWrapLengthDelimited(1, new TextEncoder().encode(url));
    return new Uint8Array([43, pb.length, ...pb]);
  };
  const evilDemux = protobuf.demuxUmp(makeRedirectUmp('https://evil.com/videoplayback?a=1'), 251);
  assert.strictEqual(evilDemux.redirectUrl, null);
  assert.strictEqual(evilDemux.sabrError, true);
  const okRedirect = 'https://rr1.googlevideo.com/videoplayback?a=1';
  const okDemux = protobuf.demuxUmp(makeRedirectUmp(okRedirect), 251);
  assert.strictEqual(okDemux.redirectUrl, okRedirect);
  assert.strictEqual(okDemux.sabrError, null);

  // Security: HTTP Server hardening (default no-CORS, port:0 binding, 405, 414, track cap, timing-safe API key, security headers, 500 masking, IPv6, DoS fix)
  await assert.rejects(
    () => startServer({ port: 0, host: '127.0.0.1', corsOrigin: 'http://a\r\nX-Injected: 1' }),
    /Invalid corsOrigin/
  );

  // Offline createSabrAudioStream pre-init destroy must never trigger UnhandledPromiseRejection (empty query stays 100% offline)
  const preInitAborted = streamAudio('', { guest: true });
  preInitAborted.on('error', () => {});
  preInitAborted.destroy();
  await new Promise(r => setImmediate(r));
  assert.strictEqual(unhandledRejections.length, 0, 'Pre-init stream destroy must not emit unhandledRejection');

  const defaultSrv = await startServer({ port: 0, host: '127.0.0.1' });
  try {
    assert(defaultSrv.port > 0 && defaultSrv.port === defaultSrv.server.address().port);
    assert.strictEqual(defaultSrv.url, `http://127.0.0.1:${defaultSrv.port}`);
    const hRes = await fetch(`${defaultSrv.url}/health`);
    assert.strictEqual(hRes.status, 200);
    assert.strictEqual(hRes.headers.get('access-control-allow-origin'), null);
    assert.strictEqual(hRes.headers.get('vary'), null);
    assert.strictEqual(hRes.headers.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(hRes.headers.get('x-frame-options'), 'DENY');
    assert.strictEqual(hRes.headers.get('referrer-policy'), 'no-referrer');
    assert(
      (hRes.headers.get('content-security-policy') || '').includes("default-src 'none'"),
      'Expected CSP containing default-src none'
    );
    assert.strictEqual(hRes.headers.get('cache-control'), 'no-store');
    const hJson = await hRes.json();
    assert.strictEqual(hJson.ok, true);
    assert.strictEqual(hJson.version, '1.4.0');
    assert.strictEqual(hJson.activeStreams, 0);
    assert(hJson.maxConcurrentStreams > 0 && hJson.memoryRssBytes > 0);
    assert(hJson.cacheStats && hJson.cacheStats.context && hJson.cacheStats.decipher, '/health must include cacheStats');

    // GET /metrics must stay 100% lazy (profiles === null when ProfileStore was never accessed)
    const metRes = await fetch(`${defaultSrv.url}/metrics`);
    assert.strictEqual(metRes.status, 200);
    const metJson = await metRes.json();
    assert.strictEqual(metJson.ok, true);
    assert.strictEqual(metJson.activeStreams, 0);
    assert(metJson.memoryRssBytes > 0 && metJson.heapUsedBytes > 0);
    assert(metJson.cacheStats && metJson.cacheStats.context && metJson.cacheStats.decipher);
    assert.strictEqual(metJson.profiles, null, 'GET /metrics must not initialize ProfileStore when unused');
    assert.strictEqual(metJson.activeQueues, 0);

    // Admin routes remain fail-closed (404) when allowMutations is false
    assert.strictEqual((await fetch(`${defaultSrv.url}/users/user_alice/profile`)).status, 404);
    assert.strictEqual((await fetch(`${defaultSrv.url}/profiles/prof_alice/health`)).status, 404);

    // Format parameter validation & single-track constraint for opus-frames
    const badFmtRes = await fetch(`${defaultSrv.url}/stream?v=aqz-KE-bpKQ&format=invalid`);
    assert.strictEqual(badFmtRes.status, 400);
    const multiOpusRes = await fetch(`${defaultSrv.url}/stream?v=a,b&format=opus-frames`);
    assert.strictEqual(multiOpusRes.status, 400);

    const postRes = await fetch(`${defaultSrv.url}/info?v=aqz-KE-bpKQ`, { method: 'POST' });
    assert.strictEqual(postRes.status, 405);
    const delRes = await fetch(`${defaultSrv.url}/profiles/prof1`, { method: 'DELETE' });
    assert.strictEqual(delRes.status, 405);

    const manyTracks = Array.from({ length: 51 }, (_, i) => `vid${i}`).join(',');
    const capRes = await fetch(`${defaultSrv.url}/stream?v=${encodeURIComponent(manyTracks)}`);
    assert.strictEqual(capRes.status, 400);

    const longRes = await fetch(`${defaultSrv.url}/info?v=${'a'.repeat(4100)}`);
    assert.strictEqual(longRes.status, 414);

    // Deterministic offline 500 error masking check (must not leak raw error/stack/paths)
    const maskedErrRes = await fetch(`${defaultSrv.url}/playlist?list=invalid_not_a_playlist`);
    assert.strictEqual(maskedErrRes.status, 500);
    const maskedErrBody = await maskedErrRes.text();
    assert.deepStrictEqual(JSON.parse(maskedErrBody), { error: 'Internal Server Error' });
    assert(!maskedErrBody.includes('Invalid playlist'), '500 response must mask raw error details');
    assert(!maskedErrBody.includes('src/') && !maskedErrBody.includes('src\\') && !maskedErrBody.includes('at '));
  } finally {
    await defaultSrv.close();
  }

  const authSrv = await startServer({
    port: 0,
    host: '127.0.0.1',
    apiKey: 'test-secret-key',
    corsOrigin: 'http://localhost:3000',
  });
  try {
    const noKeyRes = await fetch(`${authSrv.url}/health`);
    assert.strictEqual(noKeyRes.status, 401);
    const noKeyMetrics = await fetch(`${authSrv.url}/metrics`);
    assert.strictEqual(noKeyMetrics.status, 401);
    const badLenKeyRes = await fetch(`${authSrv.url}/health`, {
      headers: { 'X-API-Key': 'short' },
    });
    assert.strictEqual(badLenKeyRes.status, 401);
    const okKeyRes = await fetch(`${authSrv.url}/health`, {
      headers: { 'X-API-Key': 'test-secret-key' },
    });
    assert.strictEqual(okKeyRes.status, 200);
    assert.strictEqual(okKeyRes.headers.get('access-control-allow-origin'), 'http://localhost:3000');
    assert.strictEqual(okKeyRes.headers.get('vary'), 'Origin');
    const okKeyMetrics = await fetch(`${authSrv.url}/metrics`, {
      headers: { 'X-API-Key': 'test-secret-key' },
    });
    assert.strictEqual(okKeyMetrics.status, 200);
    const bearerRes = await fetch(`${authSrv.url}/health`, {
      headers: { Authorization: 'Bearer test-secret-key' },
    });
    assert.strictEqual(bearerRes.status, 200);
  } finally {
    await authSrv.close();
  }

  // IPv6 host bracketing check
  try {
    const ipv6Srv = await startServer({ port: 0, host: '::1' });
    try {
      assert.strictEqual(ipv6Srv.url, `http://[::1]:${ipv6Srv.port}`);
      const ipv6Res = await fetch(`${ipv6Srv.url}/health`);
      assert.strictEqual(ipv6Res.status, 200);
    } finally {
      await ipv6Srv.close();
    }
  } catch (e) {
    if (e.code !== 'EADDRNOTAVAIL' && e.code !== 'EAFNOSUPPORT') throw e;
  }

  // Security: SSRF host allowlist tightening & redirect/size-capped fetchValidated
  assert.strictEqual(isAllowedYouTubeMediaUrl('https://1.2.3.4.bc.googleusercontent.com/x.jpg'), false);
  assert.strictEqual(isAllowedYouTubeMediaUrl('https://evil.googleusercontent.com/x.jpg'), false);
  assert.strictEqual(isAllowedYouTubeMediaUrl('https://i.ytimg.com/vi/abc/hqdefault.jpg'), true);
  assert.strictEqual(isAllowedYouTubeMediaUrl('https://yt3.googleusercontent.com/abc'), true);
  assert.strictEqual(isAllowedYouTubeMediaUrl('https://lh3.googleusercontent.com/abc'), true);
  assert.strictEqual(isAllowedThumbnailHost('1.2.3.4.bc.googleusercontent.com'), false);
  assert.strictEqual(isAllowedThumbnailHost('yt3.googleusercontent.com'), true);
  assert.strictEqual(isAllowedYouTubeApiUrl('https://www.youtube.com/youtubei/v1/player'), true);
  assert.strictEqual(isAllowedYouTubeApiUrl('http://www.youtube.com/youtubei/v1/player'), false);

  let xOriginSeenAuth = 'UNSET';
  let xOriginSeenProxy = 'UNSET';
  let xOriginSeenCookie = 'UNSET';
  const mockHttp2 = http.createServer((req, res) => {
    xOriginSeenAuth = req.headers['authorization'] || null;
    xOriginSeenProxy = req.headers['proxy-authorization'] || null;
    xOriginSeenCookie = req.headers['cookie'] || null;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('hop2-ok');
  });
  await new Promise(resolve => mockHttp2.listen(0, '127.0.0.1', resolve));
  const mockHttp2Port = mockHttp2.address().port;
  const gzipHello = zlib.gzipSync(Buffer.from('gzip-decompressed-ok'));
  const gzipBomb = zlib.gzipSync(Buffer.alloc(2 * 1024 * 1024, 0x41));

  const mockHttp = http.createServer((req, res) => {
    if (req.url === '/redir') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
    } else if (req.url === '/redir-xorigin') {
      res.writeHead(302, { Location: `http://127.0.0.1:${mockHttp2Port}/dest` });
      res.end();
    } else if (req.url === '/large-hdr') {
      const hdrs = { 'Content-Type': 'text/plain' };
      for (let i = 0; i < 30; i++) hdrs[`X-Big-${i}`] = 'v'.repeat(1000);
      res.writeHead(200, hdrs);
      res.end('large-headers-ok');
    } else if (req.url === '/gzip') {
      res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Type': 'text/plain' });
      res.end(gzipHello);
    } else if (req.url === '/zipbomb') {
      res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Type': 'text/plain' });
      res.end(gzipBomb);
    } else if (req.url === '/big') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.alloc(2048, 0x41));
    } else {
      res.writeHead(200);
      res.end('ok');
    }
  });
  await new Promise(resolve => mockHttp.listen(0, '127.0.0.1', resolve));
  try {
    const mockBase = `http://127.0.0.1:${mockHttp.address().port}`;
    const allowLocal = u => u.startsWith('http://127.0.0.1:');
    await assert.rejects(
      () => fetchValidated(`${mockBase}/redir`, {}, u => u.startsWith(mockBase)),
      /Blocked redirect URL/
    );
    const bigResp = await fetch(`${mockBase}/big`);
    await assert.rejects(
      () => readResponseBytes(bigResp, 1024),
      /Response exceeds size limit/
    );

    // fetchTextLargeHeaders: >24KB headers pass at 65536 & fail at 16384, gzip, zip-bomb cap, SSRF & cross-origin stripping
    const largeHdrRes = await fetchTextLargeHeaders(`${mockBase}/large-hdr`, allowLocal, {
      maxHeaderSize: 65536,
      timeoutMs: 5000,
    });
    assert.strictEqual(largeHdrRes.ok, true);
    assert.strictEqual(largeHdrRes.text, 'large-headers-ok');
    await assert.rejects(
      () => fetchTextLargeHeaders(`${mockBase}/large-hdr`, allowLocal, {
        maxHeaderSize: 16384,
        timeoutMs: 5000,
      }),
      err => err && (err.code === 'HPE_HEADER_OVERFLOW' || /header/i.test(err.message))
    );
    const gzRes = await fetchTextLargeHeaders(`${mockBase}/gzip`, allowLocal, { timeoutMs: 5000 });
    assert.strictEqual(gzRes.text, 'gzip-decompressed-ok');
    await assert.rejects(
      () => fetchTextLargeHeaders(`${mockBase}/zipbomb`, allowLocal, { maxBytes: 4096, timeoutMs: 5000 }),
      /Response exceeds size limit/
    );
    await assert.rejects(
      () => fetchTextLargeHeaders(`${mockBase}/redir`, allowLocal, { timeoutMs: 5000 }),
      /Blocked redirect URL/
    );
    const xOriginRes = await fetchTextLargeHeaders(`${mockBase}/redir-xorigin`, allowLocal, {
      headers: {
        Authorization: 'Bearer secret-token',
        'Proxy-Authorization': 'Basic secret-proxy',
        Cookie: 'sid=secret-cookie',
      },
      timeoutMs: 5000,
    });
    assert.strictEqual(xOriginRes.text, 'hop2-ok');
    assert.strictEqual(xOriginSeenAuth, null, 'Authorization must be stripped on cross-origin redirect');
    assert.strictEqual(xOriginSeenProxy, null, 'Proxy-Authorization must be stripped on cross-origin redirect');
    assert.strictEqual(xOriginSeenCookie, null, 'Cookie must be stripped on cross-origin redirect');
  } finally {
    if (typeof mockHttp.closeAllConnections === 'function') mockHttp.closeAllConnections();
    if (typeof mockHttp2.closeAllConnections === 'function') mockHttp2.closeAllConnections();
    await new Promise(resolve => mockHttp.close(resolve));
    await new Promise(resolve => mockHttp2.close(resolve));
  }

  // Transient HTTP & network error classification unit checks
  for (const s of [408, 429, 500, 502, 503, 504]) {
    assert.strictEqual(isTransientHttpStatus(s), true, `Expected HTTP ${s} to be transient`);
  }
  for (const s of [200, 400, 401, 403, 404, 422]) {
    assert.strictEqual(isTransientHttpStatus(s), false, `Expected HTTP ${s} not to be transient`);
  }
  assert.strictEqual(isTransientNetworkError(Object.assign(new Error('x'), { code: 'ENETUNREACH' })), true);
  assert.strictEqual(isTransientNetworkError(Object.assign(new Error('x'), { code: 'HPE_HEADER_OVERFLOW' })), true);
  assert.strictEqual(isTransientNetworkError(Object.assign(new Error('x'), { code: 'UND_ERR_CONNECT_TIMEOUT' })), true);
  assert.strictEqual(isTransientNetworkError(Object.assign(new Error('x'), { name: 'TimeoutError' })), true);
  assert.strictEqual(isTransientNetworkError(new Error('fetch failed')), true);
  assert.strictEqual(
    isTransientNetworkError(new AggregateError([Object.assign(new Error('net'), { code: 'ECONNRESET' })], 'agg')),
    true
  );
  const cyclicErr = new Error('permanent error');
  cyclicErr.cause = cyclicErr;
  assert.strictEqual(isTransientNetworkError(cyclicErr), false);

  // Format expression parser (yt-dlp compatible)
  assert.deepStrictEqual(parseFormatExpression('best'), {
    mode: 'video',
    quality: 'highest',
    includeAudio: true,
  });
  assert.deepStrictEqual(parseFormatExpression('highest'), {
    mode: 'video',
    quality: 'highest',
    includeAudio: true,
  });
  assert.deepStrictEqual(parseFormatExpression('4k'), {
    mode: 'video',
    quality: '2160p',
    includeAudio: true,
  });
  assert.deepStrictEqual(parseFormatExpression('1080p'), {
    mode: 'video',
    quality: '1080p',
    includeAudio: true,
  });
  const exprMaxH = parseFormatExpression('bestvideo[height<=1080]+bestaudio');
  assert.strictEqual(exprMaxH.mode, 'video');
  assert.strictEqual(exprMaxH.maxHeight, 1080);
  assert.strictEqual(exprMaxH.includeAudio, true);
  const exprMp4 = parseFormatExpression('bestvideo[ext=mp4]+bestaudio[ext=m4a]');
  assert.strictEqual(exprMp4.mode, 'video');
  assert.strictEqual(exprMp4.container, 'mp4');
  assert.strictEqual(exprMp4.includeAudio, true);
  const expr248 = parseFormatExpression('248+251');
  assert.strictEqual(expr248.mode, 'video');
  assert.strictEqual(expr248.videoItag, 248);
  assert.strictEqual(expr248.audioItag, 251);
  assert.strictEqual(expr248.includeAudio, true);
  const expr315 = parseFormatExpression('315+774');
  assert.strictEqual(expr315.mode, 'video');
  assert.strictEqual(expr315.videoItag, 315);
  assert.strictEqual(expr315.audioItag, 774);
  assert.strictEqual(expr315.includeAudio, true);
  assert.strictEqual(parseFormatExpression('bestaudio').mode, 'audio');
  assert.deepStrictEqual(parseFormatExpression('251'), {
    mode: 'audio',
    audioItag: 251,
    includeAudio: true,
  });
  assert.deepStrictEqual(parseFormatExpression('774'), {
    mode: 'audio',
    audioItag: 774,
    includeAudio: true,
  });
  assert.deepStrictEqual(parseFormatExpression('worst'), {
    mode: 'video',
    quality: 'worst',
    includeAudio: true,
  });

  // Video format picker (highest height+fps, Premium 356/616 priority, maxHeight, container, worst)
  const sampleVideoFmts = [
    { itag: 315, height: 2160, fps: 60, bitrate: 18000000, mimeType: 'video/webm; codecs="vp9"', qualityLabel: '2160p60' },
    { itag: 313, height: 2160, fps: 30, bitrate: 12000000, mimeType: 'video/webm; codecs="vp9"', qualityLabel: '2160p' },
    { itag: 248, height: 1080, fps: 30, bitrate: 2500000, mimeType: 'video/webm; codecs="vp9"', qualityLabel: '1080p' },
    { itag: 137, height: 1080, fps: 30, bitrate: 2800000, mimeType: 'video/mp4; codecs="avc1.640028"', qualityLabel: '1080p' },
    { itag: 356, height: 1080, fps: 30, bitrate: 4800000, mimeType: 'video/mp4; codecs="vp09.00.40.08"', qualityLabel: '1080p Premium' },
    { itag: 247, height: 720, fps: 30, bitrate: 1100000, mimeType: 'video/webm; codecs="vp9"', qualityLabel: '720p' },
    { itag: 134, height: 360, fps: 30, bitrate: 400000, mimeType: 'video/mp4; codecs="avc1.4d401e"', qualityLabel: '360p' },
  ];
  assert.strictEqual(pickVideoFormat(sampleVideoFmts).itag, 315);
  assert.strictEqual(pickVideoFormat(sampleVideoFmts, { maxHeight: 1080, preferPremium: true }).itag, 356);
  assert.strictEqual(pickVideoFormat(sampleVideoFmts, { maxHeight: 1080, preferPremium: false }).itag, 248);
  const prem616Fmts = [
    { itag: 248, height: 1080, fps: 30, bitrate: 2500000, mimeType: 'video/webm; codecs="vp9"', qualityLabel: '1080p' },
    { itag: 616, height: 1080, fps: 30, bitrate: 4500000, mimeType: 'video/mp4; codecs="vp09.00.40.08"', qualityLabel: '1080p Premium' },
  ];
  assert.strictEqual(pickVideoFormat(prem616Fmts, { preferPremium: true }).itag, 616);
  assert.strictEqual(pickVideoFormat(prem616Fmts, { preferPremium: false }).itag, 248);
  assert.strictEqual(pickVideoFormat(sampleVideoFmts, { maxHeight: 1080, container: 'mp4', preferPremium: false }).itag, 137);
  assert.strictEqual(pickVideoFormat(sampleVideoFmts, { maxHeight: 1080, container: 'webm', preferPremium: false }).itag, 248);
  assert.strictEqual(pickVideoFormat(sampleVideoFmts, { quality: 'worst' }).itag, 134);

  // Audio format picker (Premium 774 > non-DRC 251 > DRC 251; Premium 141 > non-DRC 140; Original > auto-dub; explicit lang)
  const webmAudioFmts = [
    { itag: 251, bitrate: 130000, mimeType: 'audio/webm; codecs="opus"', xtags: 'drc=1:acont=original', audioTrack: { id: 'en.4', displayName: 'English (Original)' } },
    { itag: 251, bitrate: 135000, mimeType: 'audio/webm; codecs="opus"', xtags: 'acont=original', audioTrack: { id: 'en.4', displayName: 'English (Original)' } },
    { itag: 774, bitrate: 256000, mimeType: 'audio/webm; codecs="opus"', xtags: 'acont=original', audioTrack: { id: 'en.4', displayName: 'English (Original)' } },
    { itag: 251, bitrate: 135000, mimeType: 'audio/webm; codecs="opus"', xtags: 'acont=dubbed-auto', audioTrack: { id: 'vi.3', displayName: 'Vietnamese (auto-dubbed)', isAutoDubbed: true } },
  ];
  assert.strictEqual(pickAudioFormat(webmAudioFmts, { wantWebm: true, preferPremium: true }).itag, 774);
  const nonPremWebm = pickAudioFormat(webmAudioFmts, { wantWebm: true, preferPremium: false });
  assert.strictEqual(nonPremWebm.itag, 251);
  assert(!nonPremWebm.xtags.includes('drc'), 'Must prefer non-DRC 251 over DRC 251');
  assert.strictEqual(nonPremWebm.audioTrack.id, 'en.4');
  const onlyDrc251 = [webmAudioFmts[0]];
  assert.strictEqual(pickAudioFormat(onlyDrc251, { wantWebm: true }).itag, 251);
  const explicitVi = pickAudioFormat(webmAudioFmts, { wantWebm: true, audioTrack: 'vi' });
  assert.strictEqual(explicitVi.audioTrack.id, 'vi.3');
  const dubVsOrig = [
    { itag: 251, bitrate: 140000, mimeType: 'audio/webm; codecs="opus"', xtags: 'acont=dubbed-auto', audioTrack: { id: 'es.3', displayName: 'Spanish', isAutoDubbed: true, audioIsDefault: true } },
    { itag: 251, bitrate: 135000, mimeType: 'audio/webm; codecs="opus"', xtags: 'acont=original', audioTrack: { id: 'ja.4', displayName: 'Japanese original' } },
  ];
  assert.strictEqual(pickAudioFormat(dubVsOrig, { wantWebm: true }).audioTrack.id, 'ja.4');

  const mp4AudioFmts = [
    { itag: 140, bitrate: 128000, mimeType: 'audio/mp4; codecs="mp4a.40.2"', xtags: 'drc=1:acont=original' },
    { itag: 140, bitrate: 129000, mimeType: 'audio/mp4; codecs="mp4a.40.2"', xtags: 'acont=original' },
    { itag: 141, bitrate: 256000, mimeType: 'audio/mp4; codecs="mp4a.40.2"', xtags: 'acont=original' },
  ];
  assert.strictEqual(pickAudioFormat(mp4AudioFmts, { wantWebm: false, preferPremium: true }).itag, 141);
  const nonPremMp4 = pickAudioFormat(mp4AudioFmts, { wantWebm: false, preferPremium: false });
  assert.strictEqual(nonPremMp4.itag, 140);
  assert(!nonPremMp4.xtags.includes('drc'), 'Must prefer non-DRC 140 over DRC 140');

  // Output template rendering & path-traversal sanitization
  const renderedOk = renderOutputTemplate('%(playlist_index)s - %(title)s [%(resolution)s][%(id)s].%(ext)s', {
    playlistIndex: 3,
    title: 'Big Buck Bunny',
    resolution: '1080p60',
    videoId: 'aqz-KE-bpKQ',
    ext: 'webm',
  });
  assert.strictEqual(renderedOk, '3 - Big Buck Bunny [1080p60][aqz-KE-bpKQ].webm');
  const renderedEvil = renderOutputTemplate('%(title)s [%(id)s].%(ext)s', {
    title: '../../evil:name*?',
    videoId: 'aqz-KE-bpKQ',
    ext: 'mp4',
  });
  assert(!renderedEvil.includes('..'), `Template must strip '..': ${renderedEvil}`);
  assert(!renderedEvil.includes('/'), `Template must strip '/': ${renderedEvil}`);
  assert(!renderedEvil.includes('\\'), `Template must strip '\\\\': ${renderedEvil}`);
  assert(!/[:*?]/.test(renderedEvil), `Template must strip invalid filename chars: ${renderedEvil}`);

  // Chapters, Playlist Items, SRT & VTT formatters
  const chapters = parseChapters(
    '0:00 Intro\n(01:30) Main Demo\n[1:02:05] - Closing Remarks\nNot a chapter',
    4000
  );
  assert.strictEqual(chapters.length, 3);
  assert.deepStrictEqual(chapters[0], { title: 'Intro', startTimeSec: 0, endTimeSec: 90 });
  assert.deepStrictEqual(chapters[1], { title: 'Main Demo', startTimeSec: 90, endTimeSec: 3725 });
  assert.deepStrictEqual(chapters[2], { title: 'Closing Remarks', startTimeSec: 3725, endTimeSec: 4000 });
  assert.deepStrictEqual(parseChapters('0:00 Only one timestamp', 100), []);

  assert.deepStrictEqual(parsePlaylistItems(null, 4), [1, 2, 3, 4]);
  assert.deepStrictEqual(parsePlaylistItems('1-3, 5, 7:8, 2, 99', 10), [1, 2, 3, 5, 7, 8]);

  const sampleJson3 = {
    events: [
      { tStartMs: 1500, dDurationMs: 2250, segs: [{ utf8: 'Hello ' }, { utf8: 'world' }] },
      { tStartMs: 4000, dDurationMs: 500, segs: [{ utf8: '   ' }] },
      { tStartMs: 3661005, dDurationMs: 1000, segs: [{ utf8: 'Second cue' }] },
    ],
  };
  const srtOut = formatJson3ToSrt(sampleJson3);
  assert(srtOut.includes('1\n00:00:01,500 --> 00:00:03,750\nHello world'), `Unexpected SRT: ${srtOut}`);
  assert(srtOut.includes('2\n01:01:01,005 --> 01:01:02,005\nSecond cue'), `Unexpected SRT cue 2: ${srtOut}`);
  const vttOut = formatJson3ToVtt(sampleJson3);
  assert(vttOut.startsWith('WEBVTT\n\n'), `Unexpected VTT header: ${vttOut}`);
  assert(vttOut.includes('00:00:01.500 --> 00:00:03.750\nHello world'), `Unexpected VTT cue 1: ${vttOut}`);
  assert(vttOut.includes('01:01:01.005 --> 01:01:02.005\nSecond cue'), `Unexpected VTT cue 2: ${vttOut}`);

  // Track ABR request builder (video bitfield 2 + height vs audio bitfield 1) & demuxUmpTrack
  const videoFmtMsg = protobuf.buildFormatIdMsg(248, '1700000000000000');
  const videoAbr = protobuf.buildTrackAbrRequestBytes(
    {
      trackType: 'video',
      format: { height: 1080 },
      fmtMsg: videoFmtMsg,
      ustreamerBytes: new Uint8Array([0x08, 0x01]),
      clientInfoMsg,
      hasInit: false,
    },
    5000
  );
  const parsedVideoAbr = pbParseMessage(videoAbr);
  const vCsEntry = parsedVideoAbr.get(1)[0];
  const vCs = pbParseMessage(videoAbr, vCsEntry.valueOff, vCsEntry.valueOff + vCsEntry.valueLen);
  assert.strictEqual(Number(vCs.get(40)[0].value), 2, 'Video ABR must set bitfield 40 = 2');
  assert.strictEqual(Number(vCs.get(31)[0].value), 1080, 'Video ABR must include height in field 31');
  assert(parsedVideoAbr.has(17) && !parsedVideoAbr.has(16), 'Video ABR must select field 17');

  const audioAbr = protobuf.buildTrackAbrRequestBytes(
    {
      trackType: 'audio',
      format: { itag: 251 },
      fmtMsg,
      ustreamerBytes: new Uint8Array([0x08, 0x01]),
      clientInfoMsg,
      hasInit: false,
    },
    5000
  );
  const parsedAudioAbr = pbParseMessage(audioAbr);
  const aCsEntry = parsedAudioAbr.get(1)[0];
  const aCs = pbParseMessage(audioAbr, aCsEntry.valueOff, aCsEntry.valueOff + aCsEntry.valueLen);
  assert.strictEqual(Number(aCs.get(40)[0].value), 1, 'Audio ABR must set bitfield 40 = 1');
  assert(!aCs.has(31), 'Audio ABR must not set video height field 31');
  assert(parsedAudioAbr.has(16) && !parsedAudioAbr.has(17), 'Audio ABR must select field 16');

  // demuxUmpTrack: exact itag + xtags match, fMP4 ftyp init detection, and redirect allowlist
  const pbVarintField = (fn, val) => new Uint8Array([...pbEncodeVarint((fn << 3) | 0), ...pbEncodeVarint(val)]);
  const makeUmpPart = (type, payload) => new Uint8Array([type, payload.length, ...payload]);
  const makeTrackUmpSegment = (hid, itag, xtags, seq, payloadBytes) => {
    const fmt = protobuf.buildFormatIdMsg(itag, 0, xtags);
    const mh = pbConcatChunks([
      pbVarintField(1, hid),
      pbVarintField(3, itag),
      pbVarintField(9, seq),
      pbWrapLengthDelimited(13, fmt),
    ]);
    const dataPart = new Uint8Array([hid, ...payloadBytes]);
    return pbConcatChunks([makeUmpPart(20, mh), makeUmpPart(21, dataPart)]);
  };
  const ftypInitBytes = new Uint8Array([0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  const umpMix = pbConcatChunks([
    makeTrackUmpSegment(1, 251, 'acont=original', 1, new Uint8Array([0xaa, 0xbb])),
    makeTrackUmpSegment(2, 251, 'acont=dubbed-auto', 1, new Uint8Array([0xcc, 0xdd])),
    makeTrackUmpSegment(3, 137, '', 0, ftypInitBytes),
  ]);
  const matchOrig = protobuf.demuxUmpTrack(umpMix, 251, 'acont=original');
  assert.strictEqual(matchOrig.segments.length, 1);
  assert.strictEqual(matchOrig.segments[0].itag, 251);
  assert.deepStrictEqual(Array.from(matchOrig.segments[0].data), [0xaa, 0xbb]);
  const matchMp4Init = protobuf.demuxUmpTrack(umpMix, 137, null);
  assert.strictEqual(matchMp4Init.segments.length, 1);
  assert.strictEqual(matchMp4Init.segments[0].isInit, true, 'Must detect fMP4 ftyp init segment');
  const evilTrackDemux = protobuf.demuxUmpTrack(makeRedirectUmp('https://evil.com/videoplayback?a=1'), 248);
  assert.strictEqual(evilTrackDemux.redirectUrl, null);
  assert.strictEqual(evilTrackDemux.sabrError, true);
  const okTrackDemux = protobuf.demuxUmpTrack(makeRedirectUmp(okRedirect), 248);
  assert.strictEqual(okTrackDemux.redirectUrl, okRedirect);
  assert.strictEqual(okTrackDemux.sabrError, false);

  // Security & Bugfix regressions: Path traversal, Windows reserved names, ReDoS, xtags Base64, pbReadVarint boundary
  const safeCon = sanitizeFilename('CON.webm', '', 251, 'webm');
  assert.notStrictEqual(safeCon.toUpperCase(), 'CON.WEBM', `CON.webm must be prefixed: ${safeCon}`);
  assert.strictEqual(safeCon, '_CON.webm');
  assert.strictEqual(sanitizeFilename('NUL.live', '', 251, 'webm'), '_NUL.live.webm');
  assert.doesNotThrow(() => sanitizeFilename('test', '', 251, '[bad'));
  assert.strictEqual(sanitizeFilename('test', '', 251, '[bad'), 'test.opus');
  const safeTravExt = sanitizeFilename('test', '', 251, '../../pwn');
  assert.strictEqual(safeTravExt, 'test.opus');
  assert(!safeTravExt.includes('..') && !safeTravExt.includes('/'));

  const tplDotDot = renderOutputTemplate('./out/%(uploader)s%(title)s/file.%(ext)s', {
    author: '..',
    title: '..',
    ext: 'webm',
  });
  assert(!tplDotDot.includes('/../') && !tplDotDot.includes('\\..\\'), `Template produced /../: ${tplDotDot}`);
  assert(!tplDotDot.split(/[\\/]/).includes('..'), `Template has .. segment: ${tplDotDot}`);

  const tRedos0 = Date.now();
  const redosName = sanitizeFilename('a' + ' '.repeat(25000) + 'b');
  const redosMs = Date.now() - tRedos0;
  assert(redosMs < 200, `sanitizeFilename ReDoS regression: took ${redosMs}ms (>= 200ms)`);
  assert(redosName.endsWith('.opus'));

  // decodeXtagsText padded Base64 fix
  assert.strictEqual(isDrcAudioFormat({ xtags: 'ZHJjPTE=' }), true);
  assert.strictEqual(isOriginalAudioFormat({ xtags: 'YWNvbnQ9b3JpZ2luYWw=' }), true);

  // pbReadVarint sub-message boundary fix (truncated varint must not read past end)
  assert.strictEqual(pbParseMessage(new Uint8Array([0x08, 0x81, 0x02]), 0, 2), null);

  // Pure-JS muxer boundary & error handling (never throw on empty/invalid inputs)
  assert.strictEqual(muxer.parseWebmContainer(new Uint8Array(0)), null);
  assert.strictEqual(muxer.parseWebmContainer(new Uint8Array(24)), null);
  assert.strictEqual(muxer.muxWebmVideoAudio(new Uint8Array(0), new Uint8Array(0)).ok, false);
  assert.strictEqual(muxer.muxFmp4VideoAudio(new Uint8Array(0), new Uint8Array(0)).ok, false);
  assert.strictEqual(muxer.remuxWebmOpusToOggOpus(new Uint8Array([1, 2, 3])).ok, false);
  assert.strictEqual(muxer.finalizeWebmSingleTrack(new Uint8Array([1, 2, 3])).ok, false);

  // Muxer fMP4 truncated mvhd/mfhd bounds checks (no FourCC mutation, clean error/handling)
  const makeIsoTestBox = (type, payload) => {
    const out = new Uint8Array(8 + payload.length);
    new DataView(out.buffer).setUint32(0, out.length, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(payload, 8);
    return out;
  };
  const truncMvhdMp4 = pbConcatChunks([
    makeIsoTestBox('moov', pbConcatChunks([
      makeIsoTestBox('mvhd', new Uint8Array(4)),
      makeIsoTestBox('trak', new Uint8Array(0)),
    ])),
    makeIsoTestBox('moof', makeIsoTestBox('mfhd', new Uint8Array(8))),
    makeIsoTestBox('mdat', new Uint8Array(4)),
  ]);
  const truncMvhdBefore = Buffer.from(truncMvhdMp4).toString('hex');
  const truncMvhdRes = muxer.muxFmp4VideoAudio(truncMvhdMp4, truncMvhdMp4);
  assert.strictEqual(truncMvhdRes.ok, false, 'Truncated mvhd must return { ok: false }');
  assert.strictEqual(Buffer.from(truncMvhdMp4).toString('hex'), truncMvhdBefore, 'Input mvhd FourCC must not be mutated');

  const truncMfhdMp4 = pbConcatChunks([
    makeIsoTestBox('moov', pbConcatChunks([
      makeIsoTestBox('mvhd', new Uint8Array(100)),
      makeIsoTestBox('trak', new Uint8Array(0)),
    ])),
    makeIsoTestBox('moof', pbConcatChunks([
      makeIsoTestBox('mfhd', new Uint8Array(0)),
      makeIsoTestBox('traf', new Uint8Array(0)),
    ])),
    makeIsoTestBox('mdat', new Uint8Array(4)),
  ]);
  const truncMfhdRes = muxer.muxFmp4VideoAudio(truncMfhdMp4, truncMfhdMp4);
  if (truncMfhdRes.ok) {
    const outBuf = Buffer.from(truncMfhdRes.bytes);
    const firstTraf = outBuf.indexOf(Buffer.from('traf'));
    const secondTraf = firstTraf >= 0 ? outBuf.indexOf(Buffer.from('traf'), firstTraf + 4) : -1;
    assert(firstTraf >= 0 && secondTraf > firstTraf, 'Truncated mfhd must not overwrite sibling traf FourCC');
  } else {
    assert.strictEqual(truncMfhdRes.ok, false);
  }

  // Muxer WebM header-only finalizeWebmSingleTrack & unknown-size Cluster multi-cluster parsing
  const headerOnlyWebm = new Uint8Array([
    0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x42, 0x86, 0x81, 0x01,
    0x18, 0x53, 0x80, 0x67, 0xff,
    0x16, 0x54, 0xae, 0x6b, 0x88,
    0xae, 0x86, 0xd7, 0x81, 0x01, 0x83, 0x81, 0x02,
  ]);
  assert.strictEqual(muxer.finalizeWebmSingleTrack(headerOnlyWebm).ok, false);

  const twoUnknownSizeClustersWebm = pbConcatChunks([
    headerOnlyWebm,
    new Uint8Array([
      0x1f, 0x43, 0xb6, 0x75, 0xff,
      0xe7, 0x81, 0x00,
      0xa3, 0x85, 0x81, 0x00, 0x00, 0x80, 0xaa,
      0x1f, 0x43, 0xb6, 0x75, 0x8a,
      0xe7, 0x81, 0x14,
      0xa3, 0x85, 0x81, 0x00, 0x00, 0x80, 0xbb,
    ]),
  ]);
  const parsedUnknownCluster = muxer.parseWebmContainer(twoUnknownSizeClustersWebm);
  assert(parsedUnknownCluster && parsedUnknownCluster.blocks.length === 2, 'Unknown-size Cluster must not drop subsequent Clusters');
  assert.strictEqual(parsedUnknownCluster.blocks[0].timeMs, 0);
  assert.strictEqual(parsedUnknownCluster.blocks[1].timeMs, 20);

  // CLI parseArgs: new video/audio/formats/playlist/subs commands, yt-dlp flags, security/validation & backward compatibility
  const pServeDefaults = parseArgs(['serve']);
  assert.strictEqual(pServeDefaults.command, 'serve');
  assert.strictEqual(pServeDefaults.port, undefined);
  assert.strictEqual(pServeDefaults.host, undefined);
  assert.throws(() => parseArgs(['video', '-Q', '--guest', 'abc']), /Missing value/);
  assert.throws(() => parseArgs(['info', '-n', 'abc']), /Invalid integer/);
  assert.throws(() => parseArgs(['subs', '--sub-format', '../../pwn', 'abc']), /Invalid --sub-format/);
  const pStream258 = parseArgs(['stream', '-f', '258', '--', 'aqz-KE-bpKQ']);
  assert.strictEqual(pStream258.command, 'stream');
  assert.strictEqual(pStream258.itag, 258);
  assert.deepStrictEqual(pStream258.positional, ['aqz-KE-bpKQ']);
  const pVideo = parseArgs(['video', '-Q', '1080p', '--no-audio', '--write-subs', '--sub-langs', 'en,vi', '--', 'aqz-KE-bpKQ']);
  assert.strictEqual(pVideo.command, 'video');
  assert.strictEqual(pVideo.quality, '1080p');
  assert.strictEqual(pVideo.includeAudio, false);
  assert.strictEqual(pVideo.writeSubs, true);
  assert.deepStrictEqual(pVideo.subLangs, ['en', 'vi']);
  assert.deepStrictEqual(pVideo.positional, ['aqz-KE-bpKQ']);

  assert.strictEqual(parseArgs(['dl-video', 'aqz-KE-bpKQ']).command, 'video');
  const pAudio = parseArgs(['audio', '-x', '--ogg-opus', 'aqz-KE-bpKQ']);
  assert.strictEqual(pAudio.command, 'audio');
  assert.strictEqual(pAudio.audioOnly, true);
  assert.strictEqual(pAudio.remuxOggOpus, true);

  assert.strictEqual(parseArgs(['formats', 'aqz-KE-bpKQ']).command, 'formats');
  const pFlagF = parseArgs(['-F', 'aqz-KE-bpKQ']);
  assert.strictEqual(pFlagF.command, 'formats');
  assert.strictEqual(pFlagF.listFormats, true);

  const pPlaylist = parseArgs(['playlist', '--playlist-items', '1-3', '--download-archive', 'archive.txt', 'PL1234567890']);
  assert.strictEqual(pPlaylist.command, 'playlist');
  assert.strictEqual(pPlaylist.playlistItems, '1-3');
  assert.strictEqual(pPlaylist.downloadArchive, 'archive.txt');

  const pSubs = parseArgs(['subs', '--sub-format', 'vtt', 'jNQXAC9IVRw']);
  assert.strictEqual(pSubs.command, 'subs');
  assert.strictEqual(pSubs.subFormat, 'vtt');

  const pExtractX = parseArgs(['download', '-x', 'aqz-KE-bpKQ']);
  assert.strictEqual(pExtractX.command, 'download');
  assert.strictEqual(pExtractX.audioOnly, true);

  // Backward-compatibility CLI routing assertions
  const pCompatStream = parseArgs(['https://www.youtube.com/watch?v=aqz-KE-bpKQ', '-o', '-']);
  assert.strictEqual(pCompatStream.command, 'stream');
  assert.strictEqual(pCompatStream.output, '-');

  const pCompatDlAudio = parseArgs(['download', '-f', '251', '--', 'aqz-KE-bpKQ']);
  assert.strictEqual(pCompatDlAudio.command, 'download');
  assert.strictEqual(pCompatDlAudio.itag, 251);
  assert.strictEqual(pCompatDlAudio.formatExpr, '251');
  assert.deepStrictEqual(pCompatDlAudio.positional, ['aqz-KE-bpKQ']);

  // CLI parseArgs: watchlive, profile, map, queue commands & new flags
  const pWatchLive = parseArgs(['watchlive', '--smooth', '--profile', 'prof_1', '--user', 'u_1', '--', 'aqz-KE-bpKQ']);
  assert.strictEqual(pWatchLive.command, 'watchlive');
  assert.strictEqual(pWatchLive.smooth, true);
  assert.strictEqual(pWatchLive.profile, 'prof_1');
  assert.strictEqual(pWatchLive.user, 'u_1');
  assert.deepStrictEqual(pWatchLive.positional, ['aqz-KE-bpKQ']);

  const pProfList = parseArgs(['profile', 'list', '-j']);
  assert.strictEqual(pProfList.command, 'profile');
  assert.strictEqual(pProfList.json, true);
  assert.deepStrictEqual(pProfList.positional, ['list']);

  const pProfDelOwn = parseArgs(['profile', 'delete', '--owner', 'user_a', '--', 'prof_a']);
  assert.strictEqual(pProfDelOwn.command, 'profile');
  assert.strictEqual(pProfDelOwn.owner, 'user_a');
  assert.deepStrictEqual(pProfDelOwn.positional, ['delete', 'prof_a']);

  const pMapSet = parseArgs(['map', 'set', 'user_a', 'prof_a']);
  assert.strictEqual(pMapSet.command, 'map');
  assert.deepStrictEqual(pMapSet.positional, ['set', 'user_a', 'prof_a']);

  const pMapLock = parseArgs(['map', 'lock', 'user_a', 'prof_a']);
  assert.strictEqual(pMapLock.command, 'map');
  assert.deepStrictEqual(pMapLock.positional, ['lock', 'user_a', 'prof_a']);

  const pQueueRel = parseArgs(['queue', 'related', '-n', '10', '--no-personalized', 'aqz-KE-bpKQ']);
  assert.strictEqual(pQueueRel.command, 'queue');
  assert.strictEqual(pQueueRel.limit, 10);
  assert.strictEqual(pQueueRel.personalized, false);
  assert.deepStrictEqual(pQueueRel.positional, ['related', 'aqz-KE-bpKQ']);

  const pQueueStream = parseArgs([
    'queue', 'stream', '--smooth', '--max-size', '10', '--no-personalized', '--no-auto-queue', 'aqz-KE-bpKQ',
  ]);
  assert.strictEqual(pQueueStream.command, 'queue');
  assert.strictEqual(pQueueStream.smooth, true);
  assert.strictEqual(pQueueStream.maxSize, 10);
  assert.strictEqual(pQueueStream.personalized, false);
  assert.strictEqual(pQueueStream.autoQueue, false);
  assert.deepStrictEqual(pQueueStream.positional, ['stream', 'aqz-KE-bpKQ']);

  // CLI parseArgs: v1.4 flags (--guest-fallback, --opus-frames, --max-buffer-sec, --smooth-headroom, --smooth-max-speed, --max-retries, --allow-mutations)
  const pV14Stream = parseArgs([
    'stream', '--guest-fallback', '--opus-frames', '--max-buffer-sec', '120',
    '--smooth', '--smooth-headroom', '2.0', '--smooth-max-speed', '2.0',
    '--max-retries', '10', '--', 'aqz-KE-bpKQ',
  ]);
  assert.strictEqual(pV14Stream.command, 'stream');
  assert.strictEqual(pV14Stream.guestFallback, true);
  assert.strictEqual(pV14Stream.opusFrames, true);
  assert.strictEqual(pV14Stream.maxBufferSec, 120);
  assert.strictEqual(pV14Stream.smoothHeadroom, 2.0);
  assert.strictEqual(pV14Stream.smoothMaxSpeed, 2.0);
  assert.strictEqual(pV14Stream.maxRetries, 10);
  assert.deepStrictEqual(pV14Stream.positional, ['aqz-KE-bpKQ']);
  const pV14Serve = parseArgs(['serve', '--allow-mutations', '--guest-fallback']);
  assert.strictEqual(pV14Serve.command, 'serve');
  assert.strictEqual(pV14Serve.allowMutations, true);
  assert.strictEqual(pV14Serve.guestFallback, true);
  assert.throws(() => parseArgs(['stream', '--max-buffer-sec', '1', 'aqz-KE-bpKQ']), /Out of range/);
  assert.throws(() => parseArgs(['stream', '--smooth-headroom', '9.0', 'aqz-KE-bpKQ']), /Out of range/);
  assert.throws(() => parseArgs(['stream', '--max-retries', '99', 'aqz-KE-bpKQ']), /Out of range/);

  // ── ProfileStore offline crypto, RBAC/IDOR, locks & key-rotation tests ──
  const backendsToTest = ['file'];
  if (isSqliteAvailable()) backendsToTest.push('sqlite');

  for (const backend of backendsToTest) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `ytdlm-ps-${backend}-`));
    let store = null;
    let reopened = null;
    let wrongKeyStore = null;
    try {
      const key1 = 'initial-master-key-1234567890';
      const key2 = 'rotated-master-key-0987654321';
      store = new ProfileStore({ configDir: tmpDir, backend, masterKey: key1 });
      assert.strictEqual(store.backend, backend);

      const secretAccess = `ya29.super-secret-access-${backend}-token`;
      const secretRefresh = `1//super-secret-refresh-${backend}-token`;
      const pAlice = await store.createProfileFromTokens({
        profileId: 'prof_alice',
        label: 'Alice HQ',
        ownerUserId: 'user_alice',
        tokens: {
          access_token: secretAccess,
          refresh_token: secretRefresh,
          expires_at: Date.now() + 3600 * 1000,
        },
      });
      assert.strictEqual(pAlice.id, 'prof_alice');
      assert.strictEqual(pAlice.ownerUserId, 'user_alice');
      assert.strictEqual(pAlice.access_token, undefined);
      assert.strictEqual(pAlice.refresh_token, undefined);
      assert.strictEqual(pAlice.enc_tokens, undefined);

      // Verify tokens are encrypted at rest and never stored in plaintext on disk
      const rawDisk = fs.readFileSync(store.dbPath);
      assert(!rawDisk.includes(Buffer.from(secretAccess)), `${backend}: plaintext access_token leaked on disk`);
      assert(!rawDisk.includes(Buffer.from(secretRefresh)), `${backend}: plaintext refresh_token leaked on disk`);

      // Verify listProfiles & getProfile never expose raw tokens
      const listed = await store.listProfiles();
      assert.strictEqual(listed.length, 1);
      assert(!JSON.stringify(listed).includes(secretAccess));
      assert(!JSON.stringify(listed).includes(secretRefresh));
      const fetchedMeta = await store.getProfile('prof_alice');
      assert.strictEqual(fetchedMeta.id, 'prof_alice');
      assert(!JSON.stringify(fetchedMeta).includes(secretAccess));

      // Verify AES-256-GCM AAD binding & tamper rejection
      const encA = store.encryptSecret({ access_token: 'tok-a' }, 'prof_a');
      const encA2 = store.encryptSecret({ access_token: 'tok-a' }, 'prof_a');
      assert.notStrictEqual(encA.iv, encA2.iv, 'GCM IV must be unique per encryption');
      assert.throws(
        () => store.decryptSecret(encA, 'prof_b'),
        err => err instanceof ProfileStoreError && err.code === PROFILE_ERROR_CODES.DECRYPTION_FAILED
      );
      const tampered = { ...encA, ct: Buffer.from('tampered-ciphertext').toString('base64') };
      assert.throws(
        () => store.decryptSecret(tampered, 'prof_a'),
        err => err instanceof ProfileStoreError && err.code === PROFILE_ERROR_CODES.DECRYPTION_FAILED
      );

      // Verify prototype-pollution / reserved IDs rejected
      for (const badId of ['__proto__', 'constructor', 'prototype', 'toString', '../evil']) {
        await assert.rejects(
          () => store.getProfile(badId),
          err => err instanceof ProfileStoreError && err.code === PROFILE_ERROR_CODES.INVALID_PROFILE_ID
        );
        await assert.rejects(
          () => store.mapUserToProfile(badId, 'prof_alice'),
          err => err instanceof ProfileStoreError && err.code === PROFILE_ERROR_CODES.INVALID_USER_ID
        );
      }

      // N:1 mapping on shared profile + cascade delete
      await store.createProfileFromTokens({
        profileId: 'prof_shared',
        label: 'Shared Team',
        ownerUserId: null,
        tokens: { access_token: 'ya29.shared-tok', expires_at: Date.now() + 3600 * 1000 },
      });
      await store.mapUserToProfile('user_bob', 'prof_shared');
      await store.mapUserToProfile('user_carol', 'prof_shared');
      const sharedMeta = await store.getProfile('prof_shared');
      assert.strictEqual(sharedMeta.mappedUsersCount, 2);

      // IDOR protection: user_bob cannot delete prof_alice or shared profile
      await assert.rejects(
        () => store.deleteOwnProfile('user_bob', 'prof_alice', { revokeRemote: false }),
        err => err instanceof ProfileStoreError && err.code === PROFILE_ERROR_CODES.FORBIDDEN_PROFILE_ACCESS
      );
      await assert.rejects(
        () => store.deleteOwnProfile('user_bob', 'prof_shared', { revokeRemote: false }),
        err => err instanceof ProfileStoreError && err.code === PROFILE_ERROR_CODES.FORBIDDEN_PROFILE_ACCESS
      );
      await assert.rejects(
        () => store.deleteOwnProfile('user_bob', null, { revokeRemote: false }),
        err => err instanceof ProfileStoreError && err.code === PROFILE_ERROR_CODES.FORBIDDEN_PROFILE_ACCESS
      );

      // Cascade unmap on admin deleteProfile
      const delShared = await store.deleteProfile('prof_shared', { revokeRemote: false });
      assert.strictEqual(delShared.deleted, true);
      assert(delShared.unmappedUsers.includes('user_bob') && delShared.unmappedUsers.includes('user_carol'));
      assert.strictEqual(await store.getUserProfile('user_bob'), null);
      assert.strictEqual(await store.getUserProfile('user_carol'), null);

      // Locks & singleProfilePerUser enforcement
      await store.createProfileFromTokens({
        profileId: 'prof_extra',
        label: 'Extra',
        ownerUserId: null,
        tokens: { access_token: 'ya29.extra-tok', expires_at: Date.now() + 3600 * 1000 },
      });
      await store.lockUserProfile('user_alice', 'prof_alice');
      await assert.rejects(
        () => store.mapUserToProfile('user_alice', 'prof_extra'),
        err => err instanceof ProfileStoreError && err.code === PROFILE_ERROR_CODES.USER_MAPPING_LOCKED
      );
      await assert.rejects(
        () => store.unmapUser('user_alice'),
        err => err instanceof ProfileStoreError && err.code === PROFILE_ERROR_CODES.USER_MAPPING_LOCKED
      );
      await store.unlockUserProfile('user_alice');
      await store.mapUserToProfile('user_alice', 'prof_extra');
      await store.mapUserToProfile('user_alice', 'prof_alice');

      await store.setSingleProfileMode(true);
      assert.strictEqual(await store.getSingleProfileMode(), true);
      await assert.rejects(
        () => store.createProfileFromTokens({
          profileId: 'prof_alice_2',
          ownerUserId: 'user_alice',
          tokens: { access_token: 'ya29.second', expires_at: Date.now() + 3600 * 1000 },
        }),
        err => err instanceof ProfileStoreError && err.code === PROFILE_ERROR_CODES.PROFILE_LIMIT_LOCKED
      );
      await assert.rejects(
        () => store.mapUserToProfile('user_alice', 'prof_extra'),
        err => err instanceof ProfileStoreError && err.code === PROFILE_ERROR_CODES.USER_MAPPING_LOCKED
      );

      // Master key rotation + reopen verification
      const rot = await store.rotateMasterKey(key2);
      assert.strictEqual(rot.rotated, true);
      assert.strictEqual(rot.profilesReencrypted, 2);
      const tokAfterRot = await store.getValidAccessTokenForProfile('prof_alice');
      assert.strictEqual(tokAfterRot.accessToken, secretAccess);
      store.close();
      store = null;

      wrongKeyStore = new ProfileStore({ configDir: tmpDir, backend, masterKey: key1 });
      await assert.rejects(
        () => wrongKeyStore.getValidAccessTokenForProfile('prof_alice'),
        err => err instanceof ProfileStoreError && err.code === PROFILE_ERROR_CODES.DECRYPTION_FAILED
      );
      wrongKeyStore.close();
      wrongKeyStore = null;

      reopened = new ProfileStore({ configDir: tmpDir, backend, masterKey: key2 });
      const tokReopened = await reopened.getValidAccessTokenForProfile('prof_alice');
      assert.strictEqual(tokReopened.accessToken, secretAccess);

      // P0.3 fallbackToGuestOnProfileError + getStats() + checkProfileHealth() + startProfileLogin activateUrl
      const fbMissing = await reopened.resolveAccessToken({
        profileId: 'missing_prof_id',
        fallbackToGuestOnProfileError: true,
      });
      assert.strictEqual(fbMissing.isGuest, true);
      assert.strictEqual(fbMissing.accessToken, null);
      assert.strictEqual(fbMissing.authFallback, 'guest');
      assert.strictEqual(fbMissing.authFallbackReason, PROFILE_ERROR_CODES.PROFILE_NOT_FOUND);

      const fbUnmapped = await reopened.resolveAccessToken({
        userId: 'user_never_mapped',
        fallbackToGuestOnProfileError: true,
      });
      assert.strictEqual(fbUnmapped.authFallback, 'guest');
      assert.strictEqual(fbUnmapped.authFallbackReason, PROFILE_ERROR_CODES.PROFILE_NOT_FOUND);

      const fbInvalid = await reopened.resolveAccessToken({
        profileId: '../bad',
        fallbackToGuestOnProfileError: true,
      });
      assert.strictEqual(fbInvalid.authFallback, 'guest');
      assert.strictEqual(fbInvalid.authFallbackReason, PROFILE_ERROR_CODES.INVALID_PROFILE_ID);

      const psStats = await reopened.getStats();
      assert.strictEqual(psStats.totalProfiles, 2);
      assert.strictEqual(psStats.activeProfiles, 2);
      assert.strictEqual(psStats.revokedProfiles, 0);
      assert.strictEqual(psStats.mappedUsers, 1);
      assert.strictEqual(psStats.backend, backend);

      const okHealth = await reopened.checkProfileHealth('prof_alice');
      assert.strictEqual(okHealth.ok, true);
      assert.strictEqual(okHealth.status, 'active');
      assert.strictEqual(okHealth.errorCode, null);
      assert(!JSON.stringify(okHealth).includes(secretAccess), 'checkProfileHealth must never leak tokens');
      const missHealth = await reopened.checkProfileHealth('missing_prof_id');
      assert.strictEqual(missHealth.ok, false);
      assert.strictEqual(missHealth.errorCode, PROFILE_ERROR_CODES.PROFILE_NOT_FOUND);

      if (backend === 'file') {
        const origFetch = global.fetch;
        global.fetch = async () => new Response(
          JSON.stringify({
            device_code: 'mock-dev-code',
            user_code: 'ABCD-EFGH',
            verification_url: 'https://www.google.com/device',
            expires_in: 1800,
            interval: 5,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
        try {
          const pendingLogin = await reopened.startProfileLogin({ profileId: 'prof_login_test', label: 'Test' });
          assert.strictEqual(pendingLogin.activateUrl, 'https://www.youtube.com/activate');
          assert.strictEqual(pendingLogin.verificationUrl, 'https://www.google.com/device');
          assert.strictEqual(pendingLogin.userCode, 'ABCD-EFGH');
        } finally {
          global.fetch = origFetch;
        }
      }

      // Own-profile self-delete clears lock & mapping
      await reopened.lockUserProfile('user_alice', 'prof_alice');
      const selfDel = await reopened.deleteOwnProfile('user_alice', null, { revokeRemote: false });
      assert.strictEqual(selfDel.deleted, true);
      assert.strictEqual(selfDel.profileId, 'prof_alice');
      assert.strictEqual(await reopened.getProfile('prof_alice'), null);
      assert.strictEqual(await reopened.getUserProfile('user_alice'), null);
      reopened.close();
      reopened = null;
    } finally {
      if (store) store.close();
      if (reopened) reopened.close();
      if (wrongKeyStore) wrongKeyStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // ── SmoothStreamPacer & pipeSmooth offline tests ──
  const smoothPayload = crypto.randomBytes(40000);
  const pacer = createSmoothStream({
    bytesPerSecond: 400000,
    intervalMs: 10,
    prebufferBytes: 4096,
    maxBufferBytes: 32768,
  });
  const pacedChunks = [];
  await new Promise((resolve, reject) => {
    pacer.on('data', c => pacedChunks.push(c));
    pacer.on('error', reject);
    pacer.on('end', resolve);
    pacer.end(smoothPayload);
  });
  const pacedOut = Buffer.concat(pacedChunks);
  assert.strictEqual(Buffer.compare(pacedOut, smoothPayload), 0, 'SmoothStreamPacer must preserve exact bytes');
  assert(pacer.getStats().packetsEmitted > 1, 'Expected multiple paced packets');
  assert.strictEqual(pacer._timer, null, 'Pacer must leave zero timers after end');

  // Backpressure maxBufferBytes + setBitrate + pipeSmooth + destroy cleanup
  const bpPacer = new SmoothStreamPacer({
    bitrate: 128000,
    intervalMs: 10,
    prebufferBytes: 0,
    maxBufferBytes: 16384,
  });
  bpPacer.setBitrate(256000, 1.5);
  assert.strictEqual(bpPacer.bitrate, 256000);
  assert.strictEqual(bpPacer.speed, 1.5);
  assert(bpPacer.bytesPerSecond > 40000);
  bpPacer.pause();
  bpPacer.write(Buffer.alloc(20000, 0x55));
  assert(bpPacer._pendingTransformCb !== null, 'Expected upstream backpressure above maxBufferBytes');
  bpPacer.destroy();
  assert.strictEqual(bpPacer._timer, null, 'destroy() must clear active timer');
  assert.strictEqual(bpPacer._bufferedBytes, 0, 'destroy() must clear internal buffer');

  // SmoothStreamPacer maxSpeed, headroom 3.5, setSpeed, setHeadroom
  const tunedPacer = new SmoothStreamPacer({
    bitrate: 160000,
    speed: 1.0,
    maxSpeed: 2.0,
    headroom: 3.5,
  });
  assert.strictEqual(tunedPacer.maxSpeed, 2.0);
  assert.strictEqual(tunedPacer.headroom, 3.5);
  assert.strictEqual(tunedPacer.getStats().effectiveSpeed, 2.0);
  assert.strictEqual(tunedPacer.bytesPerSecond, Math.round((160000 / 8) * 2.0 * 3.5));
  tunedPacer.setSpeed(3.0);
  assert.strictEqual(tunedPacer.speed, 3.0);
  assert.strictEqual(tunedPacer.getStats().effectiveSpeed, 3.0);
  assert.strictEqual(tunedPacer.bytesPerSecond, Math.round((160000 / 8) * 3.0 * 3.5));
  tunedPacer.setHeadroom(2.0);
  assert.strictEqual(tunedPacer.headroom, 2.0);
  assert.strictEqual(tunedPacer.bytesPerSecond, Math.round((160000 / 8) * 3.0 * 2.0));
  tunedPacer.setHeadroom(9.0);
  assert.strictEqual(tunedPacer.headroom, 4.0, 'Headroom must clamp at 4.0');
  tunedPacer.destroy();

  // ── OpusFrameCache, extractOpusFramesFromCluster, wire framing & OpusFrameStream offline tests ──
  const sampleOpusCluster = new Uint8Array([
    0x1f, 0x43, 0xb6, 0x75, 0x9b,
    0xe7, 0x81, 0x64, // cluster timecode = 100ms
    0xa3, 0x88, 0x81, 0x00, 0x00, 0x80, 0xf8, 0xaa, 0xbb, 0xcc, // SimpleBlock relTc=0 (100ms)
    0xa0, 0x8a, 0xa1, 0x88, 0x81, 0x00, 0x14, 0x80, 0xf8, 0xdd, 0xee, 0xff, // BlockGroup -> Block relTc=20 (120ms)
  ]);
  const extractedFrames = extractOpusFramesFromCluster(sampleOpusCluster);
  assert.strictEqual(extractedFrames.length, 2, 'Expected 2 Opus frames from SimpleBlock + BlockGroup');
  assert.strictEqual(extractedFrames[0].timestampMs, 100);
  assert.strictEqual(extractedFrames[0].durationMs, 20);
  assert.deepStrictEqual(Array.from(extractedFrames[0].frame), [0xf8, 0xaa, 0xbb, 0xcc]);
  assert.strictEqual(extractedFrames[1].timestampMs, 120);
  assert.deepStrictEqual(Array.from(extractedFrames[1].frame), [0xf8, 0xdd, 0xee, 0xff]);

  // Malformed clusters (huge VINTs, 0-length lacing, truncated SimpleBlock, Infinity timecode, invalid Opus TOC) must never throw or OOM
  const malformedClusters = [
    new Uint8Array(0),
    new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x01, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xa3, 0x01, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
    Buffer.concat([
      Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0xff, 0xe7, 0x47, 0xd0]),
      Buffer.alloc(2000, 0xff),
      Buffer.from([0xa3, 0x86, 0x81, 0x00, 0x00, 0x80, 0xf8, 0x01]),
    ]),
    new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x85, 0xa3, 0x83, 0x81, 0x00, 0x00]),
    new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x87, 0xa3, 0x85, 0x81, 0x00, 0x00, 0x04, 0xff]),
    new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x8f, 0xa3, 0x8d, 0x81, 0x00, 0x00, 0x06, 0x05, 0x01, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
    new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x8a, 0xa3, 0x88, 0x81, 0x00, 0x00, 0x80, 0xff, 0x00, 0xff, 0x3f]),
  ];
  for (const badCluster of malformedClusters) {
    assert(Array.isArray(extractOpusFramesFromCluster(badCluster)));
  }

  // OpusFrameCache: deduplication, bounded history pruning, 0ms binary-search seek hit & miss
  const opusCache = new OpusFrameCache({ maxBufferSec: 5, keepHistorySec: 2 });
  for (let i = 0; i < 260; i++) {
    assert.strictEqual(
      opusCache.appendFrame({ frame: Buffer.from([0xf8, i & 0xff, 0x01]), timestampMs: i * 20, durationMs: 20 }),
      true
    );
  }
  assert.strictEqual(opusCache.isFull(), true, 'Cache must report full at >= maxBufferSec');
  assert.strictEqual(
    opusCache.appendFrame({ frame: Buffer.from([0xf8, 0x00, 0x01]), timestampMs: 259 * 20, durationMs: 20 }),
    false,
    'Duplicate timestamp must be skipped'
  );
  assert.strictEqual(opusCache.getStats().duplicatesSkipped, 1);

  for (let i = 0; i < 150; i++) opusCache.pop(); // currentTimestampMs = 149 * 20 = 2980ms; retained history >= 980ms
  assert(opusCache.historyMs <= 2020, `keepHistorySec bound exceeded: ${opusCache.historyMs}ms`);
  assert.strictEqual(opusCache.seek(1200), true, 'Seek inside retained history must hit');
  assert.strictEqual(opusCache.pop().timestampMs, 1200);
  assert.strictEqual(opusCache.seek(4000), true, 'Forward seek inside buffered window must hit');
  assert.strictEqual(opusCache.pop().timestampMs, 4000);
  assert.strictEqual(opusCache.seek(0), false, 'Seek before evicted history must miss');
  assert.strictEqual(opusCache.seek(999999), false, 'Seek past cached tail must miss');

  // Wire framing: encode/parse round-trip, partial remainder, keepalive, 16KB cap, uint16 bounds, Transform auto-EOF
  const wireF1 = encodeOpusWireFrame(Buffer.from([0xf8, 0x01, 0x02]));
  const wireKa = encodeOpusKeepalive();
  const wireCtrl = encodeOpusControlFrame({ type: 'info', itag: 251 });
  const wireAll = Buffer.concat([wireF1, wireKa, wireCtrl, wireF1.subarray(0, 3)]);
  const parsedWire = parseOpusWireFrames(wireAll);
  assert.strictEqual(parsedWire.frames.length, 3);
  assert.strictEqual(parsedWire.frames[0].type, 'frame');
  assert.deepStrictEqual(Array.from(parsedWire.frames[0].frame), [0xf8, 0x01, 0x02]);
  assert.strictEqual(parsedWire.frames[1].type, 'keepalive');
  assert.strictEqual(parsedWire.frames[2].type, 'control');
  assert.deepStrictEqual(parsedWire.frames[2].data, { type: 'info', itag: 251 });
  assert.strictEqual(parsedWire.remainder.length, 3);
  assert.throws(() => encodeOpusWireFrame(Buffer.alloc(0)), RangeError);
  assert.throws(() => encodeOpusWireFrame(Buffer.alloc(OPUS_FRAME_CONTROL)), RangeError);
  assert.throws(() => encodeOpusControlFrame({ x: 'a'.repeat(16385) }), RangeError);
  assert.throws(() => parseOpusWireFrames(Buffer.from([0xff, 0xff, 0x40, 0x01])), RangeError);

  const wireXform = createOpusFramesWireTransform({ emitControlFrames: true });
  const wireChunks = [];
  await new Promise((resolve, reject) => {
    wireXform.on('data', c => wireChunks.push(c));
    wireXform.on('error', reject);
    wireXform.on('end', resolve);
    wireXform.write({ frame: Buffer.from([0xf8, 0x11, 0x22]) });
    wireXform.write({ type: 'keepalive' });
    wireXform.write({ type: 'control', data: { type: 'meta', ok: true } });
    wireXform.end();
  });
  const xformParsed = parseOpusWireFrames(Buffer.concat(wireChunks));
  assert.strictEqual(xformParsed.remainder.length, 0);
  assert.strictEqual(xformParsed.frames.length, 4);
  assert.strictEqual(xformParsed.frames[0].type, 'frame');
  assert.strictEqual(xformParsed.frames[1].type, 'keepalive');
  assert.strictEqual(xformParsed.frames[2].data.type, 'meta');
  assert.strictEqual(xformParsed.frames[3].data.type, 'eof');

  // OpusFrameStream destroy clears pacing timers cleanly
  const pacedOpus = new OpusFrameStream({ paced: true, maxBufferSec: 10, keepHistorySec: 5 });
  for (let i = 0; i < 10; i++) {
    pacedOpus.appendFrame({ frame: Buffer.from([0xf8, 0x01, i]), timestampMs: i * 20, durationMs: 20 });
  }
  pacedOpus.on('data', () => {});
  await new Promise(r => setTimeout(r, 15));
  pacedOpus.destroy();
  assert.strictEqual(pacedOpus._paceTimer, null, 'OpusFrameStream destroy() must clear pace timer');
  assert.strictEqual(pacedOpus.cache.bufferedFrames, 0);

  let sourceDestroyed = false;
  const mockSrc = new Readable({
    read() {},
    destroy(err, cb) {
      sourceDestroyed = true;
      cb(err);
    },
  });
  mockSrc.getInfo = async () => ({ videoId: 'aqz-KE-bpKQ', bitrate: 256000 });
  const wrappedSmooth = pipeSmooth(mockSrc, { intervalMs: 10, prebufferBytes: 0 });
  let forwardedInfo = null;
  wrappedSmooth.on('info', info => {
    forwardedInfo = info;
  });
  mockSrc.emit('info', { videoId: 'aqz-KE-bpKQ', bitrate: 256000 });
  assert.strictEqual(forwardedInfo?.videoId, 'aqz-KE-bpKQ');
  assert.strictEqual(wrappedSmooth.bitrate, 256000, 'pipeSmooth must auto-retune bitrate on info');
  assert.strictEqual((await wrappedSmooth.getInfo()).videoId, 'aqz-KE-bpKQ');
  wrappedSmooth.destroy();
  await new Promise(r => setImmediate(r));
  assert.strictEqual(wrappedSmooth._timer, null);
  assert.strictEqual(sourceDestroyed, true, 'pipeSmooth destroy() must tear down source stream');

  // ── AudioQueue & QueueManager offline tests ──
  const unlimitedQ = createAudioQueue({ maxSize: 0, autoQueue: false });
  const batchIds = Array.from({ length: 25 }, (_, i) => `vid${String(i).padStart(8, '0')}`);
  unlimitedQ.enqueue(batchIds);
  assert.strictEqual(unlimitedQ.size, 25);

  const evictedEvents = [];
  const fifoQ = new AudioQueue({ maxSize: 3, autoQueue: false });
  fifoQ.on('evicted', track => evictedEvents.push(track.videoId));
  fifoQ.enqueue(['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc', 'ddddddddddd', 'eeeeeeeeeee']);
  assert.strictEqual(fifoQ.size, 3);
  assert.deepStrictEqual(evictedEvents, ['aaaaaaaaaaa', 'bbbbbbbbbbb']);
  assert.deepStrictEqual(fifoQ.getItems().map(t => t.videoId), ['ccccccccccc', 'ddddddddddd', 'eeeeeeeeeee']);
  fifoQ.enqueueNext('fffffffffff');
  assert.deepStrictEqual(fifoQ.getItems().map(t => t.videoId), ['fffffffffff', 'ccccccccccc', 'ddddddddddd']);
  assert.strictEqual(evictedEvents[2], 'eeeeeeeeeee');

  // autoQueue: false never calls getRelatedVideos
  let relatedCalls = 0;
  const manualQ = new AudioQueue({
    autoQueue: false,
    tracks: ['aqz-KE-bpKQ'],
    getRelatedVideos: async () => {
      relatedCalls++;
      return { items: [] };
    },
  });
  assert.strictEqual((await manualQ.next()).videoId, 'aqz-KE-bpKQ');
  assert.strictEqual(await manualQ.next(), null);
  assert.strictEqual(relatedCalls, 0);

  // Dynamic setPersonalized(true/false) + maxHistory ring cap + snapshot/restore
  const seenPersonalizedArgs = [];
  const persQ = new AudioQueue({
    autoQueue: true,
    profileId: 'prof_hq',
    personalized: false,
    maxHistory: 10,
    getRelatedVideos: async (seed, opts) => {
      seenPersonalizedArgs.push({ personalized: opts.personalized, profileId: opts.profileId });
      return {
        seedVideoId: seed,
        personalized: opts.personalized,
        items: [{ videoId: 'jNQXAC9IVRw', title: 'Related 1', durationSec: 120 }],
      };
    },
  });
  assert.strictEqual(persQ.isPersonalized(), false);
  await persQ.refill('aqz-KE-bpKQ');
  persQ.setPersonalized(true);
  assert.strictEqual(persQ.isPersonalized(), true);
  persQ.clear();
  await persQ.refill('aqz-KE-bpKQ');
  assert.deepStrictEqual(seenPersonalizedArgs, [
    { personalized: false, profileId: 'prof_hq' },
    { personalized: true, profileId: 'prof_hq' },
  ]);

  const histQ = new AudioQueue({ autoQueue: false, maxHistory: 10 });
  for (let i = 0; i < 15; i++) {
    histQ.enqueue(`hist${String(i).padStart(7, '0')}`);
    await histQ.next();
  }
  assert.strictEqual(histQ.getHistory().length, 10, 'History must be capped at maxHistory');
  assert.strictEqual(histQ.getHistory()[0], 'hist0000005');

  const snap = fifoQ.snapshot();
  const restoredQ = new AudioQueue();
  restoredQ.restore(snap);
  assert.deepStrictEqual(restoredQ.getItems().map(t => t.videoId), fifoQ.getItems().map(t => t.videoId));
  assert.throws(() => restoredQ.restore({ version: 99, items: [] }), /Unsupported/);
  assert.strictEqual(restoredQ.size, 3, 'Failed restore must be atomic and keep prior state');

  const qm = createQueueManager({ idleTtlMs: 60000, reapIntervalMs: 50 });
  assert.strictEqual(qm._reapTimer, null, 'QueueManager must not start timer when empty');
  const mq1 = qm.getOrCreate('session-1', { autoQueue: false });
  assert(qm.has('session-1') && qm.size === 1 && qm._reapTimer !== null);
  mq1.enqueue('aqz-KE-bpKQ');
  assert.strictEqual(qm.list().length, 1);
  assert.strictEqual(qm.delete('session-1'), true);
  assert.strictEqual(qm._reapTimer, null, 'QueueManager must stop reaper when empty');
  qm.create('session-2');
  qm.close();
  assert.strictEqual(qm._reapTimer, null, 'QueueManager close() must stop reaper');
  assert.strictEqual(qm.size, 0);

  // ── PlayabilityError & classifyPlayability offline tests ──
  assert.strictEqual(classifyPlayability({ status: 'OK' }, 'aqz-KE-bpKQ'), null);
  const playCases = [
    [{ status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm your age' }, PLAYABILITY_CODES.AGE_RESTRICTED_LOGIN_REQUIRED, true],
    [{ status: 'UNPLAYABLE', reason: 'Join this channel to get access to members-only content' }, PLAYABILITY_CODES.MEMBERS_ONLY, true],
    [{ status: 'LOGIN_REQUIRED', reason: 'This is a private video' }, PLAYABILITY_CODES.PRIVATE_VIDEO, true],
    [{ status: 'UNPLAYABLE', reason: 'Video is not available in your country' }, PLAYABILITY_CODES.REGION_BLOCKED, false],
    [{ status: 'ERROR', reason: 'Video unavailable' }, PLAYABILITY_CODES.UNAVAILABLE, false],
    [{ status: 'LIVE_STREAM_OFFLINE', reason: 'Live event will begin in 2 hours' }, PLAYABILITY_CODES.LIVE_OFFLINE, false],
    [{ status: 'LOGIN_REQUIRED', reason: 'Sign in to continue' }, PLAYABILITY_CODES.LOGIN_REQUIRED, true],
  ];
  for (const [ps, expectedCode, expectedLogin] of playCases) {
    const cls = classifyPlayability(ps, 'test0000001');
    assert.strictEqual(cls.code, expectedCode);
    assert.strictEqual(cls.requiresLogin, expectedLogin);
    assert.strictEqual(cls.skipRecommended, true);
    const pErr = new PlayabilityError(cls);
    assert(pErr instanceof Error && pErr instanceof PlayabilityError);
    assert.strictEqual(pErr.code, expectedCode);
  }

  // ── parseLiveFmp4Segment offline splicer tests (v0 & v1 tfdt, mfhd seq, header stripping) ──
  const buildLiveSeg = ({ includeInit, seq, tfdtVer, tfdtVal, includeJunk }) => {
    const mfhdPayload = new Uint8Array(8);
    new DataView(mfhdPayload.buffer).setUint32(4, seq, false);
    let tfdtPayload;
    if (tfdtVer === 1) {
      tfdtPayload = new Uint8Array(12);
      tfdtPayload[0] = 1;
      const dv = new DataView(tfdtPayload.buffer);
      dv.setUint32(4, Number((tfdtVal >> 32n) & 0xffffffffn), false);
      dv.setUint32(8, Number(tfdtVal & 0xffffffffn), false);
    } else {
      tfdtPayload = new Uint8Array(8);
      new DataView(tfdtPayload.buffer).setUint32(4, Number(tfdtVal), false);
    }
    const parts = [];
    if (includeJunk) parts.push(makeIsoTestBox('styp', new Uint8Array([1, 2, 3, 4])));
    if (includeInit) {
      parts.push(makeIsoTestBox('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d])));
      parts.push(makeIsoTestBox('moov', makeIsoTestBox('mvhd', new Uint8Array(16))));
    }
    if (includeJunk) {
      parts.push(makeIsoTestBox('sidx', new Uint8Array(8)));
      parts.push(makeIsoTestBox('emsg', new Uint8Array(8)));
    }
    parts.push(
      makeIsoTestBox('moof', pbConcatChunks([
        makeIsoTestBox('mfhd', mfhdPayload),
        makeIsoTestBox('traf', makeIsoTestBox('tfdt', tfdtPayload)),
      ])),
      makeIsoTestBox('mdat', new Uint8Array([0xde, 0xad, 0xbe, 0xef]))
    );
    return pbConcatChunks(parts);
  };
  const inspectMoof = bytes => {
    const top = parseIsoBoxes(bytes);
    const moof = top.find(b => b.type === 'moof');
    assert(moof, 'Expected moof box');
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const kids = parseIsoBoxes(bytes, moof.dataStart, moof.dataEnd);
    const mfhd = kids.find(b => b.type === 'mfhd');
    const seq = dv.getUint32(mfhd.dataStart + 4, false);
    const traf = kids.find(b => b.type === 'traf');
    const tfdt = parseIsoBoxes(bytes, traf.dataStart, traf.dataEnd).find(b => b.type === 'tfdt');
    const ver = bytes[tfdt.dataStart];
    const dt = ver === 1
      ? (BigInt(dv.getUint32(tfdt.dataStart + 4, false)) << 32n) | BigInt(dv.getUint32(tfdt.dataStart + 8, false))
      : BigInt(dv.getUint32(tfdt.dataStart + 4, false));
    return { types: top.map(b => b.type), seq, ver, dt };
  };

  // v1 (64-bit BigInt tfdt)
  const spliceV1 = createSpliceState();
  const outV1Seg0 = parseLiveFmp4Segment(
    buildLiveSeg({ includeInit: true, seq: 9001, tfdtVer: 1, tfdtVal: 5000000000n, includeJunk: true }),
    spliceV1
  );
  const mV1Seg0 = inspectMoof(outV1Seg0);
  assert.deepStrictEqual(mV1Seg0.types, ['ftyp', 'moov', 'moof', 'mdat']);
  assert.strictEqual(mV1Seg0.seq, 1);
  assert.strictEqual(mV1Seg0.ver, 1);
  assert.strictEqual(mV1Seg0.dt, 0n);

  const outV1Seg1 = parseLiveFmp4Segment(
    buildLiveSeg({ includeInit: true, seq: 9002, tfdtVer: 1, tfdtVal: 5000220500n, includeJunk: true }),
    spliceV1
  );
  const mV1Seg1 = inspectMoof(outV1Seg1);
  assert.deepStrictEqual(mV1Seg1.types, ['moof', 'mdat']);
  assert.strictEqual(mV1Seg1.seq, 2);
  assert.strictEqual(mV1Seg1.dt, 220500n);

  // v0 (32-bit tfdt)
  const spliceV0 = createSpliceState();
  const outV0Seg0 = parseLiveFmp4Segment(
    buildLiveSeg({ includeInit: true, seq: 100, tfdtVer: 0, tfdtVal: 882000n, includeJunk: false }),
    spliceV0
  );
  const mV0Seg0 = inspectMoof(outV0Seg0);
  assert.deepStrictEqual(mV0Seg0.types, ['ftyp', 'moov', 'moof', 'mdat']);
  assert.strictEqual(mV0Seg0.seq, 1);
  assert.strictEqual(mV0Seg0.ver, 0);
  assert.strictEqual(mV0Seg0.dt, 0n);
  const outV0Seg1 = parseLiveFmp4Segment(
    buildLiveSeg({ includeInit: true, seq: 101, tfdtVer: 0, tfdtVal: 1102500n, includeJunk: false }),
    spliceV0
  );
  const mV0Seg1 = inspectMoof(outV0Seg1);
  assert.deepStrictEqual(mV0Seg1.types, ['moof', 'mdat']);
  assert.strictEqual(mV0Seg1.seq, 2);
  assert.strictEqual(mV0Seg1.dt, 220500n);

  // ── HTTP Server fail-closed mutations, IDOR 403, queues & 413 body cap ──
  await assert.rejects(
    () => startServer({ port: 0, host: '127.0.0.1', allowMutations: true }),
    /allowMutations requires apiKey/
  );

  const mutTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlm-srv-mut-'));
  const mutStore = new ProfileStore({
    configDir: mutTmpDir,
    backend: 'file',
    masterKey: 'server-test-master-key-1234',
  });
  let mutSrv = null;
  try {
    await mutStore.createProfileFromTokens({
      profileId: 'prof_alice',
      label: 'Alice',
      ownerUserId: 'user_alice',
      tokens: { access_token: 'ya29.http-secret-never-leak', expires_at: Date.now() + 3600 * 1000 },
    });
    mutSrv = await startServer({
      port: 0,
      host: '127.0.0.1',
      allowMutations: true,
      apiKey: 'mut-secret-key',
      profileStore: mutStore,
    });
    const mutHeaders = { 'X-API-Key': 'mut-secret-key', 'Content-Type': 'application/json' };

    const profListRes = await fetch(`${mutSrv.url}/profiles`, { headers: { 'X-API-Key': 'mut-secret-key' } });
    assert.strictEqual(profListRes.status, 200);
    const profListText = await profListRes.text();
    assert(!profListText.includes('ya29.http-secret-never-leak'), 'GET /profiles must never leak raw tokens');
    const profListJson = JSON.parse(profListText);
    assert.strictEqual(profListJson.profiles.length, 1);
    assert.strictEqual(profListJson.profiles[0].id, 'prof_alice');

    // GET /users/:userId/profile (200 safe metadata, 404 unmapped, zero tokens) & GET /profiles/:id/health (200 / 404) & GET /metrics
    const userProfRes = await fetch(`${mutSrv.url}/users/user_alice/profile`, {
      headers: { 'X-API-Key': 'mut-secret-key' },
    });
    assert.strictEqual(userProfRes.status, 200);
    const userProfText = await userProfRes.text();
    assert(!userProfText.includes('ya29.http-secret-never-leak'), 'GET /users/:userId/profile must never leak raw tokens');
    const userProfJson = JSON.parse(userProfText);
    assert.strictEqual(userProfJson.userId, 'user_alice');
    assert.strictEqual(userProfJson.profile.id, 'prof_alice');

    const userProfMiss = await fetch(`${mutSrv.url}/users/unmapped_user_xyz/profile`, {
      headers: { 'X-API-Key': 'mut-secret-key' },
    });
    assert.strictEqual(userProfMiss.status, 404);
    assert.strictEqual((await userProfMiss.json()).code, PROFILE_ERROR_CODES.PROFILE_NOT_FOUND);

    const profHealthOk = await fetch(`${mutSrv.url}/profiles/prof_alice/health`, {
      headers: { 'X-API-Key': 'mut-secret-key' },
    });
    assert.strictEqual(profHealthOk.status, 200);
    const profHealthOkText = await profHealthOk.text();
    assert(!profHealthOkText.includes('ya29.http-secret-never-leak'), 'GET /profiles/:id/health must never leak tokens');
    const profHealthOkJson = JSON.parse(profHealthOkText);
    assert.strictEqual(profHealthOkJson.ok, true);
    assert.strictEqual(profHealthOkJson.profileId, 'prof_alice');

    const profHealthMiss = await fetch(`${mutSrv.url}/profiles/missing_prof_xyz/health`, {
      headers: { 'X-API-Key': 'mut-secret-key' },
    });
    assert.strictEqual(profHealthMiss.status, 404);
    assert.strictEqual((await profHealthMiss.json()).code, PROFILE_ERROR_CODES.PROFILE_NOT_FOUND);

    const mutMetricsRes = await fetch(`${mutSrv.url}/metrics`, {
      headers: { 'X-API-Key': 'mut-secret-key' },
    });
    assert.strictEqual(mutMetricsRes.status, 200);
    const mutMetricsJson = await mutMetricsRes.json();
    assert.strictEqual(mutMetricsJson.ok, true);
    assert.strictEqual(mutMetricsJson.profiles.totalProfiles, 1);

    // IDOR check: user_bob deleting user_alice's profile -> 403 FORBIDDEN_PROFILE_ACCESS
    const idorRes = await fetch(
      `${mutSrv.url}/users/user_bob/profile?profileId=prof_alice&revokeRemote=0`,
      { method: 'DELETE', headers: { 'X-API-Key': 'mut-secret-key' } }
    );
    assert.strictEqual(idorRes.status, 403);
    const idorJson = await idorRes.json();
    assert.strictEqual(idorJson.code, PROFILE_ERROR_CODES.FORBIDDEN_PROFILE_ACCESS);

    // Queue lifecycle via HTTP
    const qCreateRes = await fetch(`${mutSrv.url}/queues/room-1`, {
      method: 'POST',
      headers: mutHeaders,
      body: JSON.stringify({ autoQueue: false, maxSize: 10, tracks: ['aqz-KE-bpKQ'] }),
    });
    assert.strictEqual(qCreateRes.status, 201);
    const qEnqRes = await fetch(`${mutSrv.url}/queues/room-1/enqueue`, {
      method: 'POST',
      headers: mutHeaders,
      body: JSON.stringify({ track: 'jNQXAC9IVRw', next: true }),
    });
    assert.strictEqual(qEnqRes.status, 200);
    const qEnqJson = await qEnqRes.json();
    assert.strictEqual(qEnqJson.size, 2);
    assert.strictEqual(qEnqJson.state.nextTrack.videoId, 'jNQXAC9IVRw');

    // Oversized JSON body (> 16 KB) -> 413 Payload Too Large
    const bigBody = JSON.stringify({ tracks: ['a'.repeat(18000)] });
    const bigRes = await fetch(`${mutSrv.url}/queues/room-1/enqueue`, {
      method: 'POST',
      headers: mutHeaders,
      body: bigBody,
    });
    assert.strictEqual(bigRes.status, 413);

    // Owner self-delete succeeds via HTTP
    const selfDelRes = await fetch(
      `${mutSrv.url}/users/user_alice/profile?profileId=prof_alice&revokeRemote=0`,
      { method: 'DELETE', headers: { 'X-API-Key': 'mut-secret-key' } }
    );
    assert.strictEqual(selfDelRes.status, 200);
    assert.strictEqual((await selfDelRes.json()).deleted, true);

    const qDelRes = await fetch(`${mutSrv.url}/queues/room-1`, {
      method: 'DELETE',
      headers: { 'X-API-Key': 'mut-secret-key' },
    });
    assert.strictEqual(qDelRes.status, 200);
  } finally {
    if (mutSrv) await mutSrv.close();
    mutStore.close();
    fs.rmSync(mutTmpDir, { recursive: true, force: true });
  }

  clearContextCache();
  clearDecipherCache();
  assert.strictEqual(getContextCacheStats().size, 0);
  assert.strictEqual(getDecipherCacheStats().size, 0);

  console.log('Offline Protobuf, UMP, WebM, Muxer, ProfileStore, Smooth, OpusFrame, Queue, WatchLive, CLI & Security unit tests OK.');
}

async function runVerification() {
  const cli = parseVerifyCliArgs(process.argv.slice(2));
  await runOfflineUnitTests();

  if (cli.offline) {
    assert.strictEqual(unhandledRejections.length, 0, 'Unexpected unhandledRejection during offline tests');
    console.log('\nALL OFFLINE YTDLM VERIFICATION TESTS PASSED!');
    return;
  }

  const hasCustomAuth = Boolean(cli.profileId || cli.userId);
  const liveAuthOpts = hasCustomAuth
    ? {
        ...(cli.profileId ? { profileId: cli.profileId } : {}),
        ...(cli.userId ? { userId: cli.userId } : {}),
      }
    : { guest: true };
  const liveAuthQs = hasCustomAuth
    ? [
        cli.profileId ? `profile=${encodeURIComponent(cli.profileId)}` : '',
        cli.userId ? `user=${encodeURIComponent(cli.userId)}` : '',
      ].filter(Boolean).join('&')
    : 'guest=1';

  // Creative Commons Attribution 3.0 benchmark: Blender Foundation - Big Buck Bunny
  const testVideoId = 'aqz-KE-bpKQ';
  try {
    console.log('\n=== [1/5] Testing getInfo() (TVHTML5 SABR 251) ===');
    const t0 = Date.now();
    const info = await getInfo(testVideoId, { itag: 251, ...liveAuthOpts, speed: '1,25' });
    console.log(`Resolved in ${Date.now() - t0}ms:`, {
      videoId: info.videoId,
      title: info.title,
      durationSec: info.durationSec,
      effectiveDurationMs: info.effectiveDurationMs,
      speed: info.speed,
      atempoFilter: info.atempoFilter,
      itag: info.itag,
      mode: info.mode,
      isGuest: info.isGuest,
      bitrate: info.bitrate,
    });

    assert.strictEqual(info.videoId, testVideoId);
    if (!hasCustomAuth) {
      assert.strictEqual(info.isGuest, true);
    }
    assert.strictEqual(info.itag, 251);
    assert.strictEqual(info.speed, 1.25);

    const ctx1 = await resolveSabrContext(testVideoId, { itag: 251, ...liveAuthOpts });
    const tCache0 = Date.now();
    const ctx2 = await resolveSabrContext(testVideoId, { itag: 251, ...liveAuthOpts });
    const cacheElapsed = Date.now() - tCache0;
    assert(cacheElapsed < 20, `Expected LRU context cache hit < 20ms, got ${cacheElapsed}ms`);
    assert.strictEqual(ctx1.videoId, ctx2.videoId);
    assert.strictEqual(ctx1.sabrUrl, ctx2.sabrUrl);
    console.log(`LRU context cache hit verified in ${cacheElapsed}ms.`);

    console.log('\n=== [2/5] Testing streamAudio() Real-Time Live Pipe (Raw + Smooth + OpusFrameStream) ===');
    const streamStart = Date.now();
    const liveStream = streamAudio(testVideoId, { itag: 251, ...liveAuthOpts });

    let firstByteMs = null;
    let totalBytes = 0;
    let chunksCount = 0;
    let firstChunk = null;

    await new Promise((resolve, reject) => {
      liveStream.on('data', chunk => {
        if (firstByteMs === null) {
          firstByteMs = Date.now() - streamStart;
          firstChunk = chunk;
          console.log(`First WebM Init chunk emitted in ${firstByteMs}ms (${chunk.length} bytes)`);
        }
        totalBytes += chunk.length;
        chunksCount++;

        // Stop after receiving > 250 KB of live Opus audio clusters
        if (totalBytes >= 250 * 1024) {
          liveStream.destroy();
          resolve();
        }
      });
      liveStream.on('error', reject);
      liveStream.on('close', resolve);
      liveStream.on('end', resolve);
    });

    console.log(`Streamed ${chunksCount} chunks (${(totalBytes / 1024).toFixed(1)} KB) before early stop.`);
    assert(firstChunk && firstChunk.length > 32, 'Expected valid WebM Init chunk');
    // Check EBML magic header: 0x1A 0x45 0xDF 0xA3
    assert.strictEqual(firstChunk[0], 0x1a);
    assert.strictEqual(firstChunk[1], 0x45);
    assert.strictEqual(firstChunk[2], 0xdf);
    assert.strictEqual(firstChunk[3], 0xa3);

    // Also verify smooth: true real-time paced audio stream
    const smoothStream = streamAudio(testVideoId, { itag: 251, ...liveAuthOpts, smooth: true });
    let smoothFirst = null;
    let smoothBytes = 0;
    let smoothChunks = 0;
    await new Promise((resolve, reject) => {
      smoothStream.on('data', chunk => {
        if (!smoothFirst) smoothFirst = chunk;
        smoothBytes += chunk.length;
        smoothChunks++;
        if (smoothBytes >= 48 * 1024) {
          smoothStream.destroy();
          resolve();
        }
      });
      smoothStream.on('error', reject);
      smoothStream.on('close', resolve);
      smoothStream.on('end', resolve);
    });
    assert(smoothFirst && smoothFirst.length >= 4 && smoothBytes >= 48 * 1024, 'Expected smooth stream WebM data');
    assert.strictEqual(smoothFirst[0], 0x1a);
    assert.strictEqual(smoothFirst[1], 0x45);
    assert.strictEqual(smoothFirst[2], 0xdf);
    assert.strictEqual(smoothFirst[3], 0xa3);
    console.log(`streamAudio(smooth: true) OK: ${smoothChunks} chunks (${(smoothBytes / 1024).toFixed(1)} KB).`);

    // Live createOpusFrameStream + 0ms seekInCache(0)
    const liveOpus = createOpusFrameStream(testVideoId, {
      ...liveAuthOpts,
      maxBufferSec: 20,
      keepHistorySec: 10,
    });
    const pulledFrames = [];
    let seekDone = false;
    let postSeekFrame = null;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        liveOpus.destroy();
        reject(new Error('Live createOpusFrameStream timed out'));
      }, 25000);
      liveOpus.on('data', entry => {
        assert(Buffer.isBuffer(entry.frame) && entry.frame.length > 0, 'Expected non-empty Opus frame Buffer');
        if (!seekDone) {
          pulledFrames.push(entry);
          if (pulledFrames.length >= 20) {
            seekDone = true;
            const didSeek = liveOpus.seekInCache(0);
            assert.strictEqual(didSeek, true, 'Expected live seekInCache(0) === true');
          }
        } else {
          postSeekFrame = entry;
          clearTimeout(timer);
          liveOpus.destroy();
          resolve();
        }
      });
      liveOpus.on('error', err => {
        clearTimeout(timer);
        reject(err);
      });
      liveOpus.on('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    assert(pulledFrames.length >= 20, `Expected >= 20 live Opus frames, got ${pulledFrames.length}`);
    assert(postSeekFrame && postSeekFrame.timestampMs <= pulledFrames[0].timestampMs + 20, 'Post-seek frame must restart at start');
    console.log(`createOpusFrameStream live OK: ${pulledFrames.length} frames pulled, seekInCache(0) -> ts=${postSeekFrame.timestampMs}ms.`);

    console.log('\n=== [3/5] Testing HTTP Server (/info, /stream WebM & opus-frames, guestFallback, Playability 422) ===');
    const livePsTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlm-live-ps-'));
    const liveTmpStore = new ProfileStore({
      configDir: livePsTmpDir,
      backend: 'file',
      masterKey: 'live-test-master-key-123456',
    });
    const srv = await startServer({ port: 0, host: '127.0.0.1', profileStore: liveTmpStore });
    const actualPort = srv.server.address().port;
    const baseUrl = `http://127.0.0.1:${actualPort}`;
    console.log(`Server started at ${baseUrl}`);

    try {
      const healthResp = await fetch(`${baseUrl}/health`);
      assert.strictEqual(healthResp.status, 200);
      const healthJson = await healthResp.json();
      assert.strictEqual(healthJson.ok, true);
      assert.strictEqual(healthJson.version, '1.4.0');

      const infoResp = await fetch(`${baseUrl}/info?v=${testVideoId}&itag=251&${liveAuthQs}&speed=1,50`);
      assert.strictEqual(infoResp.status, 200);
      const infoJson = await infoResp.json();
      assert.strictEqual(infoJson.videoId, testVideoId);
      assert.strictEqual(infoJson.itag, 251);
      assert.strictEqual(infoJson.speed, 1.5);
      console.log('HTTP /info OK:', infoJson.title, `(${infoJson.mode}, speed=${infoJson.speed}x)`);

      // Live guestFallback=1 with nonexistent profile -> HTTP 200 + X-Auth-Fallback headers
      const fbResp = await fetch(`${baseUrl}/info?v=${testVideoId}&profile=nonexistent_prof_xyz&guestFallback=1`);
      assert.strictEqual(fbResp.status, 200);
      assert.strictEqual(fbResp.headers.get('x-auth-fallback'), 'guest');
      assert.strictEqual(fbResp.headers.get('x-auth-fallback-reason'), 'PROFILE_NOT_FOUND');
      const fbJson = await fbResp.json();
      assert.strictEqual(fbJson.videoId, testVideoId);
      assert.strictEqual(fbJson.authFallback, 'guest');
      assert.strictEqual(fbJson.authFallbackReason, 'PROFILE_NOT_FOUND');
      console.log('HTTP /info ?guestFallback=1 headers & JSON verified.');

      // Live unavailable /stream returns structured PlayabilityError (422) and never emits unhandledRejection
      const failedStreamRes = await fetch(`${baseUrl}/stream?v=00000000000&guest=1`, {
        signal: AbortSignal.timeout(10000),
      });
      const failedStreamBody = await failedStreamRes.text();
      const failedStreamJson = JSON.parse(failedStreamBody);
      assert(
        failedStreamRes.status === 422 || failedStreamRes.status === 500,
        `Expected 422 or 500 for unavailable /stream, got ${failedStreamRes.status}: ${failedStreamBody}`
      );
      if (failedStreamRes.status === 422) {
        assert.strictEqual(failedStreamJson.code, PLAYABILITY_CODES.UNAVAILABLE);
        assert.strictEqual(failedStreamJson.skipRecommended, true);
        assert.strictEqual(failedStreamJson.requiresLogin, false);
      } else {
        assert.deepStrictEqual(failedStreamJson, { error: 'Internal Server Error' });
      }
      assert(!failedStreamBody.includes('src/') && !failedStreamBody.includes('src\\') && !failedStreamBody.includes('at '));
      await new Promise(r => setImmediate(r));
      assert.strictEqual(unhandledRejections.length, 0, 'Failed /stream must not emit unhandledRejection');

      const abortCtrl = new AbortController();
      const streamResp = await fetch(`${baseUrl}/stream?v=${testVideoId}&itag=251&${liveAuthQs}&speed=1.50`, {
        signal: abortCtrl.signal,
      });
      assert.strictEqual(streamResp.status, 200);
      assert.strictEqual(streamResp.headers.get('x-audio-itag'), '251');
      assert.strictEqual(streamResp.headers.get('x-audio-speed'), '1.5');

      const reader = streamResp.body.getReader();
      const { value } = await reader.read();
      console.log(`HTTP /stream (1.5x) first chunk received: ${value.byteLength} bytes`);
      assert(value.byteLength > 0);
      abortCtrl.abort();

      // Live HTTP /stream?format=opus-frames decoding >= 10 valid binary [uint16 BE][Opus] frames
      const opusAbort = new AbortController();
      const opusResp = await fetch(`${baseUrl}/stream?v=${testVideoId}&format=opus-frames&${liveAuthQs}`, {
        signal: opusAbort.signal,
      });
      assert.strictEqual(opusResp.status, 200);
      assert.strictEqual(opusResp.headers.get('content-type'), OPUS_FRAMES_CONTENT_TYPE);
      assert.strictEqual(opusResp.headers.get('x-audio-format'), 'opus-frames');
      const opusReader = opusResp.body.getReader();
      let opusRem = Buffer.alloc(0);
      const httpOpusFrames = [];
      try {
        while (httpOpusFrames.length < 10) {
          const { done, value: chunk } = await opusReader.read();
          if (done) break;
          if (!chunk || chunk.byteLength === 0) continue;
          const combined = opusRem.length > 0 ? Buffer.concat([opusRem, Buffer.from(chunk)]) : Buffer.from(chunk);
          const parsed = parseOpusWireFrames(combined);
          opusRem = parsed.remainder;
          for (const item of parsed.frames) {
            if (item.type === 'frame') {
              assert(item.frame.length > 0 && item.frame.length < OPUS_FRAME_CONTROL);
              httpOpusFrames.push(item.frame);
            }
          }
        }
      } finally {
        opusAbort.abort();
      }
      assert(httpOpusFrames.length >= 10, `Expected >= 10 decoded HTTP opus-frames, got ${httpOpusFrames.length}`);
      await new Promise(r => setTimeout(r, 100));
      const postOpusMetrics = await (await fetch(`${baseUrl}/metrics`)).json();
      assert.strictEqual(postOpusMetrics.activeStreams, 0, 'activeStreams must return to 0 after stream abort');
      console.log(`HTTP /stream?format=opus-frames OK: decoded ${httpOpusFrames.length} binary Opus frames.`);
    } finally {
      await srv.close();
      liveTmpStore.close();
      fs.rmSync(livePsTmpDir, { recursive: true, force: true });
    }

    console.log('\n=== [4/5] Testing Video, Muxer, Subtitles, Playlist & HTTP Endpoints ===');
    const fmtInfo = await listFormats(testVideoId, { ...liveAuthOpts });
    assert(Array.isArray(fmtInfo.videoFormats) && fmtInfo.videoFormats.length > 0, 'Expected videoFormats');
    const topHeight = Math.max(...fmtInfo.videoFormats.map(f => Number(f.height) || 0));
    assert(topHeight >= 1080, `Expected top height >= 1080, got ${topHeight}`);
    assert(Array.isArray(fmtInfo.audioFormats) && fmtInfo.audioFormats.length > 0, 'Expected audioFormats');
    const fmtTable = formatFormatsTable(fmtInfo);
    assert(typeof fmtTable === 'string' && fmtTable.length > 50 && fmtTable.includes(testVideoId), 'Expected non-empty formats table');
    console.log(`listFormats OK: ${fmtInfo.videoFormats.length} video (top ${topHeight}p), ${fmtInfo.audioFormats.length} audio`);

    const shortVideoId = 'jNQXAC9IVRw';
    const tWebm0 = Date.now();
    const webmRes = await downloadVideo(shortVideoId, null, { ...liveAuthOpts, container: 'webm' });
    assert(webmRes.buffer && webmRes.buffer.length > 100000, `Expected WebM buffer > 100KB, got ${webmRes.buffer?.length}`);
    assert.strictEqual(webmRes.buffer[0], 0x1a);
    assert.strictEqual(webmRes.buffer[1], 0x45);
    assert.strictEqual(webmRes.buffer[2], 0xdf);
    assert.strictEqual(webmRes.buffer[3], 0xa3);
    assert.strictEqual(webmRes.includeAudio, true);
    assert(webmRes.audioFormat && webmRes.audioFormat.itag > 0, 'Expected muxed audioFormat.itag');
    console.log(`downloadVideo (WebM) OK in ${Date.now() - tWebm0}ms: ${(webmRes.buffer.length / 1024).toFixed(1)} KB (v=${webmRes.videoFormat.itag}+a=${webmRes.audioFormat.itag})`);

    const tMp40 = Date.now();
    const mp4Res = await downloadVideo(shortVideoId, null, { ...liveAuthOpts, container: 'mp4' });
    assert(mp4Res.buffer && mp4Res.buffer.length > 100000, `Expected MP4 buffer > 100KB, got ${mp4Res.buffer?.length}`);
    assert.strictEqual(mp4Res.buffer[4], 0x66);
    assert.strictEqual(mp4Res.buffer[5], 0x74);
    assert.strictEqual(mp4Res.buffer[6], 0x79);
    assert.strictEqual(mp4Res.buffer[7], 0x70);
    assert(mp4Res.buffer.includes(Buffer.from('moov')), 'Expected ISO BMFF moov box');
    assert(mp4Res.buffer.includes(Buffer.from('moof')), 'Expected ISO BMFF moof box');
    console.log(`downloadVideo (fMP4) OK in ${Date.now() - tMp40}ms: ${(mp4Res.buffer.length / 1024).toFixed(1)} KB (v=${mp4Res.videoFormat.itag}+a=${mp4Res.audioFormat.itag})`);

    const subs = await getSubtitles(shortVideoId, { ...liveAuthOpts, lang: 'en', format: 'srt' });
    assert(Array.isArray(subs) && subs.length >= 1, 'Expected at least 1 English subtitle track');
    assert(subs[0].content.includes('-->'), 'Expected SRT timestamp arrow -->');
    console.log(`getSubtitles (en/srt) OK: ${subs[0].content.length} chars`);

    const testPlaylistId = 'PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf';
    const playlist = await getPlaylist(testPlaylistId, 3);
    assert(Array.isArray(playlist.items) && playlist.items.length >= 1, 'Expected playlist items >= 1');
    assert(/^[a-zA-Z0-9_-]{11}$/.test(playlist.items[0].videoId), `Invalid playlist videoId: ${playlist.items[0].videoId}`);
    console.log(`getPlaylist OK: "${playlist.title}" (${playlist.items.length} items, first=${playlist.items[0].videoId})`);

    const srv2 = await startServer({ port: 0, host: '127.0.0.1' });
    const baseUrl2 = `http://127.0.0.1:${srv2.port}`;
    try {
      const fResp = await fetch(`${baseUrl2}/formats?v=${shortVideoId}&${liveAuthQs}`);
      assert.strictEqual(fResp.status, 200);
      const fJson = await fResp.json();
      assert.strictEqual(fJson.videoId, shortVideoId);
      assert(Array.isArray(fJson.videoFormats) && fJson.videoFormats.length > 0);
      assert(Array.isArray(fJson.audioFormats) && fJson.audioFormats.length > 0);

      const plResp = await fetch(`${baseUrl2}/playlist?list=${testPlaylistId}&limit=2`);
      assert.strictEqual(plResp.status, 200);
      const plJson = await plResp.json();
      assert.strictEqual(plJson.playlistId, testPlaylistId);
      assert(Array.isArray(plJson.items) && plJson.items.length >= 1 && plJson.items.length <= 2);

      const subResp = await fetch(`${baseUrl2}/subtitles?v=${shortVideoId}&lang=en&format=srt`);
      assert.strictEqual(subResp.status, 200);
      const subText = await subResp.text();
      assert(subText.includes('-->'), 'Expected SRT content from HTTP /subtitles');
      console.log(`HTTP /formats, /playlist (${plJson.items.length} items), /subtitles (${subText.length} chars) OK.`);
    } finally {
      await srv2.close();
    }

    console.log('\n=== [5/5] Testing Related, Playability Auto-Skip, Smooth Queue, WatchLive & HTTP /related ===');
    const relatedRes = await getRelatedVideos(testVideoId, { limit: 5, ...liveAuthOpts });
    assert(Array.isArray(relatedRes.items) && relatedRes.items.length >= 3, `Expected >= 3 related items, got ${relatedRes.items?.length}`);
    assert(relatedRes.items.every(item => !item.isLive), 'Related items must exclude live streams by default');
    assert(relatedRes.items.some(item => item.durationSec > 0), 'Expected related items with positive durations');
    console.log(`getRelatedVideos OK: ${relatedRes.items.length} items (seed=${relatedRes.seedVideoId})`);

    // Age-restricted guest check -> PlayabilityError(AGE_RESTRICTED_LOGIN_REQUIRED)
    await assert.rejects(
      () => resolveSabrContext('6LZM3_wp2ps', { guest: true, forceRefresh: true }),
      err => err instanceof PlayabilityError && err.code === PLAYABILITY_CODES.AGE_RESTRICTED_LOGIN_REQUIRED
    );
    console.log('Age-restricted PlayabilityError(AGE_RESTRICTED_LOGIN_REQUIRED) verified.');

    // streamQueue with age-restricted + unavailable -> auto-skip -> smooth WebM audio
    const liveQueue = new AudioQueue({
      autoQueue: false,
      tracks: ['6LZM3_wp2ps', '00000000000', testVideoId],
    });
    const qStream = streamQueue(liveQueue, { ...liveAuthOpts, itag: 251, smooth: true });
    const skippedCodes = [];
    let qStartedId = null;
    let qFirstChunk = null;
    let qBytes = 0;
    await new Promise((resolve, reject) => {
      qStream.on('trackSkipped', evt => skippedCodes.push(evt.code));
      qStream.on('trackStart', info => {
        qStartedId = info.videoId;
      });
      qStream.on('data', chunk => {
        if (!qFirstChunk) qFirstChunk = chunk;
        qBytes += chunk.length;
        if (qBytes >= 32 * 1024) {
          qStream.destroy();
          resolve();
        }
      });
      qStream.on('error', reject);
      qStream.on('close', resolve);
      qStream.on('end', resolve);
    });
    assert(skippedCodes.includes(PLAYABILITY_CODES.AGE_RESTRICTED_LOGIN_REQUIRED), `Expected AGE_RESTRICTED skip, got ${skippedCodes}`);
    assert(skippedCodes.includes(PLAYABILITY_CODES.UNAVAILABLE), `Expected UNAVAILABLE skip, got ${skippedCodes}`);
    assert.strictEqual(qStartedId, testVideoId);
    assert(qFirstChunk && qFirstChunk[0] === 0x1a && qFirstChunk[1] === 0x45 && qFirstChunk[2] === 0xdf && qFirstChunk[3] === 0xa3);
    console.log(`streamQueue auto-skip + smooth WebM OK: skipped=[${skippedCodes.join(', ')}], streamed ${(qBytes / 1024).toFixed(1)} KB.`);

    // watchLive live broadcast verification (discovers active broadcast dynamically)
    const liveCandidates = await searchVideos('lofi live radio', 5);
    let verifiedLiveId = null;
    for (const cand of liveCandidates) {
      try {
        const lCtx = await resolveLiveContext(cand.videoId, { ...liveAuthOpts });
        if (lCtx && lCtx.isLive && lCtx.streamUrl) {
          verifiedLiveId = cand.videoId;
          break;
        }
      } catch (e) {
        // Candidate was not an active livestream; try next result
      }
    }
    if (verifiedLiveId) {
      const liveAudio = watchLive(verifiedLiveId, { ...liveAuthOpts });
      const liveChunks = [];
      let liveBytes = 0;
      let segCount = 0;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          liveAudio.destroy();
          reject(new Error('watchLive timed out waiting for live fMP4 segment'));
        }, 25000);
        liveAudio.on('liveSegment', () => {
          segCount++;
          if (segCount >= 1 && liveBytes > 0) {
            clearTimeout(timer);
            liveAudio.destroy();
            resolve();
          }
        });
        liveAudio.on('data', chunk => {
          liveChunks.push(chunk);
          liveBytes += chunk.length;
        });
        liveAudio.on('error', err => {
          clearTimeout(timer);
          reject(err);
        });
        liveAudio.on('close', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      const liveBuf = Buffer.concat(liveChunks);
      const liveU8 = new Uint8Array(liveBuf.buffer, liveBuf.byteOffset, liveBuf.byteLength);
      const liveBoxes = parseIsoBoxes(liveU8);
      const boxTypes = liveBoxes.map(b => b.type);
      assert(boxTypes.includes('ftyp') && boxTypes.includes('moov'), `Expected ftyp+moov in watchLive output, got ${boxTypes}`);
      assert(boxTypes.includes('moof') && boxTypes.includes('mdat'), `Expected moof+mdat in watchLive output, got ${boxTypes}`);
      const firstMoof = liveBoxes.find(b => b.type === 'moof');
      const liveDv = new DataView(liveU8.buffer, liveU8.byteOffset, liveU8.byteLength);
      const moofKids = parseIsoBoxes(liveU8, firstMoof.dataStart, firstMoof.dataEnd);
      const mfhdBox = moofKids.find(b => b.type === 'mfhd');
      assert.strictEqual(liveDv.getUint32(mfhdBox.dataStart + 4, false), 1, 'First live mfhd seq must be 1');
      const trafBox = moofKids.find(b => b.type === 'traf');
      const tfdtBox = parseIsoBoxes(liveU8, trafBox.dataStart, trafBox.dataEnd).find(b => b.type === 'tfdt');
      const tfdtVer = liveU8[tfdtBox.dataStart];
      const liveTfdt = tfdtVer === 1
        ? (BigInt(liveDv.getUint32(tfdtBox.dataStart + 4, false)) << 32n) | BigInt(liveDv.getUint32(tfdtBox.dataStart + 8, false))
        : BigInt(liveDv.getUint32(tfdtBox.dataStart + 4, false));
      assert.strictEqual(liveTfdt, 0n, `First live tfdt must be rebased to 0n, got ${liveTfdt}`);
      console.log(`watchLive OK (${verifiedLiveId}): ${liveBytes}B, boxes=[${boxTypes.slice(0, 4).join(',')}], mfhd=1, tfdt=0n.`);
    } else {
      console.warn('[Notice] Skipping watchLive assertion: no active live stream returned by search right now.');
    }

    // HTTP GET /related?v=aqz-KE-bpKQ&limit=3
    const srv3 = await startServer({ port: 0, host: '127.0.0.1' });
    try {
      const relHttp = await fetch(`${srv3.url}/related?v=${testVideoId}&limit=3`);
      assert.strictEqual(relHttp.status, 200);
      const relJson = await relHttp.json();
      assert.strictEqual(relJson.seedVideoId, testVideoId);
      assert(Array.isArray(relJson.items) && relJson.items.length >= 1 && relJson.items.length <= 3);
      console.log(`HTTP /related OK: ${relJson.items.length} items.`);
    } finally {
      await srv3.close();
    }
  } catch (err) {
    if (process.env.CI && !cli.live) {
      assert.strictEqual(unhandledRejections.length, 0, 'Unexpected unhandledRejection during offline tests');
      console.warn(`[CI Notice] Skipping live YouTube CDN test on datacenter IP: ${err.message}`);
      console.log('\nALL OFFLINE YTDLM VERIFICATION TESTS PASSED IN CI!');
      return;
    }
    throw err;
  }

  assert.strictEqual(unhandledRejections.length, 0, 'Unexpected unhandledRejection during verification');
  console.log('\nALL YTDLM VERIFICATION TESTS PASSED!');
}

runVerification().catch(err => {
  console.error('Verification failed:', err);
  process.exit(1);
});
