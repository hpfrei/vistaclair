// The Inspector's speech log: every ai.tts call of the platform with its text, price, timing and audio
// (docs/inspector-tts.md). Core owns the store; the platform reports through the ctx member `recordTts`
// (src/addon-host.js). One index file plus one audio file per entry under <dataHome>/data/inspector-tts/,
// pruned by the keep time `inspectorTtsKeepHours` (src/session-prefs.js) and an entry cap.
//
// record() is cheap and never throws: the entry is in memory at once, the files are written behind it.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ID_RE = /^[0-9a-f]{24}$/;
const MAX_ENTRIES = 2000;
const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
const MAX_TEXT = 4000;
const MAX_ERROR = 1000;
const MAX_NAME = 120;
const PRUNE_EVERY_MS = 60 * 60 * 1000;
const NOTIFY_MS = 250;
const HOUR_MS = 60 * 60 * 1000;

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : null);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

// Length of an mp3 or wav in seconds, from its headers; null when it cannot be told cheaply (other formats, headerless pcm).
function audioSeconds(buf, format) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  try {
    if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WAVE') return wavSeconds(buf);
    if (format === 'mp3' || format === undefined || format === null) return mp3Seconds(buf);
  } catch { /* unreadable header: unknown */ }
  return null;
}

function wavSeconds(buf) {
  let off = 12; let byteRate = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('latin1', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ' && off + 20 <= buf.length) byteRate = buf.readUInt32LE(off + 16);
    if (id === 'data') {
      const bytes = Math.min(size, buf.length - off - 8);
      return byteRate > 0 ? bytes / byteRate : null;
    }
    off += 8 + size + (size % 2);
  }
  return null;
}

const MP3_BITRATES = {
  // [version][layer] → kbps by index; V1 = MPEG-1, V2 = MPEG-2 / 2.5
  V1L1: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  V1L2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  V1L3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  V2L1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  V2L23: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const MP3_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

function mp3Seconds(buf) {
  let off = 0;
  if (buf.toString('latin1', 0, 3) === 'ID3') {
    off = 10 + ((buf[6] & 0x7f) << 21 | (buf[7] & 0x7f) << 14 | (buf[8] & 0x7f) << 7 | (buf[9] & 0x7f));
  }
  // First frame header (sync 11 bits).
  let h = -1;
  for (let i = off; i + 4 <= buf.length && i < off + 8192; i++) {
    if (buf[i] === 0xff && (buf[i + 1] & 0xe0) === 0xe0 && (buf[i + 1] >> 3 & 3) !== 1 && (buf[i + 1] >> 1 & 3) !== 0
      && (buf[i + 2] >> 4) !== 15 && (buf[i + 2] >> 2 & 3) !== 3) { h = i; break; }
  }
  if (h < 0) return null;
  const ver = buf[h + 1] >> 3 & 3;            // 3 = MPEG-1, 2 = MPEG-2, 0 = MPEG-2.5
  const layer = buf[h + 1] >> 1 & 3;          // 3 = I, 2 = II, 1 = III
  const v1 = ver === 3;
  const table = layer === 3 ? (v1 ? MP3_BITRATES.V1L1 : MP3_BITRATES.V2L1)
    : layer === 2 ? (v1 ? MP3_BITRATES.V1L2 : MP3_BITRATES.V2L23)
      : (v1 ? MP3_BITRATES.V1L3 : MP3_BITRATES.V2L23);
  const kbps = table[buf[h + 2] >> 4];
  const rate = (MP3_RATES[ver] || [])[buf[h + 2] >> 2 & 3];
  if (!kbps || !rate) return null;
  const samplesPerFrame = layer === 3 ? 384 : (layer === 2 || v1 ? 1152 : 576);
  // A Xing / Info tag (VBR) names the frame count.
  const sideInfo = v1 ? (buf[h + 3] >> 6 === 3 ? 17 : 32) : (buf[h + 3] >> 6 === 3 ? 9 : 17);
  const tag = h + 4 + sideInfo;
  if (tag + 12 <= buf.length) {
    const t = buf.toString('latin1', tag, tag + 4);
    if ((t === 'Xing' || t === 'Info') && (buf[tag + 7] & 1)) {
      const frames = buf.readUInt32BE(tag + 8);
      if (frames > 0) return frames * samplesPerFrame / rate;
    }
  }
  return (buf.length - h) * 8 / (kbps * 1000);   // constant bitrate
}

// One entry as stored and sent: known fields only, texts clipped, numbers checked.
function cleanEntry(e, id, at) {
  const o = e && typeof e === 'object' ? e : {};
  const ok = o.ok !== false;
  return {
    id, at,
    app: str(o.app, MAX_NAME) || 'unknown',
    source: str(o.source, MAX_NAME),
    provider: str(o.provider, MAX_NAME),
    model: str(o.model, MAX_NAME),
    voice: str(o.voice, MAX_NAME),
    format: str(o.format, 16),
    mimeType: str(o.mimeType, 64),
    text: str(o.text, MAX_TEXT) || '',
    textCut: typeof o.text === 'string' && o.text.length > MAX_TEXT,
    sentText: str(o.sentText, MAX_TEXT),
    chars: num(o.chars) ?? (typeof o.text === 'string' ? o.text.length : 0),
    requestMs: num(o.requestMs),
    audioBytes: num(o.audioBytes),
    audioSec: num(o.audioSec),
    cost: num(o.cost),
    ok,
    error: ok ? null : (str(o.error, MAX_ERROR) || 'failed'),
    audio: false,
    audioNote: null,
  };
}

function createInspectorTts({ dir, keepHours = () => 24, now = Date.now, onChange = null, maxEntries = MAX_ENTRIES, maxAudioBytes = MAX_AUDIO_BYTES } = {}) {
  if (!dir) throw new Error('createInspectorTts: dir is required');
  const indexFile = path.join(dir, 'index.json');
  let entries = [];                 // oldest first
  const pending = new Map();        // id → audio Buffer not yet on disk
  let queue = Promise.resolve();
  let notifyTimer = null;
  let pruneTimer = null;

  const keep = () => {
    let k; try { k = Number(keepHours()); } catch { k = 24; }
    return Number.isFinite(k) && k >= 0 ? k : 24;
  };
  const fileOf = (id) => path.join(dir, `${id}.audio`);
  const enqueue = (fn) => { queue = queue.then(fn).catch((e) => { console.warn(`[inspector-tts] ${e.message}`); }); return queue; };

  try {
    const raw = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    if (Array.isArray(raw)) entries = raw.filter((e) => e && ID_RE.test(e.id) && typeof e.at === 'number');
  } catch { /* none yet, or unreadable: start empty */ }

  function writeIndex() {
    return enqueue(async () => {
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
      const tmp = `${indexFile}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, JSON.stringify(entries), { mode: 0o600 });
      await fs.promises.rename(tmp, indexFile);
    });
  }

  function dropFiles(ids) {
    for (const id of ids) pending.delete(id);
    if (!ids.length) return;
    enqueue(async () => { for (const id of ids) await fs.promises.rm(fileOf(id), { force: true }); });
  }

  function notify() {
    if (!onChange || notifyTimer) return;
    notifyTimer = setTimeout(() => { notifyTimer = null; try { onChange(); } catch { /* a listener's failure is its own */ } }, NOTIFY_MS);
    if (notifyTimer.unref) notifyTimer.unref();
  }

  // Remove what is older than the keep time and what is beyond the cap. → number removed.
  function prune(at = now()) {
    const k = keep();
    const cutoff = at - k * HOUR_MS;
    const gone = [];
    let kept = entries.filter((e) => { if (k === 0 || e.at < cutoff) { gone.push(e); return false; } return true; });
    if (kept.length > maxEntries) { gone.push(...kept.slice(0, kept.length - maxEntries)); kept = kept.slice(kept.length - maxEntries); }
    if (gone.length) {
      entries = kept;
      dropFiles(gone.filter((e) => e.audio).map((e) => e.id));
      writeIndex();
    }
    return gone.length;
  }

  // The platform's report of one call. → the entry's id, or null when nothing is logged.
  function record(entry, audio) {
    try {
      if (keep() === 0) return null;
      const at = num(entry && entry.at) ?? now();
      const id = crypto.randomBytes(12).toString('hex');
      const e = cleanEntry(entry, id, at);
      if (e.ok && Buffer.isBuffer(audio) && audio.length) {
        if (e.audioBytes === null) e.audioBytes = audio.length;
        if (e.audioSec === null) e.audioSec = audioSeconds(audio, e.format);
        if (audio.length <= maxAudioBytes) { e.audio = true; pending.set(id, audio); }
        else e.audioNote = `not stored: ${(audio.length / 1048576).toFixed(1)} MB is over the ${(maxAudioBytes / 1048576).toFixed(0)} MB limit`;
      }
      entries.push(e);
      entries.sort((a, b) => a.at - b.at);
      if (e.audio) {
        enqueue(async () => {
          await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
          // A prune or clear that ran meanwhile dropped the entry: write nothing.
          if (!pending.has(id)) return;
          await fs.promises.writeFile(fileOf(id), pending.get(id), { mode: 0o600 });
          pending.delete(id);
        });
      }
      prune(now());
      writeIndex();
      notify();
      return id;
    } catch (err) {
      console.warn(`[inspector-tts] record failed: ${err.message}`);
      return null;
    }
  }

  // Newest first, without audio.
  const list = () => entries.slice().reverse().map((e) => ({ ...e }));

  const has = (id) => typeof id === 'string' && ID_RE.test(id) && entries.some((e) => e.id === id && e.audio);

  // The audio of an entry: { buffer, mimeType } or null (unknown, pruned, malformed id, not stored).
  async function readAudio(id) {
    if (!has(id)) return null;
    const e = entries.find((x) => x.id === id);
    const buf = pending.get(id) || await fs.promises.readFile(fileOf(id)).catch(() => null);
    return buf ? { buffer: buf, mimeType: e.mimeType || 'audio/mpeg' } : null;
  }

  function clear() {
    const gone = entries.filter((e) => e.audio).map((e) => e.id);
    const n = entries.length;
    entries = [];
    dropFiles(gone);
    writeIndex();
    notify();
    return n;
  }

  // The keep time changed (or a sweep is due): prune now and tell the browsers either way.
  function changed() { prune(now()); notify(); }

  // Files no entry names (a crash between a prune and its unlink) go at boot.
  function sweep() {
    return enqueue(async () => {
      let names; try { names = await fs.promises.readdir(dir); } catch { return; }
      const known = new Set(entries.filter((e) => e.audio).map((e) => `${e.id}.audio`));
      for (const n of names) {
        if (/^[0-9a-f]{24}\.audio$/.test(n) && !known.has(n) && !pending.has(n.slice(0, 24))) await fs.promises.rm(path.join(dir, n), { force: true });
      }
    });
  }

  // Boot: prune and sweep, then once an hour (the timer does not hold the process).
  function start() {
    prune(now());
    sweep();
    if (!pruneTimer) { pruneTimer = setInterval(() => { prune(now()); notify(); }, PRUNE_EVERY_MS); if (pruneTimer.unref) pruneTimer.unref(); }
  }
  function stop() {
    if (pruneTimer) clearInterval(pruneTimer);
    if (notifyTimer) clearTimeout(notifyTimer);
    pruneTimer = notifyTimer = null;
  }

  return { record, list, readAudio, clear, prune, changed, start, stop, flush: () => queue, keepHours: keep };
}

module.exports = { createInspectorTts, audioSeconds, ID_RE, MAX_ENTRIES, MAX_AUDIO_BYTES, MAX_TEXT };
