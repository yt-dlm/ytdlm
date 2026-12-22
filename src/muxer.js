'use strict';

// Pure-JS Media Muxer Engine (zero external binaries):
// - WebM/Opus -> RFC 7845 Ogg Opus (.opus) Remuxer
// - WebM Video + Opus Audio Lossless Muxer (.webm)
// - fMP4 (ISO BMFF) Video + Audio Lossless Muxer (.mp4)
// - Single-track WebM Duration & Cues Finalizer

function readEbmlId(bytes, off) {
  if (!bytes || off >= bytes.length) return null;
  const first = bytes[off];
  if (first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 4 && (first & mask) === 0) {
    length++;
    mask >>= 1;
  }
  if (length > 4 || off + length > bytes.length) return null;
  let id = 0;
  for (let i = 0; i < length; i++) {
    id = id * 256 + bytes[off + i];
  }
  return { id, length };
}

function readEbmlVint(bytes, off) {
  if (!bytes || off >= bytes.length) return null;
  const first = bytes[off];
  if (first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    length++;
    mask >>= 1;
  }
  if (length > 8 || off + length > bytes.length) return null;

  let value = first & (mask - 1);
  for (let i = 1; i < length; i++) {
    value = value * 256 + bytes[off + i];
  }
  let isUnknown = false;
  if (length <= 6) {
    isUnknown = value === Math.pow(2, 7 * length) - 1;
  } else {
    isUnknown = first === (mask | (mask - 1));
    for (let i = 1; i < length && isUnknown; i++) {
      if (bytes[off + i] !== 0xff) isUnknown = false;
    }
  }
  return { value, length, isUnknown };
}

function encodeEbmlVint(value, minWidth = 1) {
  let v = Math.max(0, Math.floor(Number(value) || 0));
  let len = 1;
  let mask = 0x80;
  while (len < 8) {
    if (v < Math.pow(2, 7 * len) - 1 && len >= minWidth) break;
    len++;
    mask >>= 1;
  }
  const out = new Uint8Array(len);
  for (let i = len - 1; i > 0; i--) {
    out[i] = v & 0xff;
    v = Math.floor(v / 256);
  }
  out[0] = (v & (mask - 1)) | mask;
  return out;
}

function encodeEbmlIdBytes(id) {
  if (id <= 0xff) return new Uint8Array([id]);
  if (id <= 0xffff) return new Uint8Array([(id >>> 8) & 0xff, id & 0xff]);
  if (id <= 0xffffff) {
    return new Uint8Array([(id >>> 16) & 0xff, (id >>> 8) & 0xff, id & 0xff]);
  }
  return new Uint8Array([
    (id >>> 24) & 0xff,
    (id >>> 16) & 0xff,
    (id >>> 8) & 0xff,
    id & 0xff,
  ]);
}

function encodeEbmlElement(id, payload) {
  const idBytes = Array.isArray(id) ? new Uint8Array(id) : encodeEbmlIdBytes(id);
  const szBytes = encodeEbmlVint(payload.length);
  const out = new Uint8Array(idBytes.length + szBytes.length + payload.length);
  out.set(idBytes, 0);
  out.set(szBytes, idBytes.length);
  out.set(payload, idBytes.length + szBytes.length);
  return out;
}

function encodeEbmlUIntPayload(num) {
  const n = Math.max(0, Math.floor(Number(num) || 0));
  if (n <= 0xff) return new Uint8Array([n]);
  if (n <= 0xffff) return new Uint8Array([(n >>> 8) & 0xff, n & 0xff]);
  if (n <= 0xffffff) {
    return new Uint8Array([(n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
  }
  if (n <= 0xffffffff) {
    return new Uint8Array([
      (n >>> 24) & 0xff,
      (n >>> 16) & 0xff,
      (n >>> 8) & 0xff,
      n & 0xff,
    ]);
  }
  const buf = new Uint8Array(8);
  let bi = BigInt(n);
  for (let i = 7; i >= 0; i--) {
    buf[i] = Number(bi & 0xffn);
    bi >>= 8n;
  }
  let firstNonZero = 0;
  while (firstNonZero < 7 && buf[firstNonZero] === 0) firstNonZero++;
  return buf.subarray(firstNonZero);
}

function encodeEbmlUInt(id, num) {
  return encodeEbmlElement(id, encodeEbmlUIntPayload(num));
}

const MATROSKA_LEVEL1_IDS = new Set([
  0x1f43b675,
  0x1c53bb6b,
  0x114d9b74,
  0x1549a966,
  0x1654ae6b,
  0x1254c367,
  0x1941a469,
]);

function readEbmlUInt(bytes, start, end) {
  const len = end - start;
  if (len <= 0 || len > 8 || start < 0 || end > bytes.length) return 0;
  let v = 0;
  for (let i = start; i < end; i++) {
    v = v * 256 + bytes[i];
  }
  return Number.isFinite(v) ? v : 0;
}

function concatU8(arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function parseBlockFrames(bytes, dataStart, dataEnd) {
  const trackVint = readEbmlVint(bytes, dataStart);
  if (!trackVint) return null;
  const hdrEnd = dataStart + trackVint.length + 3;
  if (hdrEnd > dataEnd) return null;

  const tcOff = dataStart + trackVint.length;
  let relTc = (bytes[tcOff] << 8) | bytes[tcOff + 1];
  if (relTc >= 0x8000) relTc -= 0x10000;
  const flags = bytes[tcOff + 2];
  const lacing = (flags >> 1) & 0x03;

  if (lacing === 0) {
    return {
      trackNumber: trackVint.value,
      relTc,
      flags,
      frames: [bytes.subarray(hdrEnd, dataEnd)],
      rawPayload: bytes.subarray(hdrEnd, dataEnd),
    };
  }

  if (hdrEnd >= dataEnd) return null;
  const numFrames = bytes[hdrEnd] + 1;
  let pos = hdrEnd + 1;
  const frames = [];

  if (lacing === 1) {
    const sizes = [];
    let sum = 0;
    for (let i = 0; i < numFrames - 1; i++) {
      let sz = 0;
      while (pos < dataEnd) {
        const b = bytes[pos++];
        sz += b;
        if (b < 255) break;
      }
      sizes.push(sz);
      sum += sz;
    }
    sizes.push(Math.max(0, dataEnd - pos - sum));
    for (const sz of sizes) {
      if (pos + sz > dataEnd) break;
      frames.push(bytes.subarray(pos, pos + sz));
      pos += sz;
    }
  } else if (lacing === 2) {
    const rem = dataEnd - pos;
    const frameSize = Math.floor(rem / numFrames);
    for (let i = 0; i < numFrames; i++) {
      if (pos + frameSize > dataEnd) break;
      frames.push(bytes.subarray(pos, pos + frameSize));
      pos += frameSize;
    }
  } else if (lacing === 3) {
    const sizes = [];
    let sum = 0;
    const firstSz = readEbmlVint(bytes, pos);
    if (!firstSz) return null;
    pos += firstSz.length;
    let prev = firstSz.value;
    sizes.push(prev);
    sum += prev;
    for (let i = 1; i < numFrames - 1; i++) {
      const dv = readEbmlVint(bytes, pos);
      if (!dv) break;
      pos += dv.length;
      const bias = Math.pow(2, 7 * dv.length - 1) - 1;
      prev = prev + (dv.value - bias);
      if (prev < 0) prev = 0;
      sizes.push(prev);
      sum += prev;
    }
    sizes.push(Math.max(0, dataEnd - pos - sum));
    for (const sz of sizes) {
      if (pos + sz > dataEnd) break;
      frames.push(bytes.subarray(pos, pos + sz));
      pos += sz;
    }
  }

  return {
    trackNumber: trackVint.value,
    relTc,
    flags,
    frames,
    rawPayload: bytes.subarray(hdrEnd, dataEnd),
  };
}

function parseWebmContainer(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 16) return null;

  const firstId = readEbmlId(bytes, 0);
  if (!firstId || firstId.id !== 0x1a45dfa3) return null;
  const ebmlSz = readEbmlVint(bytes, firstId.length);
  if (!ebmlSz) return null;
  const ebmlEnd = firstId.length + ebmlSz.length + ebmlSz.value;
  if (ebmlEnd > bytes.length) return null;
  const ebmlHeader = bytes.subarray(0, ebmlEnd);

  let segPos = ebmlEnd;
  while (segPos < bytes.length - 8) {
    const idObj = readEbmlId(bytes, segPos);
    if (!idObj) break;
    if (idObj.id === 0x18538067) break;
    const szObj = readEbmlVint(bytes, segPos + idObj.length);
    if (!szObj || szObj.isUnknown) break;
    segPos += idObj.length + szObj.length + szObj.value;
  }
  const segId = readEbmlId(bytes, segPos);
  if (!segId || segId.id !== 0x18538067) return null;
  const segSz = readEbmlVint(bytes, segPos + segId.length);
  if (!segSz) return null;

  const segDataStart = segPos + segId.length + segSz.length;
  const segDataEnd = segSz.isUnknown
    ? bytes.length
    : Math.min(bytes.length, segDataStart + segSz.value);

  let timecodeScaleNs = 1000000;
  const tracks = [];
  const blocks = [];

  let pos = segDataStart;
  while (pos < segDataEnd) {
    const elId = readEbmlId(bytes, pos);
    if (!elId) break;
    const elSz = readEbmlVint(bytes, pos + elId.length);
    if (!elSz) break;
    const dataStart = pos + elId.length + elSz.length;
    const dataEnd = elSz.isUnknown
      ? segDataEnd
      : Math.min(segDataEnd, dataStart + elSz.value);
    let nextPos = dataEnd;

    if (elId.id === 0x1549a966) {
      let cPos = dataStart;
      while (cPos < dataEnd) {
        const cId = readEbmlId(bytes, cPos);
        if (!cId) break;
        const cSz = readEbmlVint(bytes, cPos + cId.length);
        if (!cSz) break;
        const cDataStart = cPos + cId.length + cSz.length;
        const cDataEnd = cSz.isUnknown
          ? dataEnd
          : Math.min(dataEnd, cDataStart + cSz.value);
        if (cId.id === 0x2ad7b1) {
          const sc = readEbmlUInt(bytes, cDataStart, cDataEnd);
          if (sc > 0 && Number.isFinite(sc)) timecodeScaleNs = sc;
        }
        if (cDataEnd <= cPos) break;
        cPos = cDataEnd;
      }
    } else if (elId.id === 0x1654ae6b) {
      let tPos = dataStart;
      while (tPos < dataEnd) {
        const tId = readEbmlId(bytes, tPos);
        if (!tId) break;
        const tSz = readEbmlVint(bytes, tPos + tId.length);
        if (!tSz) break;
        const tDataStart = tPos + tId.length + tSz.length;
        const tDataEnd = tSz.isUnknown
          ? dataEnd
          : Math.min(dataEnd, tDataStart + tSz.value);
        if (tId.id === 0xae) {
          const track = {
            rawEntry: bytes.subarray(tPos, tDataEnd),
            rawPayload: bytes.subarray(tDataStart, tDataEnd),
            trackNumber: 1,
            trackType: 0,
            codecId: '',
            codecPrivate: null,
            codecDelayNs: 0,
            seekPreRollNs: 0,
          };
          let sPos = tDataStart;
          while (sPos < tDataEnd) {
            const sId = readEbmlId(bytes, sPos);
            if (!sId) break;
            const sSz = readEbmlVint(bytes, sPos + sId.length);
            if (!sSz) break;
            const sDataStart = sPos + sId.length + sSz.length;
            const sDataEnd = sSz.isUnknown
              ? tDataEnd
              : Math.min(tDataEnd, sDataStart + sSz.value);
            if (sId.id === 0xd7) {
              track.trackNumber = readEbmlUInt(bytes, sDataStart, sDataEnd);
            } else if (sId.id === 0x83) {
              track.trackType = readEbmlUInt(bytes, sDataStart, sDataEnd);
            } else if (sId.id === 0x86) {
              track.codecId = new TextDecoder().decode(bytes.subarray(sDataStart, sDataEnd));
            } else if (sId.id === 0x63a2) {
              track.codecPrivate = bytes.subarray(sDataStart, sDataEnd);
            } else if (sId.id === 0x56aa) {
              track.codecDelayNs = readEbmlUInt(bytes, sDataStart, sDataEnd);
            } else if (sId.id === 0x56bb) {
              track.seekPreRollNs = readEbmlUInt(bytes, sDataStart, sDataEnd);
            }
            if (sDataEnd <= sPos) break;
            sPos = sDataEnd;
          }
          tracks.push(track);
        }
        if (tDataEnd <= tPos) break;
        tPos = tDataEnd;
      }
    } else if (elId.id === 0x1f43b675) {
      let clusterTc = 0;
      let cPos = dataStart;
      while (cPos < dataEnd) {
        const cId = readEbmlId(bytes, cPos);
        if (!cId) break;
        if (elSz.isUnknown && MATROSKA_LEVEL1_IDS.has(cId.id)) {
          break;
        }
        const cSz = readEbmlVint(bytes, cPos + cId.length);
        if (!cSz) break;
        const cDataStart = cPos + cId.length + cSz.length;
        const cDataEnd = cSz.isUnknown
          ? dataEnd
          : Math.min(dataEnd, cDataStart + cSz.value);

        if (cId.id === 0xe7) {
          clusterTc = readEbmlUInt(bytes, cDataStart, cDataEnd);
        } else if (cId.id === 0xa3) {
          const blk = parseBlockFrames(bytes, cDataStart, cDataEnd);
          if (blk) {
            const absTimeMs = Math.round(((clusterTc + blk.relTc) * timecodeScaleNs) / 1000000);
            if (Number.isFinite(absTimeMs)) {
              blocks.push({
                trackNumber: blk.trackNumber,
                timeMs: Math.max(0, absTimeMs),
                flags: blk.flags,
                isKeyframe: (blk.flags & 0x80) !== 0,
                frames: blk.frames,
                rawPayload: blk.rawPayload,
                discardPadding: 0,
                blockDuration: null,
              });
            }
          }
        } else if (cId.id === 0xa0) {
          let blk = null;
          let discardPadding = 0;
          let blockDuration = null;
          let bgPos = cDataStart;
          while (bgPos < cDataEnd) {
            const bgId = readEbmlId(bytes, bgPos);
            if (!bgId) break;
            const bgSz = readEbmlVint(bytes, bgPos + bgId.length);
            if (!bgSz) break;
            const bgDataStart = bgPos + bgId.length + bgSz.length;
            const bgDataEnd = bgSz.isUnknown
              ? cDataEnd
              : Math.min(cDataEnd, bgDataStart + bgSz.value);
            if (bgId.id === 0xa1) {
              blk = parseBlockFrames(bytes, bgDataStart, bgDataEnd);
            } else if (bgId.id === 0x9b) {
              blockDuration = readEbmlUInt(bytes, bgDataStart, bgDataEnd);
            } else if (bgId.id === 0x75a2) {
              let val = 0;
              const len = bgDataEnd - bgDataStart;
              if (len > 0 && len <= 8) {
                val = bytes[bgDataStart] >= 0x80 ? bytes[bgDataStart] - 256 : bytes[bgDataStart];
                for (let i = 1; i < len; i++) val = val * 256 + bytes[bgDataStart + i];
              }
              discardPadding = Number.isFinite(val) ? val : 0;
            }
            if (bgDataEnd <= bgPos) break;
            bgPos = bgDataEnd;
          }
          if (blk) {
            const absTimeMs = Math.round(((clusterTc + blk.relTc) * timecodeScaleNs) / 1000000);
            if (Number.isFinite(absTimeMs)) {
              blocks.push({
                trackNumber: blk.trackNumber,
                timeMs: Math.max(0, absTimeMs),
                flags: blk.flags,
                isKeyframe: (blk.flags & 0x80) !== 0,
                frames: blk.frames,
                rawPayload: blk.rawPayload,
                discardPadding,
                blockDuration,
              });
            }
          }
        }
        if (cDataEnd <= cPos) break;
        cPos = cDataEnd;
      }
      if (elSz.isUnknown) {
        nextPos = cPos;
      }
    }

    if (nextPos <= pos) break;
    pos = nextPos;
  }

  return { ebmlHeader, timecodeScaleNs, tracks, blocks };
}

// 1. WEBM/OPUS -> RFC 7845 OGG OPUS (.opus) REMUXER
const OGG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) {
      r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    }
    table[i] = r >>> 0;
  }
  return table;
})();

function oggCrc32(bytes) {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) {
    crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
  }
  return crc >>> 0;
}

const OPUS_CONFIG_SAMPLES_48K = [
  480, 960, 1920, 2880,
  480, 960, 1920, 2880,
  480, 960, 1920, 2880,
  480, 960,
  480, 960,
  120, 240, 480, 960,
  120, 240, 480, 960,
  120, 240, 480, 960,
  120, 240, 480, 960,
];

function getOpusPacketSamples48k(packet) {
  if (!packet || packet.length === 0) return 960;
  const toc = packet[0];
  const config = (toc >> 3) & 0x1f;
  const frameCode = toc & 0x03;
  const samplesPerFrame = OPUS_CONFIG_SAMPLES_48K[config] || 960;
  let frameCount = 1;
  if (frameCode === 1 || frameCode === 2) {
    frameCount = 2;
  } else if (frameCode === 3 && packet.length >= 2) {
    frameCount = packet[1] & 0x3f;
    if (frameCount === 0) frameCount = 1;
  }
  return samplesPerFrame * frameCount;
}

function buildOggPage(headerType, granulePosBigInt, serial, pageSeq, segments, payloadChunks) {
  const segCount = segments.length;
  if (segCount > 255) {
    throw new Error('Ogg page segment count exceeds 255');
  }
  let payloadLen = 0;
  for (const c of payloadChunks) payloadLen += c.length;

  const page = new Uint8Array(27 + segCount + payloadLen);
  page[0] = 0x4f;
  page[1] = 0x67;
  page[2] = 0x67;
  page[3] = 0x53;
  page[4] = 0x00;
  page[5] = headerType & 0xff;

  let g = granulePosBigInt;
  for (let i = 0; i < 8; i++) {
    page[6 + i] = Number(g & 0xffn);
    g >>= 8n;
  }

  const dv = new DataView(page.buffer, page.byteOffset, page.byteLength);
  dv.setUint32(14, serial >>> 0, true);
  dv.setUint32(18, pageSeq >>> 0, true);
  dv.setUint32(22, 0, true);
  page[26] = segCount & 0xff;

  for (let i = 0; i < segCount; i++) {
    page[27 + i] = segments[i];
  }

  let off = 27 + segCount;
  for (const c of payloadChunks) {
    page.set(c, off);
    off += c.length;
  }

  dv.setUint32(22, oggCrc32(page), true);
  return page;
}

function buildOpusTagsPacket(meta = {}) {
  const enc = new TextEncoder();
  const vendor = enc.encode('ytdlm');
  const comments = [];
  if (meta.title) comments.push(enc.encode(`TITLE=${meta.title}`));
  if (meta.author) comments.push(enc.encode(`ARTIST=${meta.author}`));
  if (meta.encoder) comments.push(enc.encode(`ENCODER=${meta.encoder}`));

  let totalLen = 8 + 4 + vendor.length + 4;
  for (const c of comments) totalLen += 4 + c.length;

  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  out.set(enc.encode('OpusTags'), 0);
  let off = 8;
  dv.setUint32(off, vendor.length, true);
  off += 4;
  out.set(vendor, off);
  off += vendor.length;
  dv.setUint32(off, comments.length, true);
  off += 4;
  for (const c of comments) {
    dv.setUint32(off, c.length, true);
    off += 4;
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function packetToLacing(len) {
  const segs = [];
  let rem = len;
  while (rem >= 255) {
    segs.push(255);
    rem -= 255;
  }
  segs.push(rem);
  return segs;
}

function writePacketPages(pages, packet, firstHeaderType, granulePos, serial, seqRef) {
  const segs = packetToLacing(packet.length);
  if (segs.length <= 255) {
    pages.push(
      buildOggPage(firstHeaderType, granulePos, serial, seqRef.value++, segs, [packet])
    );
    return;
  }
  let dataOff = 0;
  let segIdx = 0;
  while (segIdx < segs.length) {
    const take = Math.min(255, segs.length - segIdx);
    const pageSegs = segs.slice(segIdx, segIdx + take);
    let chunkBytes = 0;
    for (const s of pageSegs) chunkBytes += s;
    const isFirst = segIdx === 0;
    const isLast = segIdx + take >= segs.length;
    const hType = isFirst ? firstHeaderType : 0x01;
    const gPos = isLast ? granulePos : 0xffffffffffffffffn;
    const chunk = packet.subarray(dataOff, dataOff + chunkBytes);
    pages.push(
      buildOggPage(hType, gPos, serial, seqRef.value++, pageSegs, [chunk])
    );
    dataOff += chunkBytes;
    segIdx += take;
  }
}

function remuxWebmOpusToOggOpus(webmInput, meta = {}) {
  try {
    const parsed = parseWebmContainer(webmInput);
    if (!parsed || !parsed.tracks.length || !parsed.blocks.length) {
      return { ok: false, error: 'INVALID_WEBM_STRUCTURE' };
    }

    const opusTrack = parsed.tracks.find(t => t.codecId === 'A_OPUS' || t.trackType === 2);
    if (!opusTrack) {
      return { ok: false, error: 'NO_OPUS_TRACK' };
    }

    let opusHead = opusTrack.codecPrivate ? new Uint8Array(opusTrack.codecPrivate) : null;
    if (
      !opusHead ||
      opusHead.length < 19 ||
      opusHead[0] !== 0x4f ||
      opusHead[1] !== 0x70 ||
      opusHead[2] !== 0x75 ||
      opusHead[3] !== 0x73 ||
      opusHead[4] !== 0x48 ||
      opusHead[5] !== 0x65 ||
      opusHead[6] !== 0x61 ||
      opusHead[7] !== 0x64
    ) {
      opusHead = new Uint8Array(19);
      opusHead.set(new TextEncoder().encode('OpusHead'), 0);
      opusHead[8] = 1;
      opusHead[9] = 2;
      const preSkipVal =
        opusTrack.codecDelayNs > 0 ? Math.round((opusTrack.codecDelayNs * 48) / 1000000) : 312;
      new DataView(opusHead.buffer).setUint16(10, preSkipVal, true);
      new DataView(opusHead.buffer).setUint32(12, 48000, true);
      new DataView(opusHead.buffer).setInt16(16, 0, true);
      opusHead[18] = 0;
    }

    const preSkip = new DataView(opusHead.buffer, opusHead.byteOffset, opusHead.byteLength).getUint16(
      10,
      true
    );
    const audioBlocks = parsed.blocks.filter(b => b.trackNumber === opusTrack.trackNumber);
    if (audioBlocks.length === 0) {
      return { ok: false, error: 'NO_OPUS_BLOCKS' };
    }

    const packets = [];
    for (const blk of audioBlocks) {
      for (let fi = 0; fi < blk.frames.length; fi++) {
        const frame = blk.frames[fi];
        if (frame && frame.length > 0) {
          const isLastInBlk = fi === blk.frames.length - 1;
          packets.push({
            data: frame,
            samples: getOpusPacketSamples48k(frame),
            discardPaddingNs: isLastInBlk ? blk.discardPadding || 0 : 0,
          });
        }
      }
    }
    if (packets.length === 0) {
      return { ok: false, error: 'NO_OPUS_PACKETS' };
    }

    const serial = (Date.now() ^ 0x5954444c) >>> 0;
    const pages = [];
    const seqRef = { value: 0 };

    writePacketPages(pages, opusHead, 0x02, 0n, serial, seqRef);
    const opusTags = buildOpusTagsPacket(meta);
    writePacketPages(pages, opusTags, 0x00, 0n, serial, seqRef);
    let pageSeq = seqRef.value;

    let granule = 0n;
    let curSegs = [];
    let curChunks = [];
    let curPackets = 0;
    let pageHeaderType = 0x00;

    for (let i = 0; i < packets.length; i++) {
      const pkt = packets[i];
      const isLastPacket = i === packets.length - 1;
      const pktSegs = packetToLacing(pkt.data.length);

      let pktSamples = BigInt(pkt.samples);
      if (isLastPacket && pkt.discardPaddingNs > 0) {
        const discardSamples = BigInt(Math.round((pkt.discardPaddingNs * 48) / 1000000));
        if (discardSamples > 0n && discardSamples < pktSamples) {
          pktSamples -= discardSamples;
        }
      }

      if (curSegs.length > 0 && (curSegs.length + pktSegs.length > 255 || curPackets >= 50)) {
        pages.push(buildOggPage(pageHeaderType, granule, serial, pageSeq++, curSegs, curChunks));
        curSegs = [];
        curChunks = [];
        curPackets = 0;
        pageHeaderType = 0x00;
      }

      granule += pktSamples;

      if (pktSegs.length <= 255) {
        for (const s of pktSegs) curSegs.push(s);
        curChunks.push(pkt.data);
        curPackets++;
      } else {
        let dataOff = 0;
        let segIdx = 0;
        while (segIdx < pktSegs.length) {
          const room = 255 - curSegs.length;
          const take = Math.min(room, pktSegs.length - segIdx);
          let chunkBytes = 0;
          for (let k = 0; k < take; k++) {
            const s = pktSegs[segIdx + k];
            curSegs.push(s);
            chunkBytes += s;
          }
          curChunks.push(pkt.data.subarray(dataOff, dataOff + chunkBytes));
          dataOff += chunkBytes;
          segIdx += take;
          if (segIdx < pktSegs.length) {
            pages.push(
              buildOggPage(pageHeaderType, 0xffffffffffffffffn, serial, pageSeq++, curSegs, curChunks)
            );
            curSegs = [];
            curChunks = [];
            curPackets = 0;
            pageHeaderType = 0x01;
          } else {
            curPackets++;
          }
        }
      }

      if (isLastPacket && curSegs.length > 0) {
        pages.push(
          buildOggPage(pageHeaderType | 0x04, granule, serial, pageSeq++, curSegs, curChunks)
        );
        curSegs = [];
        curChunks = [];
      }
    }

    const oggBytes = concatU8(pages);
    const effectiveSamples = Math.max(0, Number(granule) - preSkip);
    return {
      ok: true,
      bytes: oggBytes,
      packetCount: packets.length,
      durationSec: effectiveSamples / 48000,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'OPUS_REMUX_FAILED' };
  }
}

// 2. WEBM VIDEO + AUDIO LOSSLESS MUXER (.webm)
function rewriteTrackEntry(rawPayload, newTrackNumber, newTrackUid) {
  const parts = [];
  let hasTrackNum = false;
  let hasTrackUid = false;
  let pos = 0;
  while (pos < rawPayload.length) {
    const elId = readEbmlId(rawPayload, pos);
    if (!elId) break;
    const elSz = readEbmlVint(rawPayload, pos + elId.length);
    if (!elSz) break;
    const dStart = pos + elId.length + elSz.length;
    const dEnd = elSz.isUnknown
      ? rawPayload.length
      : Math.min(rawPayload.length, dStart + elSz.value);

    if (elId.id === 0xd7) {
      parts.push(encodeEbmlUInt(0xd7, newTrackNumber));
      hasTrackNum = true;
    } else if (elId.id === 0x73c5) {
      parts.push(encodeEbmlUInt(0x73c5, newTrackUid));
      hasTrackUid = true;
    } else {
      parts.push(rawPayload.subarray(pos, dEnd));
    }

    if (dEnd <= pos) break;
    pos = dEnd;
  }
  if (!hasTrackNum) parts.unshift(encodeEbmlUInt(0xd7, newTrackNumber));
  if (!hasTrackUid) parts.push(encodeEbmlUInt(0x73c5, newTrackUid));
  return encodeEbmlElement(0xae, concatU8(parts));
}

function buildMuxerSeekHead(infoOffset, tracksOffset, cuesOffset) {
  const entries = [
    { id: [0x15, 0x49, 0xa9, 0x66], pos: infoOffset },
    { id: [0x16, 0x54, 0xae, 0x6b], pos: tracksOffset },
    { id: [0x1c, 0x53, 0xbb, 0x6b], pos: cuesOffset },
  ];
  const out = new Uint8Array(56);
  out[0] = 0x11;
  out[1] = 0x4d;
  out[2] = 0x9b;
  out[3] = 0x74;
  out[4] = 0x80 | 51;
  let off = 5;
  for (const e of entries) {
    out[off++] = 0x4d;
    out[off++] = 0xbb;
    out[off++] = 0x8e;
    out[off++] = 0x53;
    out[off++] = 0xab;
    out[off++] = 0x84;
    out[off++] = e.id[0];
    out[off++] = e.id[1];
    out[off++] = e.id[2];
    out[off++] = e.id[3];
    out[off++] = 0x53;
    out[off++] = 0xac;
    out[off++] = 0x84;
    const p = Math.max(0, Math.floor(Number(e.pos) || 0));
    out[off++] = (p >>> 24) & 0xff;
    out[off++] = (p >>> 16) & 0xff;
    out[off++] = (p >>> 8) & 0xff;
    out[off++] = p & 0xff;
  }
  return out;
}

function buildMuxerCues(cueEntries, trackNumber = 1) {
  if (!cueEntries || cueEntries.length === 0) return null;
  const points = [];
  const trackNumBytes = encodeEbmlUInt(0xf7, trackNumber);
  for (const entry of cueEntries) {
    const cueTimeBytes = encodeEbmlUInt(0xb3, entry.timeMs);
    const clusterPosBytes = encodeEbmlUInt(0xf1, entry.clusterOffset);
    const trackPosElem = encodeEbmlElement(0xb7, concatU8([trackNumBytes, clusterPosBytes]));
    points.push(encodeEbmlElement(0xbb, concatU8([cueTimeBytes, trackPosElem])));
  }
  return encodeEbmlElement(0x1c53bb6b, concatU8(points));
}

function buildSimpleBlock(trackNum, relTc, flags, rawPayload) {
  const trackVint = encodeEbmlVint(trackNum);
  const body = new Uint8Array(trackVint.length + 3 + rawPayload.length);
  body.set(trackVint, 0);
  const tc = Math.max(-32768, Math.min(32767, Math.round(relTc)));
  body[trackVint.length] = (tc >> 8) & 0xff;
  body[trackVint.length + 1] = tc & 0xff;
  body[trackVint.length + 2] = flags & 0xff;
  body.set(rawPayload, trackVint.length + 3);
  return encodeEbmlElement(0xa3, body);
}

function buildMuxerInfo(durationMs) {
  const tcScale = new Uint8Array([0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40]);
  const durElem = new Uint8Array(11);
  durElem[0] = 0x44;
  durElem[1] = 0x89;
  durElem[2] = 0x88;
  new DataView(durElem.buffer).setFloat64(3, Math.max(0, Number(durationMs) || 0), false);
  const muxingApp = encodeEbmlElement(0x4d80, new TextEncoder().encode('ytdlm'));
  const writingApp = encodeEbmlElement(0x5741, new TextEncoder().encode('ytdlm'));
  return encodeEbmlElement(0x1549a966, concatU8([tcScale, durElem, muxingApp, writingApp]));
}

function assembleWebmFromTracksAndBlocks(ebmlHeader, trackEntries, allBlocks, cueTrackNumber = 1) {
  allBlocks.sort((a, b) => a.timeMs - b.timeMs || a.outTrack - b.outTrack);

  let maxTimeMs = 0;
  for (const b of allBlocks) {
    if (b.timeMs > maxTimeMs) maxTimeMs = b.timeMs;
  }
  const durationMs = maxTimeMs + 33;

  const clusters = [];
  let curClusterTc = null;
  let curClusterBlocks = [];
  let curHasVideoKey = false;

  const flushCluster = () => {
    if (curClusterBlocks.length === 0) return;
    const tcElem = encodeEbmlUInt(0xe7, curClusterTc);
    const parts = [tcElem];
    for (const blk of curClusterBlocks) {
      const rel = blk.timeMs - curClusterTc;
      parts.push(buildSimpleBlock(blk.outTrack, rel, blk.flags, blk.rawPayload));
    }
    clusters.push({
      timeMs: curClusterTc,
      hasCue: curHasVideoKey,
      elem: encodeEbmlElement(0x1f43b675, concatU8(parts)),
    });
    curClusterBlocks = [];
    curClusterTc = null;
    curHasVideoKey = false;
  };

  for (const blk of allBlocks) {
    const isCueKey = blk.outTrack === cueTrackNumber && blk.isKeyframe;
    if (curClusterTc === null) {
      curClusterTc = blk.timeMs;
      curHasVideoKey = isCueKey;
    } else {
      const rel = blk.timeMs - curClusterTc;
      const shouldSplit = (isCueKey && rel >= 1000) || rel > 10000 || rel < -30000;
      if (shouldSplit) {
        flushCluster();
        curClusterTc = blk.timeMs;
        curHasVideoKey = isCueKey;
      } else if (isCueKey) {
        curHasVideoKey = true;
      }
    }
    curClusterBlocks.push(blk);
  }
  flushCluster();

  const infoElem = buildMuxerInfo(durationMs);
  const tracksElem = encodeEbmlElement(0x1654ae6b, concatU8(trackEntries));

  const infoOffset = 56;
  const tracksOffset = infoOffset + infoElem.length;
  const cuesOffset = tracksOffset + tracksElem.length;
  const seekHeadElem = buildMuxerSeekHead(infoOffset, tracksOffset, cuesOffset);

  let cuesElem = null;
  let cuesLen = 0;
  for (let pass = 0; pass < 5; pass++) {
    const cueEntries = [];
    let curOffset = cuesOffset + cuesLen;
    for (let i = 0; i < clusters.length; i++) {
      const c = clusters[i];
      if (i === 0 || c.hasCue) {
        cueEntries.push({ timeMs: c.timeMs, clusterOffset: curOffset });
      }
      curOffset += c.elem.length;
    }
    const nextCues = buildMuxerCues(cueEntries, cueTrackNumber);
    const nextLen = nextCues ? nextCues.length : 0;
    cuesElem = nextCues;
    if (nextLen === cuesLen) break;
    cuesLen = nextLen;
  }

  let totalClustersLen = 0;
  for (const c of clusters) totalClustersLen += c.elem.length;
  const totalSegPayloadLen = cuesOffset + cuesLen + totalClustersLen;

  const segHeader = new Uint8Array(12);
  segHeader[0] = 0x18;
  segHeader[1] = 0x53;
  segHeader[2] = 0x80;
  segHeader[3] = 0x67;
  segHeader[4] = 0x01;
  let v = BigInt(totalSegPayloadLen);
  for (let b = 11; b >= 5; b--) {
    segHeader[b] = Number(v & 0xffn);
    v >>= 8n;
  }

  const finalParts = [ebmlHeader, segHeader, seekHeadElem, infoElem, tracksElem];
  if (cuesElem) finalParts.push(cuesElem);
  for (const c of clusters) finalParts.push(c.elem);

  return {
    bytes: concatU8(finalParts),
    durationMs,
    clusterCount: clusters.length,
  };
}

function muxWebmVideoAudio(videoWebmInput, audioWebmInput) {
  try {
    const vParsed = parseWebmContainer(videoWebmInput);
    const aParsed = parseWebmContainer(audioWebmInput);
    if (!vParsed || !vParsed.tracks.length || !vParsed.blocks.length) {
      return { ok: false, error: 'INVALID_VIDEO_WEBM' };
    }
    if (!aParsed || !aParsed.tracks.length || !aParsed.blocks.length) {
      return { ok: false, error: 'INVALID_AUDIO_WEBM' };
    }

    const vTrack = vParsed.tracks.find(t => t.trackType === 1) || vParsed.tracks[0];
    const aTrack = aParsed.tracks.find(t => t.trackType === 2) || aParsed.tracks[0];

    const trackEntries = [
      rewriteTrackEntry(vTrack.rawPayload, 1, 1001),
      rewriteTrackEntry(aTrack.rawPayload, 2, 2002),
    ];

    const vBlocks = vParsed.blocks
      .filter(b => b.trackNumber === vTrack.trackNumber)
      .map(b => ({ ...b, outTrack: 1 }));
    const aBlocks = aParsed.blocks
      .filter(b => b.trackNumber === aTrack.trackNumber)
      .map(b => ({ ...b, outTrack: 2 }));

    if (vBlocks.length === 0 || aBlocks.length === 0) {
      return { ok: false, error: 'EMPTY_TRACK_BLOCKS' };
    }

    const assembled = assembleWebmFromTracksAndBlocks(
      vParsed.ebmlHeader,
      trackEntries,
      [...vBlocks, ...aBlocks],
      1
    );
    return {
      ok: true,
      bytes: assembled.bytes,
      durationMs: assembled.durationMs,
      videoBlocks: vBlocks.length,
      audioBlocks: aBlocks.length,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'WEBM_MUX_FAILED' };
  }
}

function finalizeWebmSingleTrack(webmInput) {
  try {
    const parsed = parseWebmContainer(webmInput);
    if (!parsed || !parsed.tracks.length || !parsed.blocks.length) {
      return { ok: false, error: 'INVALID_WEBM' };
    }
    const track = parsed.tracks[0];
    const trackEntries = [rewriteTrackEntry(track.rawPayload, 1, 1001)];
    const blocks = parsed.blocks
      .filter(b => b.trackNumber === track.trackNumber)
      .map(b => ({ ...b, outTrack: 1 }));
    if (blocks.length === 0) {
      return { ok: false, error: 'EMPTY_TRACK_BLOCKS' };
    }
    const assembled = assembleWebmFromTracksAndBlocks(parsed.ebmlHeader, trackEntries, blocks, 1);
    return { ok: true, bytes: assembled.bytes, durationMs: assembled.durationMs };
  } catch (err) {
    return { ok: false, error: err?.message || 'WEBM_FINALIZE_FAILED' };
  }
}

// 3. fMP4 (ISO BMFF) VIDEO + AUDIO LOSSLESS MUXER (.mp4)
function readFourCC(bytes, off) {
  return String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
}

function parseIsoBoxes(bytes, start = 0, end = bytes.length) {
  const boxes = [];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = start;
  while (pos + 8 <= end) {
    let size = dv.getUint32(pos, false);
    const type = readFourCC(bytes, pos + 4);
    let hdrSize = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      const hi = dv.getUint32(pos + 8, false);
      const lo = dv.getUint32(pos + 12, false);
      size = hi * 4294967296 + lo;
      hdrSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (!Number.isSafeInteger(size) || size < hdrSize || size > end - pos) break;
    boxes.push({
      type,
      start: pos,
      end: pos + size,
      dataStart: pos + hdrSize,
      dataEnd: pos + size,
      size,
    });
    pos += size;
  }
  return boxes;
}

function makeIsoBox(type, payload) {
  const out = new Uint8Array(8 + payload.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, out.length, false);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(payload, 8);
  return out;
}

function getTrakTimescale(bytes, trakBox) {
  const children = parseIsoBoxes(bytes, trakBox.dataStart, trakBox.dataEnd);
  const mdia = children.find(b => b.type === 'mdia');
  if (!mdia) return 1000;
  const mdiaKids = parseIsoBoxes(bytes, mdia.dataStart, mdia.dataEnd);
  const mdhd = mdiaKids.find(b => b.type === 'mdhd');
  if (!mdhd) return 1000;
  const payLen = mdhd.dataEnd - mdhd.dataStart;
  if (payLen < 1) return 1000;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = bytes[mdhd.dataStart];
  if (version === 1) {
    if (payLen < 24) return 1000;
    return dv.getUint32(mdhd.dataStart + 20, false);
  }
  if (payLen < 16) return 1000;
  return dv.getUint32(mdhd.dataStart + 12, false);
}

function cloneAndSetTrakId(bytes, trakBox, newTrackId) {
  const copy = bytes.slice(trakBox.start, trakBox.end);
  const hdrLen = trakBox.dataStart - trakBox.start;
  const children = parseIsoBoxes(copy, hdrLen, copy.length);
  const tkhd = children.find(b => b.type === 'tkhd');
  if (tkhd && tkhd.dataEnd - tkhd.dataStart >= 1) {
    const dv = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
    const version = copy[tkhd.dataStart];
    const relOff = version === 1 ? 20 : 12;
    if (tkhd.dataEnd - tkhd.dataStart >= relOff + 4) {
      dv.setUint32(tkhd.dataStart + relOff, newTrackId, false);
    }
  }
  return copy;
}

function cloneAndSetTrexId(bytes, trexBox, newTrackId) {
  const payLen = trexBox.dataEnd - trexBox.dataStart;
  if (payLen < 8) return buildDefaultTrex(newTrackId);
  const copy = bytes.slice(trexBox.start, trexBox.end);
  const hdrLen = trexBox.dataStart - trexBox.start;
  const dv = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  dv.setUint32(hdrLen + 4, newTrackId, false);
  return copy;
}

function buildDefaultTrex(trackId) {
  const payload = new Uint8Array(24);
  const dv = new DataView(payload.buffer);
  dv.setUint32(0, 0, false);
  dv.setUint32(4, trackId, false);
  dv.setUint32(8, 1, false);
  return makeIsoBox('trex', payload);
}

function extractFmp4Fragments(bytes, trackId, timescale) {
  const top = parseIsoBoxes(bytes);
  const ftyp = top.find(b => b.type === 'ftyp');
  const moov = top.find(b => b.type === 'moov');
  const fragments = [];

  for (let i = 0; i < top.length; i++) {
    if (top[i].type === 'moof' && i + 1 < top.length && top[i + 1].type === 'mdat') {
      const moofCopy = bytes.slice(top[i].start, top[i].end);
      const mdatCopy = bytes.slice(top[i + 1].start, top[i + 1].end);
      const moofHdrLen = top[i].dataStart - top[i].start;
      const moofDv = new DataView(moofCopy.buffer, moofCopy.byteOffset, moofCopy.byteLength);
      const moofKids = parseIsoBoxes(moofCopy, moofHdrLen, moofCopy.length);
      let decodeTimeSec = fragments.length;

      for (const kid of moofKids) {
        if (kid.type === 'traf') {
          const trafKids = parseIsoBoxes(moofCopy, kid.dataStart, kid.dataEnd);
          for (const tk of trafKids) {
            const tkPayLen = tk.dataEnd - tk.dataStart;
            if (tk.type === 'tfhd') {
              if (tkPayLen >= 8) {
                moofDv.setUint32(tk.dataStart + 4, trackId, false);
              }
            } else if (tk.type === 'tfdt' && tkPayLen >= 1) {
              const ver = moofCopy[tk.dataStart];
              let baseTime = null;
              if (ver === 1 && tkPayLen >= 12) {
                const hi = moofDv.getUint32(tk.dataStart + 4, false);
                const lo = moofDv.getUint32(tk.dataStart + 8, false);
                baseTime = hi * 4294967296 + lo;
              } else if (ver !== 1 && tkPayLen >= 8) {
                baseTime = moofDv.getUint32(tk.dataStart + 4, false);
              }
              if (baseTime !== null) {
                decodeTimeSec = timescale > 0 ? baseTime / timescale : baseTime;
              }
            }
          }
        }
      }
      fragments.push({
        trackId,
        decodeTimeSec,
        moof: moofCopy,
        moofHdrLen,
        mdat: mdatCopy,
      });
      i++;
    }
  }

  return { ftyp, moov, fragments };
}

function muxFmp4VideoAudio(videoMp4Input, audioMp4Input) {
  try {
    const vBytes = videoMp4Input instanceof Uint8Array ? videoMp4Input : new Uint8Array(videoMp4Input);
    const aBytes = audioMp4Input instanceof Uint8Array ? audioMp4Input : new Uint8Array(audioMp4Input);

    const vTop = parseIsoBoxes(vBytes);
    const aTop = parseIsoBoxes(aBytes);
    const vMoov = vTop.find(b => b.type === 'moov');
    const aMoov = aTop.find(b => b.type === 'moov');
    if (!vMoov || !aMoov) {
      return { ok: false, error: 'MISSING_MOOV_BOX' };
    }

    const vMoovKids = parseIsoBoxes(vBytes, vMoov.dataStart, vMoov.dataEnd);
    const aMoovKids = parseIsoBoxes(aBytes, aMoov.dataStart, aMoov.dataEnd);

    const vMvhd = vMoovKids.find(b => b.type === 'mvhd');
    const vTrak = vMoovKids.find(b => b.type === 'trak');
    const aTrak = aMoovKids.find(b => b.type === 'trak');
    if (!vMvhd || !vTrak || !aTrak) {
      return { ok: false, error: 'MISSING_TRAK_OR_MVHD' };
    }

    const mvhdPayLen = vMvhd.dataEnd - vMvhd.dataStart;
    const mvhdHdrLen = vMvhd.dataStart - vMvhd.start;
    const mvhdVer = mvhdPayLen >= 1 ? vBytes[vMvhd.dataStart] : 0;
    const minMvhdPay = mvhdVer === 1 ? 112 : 100;
    if (mvhdPayLen < minMvhdPay) {
      return { ok: false, error: 'TRUNCATED_MVHD_BOX' };
    }

    const vTimescale = getTrakTimescale(vBytes, vTrak);
    const aTimescale = getTrakTimescale(aBytes, aTrak);

    const vFmp4 = extractFmp4Fragments(vBytes, 1, vTimescale);
    const aFmp4 = extractFmp4Fragments(aBytes, 2, aTimescale);
    if (vFmp4.fragments.length === 0 || aFmp4.fragments.length === 0) {
      return { ok: false, error: 'NO_FMP4_FRAGMENTS' };
    }

    const mvhdCopy = vBytes.slice(vMvhd.start, vMvhd.end);
    const mvhdDv = new DataView(mvhdCopy.buffer, mvhdCopy.byteOffset, mvhdCopy.byteLength);
    mvhdDv.setUint32(mvhdHdrLen + minMvhdPay - 4, 3, false);

    const vTrakCopy = cloneAndSetTrakId(vBytes, vTrak, 1);
    const aTrakCopy = cloneAndSetTrakId(aBytes, aTrak, 2);

    const vMvex = vMoovKids.find(b => b.type === 'mvex');
    const aMvex = aMoovKids.find(b => b.type === 'mvex');
    const mvexParts = [];
    let vTrex = null;
    let aTrex = null;
    if (vMvex) {
      const kids = parseIsoBoxes(vBytes, vMvex.dataStart, vMvex.dataEnd);
      const mehd = kids.find(b => b.type === 'mehd');
      if (mehd) mvexParts.push(vBytes.slice(mehd.start, mehd.end));
      vTrex = kids.find(b => b.type === 'trex');
    }
    if (aMvex) {
      const kids = parseIsoBoxes(aBytes, aMvex.dataStart, aMvex.dataEnd);
      aTrex = kids.find(b => b.type === 'trex');
    }
    mvexParts.push(vTrex ? cloneAndSetTrexId(vBytes, vTrex, 1) : buildDefaultTrex(1));
    mvexParts.push(aTrex ? cloneAndSetTrexId(aBytes, aTrex, 2) : buildDefaultTrex(2));
    const mergedMvex = makeIsoBox('mvex', concatU8(mvexParts));

    const mergedMoov = makeIsoBox('moov', concatU8([mvhdCopy, vTrakCopy, aTrakCopy, mergedMvex]));

    const ftypBox = vFmp4.ftyp
      ? vBytes.slice(vFmp4.ftyp.start, vFmp4.ftyp.end)
      : makeIsoBox(
          'ftyp',
          new Uint8Array([
            0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0,
            0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x36, 0x6d, 0x70, 0x34, 0x31,
          ])
        );

    const allFrags = [...vFmp4.fragments, ...aFmp4.fragments];
    allFrags.sort((a, b) => a.decodeTimeSec - b.decodeTimeSec || a.trackId - b.trackId);

    const outParts = [ftypBox, mergedMoov];
    let seq = 1;
    for (const f of allFrags) {
      const moofKids = parseIsoBoxes(f.moof, f.moofHdrLen, f.moof.length);
      const mfhd = moofKids.find(b => b.type === 'mfhd');
      if (mfhd && mfhd.dataEnd - mfhd.dataStart >= 8) {
        new DataView(f.moof.buffer, f.moof.byteOffset, f.moof.byteLength).setUint32(
          mfhd.dataStart + 4,
          seq,
          false
        );
      }
      seq++;
      outParts.push(f.moof, f.mdat);
    }

    return {
      ok: true,
      bytes: concatU8(outParts),
      videoFragments: vFmp4.fragments.length,
      audioFragments: aFmp4.fragments.length,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'FMP4_MUX_FAILED' };
  }
}

module.exports = {
  parseWebmContainer,
  parseBlockFrames,
  getOpusPacketSamples48k,
  remuxWebmOpusToOggOpus,
  muxWebmVideoAudio,
  muxFmp4VideoAudio,
  finalizeWebmSingleTrack,
};
