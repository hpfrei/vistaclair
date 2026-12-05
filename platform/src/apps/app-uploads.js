// ctx.files.receive — streamed, resumable large-file upload into the app's
// .data/uploads. The ONE implementation of "take a raw request body to disk"
// (the files capability delegates here; saveBase64 stays the small-payload
// path). The body is never buffered: it goes through stream.pipeline with a
// byte gate straight into a partial file.
//
// Protocol (one app route serves every phase; policy — maxBytes, accept,
// subdir — is the route's, passed as options):
//   plain     PUT/POST raw bytes, no X-Upload-* header → one request, one file
//   create    any method with X-Upload-Length (no X-Upload-Id) → { uploadId, offset: 0 };
//             a body sent along is written as the first chunk
//   chunk     PUT/PATCH/POST with X-Upload-Id + X-Upload-Offset, raw bytes
//   status    GET/HEAD with X-Upload-Id → { offset, length }
// The upload completes when received bytes == declared length.
//
// Refusals RESOLVE (never throw) as `{ ok: false, error, code, offset? }` and
// set `req.res.status(...)`, so `res.json(await ctx.files.receive(req, …))` is
// safe in an Express 4 async handler (an unhandled rejection is not).
// Partials live in `.data/uploads/.partial/<id>.part` + `<id>.json`; a stale
// one (no write for PARTIAL_TTL_MS) is removed by a lazy sweep.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Transform, pipeline } = require('stream');
const { ensureDir, safeJoin } = require('../utils');

const DEFAULT_MAX_BYTES = 2 * 2 ** 30;          // per file
const DEFAULT_QUOTA_BYTES = 20 * 2 ** 30;       // per app, everything under .data/uploads
const PARTIAL_TTL_MS = 24 * 3600 * 1000;
const SWEEP_EVERY_MS = 10 * 60 * 1000;
const HEAD_BYTES = 64;
const ID_RE = /^[a-f0-9]{32}$/;

// ---- type sniffing (magic numbers; the client's Content-Type is never used) --

const TEXT_FREE = (b) => {
  if (!b.length) return false;
  for (const c of b) if ((c < 9 || (c > 13 && c < 32 && c !== 27)) ) return false;
  return true;
};
const at = (b, off, str) => b.length >= off + str.length && b.toString('latin1', off, off + str.length) === str;
const hex = (b, ...bytes) => bytes.length <= b.length && bytes.every((v, i) => b[i] === v);

// → { mime, ext }. Unknown → application/octet-stream.
function sniff(head) {
  const b = Buffer.isBuffer(head) ? head : Buffer.from(head || '');
  const r = (mime, ext) => ({ mime, ext });
  if (at(b, 4, 'ftyp')) {
    const brand = b.toString('latin1', 8, 12);
    if (brand === 'qt  ') return r('video/quicktime', 'mov');
    if (brand === 'M4A ' || brand === 'M4B ') return r('audio/mp4', 'm4a');
    if (brand === 'avif' || brand === 'avis') return r('image/avif', 'avif');
    if (/^(heic|heix|hevc|mif1|msf1)$/.test(brand)) return r('image/heic', 'heic');
    if (brand.startsWith('3g')) return r('video/3gpp', '3gp');
    return r('video/mp4', 'mp4');
  }
  if (hex(b, 0x1a, 0x45, 0xdf, 0xa3)) {
    return b.toString('latin1', 0, b.length).includes('webm') ? r('video/webm', 'webm') : r('video/x-matroska', 'mkv');
  }
  if (at(b, 0, 'RIFF')) {
    if (at(b, 8, 'AVI ')) return r('video/x-msvideo', 'avi');
    if (at(b, 8, 'WAVE')) return r('audio/wav', 'wav');
    if (at(b, 8, 'WEBP')) return r('image/webp', 'webp');
  }
  if (at(b, 0, 'OggS')) return b.toString('latin1').includes('theora') ? r('video/ogg', 'ogv') : r('audio/ogg', 'ogg');
  if (at(b, 0, 'fLaC')) return r('audio/flac', 'flac');
  if (at(b, 0, 'ID3') || (b.length > 1 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0)) return r('audio/mpeg', 'mp3');
  if (b.length > 1 && b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return r('audio/aac', 'aac');
  if (hex(b, 0x89, 0x50, 0x4e, 0x47)) return r('image/png', 'png');
  if (hex(b, 0xff, 0xd8, 0xff)) return r('image/jpeg', 'jpg');
  if (at(b, 0, 'GIF87a') || at(b, 0, 'GIF89a')) return r('image/gif', 'gif');
  if (at(b, 0, '%PDF')) return r('application/pdf', 'pdf');
  if (at(b, 0, 'PK\x03\x04') || at(b, 0, 'PK\x05\x06')) return r('application/zip', 'zip');
  if (hex(b, 0x00, 0x00, 0x01, 0xba) || hex(b, 0x00, 0x00, 0x01, 0xb3)) return r('video/mpeg', 'mpg');
  if (at(b, 0, 'BM') && b.length >= 14 && b.readUInt32LE(6) === 0) return r('image/bmp', 'bmp');
  if (at(b, 0, 'MZ')) return r('application/vnd.microsoft.portable-executable', 'exe');
  if (hex(b, 0x7f, 0x45, 0x4c, 0x46)) return r('application/x-executable', 'bin');
  if (TEXT_FREE(b)) return r('text/plain', 'txt');
  return r('application/octet-stream', 'bin');
}

// accept: 'video/*' | ['video/*', 'audio/mpeg'] | '*/*'. Empty/absent → anything.
function acceptList(accept) {
  const list = (Array.isArray(accept) ? accept : accept ? String(accept).split(',') : [])
    .map((s) => String(s).split(';')[0].trim().toLowerCase()).filter(Boolean);
  return list;
}
function isAccepted(mime, accept) {
  const list = acceptList(accept);
  if (!list.length) return true;
  return list.some((a) => a === '*/*' || a === '*' || a === mime || (a.endsWith('/*') && mime.startsWith(a.slice(0, -1))));
}

// ---- helpers ---------------------------------------------------------------

const locks = new Set();
const lastSweep = new Map();

class Refusal extends Error {
  constructor(status, code, message, extra) { super(message); this.status = status; this.code = code; this.extra = extra; }
}

function roots(appDir) {
  const uploads = path.join(appDir, '.data', 'uploads');
  return { uploads, partial: path.join(uploads, '.partial') };
}
const partPath = (r, id) => path.join(r.partial, id + '.part');
const metaPath = (r, id) => path.join(r.partial, id + '.json');

function readMeta(r, id) {
  try { return JSON.parse(fs.readFileSync(metaPath(r, id), 'utf8')); } catch { return null; }
}
function writeMeta(r, meta) {
  meta.updatedAt = Date.now();
  fs.writeFileSync(metaPath(r, meta.id), JSON.stringify(meta));
}
function removeUpload(r, id) {
  for (const p of [partPath(r, id), metaPath(r, id)]) { try { fs.unlinkSync(p); } catch {} }
}
function partSize(r, id) {
  try { return fs.statSync(partPath(r, id)).size; } catch { return 0; }
}
function num(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : NaN;
}
function decodeHeader(v) {
  if (v == null) return null;
  try { return decodeURIComponent(String(v)); } catch { return String(v); }
}
function cleanSubdir(uploadsRoot, subdir) {
  if (subdir == null || subdir === '') return { rel: '', dir: uploadsRoot };
  const rel = String(subdir);
  // Dot segments are refused outright: '..' escapes, '.partial' is ours.
  if (rel.split(/[\\/]+/).some((seg) => seg.startsWith('.')) || rel.includes('\0')) throw new Error('Path traversal not allowed');
  return { rel, dir: safeJoin(uploadsRoot, rel) };
}
function cleanName(name) {
  const n = path.basename(String(name || '')).replace(/[\u0000-\u001f]/g, '').trim();
  return n && n !== '.' && n !== '..' && !n.startsWith('.') ? n.slice(0, 200) : null;
}

// Bytes under .data/uploads plus what open uploads still reserve.
function usage(r) {
  let used = 0;
  const walk = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) { try { used += fs.statSync(p).size; } catch {} }
    }
  };
  walk(r.uploads);
  let reserved = 0;
  try {
    for (const f of fs.readdirSync(r.partial)) {
      if (!f.endsWith('.json')) continue;
      const m = readMeta(r, f.slice(0, -5));
      if (m && !m.done && m.length != null) reserved += Math.max(0, m.length - partSize(r, m.id));
    }
  } catch {}
  return { used, reserved };
}

// Remove partials idle past ttlMs. Returns the number removed.
function sweepPartials(appDir, { ttlMs = PARTIAL_TTL_MS, now = Date.now() } = {}) {
  const r = roots(appDir);
  let files = [];
  try { files = fs.readdirSync(r.partial); } catch { return 0; }
  const ids = new Set(files.map((f) => f.replace(/\.(part|json)$/, '')).filter((id) => ID_RE.test(id)));
  let n = 0;
  for (const id of ids) {
    if (locks.has(appDir + ':' + id)) continue;
    let newest = 0;
    for (const p of [partPath(r, id), metaPath(r, id)]) { try { newest = Math.max(newest, fs.statSync(p).mtimeMs); } catch {} }
    if (now - newest > ttlMs) { removeUpload(r, id); n++; }
  }
  return n;
}

// The streaming gate: counts bytes, enforces the limit and sniffs the head
// of the file (when `wantHead`) so a refused type aborts the transfer early.
class Gate extends Transform {
  constructor({ limit, limitError, wantHead, onHead }) {
    super();
    this.n = 0; this.limit = limit; this.limitError = limitError;
    this.wantHead = wantHead; this.onHead = onHead; this.head = Buffer.alloc(0);
  }
  _check() {
    if (!this.wantHead) return null;
    this.wantHead = false;
    try { this.onHead(this.head); return null; } catch (e) { return e; }
  }
  _transform(chunk, enc, cb) {
    this.n += chunk.length;
    if (this.n > this.limit) return cb(this.limitError);
    if (this.wantHead) {
      this.head = Buffer.concat([this.head, chunk.subarray(0, HEAD_BYTES - this.head.length)]);
      if (this.head.length >= HEAD_BYTES) { const e = this._check(); if (e) return cb(e); }
    }
    cb(null, chunk);
  }
  _flush(cb) { cb(this._check()); }
}

function headOf(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    return buf.subarray(0, fs.readSync(fd, buf, 0, HEAD_BYTES, 0));
  } finally { fs.closeSync(fd); }
}

function checkType(head, accept, meta) {
  const s = sniff(head);
  meta.mime = s.mime; meta.ext = s.ext;
  if (!isAccepted(s.mime, accept)) {
    throw new Refusal(415, 'type_not_accepted', `File type ${s.mime} is not accepted (accept: ${acceptList(accept).join(', ')})`);
  }
}

function publicView(meta, offset) {
  return { ok: true, complete: false, uploadId: meta.id, offset, length: meta.length };
}

function finalise(r, meta, uploadsDir, opts) {
  const part = partPath(r, meta.id);
  const size = partSize(r, meta.id);
  if (!size) { removeUpload(r, meta.id); throw new Refusal(400, 'empty', 'Empty upload'); }
  if (!meta.mime) checkType(headOf(part), opts.accept, meta);
  const { dir } = cleanSubdir(uploadsDir, meta.subdir);
  ensureDir(dir);
  let fileName = cleanName(opts.name) || cleanName(meta.name)
    || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  if (!path.extname(fileName)) fileName += '.' + (meta.ext || 'bin');
  const filePath = safeJoin(dir, fileName);
  fs.renameSync(part, filePath);
  // The record outlives the bytes briefly: a client whose final response was
  // lost asks again and still gets the answer.
  meta.done = true;
  meta.result = { path: filePath, mimeType: meta.mime, size };
  writeMeta(r, meta);
  return { ok: true, complete: true, uploadId: meta.id, offset: size, length: size, ...meta.result };
}

function doneView(meta) {
  return { ok: true, complete: true, uploadId: meta.id, offset: meta.result.size, length: meta.result.size, ...meta.result };
}

// ---- receive ---------------------------------------------------------------

async function receive(appDir, req, opts = {}) {
  try {
    return await run(appDir, req, opts || {});
  } catch (e) {
    try { req.resume(); } catch {}
    const status = e instanceof Refusal ? e.status : /traversal/i.test(e && e.message) ? 400 : 500;
    const code = e instanceof Refusal ? e.code : status === 400 ? 'bad_path' : 'upload_failed';
    if (req.res && !req.res.headersSent && typeof req.res.status === 'function') req.res.status(status);
    return { ok: false, error: (e && e.message) || String(e), code, ...(e && e.extra) };
  }
}

async function run(appDir, req, opts) {
  const r = roots(appDir);
  const h = req.headers || {};
  const method = String(req.method || 'PUT').toUpperCase();
  const maxBytes = opts.maxBytes == null ? DEFAULT_MAX_BYTES : Number(opts.maxBytes);
  const quota = opts.quotaBytes == null ? DEFAULT_QUOTA_BYTES : Number(opts.quotaBytes);
  if (!(maxBytes > 0)) throw new Error('receive: maxBytes must be a positive number');

  if (req._body || req.readableEnded) {
    throw new Refusal(415, 'body_consumed', 'Request body was already parsed (send Content-Type: application/octet-stream)');
  }
  const { uploads, partial } = r;
  const sub = cleanSubdir(uploads, opts.subdir != null && opts.subdir !== '' ? opts.subdir : decodeHeader(h['x-upload-subdir']));
  ensureDir(partial);

  const now = Date.now();
  if (now - (lastSweep.get(appDir) || 0) > SWEEP_EVERY_MS) { lastSweep.set(appDir, now); sweepPartials(appDir); }

  const idHeader = h['x-upload-id'];
  const declared = num(h['x-upload-length']);
  const contentLength = num(h['content-length']);
  const hasBody = (contentLength != null && contentLength > 0) || h['transfer-encoding'] != null;
  if (Number.isNaN(declared) || Number.isNaN(contentLength)) throw new Refusal(400, 'bad_length', 'Invalid length header');

  let meta;
  let offset = 0;
  let plain = false;

  if (idHeader != null) {
    // status / chunk of an existing upload
    if (!ID_RE.test(String(idHeader))) throw new Refusal(400, 'bad_id', 'Invalid X-Upload-Id');
    meta = readMeta(r, idHeader);
    if (!meta) { req.resume(); throw new Refusal(404, 'unknown_upload', 'Unknown or expired upload'); }
    if (meta.done) { req.resume(); return doneView(meta); }
    if (meta.subdir !== sub.rel) { req.resume(); throw new Refusal(400, 'wrong_route', 'Upload belongs to a different subdir'); }
    if (meta.length > maxBytes) { req.resume(); throw new Refusal(413, 'too_large', `Upload exceeds maxBytes (${maxBytes})`); }
    offset = partSize(r, meta.id);
    if (method === 'GET' || method === 'HEAD') return publicView(meta, offset);
  } else if (declared != null) {
    // create
    if (declared < 1) throw new Refusal(400, 'empty', 'X-Upload-Length must be at least 1');
    if (declared > maxBytes) { req.resume(); throw new Refusal(413, 'too_large', `Declared length ${declared} exceeds maxBytes (${maxBytes})`); }
    const u = usage(r);
    if (u.used + u.reserved + declared > quota) {
      req.resume();
      throw new Refusal(507, 'quota', `Upload storage quota of the app (${quota} bytes) would be exceeded`);
    }
    meta = { id: crypto.randomBytes(16).toString('hex'), length: declared, subdir: sub.rel, name: cleanName(decodeHeader(h['x-upload-name'])), mime: null, createdAt: now };
    fs.writeFileSync(partPath(r, meta.id), '');
    writeMeta(r, meta);
    if (!hasBody) { if (req.res) req.res.status(201); return publicView(meta, 0); }
  } else {
    // plain: the whole body is the file
    if (method !== 'PUT' && method !== 'POST' && method !== 'PATCH') throw new Refusal(405, 'method', 'Upload with PUT or POST');
    if (contentLength != null && contentLength > maxBytes) { req.resume(); throw new Refusal(413, 'too_large', `Body of ${contentLength} bytes exceeds maxBytes (${maxBytes})`); }
    const u = usage(r);
    if (contentLength != null && u.used + u.reserved + contentLength > quota) {
      req.resume();
      throw new Refusal(507, 'quota', `Upload storage quota of the app (${quota} bytes) would be exceeded`);
    }
    plain = true;
    meta = { id: crypto.randomBytes(16).toString('hex'), length: contentLength, subdir: sub.rel, name: cleanName(decodeHeader(h['x-upload-name'])), mime: null, createdAt: now, quotaRoom: Math.max(0, quota - u.used - u.reserved) };
    fs.writeFileSync(partPath(r, meta.id), '');
    writeMeta(r, meta);
  }

  // ---- write a chunk (also the whole body of a plain upload) ----
  if (!plain) {
    const off = num(h['x-upload-offset']);
    if (off == null || Number.isNaN(off)) { req.resume(); throw new Refusal(400, 'bad_offset', 'X-Upload-Offset is required with X-Upload-Id'); }
    if (off !== offset) { req.resume(); throw new Refusal(409, 'offset_mismatch', `Offset mismatch: the server has ${offset} bytes`, { offset, length: meta.length }); }
    if (contentLength != null && offset + contentLength > meta.length) {
      req.resume();
      throw new Refusal(400, 'exceeds_length', `Chunk would pass the declared length (${meta.length})`, { offset, length: meta.length });
    }
  }
  const key = appDir + ':' + meta.id;
  if (locks.has(key)) { req.resume(); throw new Refusal(409, 'busy', 'Another request is writing this upload', { offset, length: meta.length }); }
  locks.add(key);
  try {
    const wantHead = offset === 0 && !meta.mime;
    const limit = plain
      ? Math.min(maxBytes, meta.quotaRoom == null ? Infinity : meta.quotaRoom)
      : meta.length - offset;
    const limitError = plain
      ? (maxBytes <= (meta.quotaRoom == null ? Infinity : meta.quotaRoom)
        ? new Refusal(413, 'too_large', `Body exceeds maxBytes (${maxBytes})`)
        : new Refusal(507, 'quota', `Upload storage quota of the app (${quota} bytes) would be exceeded`))
      : new Refusal(400, 'exceeds_length', `Chunk passes the declared length (${meta.length})`);
    const gate = new Gate({ limit, limitError, wantHead, onHead: (head) => {
      // A first chunk shorter than the head is judged once more bytes are there.
      if (head.length < HEAD_BYTES && meta.length != null && head.length < meta.length) return;
      checkType(head, opts.accept, meta);
    } });
    const out = fs.createWriteStream(partPath(r, meta.id), { flags: 'r+', start: offset });
    await new Promise((resolve, reject) => pipeline(req, gate, out, (err) => (err ? reject(err) : resolve())));
  } catch (err) {
    locks.delete(key);
    if (err instanceof Refusal) {
      // maxBytes / type / length: the upload is dead; nothing is kept.
      removeUpload(r, meta.id);
      throw err;
    }
    if (plain) { removeUpload(r, meta.id); }
    if (err && err.code === 'ENOSPC') throw new Refusal(507, 'disk_full', 'No space left on the server', { offset: partSize(r, meta.id), length: meta.length });
    const aborted = !err || /premature|aborted|ECONNRESET|ERR_STREAM/i.test(`${err.code} ${err.message}`);
    throw new Refusal(aborted ? 400 : 500, aborted ? 'aborted' : 'upload_failed',
      aborted ? 'Upload interrupted' : (err.message || String(err)), plain ? undefined : { offset: partSize(r, meta.id), length: meta.length });
  }
  locks.delete(key);

  offset = partSize(r, meta.id);
  const full = meta.length == null ? true : offset >= meta.length;
  try {
    if (!meta.mime && offset >= Math.min(HEAD_BYTES, meta.length || HEAD_BYTES)) checkType(headOf(partPath(r, meta.id)), opts.accept, meta);
    if (full) return finalise(r, meta, uploads, opts);
  } catch (e) {
    removeUpload(r, meta.id);
    throw e;
  }
  writeMeta(r, meta);
  return publicView(meta, offset);
}

module.exports = {
  receive, sniff, isAccepted, sweepPartials,
  DEFAULT_MAX_BYTES, DEFAULT_QUOTA_BYTES, PARTIAL_TTL_MS,
};
