// window.uploadFile (public/app-runtime.js): chunking, progress, abort, retry,
// resume-from-offset and apiFetch's Bearer header — run against a mocked fetch
// that plays the server side of the app-uploads protocol.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('vm');
const fs = require('fs');
const path = require('path');

function load({ fetchImpl, token }) {
  const store = new Map();
  if (token) store.set('vista:identity:vid', token);
  const win = { addEventListener() {}, removeEventListener() {}, parent: { postMessage() {} } };
  const el = () => ({ style: {}, appendChild() {}, setAttribute() {}, addEventListener() {}, remove() {} });
  const ctx = {
    window: win, console: { log() {}, warn() {}, error() {} },
    location: { pathname: '/apps/vid/index.html' },
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    document: { addEventListener() {}, readyState: 'complete', createElement: el, head: el(), body: el(), documentElement: el(), querySelector: () => null, querySelectorAll: () => [] },
    fetch: fetchImpl, Blob, FormData, setTimeout, clearTimeout, setInterval, clearInterval, AbortController,
  };
  win.window = win; Object.assign(win, ctx);
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'app-runtime.js'), 'utf8'), ctx);
  return { uploadFile: win.uploadFile, store, win };
}

const jres = (status, body) => ({ ok: status < 400, status, statusText: String(status), headers: { get: () => 'application/json' }, json: async () => body });

// A tiny server for the protocol; `hook(call)` may return a response to inject.
function fakeServer({ length = null, hook } = {}) {
  const st = { id: 'a'.repeat(32), offset: 0, length, calls: [] };
  const fetchImpl = async (url, opts) => {
    const h = opts.headers || {};
    const call = { url, method: opts.method, headers: h, size: opts.body ? opts.body.size : 0, signal: opts.signal };
    st.calls.push(call);
    if (opts.signal && opts.signal.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
    const injected = hook && await hook(call, st);
    if (injected) { if (injected instanceof Error) throw injected; return injected; }
    if (opts.method === 'POST') { st.length = Number(h['X-Upload-Length']); st.offset = 0; return jres(201, { ok: true, complete: false, uploadId: st.id, offset: 0, length: st.length }); }
    if (opts.method === 'GET') return h['X-Upload-Id'] === st.id && st.length != null
      ? jres(200, { ok: true, complete: false, uploadId: st.id, offset: st.offset, length: st.length })
      : jres(404, { ok: false, code: 'unknown_upload', error: 'Unknown or expired upload' });
    if (Number(h['X-Upload-Offset']) !== st.offset) return jres(409, { ok: false, code: 'offset_mismatch', error: 'Offset mismatch', offset: st.offset });
    st.offset += opts.body.size;
    return st.offset >= st.length
      ? jres(200, { ok: true, complete: true, uploadId: st.id, path: '/x/clip.mp4', mimeType: 'video/mp4', size: st.length, offset: st.offset, length: st.length })
      : jres(200, { ok: true, complete: false, uploadId: st.id, offset: st.offset, length: st.length });
  };
  return { st, fetchImpl };
}
const file = (size, name = 'clip.mp4') => Object.assign(new Blob([Buffer.alloc(size, 1)]), { name, lastModified: 123 });

test('chunks the file, reports progress, sends the Bearer header and octet-stream', async () => {
  const s = fakeServer();
  const { uploadFile } = load({ fetchImpl: s.fetchImpl, token: 'tok123' });
  const seen = [];
  const out = await uploadFile(file(25), { url: 'api/clip', chunkBytes: 10, subdir: 'footage', onProgress: (f, loaded, total) => seen.push([f, loaded, total]) });
  assert.deepEqual({ path: out.path, mimeType: out.mimeType, size: out.size }, { path: '/x/clip.mp4', mimeType: 'video/mp4', size: 25 });
  const puts = s.st.calls.filter((c) => c.method === 'PUT');
  assert.deepEqual(puts.map((c) => c.size), [10, 10, 5]);
  assert.deepEqual(puts.map((c) => c.headers['X-Upload-Offset']), ['0', '10', '20']);
  assert.ok(puts.every((c) => c.headers['Content-Type'] === 'application/octet-stream'));
  assert.ok(s.st.calls.every((c) => c.headers.Authorization === 'Bearer tok123'), 'same Identity bearer as apiFetch');
  assert.ok(s.st.calls.every((c) => c.url === '/apps/vid/api/clip'), 'same base path as apiFetch');
  const create = s.st.calls[0];
  assert.equal(create.headers['X-Upload-Length'], '25');
  assert.equal(create.headers['X-Upload-Subdir'], 'footage');
  assert.deepEqual(seen.map((x) => x[1]), [0, 10, 20, 25]);
  assert.deepEqual(seen.at(-1), [1, 25, 25]);
});

test('a failed chunk is retried with backoff after asking the server for its offset', async () => {
  let failed = 0;
  const s = fakeServer({ hook: (call) => {
    if (call.method === 'PUT' && call.headers['X-Upload-Offset'] === '10' && failed++ < 2) return failed === 1 ? new TypeError('network') : jres(503, { error: 'busy' });
  } });
  const { uploadFile } = load({ fetchImpl: s.fetchImpl });
  const out = await uploadFile(file(25), { chunkBytes: 10, retryDelayMs: 1 });
  assert.equal(out.size, 25);
  assert.equal(failed, 3); // two injected failures, then the third attempt passed the hook
  assert.ok(s.st.calls.filter((c) => c.method === 'GET').length >= 2, 'status queried before each retry');
});

test('gives up after the retry budget and throws like apiFetch (status, data)', async () => {
  const s = fakeServer({ hook: (call) => (call.method === 'PUT' ? jres(500, { error: 'boom' }) : null) });
  const { uploadFile } = load({ fetchImpl: s.fetchImpl });
  await assert.rejects(uploadFile(file(25), { chunkBytes: 10, retries: 2, retryDelayMs: 1 }), (e) => e.status === 500 && e.data.error === 'boom' && e.message === 'boom');
});

test('a 4xx refusal (type, size) throws at once and forgets the upload id', async () => {
  const s = fakeServer({ hook: (call) => (call.method === 'PUT' ? jres(415, { ok: false, code: 'type_not_accepted', error: 'nope' }) : null) });
  const { uploadFile, store } = load({ fetchImpl: s.fetchImpl });
  await assert.rejects(uploadFile(file(25), { chunkBytes: 10, retryDelayMs: 1 }), (e) => e.status === 415);
  assert.equal(s.st.calls.filter((c) => c.method === 'PUT').length, 1);
  assert.ok(![...store.keys()].some((k) => k.startsWith('vista:upload:')));
});

test('abort rejects with AbortError and keeps the id; the next call resumes from the server offset', async () => {
  const s = fakeServer();
  const { uploadFile, store } = load({ fetchImpl: s.fetchImpl });
  const ac = new AbortController();
  await assert.rejects(
    uploadFile(file(30), { chunkBytes: 10, signal: ac.signal, onProgress: (f, loaded) => { if (loaded === 10) ac.abort(); } }),
    (e) => e.name === 'AbortError');
  assert.equal(s.st.offset, 10);
  assert.ok([...store.keys()].some((k) => k.startsWith('vista:upload:')), 'id remembered');
  s.st.calls.length = 0;
  const out = await uploadFile(file(30), { chunkBytes: 10 });
  assert.equal(out.size, 30);
  assert.equal(s.st.calls.filter((c) => c.method === 'POST').length, 0, 'no new upload created');
  assert.deepEqual(s.st.calls.filter((c) => c.method === 'PUT').map((c) => c.headers['X-Upload-Offset']), ['10', '20']);
  assert.ok(![...store.keys()].some((k) => k.startsWith('vista:upload:')), 'id forgotten when done');
});

test('a 409 offset mismatch resumes at the offset the server names', async () => {
  let once = true;
  const s = fakeServer({ hook: (call, st) => { if (call.method === 'PUT' && call.headers['X-Upload-Offset'] === '10' && once) { once = false; st.offset = 20; } } });
  const { uploadFile } = load({ fetchImpl: s.fetchImpl });
  const out = await uploadFile(file(30), { chunkBytes: 10 });
  assert.equal(out.size, 30);
  assert.deepEqual(s.st.calls.filter((c) => c.method === 'PUT').map((c) => c.headers['X-Upload-Offset']), ['0', '10', '20']);
});

test('an expired remembered id starts a fresh upload', async () => {
  const s = fakeServer();
  const { uploadFile, store } = load({ fetchImpl: s.fetchImpl });
  const f = file(20);
  const ac = new AbortController();
  await assert.rejects(uploadFile(f, { chunkBytes: 10, signal: ac.signal, onProgress: (x, l) => { if (l === 10) ac.abort(); } }));
  s.st.length = null; // the server forgot it
  const out = await uploadFile(f, { chunkBytes: 10 });
  assert.equal(out.size, 20);
  assert.equal(s.st.calls.filter((c) => c.method === 'POST').length, 2);
});

test('bad input is rejected before any request', async () => {
  const s = fakeServer();
  const { uploadFile } = load({ fetchImpl: s.fetchImpl });
  await assert.rejects(uploadFile(null), /File or Blob/);
  await assert.rejects(uploadFile(new Blob([])), /empty/);
  assert.equal(s.st.calls.length, 0);
});

test('end to end: uploadFile against a real ctx.files.receive route (express.json in front)', async () => {
  const os = require('os');
  const express = require('express');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uf-e2e-'));
  const ctx = require('../src/apps/capabilities/files').buildCtx({ dir });
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.all('/apps/vid/api/clip', async (req, res) => res.json(await ctx.files.receive(req, { subdir: 'footage', accept: ['video/*'], maxBytes: 64 * 2 ** 20 })));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const real = (url, o) => fetch(base + url, o);
    const { uploadFile } = load({ fetchImpl: real });
    const head = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(52)]);
    const bytes = Buffer.concat([head, Buffer.alloc(3 * 2 ** 20, 9)]);
    const f = Object.assign(new Blob([bytes]), { name: 'a b.mp4', lastModified: 5 });
    const out = await uploadFile(f, { url: 'api/clip', chunkBytes: 1 * 2 ** 20 });
    assert.equal(out.mimeType, 'video/mp4');
    assert.equal(out.size, bytes.length);
    assert.ok(out.path.endsWith(path.join('footage', 'a b.mp4')));
    assert.ok(fs.readFileSync(out.path).equals(bytes));
    const exe = Object.assign(new Blob([Buffer.concat([Buffer.from('MZ'), Buffer.alloc(500)])]), { name: 'x.mp4', lastModified: 6 });
    await assert.rejects(uploadFile(exe, { url: 'api/clip' }), (e) => e.status === 415 && e.data.code === 'type_not_accepted');
  } finally { server.closeAllConnections(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
