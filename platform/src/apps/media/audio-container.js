// Audio container helpers for the ai.sfx and ai.music.generate adapters: a
// RIFF/WAVE header around raw PCM, and duration (plus rate and channels where
// the container states them) measured from the bytes of a WAV, an MP3 or an
// Ogg Opus file. Pure functions, no ffmpeg.

// Raw little-endian signed PCM → a complete .wav (RIFF header + data).
function wavFromPcm(pcm, sampleRate, { channels = 1, bits = 16 } = {}) {
  const rate = Number(sampleRate);
  if (!Number.isInteger(rate) || rate < 1) throw new Error(`invalid sample rate ${sampleRate}`);
  const blockAlign = channels * (bits / 8);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);            // fmt chunk size
  h.writeUInt16LE(1, 20);             // PCM
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * blockAlign, 28);
  h.writeUInt16LE(blockAlign, 32);
  h.writeUInt16LE(bits, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

// Seconds of 16-bit PCM.
function pcmSeconds(bytes, sampleRate, channels = 1) {
  return bytes / (2 * channels * sampleRate);
}

// Seconds of a constant-bitrate MP3 (ElevenLabs serves CBR): payload bytes
// (an ID3v2 tag skipped) × 8 / bitrate.
function mp3Seconds(buf, bitrate) {
  let start = 0;
  if (buf.length > 10 && buf.toString('latin1', 0, 3) === 'ID3') {
    start = 10 + (((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f));
  }
  return Math.max(0, buf.length - start) * 8 / bitrate;
}

// { sampleRate, channels, bits, durationSeconds } of a RIFF/WAVE file, read
// from its `fmt ` and `data` chunks; null when it is not one.
function wavInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') return null;
  let fmt = null;
  let dataBytes = null;
  for (let off = 12; off + 8 <= buf.length;) {
    const id = buf.toString('latin1', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ' && off + 24 <= buf.length) {
      fmt = { channels: buf.readUInt16LE(off + 10), sampleRate: buf.readUInt32LE(off + 12), bits: buf.readUInt16LE(off + 22) };
    } else if (id === 'data') {
      dataBytes = Math.min(size, buf.length - off - 8);
      break;
    }
    off += 8 + size + (size & 1);
  }
  if (!fmt || !fmt.sampleRate || !fmt.channels || dataBytes == null) return null;
  const frame = fmt.channels * Math.max(1, fmt.bits / 8);
  return { ...fmt, durationSeconds: dataBytes / frame / fmt.sampleRate };
}

// { sampleRate, channels, durationSeconds, frames } of an MPEG audio file
// (MP3, CBR or VBR), by walking its frames after any ID3v2 tag; null when no
// frame is found.
const MPEG_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
const MPEG_KBPS = {
  '1-1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  '2-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
function mpegFrame(buf, i) {
  if (i + 4 > buf.length || buf[i] !== 0xff || (buf[i + 1] & 0xe0) !== 0xe0) return null;
  const ver = (buf[i + 1] >> 3) & 3;        // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
  const layer = 4 - ((buf[i + 1] >> 1) & 3); // 1, 2, 3
  const bi = buf[i + 2] >> 4;
  const si = (buf[i + 2] >> 2) & 3;
  if (ver === 1 || layer === 4 || bi === 0 || bi === 15 || si === 3) return null;
  const v1 = ver === 3;
  const kbps = MPEG_KBPS[v1 ? `1-${layer}` : `2-${layer === 1 ? 1 : 2}`][bi];
  const rate = MPEG_RATES[ver][si];
  const pad = (buf[i + 2] >> 1) & 1;
  const samples = layer === 1 ? 384 : layer === 3 && !v1 ? 576 : 1152;
  const len = layer === 1 ? (Math.floor(12000 * kbps / rate) + pad) * 4 : Math.floor((samples / 8) * kbps * 1000 / rate) + pad;
  return { len, rate, samples, channels: (buf[i + 3] >> 6) === 3 ? 1 : 2 };
}
function mp3Info(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  let i = 0;
  if (buf.length > 10 && buf.toString('latin1', 0, 3) === 'ID3') {
    i = 10 + (((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f));
  }
  let frames = 0, samples = 0, first = null;
  while (i + 4 <= buf.length) {
    const f = mpegFrame(buf, i);
    if (!f || f.len < 4) { if (first) break; i++; continue; } // resync only before the first frame
    if (!first) first = f;
    frames++;
    samples += f.samples;
    i += f.len;
  }
  if (!first) return null;
  return { sampleRate: first.rate, channels: first.channels, durationSeconds: samples / first.rate, frames };
}

const isOgg = (buf) => buf.length > 4 && buf.toString('latin1', 0, 4) === 'OggS';

// Seconds of an Ogg Opus file: the last page's granule position (48 kHz
// samples) minus the pre-skip in the OpusHead packet. null when not readable.
function oggOpusSeconds(buf) {
  if (!isOgg(buf)) return null;
  const head = buf.indexOf('OpusHead');
  if (head === -1 || head + 12 > buf.length) return null;
  const preSkip = buf.readUInt16LE(head + 10);
  const last = buf.lastIndexOf('OggS');
  if (last === -1 || last + 14 > buf.length) return null;
  const granule = Number(buf.readBigUInt64LE(last + 6));
  if (!Number.isFinite(granule) || granule < 0) return null;
  return Math.max(0, granule - preSkip) / 48000;
}

module.exports = { wavFromPcm, pcmSeconds, mp3Seconds, oggOpusSeconds, isOgg, wavInfo, mp3Info };
