// ctx.files.receive: streamed, resumable large-file upload (app-uploads.js).
// A throwaway Express app on an ephemeral port in a temp dir; the route is the
// one a real app would mount, behind the same express.json({limit}) the
// platform applies (it must leave octet-stream bodies alone).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { Readable } = require('stream');
const express = require('express');

const files = require('../src/apps/capabilities/files');
const uploads = require('../src/apps/app-uploads');

const MB = 1024 * 1024;
const MP4_HEAD = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(52)]);

function mkApp(routeOpts, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uploads-'));
  const ctx = files.buildCtx({ dir });
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.all('/api/clip', async (req, res) => res.json(await ctx.files.receive(req, routeOpts)));
  app.all('/api/clip2', async (req, res) => res.json(await ctx.files.receive(req, { ...routeOpts, subdir: req.query.sub })));
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve({
      dir, ctx, port: server.address().port, server,
      uploadsDir: path.join(dir, '.data', 'uploads'),
      partialDir: path.join(dir, '.data', 'uploads', '.partial'),
      close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); fs.rmSync(dir, { recursive: true, force: true }); }),
    }));
  });
}

// body: Buffer | Readable | null. Resolves { status, json }.
function send(port, { method = 'PUT', url = '/api/clip', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ port, host: '127.0.0.1', method, path: url, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json = null; try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (body && body.pipe) body.pipe(req); else req.end(body);
  });
}
const create = (port, length, extra = {}, url) => send(port, { method: 'POST', url, headers: { 'X-Upload-Length': String(length), ...extra } });
const chunk = (port, id, offset, buf, url) => send(port, { url, headers: { 'X-Upload-Id': id, 'X-Upload-Offset': String(offset), 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length }, body: buf });
const status = (port, id, url) => send(port, { method: 'GET', url, headers: { 'X-Upload-Id': id } });
const partials = (a) => { try { return fs.readdirSync(a.partialDir); } catch { return []; } };

// n bytes after an mp4 head, generated lazily (never held whole).
// onRead(sentBytes) runs before each chunk is produced (the backpressure probe).
function generated(n, head = MP4_HEAD, onRead = null) {
  let sent = 0;
  return new Readable({
    read() {
      if (onRead) onRead(sent);
      if (sent === 0 && head) { this.push(head); sent = head.length; return; }
      if (sent >= n) return this.push(null);
      const len = Math.min(1 * MB, n - sent);
      sent += len;
      this.push(Buffer.alloc(len, 7));
    },
  });
}

test('a 64 MB streamed body (chunked, no Content-Length) completes without buffering', async () => {
  const a = await mkApp({ subdir: 'footage', maxBytes: 8 * 2 ** 30, accept: ['video/*'] });
  try {
    // What is measured: bytes in flight = bytes the client has produced minus bytes
    // the server has already written to its .part file, sampled at every chunk the
    // client produces. A streamed body keeps this bounded by the socket and stream
    // buffers (a few MB); a body buffered in memory before it is written lets it
    // grow towards the whole 64 MB. Unlike an RSS delta it does not depend on when
    // the GC runs or on what else the machine is doing.
    let maxInFlight = 0;
    const probe = (sent) => {
      let written = 0;
      try { for (const f of partials(a)) written += fs.statSync(path.join(a.partialDir, f)).size; } catch {}
      maxInFlight = Math.max(maxInFlight, sent - written);
    };
    const r = await send(a.port, { headers: { 'Content-Type': 'application/octet-stream', 'X-Upload-Name': 'big.mp4' }, body: generated(64 * MB, MP4_HEAD, probe) });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.mimeType, 'video/mp4');
    assert.equal(r.json.size, 64 * MB);
    assert.equal(r.json.path, path.join(a.uploadsDir, 'footage', 'big.mp4'));
    assert.equal(fs.statSync(r.json.path).size, 64 * MB);
    assert.ok(maxInFlight < 32 * MB, `body was not buffered (peak in flight ${(maxInFlight / MB).toFixed(1)} MB)`);
    assert.deepEqual(partials(a).filter((f) => f.endsWith('.part')), []);
  } finally { await a.close(); }
});

test('a single raw PUT with Content-Length works; a name without extension gets the sniffed one', async () => {
  const a = await mkApp({ subdir: 'footage' });
  try {
    const buf = Buffer.concat([MP4_HEAD, Buffer.alloc(1000, 1)]);
    const r = await send(a.port, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length, 'X-Upload-Name': 'clip' }, body: buf });
    assert.equal(r.status, 200);
    assert.deepEqual({ ok: r.json.ok, complete: r.json.complete, size: r.json.size, mimeType: r.json.mimeType }, { ok: true, complete: true, size: buf.length, mimeType: 'video/mp4' });
    assert.ok(r.json.path.endsWith('clip.mp4'));
  } finally { await a.close(); }
});

test('resumable: chunks, status, offset mismatch, a dropped connection resumes from the server offset', async () => {
  const a = await mkApp({ subdir: 'footage', accept: ['video/*'] });
  try {
    const whole = Buffer.concat([MP4_HEAD, crypto.randomBytes(9 * MB)]);
    const c = await create(a.port, whole.length, { 'X-Upload-Name': encodeURIComponent('my clip.mp4') });
    assert.equal(c.status, 201);
    const id = c.json.uploadId;
    assert.equal(c.json.offset, 0);
    assert.equal(fs.statSync(a.uploadsDir).isDirectory(), true);

    const first = whole.subarray(0, 3 * MB);
    const r1 = await chunk(a.port, id, 0, first);
    assert.deepEqual([r1.status, r1.json.complete, r1.json.offset], [200, false, 3 * MB]);

    const bad = await chunk(a.port, id, 1000, whole.subarray(1000, 2000));
    assert.equal(bad.status, 409);
    assert.equal(bad.json.code, 'offset_mismatch');
    assert.equal(bad.json.offset, 3 * MB);

    // Drop the connection mid-chunk: declare 4 MB, send 1 MB, destroy.
    await new Promise((resolve) => {
      const req = http.request({ port: a.port, host: '127.0.0.1', method: 'PUT', path: '/api/clip', headers: { 'X-Upload-Id': id, 'X-Upload-Offset': String(3 * MB), 'Content-Type': 'application/octet-stream', 'Content-Length': 4 * MB } });
      req.on('error', () => {});
      req.write(whole.subarray(3 * MB, 4 * MB));
      setTimeout(() => { req.destroy(); resolve(); }, 150);
    });
    let st;
    for (let i = 0; i < 40; i++) { // the server notices the drop, then reports what it holds
      st = await status(a.port, id);
      if (st.json.offset > 3 * MB && st.json.offset <= 4 * MB && partials(a).length) {
        await new Promise((r) => setTimeout(r, 50));
        const again = await status(a.port, id);
        if (again.json.offset === st.json.offset) break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(st.status, 200);
    assert.ok(st.json.offset > 3 * MB, `offset advanced past the first chunk (${st.json.offset})`);
    assert.equal(st.json.length, whole.length);

    const r3 = await chunk(a.port, id, st.json.offset, whole.subarray(st.json.offset));
    assert.equal(r3.status, 200, r3.text);
    assert.equal(r3.json.complete, true);
    assert.equal(r3.json.size, whole.length);
    assert.equal(r3.json.mimeType, 'video/mp4');
    assert.ok(r3.json.path.endsWith('my clip.mp4'));
    assert.ok(fs.readFileSync(r3.json.path).equals(whole), 'bytes survived the interruption');

    // a lost final response: asking again returns the same result
    const again = await status(a.port, id);
    assert.equal(again.json.complete, true);
    assert.equal(again.json.path, r3.json.path);
  } finally { await a.close(); }
});

test('an MZ executable named .mp4 is refused under accept video/*; nothing is kept', async () => {
  const a = await mkApp({ accept: ['video/*'] });
  try {
    const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(5000, 3)]);
    const r = await send(a.port, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': exe.length, 'X-Upload-Name': 'movie.mp4' }, body: exe });
    assert.equal(r.status, 415);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.code, 'type_not_accepted');
    // protocol path: refused on the first chunk
    const c = await create(a.port, exe.length);
    const r2 = await chunk(a.port, c.json.uploadId, 0, exe);
    assert.equal(r2.status, 415);
    assert.deepEqual(partials(a), []);
    assert.equal(fs.existsSync(path.join(a.uploadsDir, 'movie.mp4')), false);
  } finally { await a.close(); }
});

test('a declared length over maxBytes is refused at create with zero bytes written', async () => {
  const a = await mkApp({ maxBytes: 1 * MB });
  try {
    const c = await create(a.port, 2 * MB);
    assert.equal(c.status, 413);
    assert.equal(c.json.code, 'too_large');
    assert.deepEqual(partials(a), []);
    const p = await send(a.port, { headers: { 'Content-Length': 2 * MB }, body: Buffer.alloc(2 * MB) });
    assert.equal(p.status, 413);
    assert.deepEqual(partials(a), []);
  } finally { await a.close(); }
});

test('a body passing maxBytes mid-stream is aborted and the partial removed', async () => {
  const a = await mkApp({ maxBytes: 2 * MB });
  try {
    const r = await send(a.port, { headers: { 'Content-Type': 'application/octet-stream' }, body: generated(8 * MB) }).catch((e) => ({ status: 0, error: e }));
    // the server may close the socket before the client finishes writing
    if (r.status) { assert.equal(r.status, 413); assert.equal(r.json.code, 'too_large'); }
    for (let i = 0; i < 40 && partials(a).length; i++) await new Promise((x) => setTimeout(x, 50));
    assert.deepEqual(partials(a), []);
    assert.deepEqual(fs.readdirSync(a.uploadsDir).filter((f) => f !== '.partial'), []);
  } finally { await a.close(); }
});

test('the per-app uploads quota is refused at create', async () => {
  const a = await mkApp({ quotaBytes: 3 * MB });
  try {
    const c1 = await create(a.port, 2 * MB);
    assert.equal(c1.status, 201);
    const c2 = await create(a.port, 2 * MB); // 2 MB already reserved
    assert.equal(c2.status, 507);
    assert.equal(c2.json.code, 'quota');
    assert.equal(partials(a).filter((f) => f.endsWith('.part')).length, 1);
  } finally { await a.close(); }
});

test('path traversal in subdir and name is refused / flattened', async () => {
  const a = await mkApp({});
  try {
    const buf = Buffer.concat([MP4_HEAD, Buffer.alloc(100)]);
    const hdr = { 'Content-Length': buf.length };
    for (const sub of ['../escape', 'a/../../escape', '.partial', '/abs/..']) {
      const r = await send(a.port, { url: '/api/clip2?sub=' + encodeURIComponent(sub), headers: hdr, body: buf });
      assert.equal(r.status, 400, sub);
      assert.equal(r.json.ok, false);
    }
    const viaHeader = await send(a.port, { headers: { ...hdr, 'X-Upload-Subdir': encodeURIComponent('../../x') }, body: buf });
    assert.equal(viaHeader.status, 400);
    const named = await send(a.port, { headers: { ...hdr, 'X-Upload-Name': encodeURIComponent('../../evil.mp4') }, body: buf });
    assert.equal(named.status, 200);
    assert.equal(named.json.path, path.join(a.uploadsDir, 'evil.mp4'));
    assert.equal(fs.existsSync(path.join(a.dir, 'evil.mp4')), false);
    assert.ok(!fs.existsSync(path.join(a.dir, 'escape')) && !fs.existsSync(path.join(a.dir, '.data', 'escape')));
  } finally { await a.close(); }
});

test('sweepPartials removes stale partials and keeps fresh ones', async () => {
  const a = await mkApp({});
  try {
    const old = (await create(a.port, 1000)).json.uploadId;
    const fresh = (await create(a.port, 1000)).json.uploadId;
    const past = new Date(Date.now() - 25 * 3600 * 1000);
    for (const f of partials(a).filter((f) => f.startsWith(old))) fs.utimesSync(path.join(a.partialDir, f), past, past);
    assert.equal(uploads.sweepPartials(a.dir), 1);
    assert.deepEqual(partials(a).map((f) => f.slice(0, 32)).filter((v, i, arr) => arr.indexOf(v) === i), [fresh]);
    assert.equal((await status(a.port, old)).status, 404);
    assert.equal((await status(a.port, fresh)).status, 200);
  } finally { await a.close(); }
});

test('request-level misuse resolves as a refusal, not a throw', async () => {
  const a = await mkApp({});
  try {
    assert.equal((await send(a.port, { method: 'GET' })).status, 405);
    assert.equal((await status(a.port, 'nothex')).status, 400);
    assert.equal((await status(a.port, 'a'.repeat(32))).status, 404);
    // JSON content-type is consumed by express.json upstream: say so
    const j = await send(a.port, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ a: 1 }) });
    assert.equal(j.json.code, 'body_consumed');
  } finally { await a.close(); }
});

test('sniff: magic numbers, never the client type', () => {
  const s = (b) => uploads.sniff(Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1')).mime;
  const ftyp = (brand) => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftyp' + brand), Buffer.alloc(20)]);
  assert.equal(s(ftyp('isom')), 'video/mp4');
  assert.equal(s(ftyp('qt  ')), 'video/quicktime');
  assert.equal(s(ftyp('M4A ')), 'audio/mp4');
  assert.equal(s(Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('....webm')])), 'video/webm');
  assert.equal(s(Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('....matroska')])), 'video/x-matroska');
  assert.equal(s('RIFF\0\0\0\0AVI LIST'), 'video/x-msvideo');
  assert.equal(s('RIFF\0\0\0\0WAVEfmt '), 'audio/wav');
  assert.equal(s('RIFF\0\0\0\0WEBPVP8 '), 'image/webp');
  assert.equal(s('ID3\x04\0\0\0'), 'audio/mpeg');
  assert.equal(s(Buffer.from([0xff, 0xfb, 0x90, 0x00])), 'audio/mpeg');
  assert.equal(s('OggS\0\x02'), 'audio/ogg');
  assert.equal(s('fLaC\0\0'), 'audio/flac');
  assert.equal(s(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])), 'image/png');
  assert.equal(s(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(s('GIF89a\x01'), 'image/gif');
  assert.equal(s('%PDF-1.7'), 'application/pdf');
  assert.equal(s('PK\x03\x04rest'), 'application/zip');
  assert.equal(s('MZ\x90\0\x03'), 'application/vnd.microsoft.portable-executable');
  assert.equal(s(Buffer.from([1, 2, 3, 0, 0, 9])), 'application/octet-stream');
  assert.ok(uploads.isAccepted('video/mp4', ['video/*']));
  assert.ok(!uploads.isAccepted('application/zip', 'video/*'));
  assert.ok(uploads.isAccepted('audio/ogg', 'video/*, audio/*'));
  assert.ok(uploads.isAccepted('anything/x', undefined));
});

test('saveBase64 and serve are untouched alongside receive', () => {
  const ctx = files.buildCtx({ dir: os.tmpdir() });
  assert.deepEqual(Object.keys(ctx.files).sort(), ['receive', 'saveBase64', 'serve']);
});
