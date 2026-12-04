// GET /api/inspector/tts/:id/audio and the inspector:tts socket messages (docs/inspector-tts.md): behind the
// dashboard's auth gate, the right type, 404 for a pruned or malformed id. Temp dirs and an ephemeral port only.
//   node --test test/inspector-tts-route.test.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vc-ttsroute-')));
process.env.VISTACLAIR_HOME = HOME;

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { createLogin } = require('../src/login');
const { createAuth } = require('../src/auth');
const createApiRouter = require('../src/api');
const { createInspectorTts } = require('../src/inspector-tts');
const handler = require('../src/ws/inspector-tts-handler');

const TOKEN = 'test-token-' + crypto.randomBytes(8).toString('hex');
const quiet = { error() {}, log() {} };
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

function get(port, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'GET', headers, agent: false, timeout: 4000 }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function start(t) {
  const dataHome = fs.mkdtempSync(path.join(HOME, 'app-'));
  const login = createLogin({ dataHome, log: quiet });
  const auth = createAuth({ authToken: TOKEN, login });
  const sid = login.createSession({ via: 'test' }).sid;
  const clock = { t: Date.now() };
  const keep = { h: 24 };
  const store = createInspectorTts({ dir: path.join(dataHome, 'data', 'inspector-tts'), keepHours: () => keep.h, now: () => clock.t });
  const app = express();
  app.set('trust proxy', 'loopback');
  app.use(auth.gateMiddleware({ isAuthExempt: () => false, log() {} }));
  app.use('/api', createApiRouter({ inspectorTts: store }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { store.stop(); server.closeAllConnections?.(); server.close(() => r()); }));
  return { port: server.address().port, store, clock, keep, sid };
}

const entry = (extra = {}) => ({ app: 'demo', model: 'tts-1', voice: 'alloy', format: 'mp3', mimeType: 'audio/mpeg', text: 'Hi', chars: 2, ok: true, ...extra });

test('the route needs the dashboard auth', async (t) => {
  const { port, store, sid } = await start(t);
  const id = store.record(entry(), Buffer.from('MP3BYTES'));
  const url = `/api/inspector/tts/${id}/audio`;
  const anon = await get(port, url, { 'x-forwarded-for': '203.0.113.9' });
  assert.ok(anon.status === 401 || anon.status === 302 || anon.status === 403, `anonymous got ${anon.status}`);
  assert.notStrictEqual(anon.body.toString(), 'MP3BYTES');
  const bearer = await get(port, url, { authorization: `Bearer ${TOKEN}` });
  assert.strictEqual(bearer.status, 200);
  const cookie = await get(port, url, { cookie: `sid=${sid}` });
  assert.strictEqual(cookie.status, 200);
});

test('it serves the bytes with the entry\'s type', async (t) => {
  const { port, store } = await start(t);
  const id = store.record(entry({ format: 'wav', mimeType: 'audio/wav' }), Buffer.from('RIFFxxxx'));
  const r = await get(port, `/api/inspector/tts/${id}/audio`, { authorization: `Bearer ${TOKEN}` });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers['content-type'], 'audio/wav');
  assert.strictEqual(r.headers['content-length'], '8');
  assert.strictEqual(r.headers['x-content-type-options'], 'nosniff');
  assert.strictEqual(r.body.toString(), 'RIFFxxxx');
});

test('404 once pruned, for a failed entry and for a malformed or unknown id', async (t) => {
  const { port, store, clock } = await start(t);
  const auth = { authorization: `Bearer ${TOKEN}` };
  const id = store.record(entry({ at: clock.t }), Buffer.from('A'));
  const failed = store.record(entry({ ok: false, error: 'x' }), null);
  assert.strictEqual((await get(port, `/api/inspector/tts/${id}/audio`, auth)).status, 200);
  assert.strictEqual((await get(port, `/api/inspector/tts/${failed}/audio`, auth)).status, 404);
  for (const bad of ['..%2F..%2Fetc%2Fpasswd', '%2e%2e', 'abc', 'A'.repeat(24), 'f'.repeat(24), `${id}%00`, `${id}.audio`]) {
    assert.strictEqual((await get(port, `/api/inspector/tts/${bad}/audio`, auth)).status, 404, bad);
  }
  clock.t += 25 * 3600 * 1000;
  store.prune();
  assert.strictEqual((await get(port, `/api/inspector/tts/${id}/audio`, auth)).status, 404);
});

test('the socket message carries the entries without audio, and clear empties the log', async (t) => {
  const { store, keep } = await start(t);
  const sent = [];
  const ws = { send: (m) => sent.push(JSON.parse(m)) };
  const h = handler.create({ inspectorTts: store });
  h.onConnect(ws);
  assert.deepStrictEqual(sent[0], { type: 'inspector:tts', entries: [], keepHours: 24 });
  store.record(entry({ text: 'Hello' }), Buffer.from('A'));
  h.handleMessage(ws, { type: 'inspector:tts:get' });
  assert.strictEqual(sent[1].entries.length, 1);
  assert.strictEqual(sent[1].entries[0].text, 'Hello');
  assert.ok(!JSON.stringify(sent[1]).includes('"A"'));
  keep.h = 48;
  h.handleMessage(ws, { type: 'inspector:tts:get' });
  assert.strictEqual(sent[2].keepHours, 48);
  h.handleMessage(ws, { type: 'inspector:tts:clear' });
  assert.deepStrictEqual(store.list(), []);
  // No store yet (server not wired): silence, no throw.
  const none = handler.create({});
  none.onConnect(ws); none.handleMessage(ws, { type: 'inspector:tts:get' });
  assert.strictEqual(sent.length, 3);
});
