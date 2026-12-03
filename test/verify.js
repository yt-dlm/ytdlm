'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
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
  readResponseBytes,
  isAllowedYouTubeApiUrl,
  isAllowedThumbnailHost,
} = require('../src/http-safe');
const { parseArgs } = require('../bin/ytdlm');
const {
  streamAudio,
  getInfo,
  resolveSabrContext,
  clearContextCache,
  clearDecipherCache,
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
  muxer,
  protobuf,
  webm,
} = require('../src/index');

const unhandledRejections = [];
process.on('unhandledRejection', reason => {
  unhandledRejections.push(reason);
});

async function runOfflineUnitTests() {
  console.log('=== [0/3] Running Deterministic Offline Engine Tests (Protobuf / UMP / WebM / Speed / Security) ===');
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

  // Security: Zero child_process across src/ and bin/, zero transcode.js, zero long string literals
  assert(!fs.existsSync(path.join(__dirname, '../src/transcode.js')), 'src/transcode.js must not exist');
  for (const dir of ['src', 'bin']) {
    const dirPath = path.join(__dirname, '..', dir);
    for (const file of fs.readdirSync(dirPath)) {
      if (!file.endsWith('.js') && !file.endsWith('.mjs')) continue;
      const content = fs.readFileSync(path.join(dirPath, file), 'utf8');
      assert(!content.includes('child_process'), `${dir}/${file} must not reference child_process`);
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

  // Security: Check that innertube.js does not contain base64 credentials
  const innertubeSrc = fs.readFileSync(path.join(__dirname, '../src/innertube.js'), 'utf8');
  assert(!innertubeSrc.includes("Buffer.from('ODYxNTU2NzA4NDU0"), 'innertube.js should not contain base64 credentials');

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

  // Offline createSabrAudioStream pre-init destroy must never trigger UnhandledPromiseRejection
  const preInitAborted = streamAudio('00000000000', { guest: true });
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

    const postRes = await fetch(`${defaultSrv.url}/info?v=aqz-KE-bpKQ`, { method: 'POST' });
    assert.strictEqual(postRes.status, 405);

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

    // Failed /stream must not trigger UnhandledPromiseRejection or crash server
    const failedStreamRes = await fetch(`${defaultSrv.url}/stream?v=00000000000&guest=1`, {
      signal: AbortSignal.timeout(10000),
    });
    assert.strictEqual(failedStreamRes.status, 500);
    const failedStreamBody = await failedStreamRes.text();
    assert.deepStrictEqual(JSON.parse(failedStreamBody), { error: 'Internal Server Error' });
    await new Promise(r => setImmediate(r));
    assert.strictEqual(unhandledRejections.length, 0, 'Failed /stream must not emit unhandledRejection');
    const healthAfterStreamFail = await fetch(`${defaultSrv.url}/health`);
    assert.strictEqual(healthAfterStreamFail.status, 200);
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

  const mockHttp = http.createServer((req, res) => {
    if (req.url === '/redir') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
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
    await assert.rejects(
      () => fetchValidated(`${mockBase}/redir`, {}, u => u.startsWith(mockBase)),
      /Blocked redirect URL/
    );
    const bigResp = await fetch(`${mockBase}/big`);
    await assert.rejects(
      () => readResponseBytes(bigResp, 1024),
      /Response exceeds size limit/
    );
  } finally {
    await new Promise(resolve => mockHttp.close(resolve));
  }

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

  clearContextCache();
  clearDecipherCache();

  console.log('Offline Protobuf, UMP, WebM, Muxer, Formats, Templates, CLI & Security unit tests OK.');
}

async function runVerification() {
  await runOfflineUnitTests();

  // Creative Commons Attribution 3.0 benchmark: Blender Foundation - Big Buck Bunny
  const testVideoId = 'aqz-KE-bpKQ';
  try {
    console.log('\n=== [1/3] Testing getInfo() (Guest TVHTML5 SABR 251) ===');
    const t0 = Date.now();
    const info = await getInfo(testVideoId, { itag: 251, guest: true, speed: '1,25' });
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
    assert.strictEqual(info.isGuest, true);
    assert.strictEqual(info.itag, 251);
    assert.strictEqual(info.speed, 1.25);

    const ctx1 = await resolveSabrContext(testVideoId, { itag: 251, guest: true });
    const tCache0 = Date.now();
    const ctx2 = await resolveSabrContext(testVideoId, { itag: 251, guest: true });
    const cacheElapsed = Date.now() - tCache0;
    assert(cacheElapsed < 20, `Expected LRU context cache hit < 20ms, got ${cacheElapsed}ms`);
    assert.strictEqual(ctx1.videoId, ctx2.videoId);
    assert.strictEqual(ctx1.sabrUrl, ctx2.sabrUrl);
    console.log(`LRU context cache hit verified in ${cacheElapsed}ms.`);

    console.log('\n=== [2/3] Testing streamAudio() Real-Time Live Pipe ===');
    const streamStart = Date.now();
    const liveStream = streamAudio(testVideoId, { itag: 251, guest: true });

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

    console.log('\n=== [3/3] Testing HTTP Server (/info & /stream with speed=1.50) ===');
    const srv = await startServer({ port: 0, host: '127.0.0.1' });
    const actualPort = srv.server.address().port;
    const baseUrl = `http://127.0.0.1:${actualPort}`;
    console.log(`Server started at ${baseUrl}`);

    try {
      const healthResp = await fetch(`${baseUrl}/health`);
      assert.strictEqual(healthResp.status, 200);
      const healthJson = await healthResp.json();
      assert.strictEqual(healthJson.ok, true);
      assert.strictEqual(healthJson.version, '1.2.1');

      const infoResp = await fetch(`${baseUrl}/info?v=${testVideoId}&itag=251&guest=1&speed=1,50`);
      assert.strictEqual(infoResp.status, 200);
      const infoJson = await infoResp.json();
      assert.strictEqual(infoJson.videoId, testVideoId);
      assert.strictEqual(infoJson.itag, 251);
      assert.strictEqual(infoJson.speed, 1.5);
      console.log('HTTP /info OK:', infoJson.title, `(${infoJson.mode}, speed=${infoJson.speed}x)`);

      const abortCtrl = new AbortController();
      const streamResp = await fetch(`${baseUrl}/stream?v=${testVideoId}&itag=251&guest=1&speed=1.50`, {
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
    } finally {
      await srv.close();
    }

    console.log('\n=== [4/4] Testing Video, Muxer, Subtitles, Playlist & New HTTP Endpoints ===');
    const fmtInfo = await listFormats(testVideoId, { guest: true });
    assert(Array.isArray(fmtInfo.videoFormats) && fmtInfo.videoFormats.length > 0, 'Expected videoFormats');
    const topHeight = Math.max(...fmtInfo.videoFormats.map(f => Number(f.height) || 0));
    assert(topHeight >= 1080, `Expected top height >= 1080, got ${topHeight}`);
    assert(Array.isArray(fmtInfo.audioFormats) && fmtInfo.audioFormats.length > 0, 'Expected audioFormats');
    const fmtTable = formatFormatsTable(fmtInfo);
    assert(typeof fmtTable === 'string' && fmtTable.length > 50 && fmtTable.includes(testVideoId), 'Expected non-empty formats table');
    console.log(`listFormats OK: ${fmtInfo.videoFormats.length} video (top ${topHeight}p), ${fmtInfo.audioFormats.length} audio`);

    const shortVideoId = 'jNQXAC9IVRw';
    const tWebm0 = Date.now();
    const webmRes = await downloadVideo(shortVideoId, null, { guest: true, container: 'webm' });
    assert(webmRes.buffer && webmRes.buffer.length > 100000, `Expected WebM buffer > 100KB, got ${webmRes.buffer?.length}`);
    assert.strictEqual(webmRes.buffer[0], 0x1a);
    assert.strictEqual(webmRes.buffer[1], 0x45);
    assert.strictEqual(webmRes.buffer[2], 0xdf);
    assert.strictEqual(webmRes.buffer[3], 0xa3);
    assert.strictEqual(webmRes.includeAudio, true);
    assert(webmRes.audioFormat && webmRes.audioFormat.itag > 0, 'Expected muxed audioFormat.itag');
    console.log(`downloadVideo (WebM) OK in ${Date.now() - tWebm0}ms: ${(webmRes.buffer.length / 1024).toFixed(1)} KB (v=${webmRes.videoFormat.itag}+a=${webmRes.audioFormat.itag})`);

    const tMp40 = Date.now();
    const mp4Res = await downloadVideo(shortVideoId, null, { guest: true, container: 'mp4' });
    assert(mp4Res.buffer && mp4Res.buffer.length > 100000, `Expected MP4 buffer > 100KB, got ${mp4Res.buffer?.length}`);
    assert.strictEqual(mp4Res.buffer[4], 0x66);
    assert.strictEqual(mp4Res.buffer[5], 0x74);
    assert.strictEqual(mp4Res.buffer[6], 0x79);
    assert.strictEqual(mp4Res.buffer[7], 0x70);
    assert(mp4Res.buffer.includes(Buffer.from('moov')), 'Expected ISO BMFF moov box');
    assert(mp4Res.buffer.includes(Buffer.from('moof')), 'Expected ISO BMFF moof box');
    console.log(`downloadVideo (fMP4) OK in ${Date.now() - tMp40}ms: ${(mp4Res.buffer.length / 1024).toFixed(1)} KB (v=${mp4Res.videoFormat.itag}+a=${mp4Res.audioFormat.itag})`);

    const subs = await getSubtitles(shortVideoId, { guest: true, lang: 'en', format: 'srt' });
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
      const fResp = await fetch(`${baseUrl2}/formats?v=${shortVideoId}&guest=1`);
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
  } catch (err) {
    if (process.env.CI) {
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
