// The Mini App's voice transport (src/apps/tg-voice-transport.js,
// docs/miniapp-voice.md): the stream's ticket, the SSE stream as a voice
// client of a mocked ctx.voice, and the POST routes. A throwaway express app on
// 127.0.0.1:0 — never the live server.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const transport = require('../src/apps/tg-voice-transport');

const BASE = '/pro/tg-session/api';
const AUTH = { 'x-test-auth': 'owner' };

function mockVoice({ on = true } = {}) {
  const calls = [];
  const clients = new Map();
  const v = {
    calls, clients, isOn: on,
    state: (sessId) => ({ available: true, sessId, on: v.isOn, mode: v.isOn ? 'text' : 'off', clientId: null, lane: [], ledger: [] }),
    attach: (sessId, client) => {
      calls.push(['attach', sessId, client.id]);
      if (!v.isOn) { client.deliver({ type: 'voice:error', sessId, error: 'voice is off for this session' }); return { ok: false, error: 'voice is off for this session' }; }
      clients.set(sessId, client);
      client.deliver({ type: 'voice:state', available: true, sessions: [{ sessId, on: true, client: 'you', mode: 'audio', gen: 1, lane: [] }] });
      return { ok: true, mode: 'audio' };
    },
    detach: (clientId) => { calls.push(['detach', clientId]); for (const [s, c] of clients) if (c.id === clientId) clients.delete(s); return []; },
    on: (sessId, client) => { calls.push(['on', sessId, client ? client.id : null]); v.isOn = true; return { ok: true, mode: client ? 'audio' : 'text' }; },
    off: (sessId) => { calls.push(['off', sessId]); v.isOn = false; return { ok: true }; },
    bargein: (sessId) => { calls.push(['bargein', sessId]); },
    text: async (sessId, text, opts) => {
      calls.push(['text', sessId, text, opts]);
      if (!v.isOn) throw Object.assign(new Error('voice is off for this session'), { status: 409 });
      return { id: 'x1', text, fast: null };
    },
    utterance: async (sessId, buffer, mime, opts) => { calls.push(['utterance', sessId, buffer.toString('utf8'), mime, opts]); return { id: 'u1', text: 'hello', fast: null }; },
  };
  return v;
}

async function serve(voice, { coreDir = null } = {}) {
  const app = express();
  app.use(express.json());   // core's host-level parser
  const router = express.Router();
  const authed = (h) => async (req, res) => {
    if (req.headers['x-test-auth'] !== 'owner') return res.status(401).json({ error: 'unauthorized' });
    try { await h(req, res, { chatId: 1 }); } catch (e) { res.status(400).json({ error: e.message }); }
  };
  transport.mount(router, BASE, { authed, voice: () => voice, keepaliveMs: 50 });
  transport.mountCoreAssets(router, '/pro/tg-session/core', () => coreDir);
  app.use(router);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

const post = (url, p, body, headers = AUTH) => fetch(url + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

// Opens the SSE stream; → { status, events (parsed data), raw, close() }.
function openStream(url, query) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${url}${BASE}/voice/stream?${query}`, (res) => {
      const s = { status: res.statusCode, headers: res.headers, events: [], raw: '', res, close: () => req.destroy() };
      res.setEncoding('utf8');
      res.on('data', (d) => {
        s.raw += d;
        s.events = s.raw.split('\n\n').map((b) => b.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('')).filter(Boolean).map((j) => JSON.parse(j));
      });
      res.on('error', () => {});
      resolve(s);
    });
    req.on('error', (e) => { if (e.code !== 'ECONNRESET') reject(e); });
  });
}
const until = async (fn, ms = 2000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); } };

test('the ticket is bound to its session and expires', () => {
  const k = transport.ticketFor('s-1');
  assert.match(k, /^\d+\.[A-Za-z0-9_-]{43}$/);
  assert.equal(transport.ticketValid('s-1', k), true);
  assert.equal(transport.ticketValid('s-2', k), false, 'another session');
  assert.equal(transport.ticketValid('s-1', k.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))), false, 'tampered');
  assert.equal(transport.ticketValid('s-1', transport.ticketFor('s-1', Date.now() - transport.TICKET_TTL_MS - 2000)), false, 'expired');
  assert.equal(transport.ticketValid('s-1', ''), false);
  assert.equal(transport.ticketValid('s-1', 'nonsense'), false);
});

test('the stream needs a valid ticket for its session (401 otherwise); minting one needs the bearer', async () => {
  const voice = mockVoice();
  const srv = await serve(voice);
  try {
    assert.equal((await post(srv.url, `${BASE}/voice/ticket`, { sessId: 's-1' }, {})).status, 401, 'ticket without the bearer');
    const r = await post(srv.url, `${BASE}/voice/ticket`, { sessId: 's-1' });
    assert.equal(r.status, 200);
    const { k } = await r.json();
    for (const q of ['sessId=s-1', `sessId=s-2&k=${encodeURIComponent(k)}`, `sessId=s-1&k=${encodeURIComponent(transport.ticketFor('s-1', Date.now() - 10 * 60 * 1000))}`]) {
      const s = await openStream(srv.url, q);
      assert.equal(s.status, 401, q);
      s.close();
    }
    assert.equal(voice.calls.filter((c) => c[0] === 'attach').length, 0, 'nothing attached without a ticket');
  } finally { await srv.close(); }
});

test('the stream attaches a client, delivers voice:say as an SSE event, keeps alive, and detaches on close', async () => {
  const voice = mockVoice();
  const srv = await serve(voice);
  try {
    const { k } = await (await post(srv.url, `${BASE}/voice/ticket`, { sessId: 's-1' })).json();
    const s = await openStream(srv.url, `sessId=s-1&k=${encodeURIComponent(k)}`);
    assert.equal(s.status, 200);
    assert.match(s.headers['content-type'], /^text\/event-stream/);
    await until(() => voice.clients.has('s-1'));
    const client = voice.clients.get('s-1');
    assert.match(client.id, /^tg-miniapp:[0-9a-f]{16}$/);
    client.deliver({ type: 'voice:say', sessId: 's-1', sayId: 'a', gen: 1, seq: 0, last: true, text: 'Hi', mimeType: 'audio/mpeg', audio: 'SUQz' });
    await until(() => s.events.some((e) => e.type === 'voice:say'));
    assert.deepEqual(s.events.find((e) => e.type === 'voice:say').audio, 'SUQz');
    assert.equal(s.events[0].type, 'voice:state');
    await until(() => /: keep-alive/.test(s.raw));
    s.close();
    await until(() => voice.calls.some((c) => c[0] === 'detach' && c[1] === client.id));
    assert.equal(transport._streams.has('s-1'), false);
  } finally { await srv.close(); }
});

test('voice off at connect: the stream stays open with the state; voice/on makes that stream the client', async () => {
  const voice = mockVoice({ on: false });
  const srv = await serve(voice);
  try {
    const { k } = await (await post(srv.url, `${BASE}/voice/ticket`, { sessId: 's-1' })).json();
    const s = await openStream(srv.url, `sessId=s-1&k=${encodeURIComponent(k)}`);
    await until(() => s.events.some((e) => e.type === 'voice:state'));
    const st = s.events.find((e) => e.type === 'voice:state');
    assert.equal(st.sessions[0].sessId, 's-1');
    assert.equal(st.sessions[0].on, false);
    const attachId = voice.calls.find((c) => c[0] === 'attach')[2];
    const r = await post(srv.url, `${BASE}/voice/on`, { sessId: 's-1' });
    assert.equal(r.status, 200);
    assert.deepEqual(voice.calls.find((c) => c[0] === 'on'), ['on', 's-1', attachId]);
    s.close();
  } finally { await srv.close(); }
});

test('voice/text and voice/utterance call ctx.voice with the session; refusals keep their status', async () => {
  const voice = mockVoice();
  const srv = await serve(voice);
  try {
    let r = await post(srv.url, `${BASE}/voice/text`, { sessId: 's-1', text: 'go on' });
    assert.equal(r.status, 200);
    assert.deepEqual(voice.calls.at(-1), ['text', 's-1', 'go on', { via: 'telegram-miniapp' }]);
    assert.equal((await post(srv.url, `${BASE}/voice/text`, { sessId: 's-1', text: 'x' }, {})).status, 401);
    assert.equal((await post(srv.url, `${BASE}/voice/text`, { text: 'x' })).status, 400, 'no sessId');

    r = await fetch(`${srv.url}${BASE}/voice/utterance?sessId=s-1&language=de`, { method: 'POST', headers: { 'Content-Type': 'audio/mp4', ...AUTH }, body: Buffer.from('m4a-bytes') });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { id: 'u1', text: 'hello', fast: null });
    assert.deepEqual(voice.calls.at(-1), ['utterance', 's-1', 'm4a-bytes', 'audio/mp4', { language: 'de' }]);
    r = await fetch(`${srv.url}${BASE}/voice/utterance?sessId=s-1`, { method: 'POST', headers: { 'Content-Type': 'text/plain', ...AUTH }, body: 'hi' });
    assert.equal(r.status, 415);
    r = await fetch(`${srv.url}${BASE}/voice/utterance?sessId=s-1`, { method: 'POST', headers: { 'Content-Type': 'audio/webm', ...AUTH }, body: Buffer.alloc(25 * 1024 * 1024 + 1) });
    assert.equal(r.status, 413, 'over 25 MB');
    r = await fetch(`${srv.url}${BASE}/voice/utterance?sessId=s-1`, { method: 'POST', headers: { 'Content-Type': 'audio/webm' }, body: 'x' });
    assert.equal(r.status, 401);

    assert.equal((await post(srv.url, `${BASE}/voice/bargein`, { sessId: 's-1' })).status, 200);
    assert.deepEqual(voice.calls.at(-1), ['bargein', 's-1']);
    assert.equal((await post(srv.url, `${BASE}/voice/off`, { sessId: 's-1' })).status, 200);
    r = await post(srv.url, `${BASE}/voice/text`, { sessId: 's-1', text: 'after off' });
    assert.equal(r.status, 409, 'ctx.voice status kept');
  } finally { await srv.close(); }
});

test('no ctx.voice (a runner, an older core): 503', async () => {
  const srv = await serve(null);
  try {
    assert.equal((await post(srv.url, `${BASE}/voice/ticket`, { sessId: 's-1' })).status, 503);
    const s = await openStream(srv.url, `sessId=s-1&k=${encodeURIComponent(transport.ticketFor('s-1'))}`);
    assert.equal(s.status, 503);
    s.close();
  } finally { await srv.close(); }
});

test('core assets: only the listed pure modules, from coreDir/public', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgv-core-'));
  fs.mkdirSync(path.join(dir, 'public'));
  fs.writeFileSync(path.join(dir, 'public', 'voice-panel.js'), '/* vp */');
  fs.writeFileSync(path.join(dir, 'public', 'core.js'), '/* not listed */');
  const srv = await serve(mockVoice(), { coreDir: dir });
  try {
    const r = await fetch(`${srv.url}/pro/tg-session/core/voice-panel.js`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /javascript/);
    assert.equal(await r.text(), '/* vp */');
    assert.equal((await fetch(`${srv.url}/pro/tg-session/core/core.js`)).status, 404);
    assert.equal((await fetch(`${srv.url}/pro/tg-session/core/attach-files.js`)).status, 404, 'listed but missing');
  } finally { await srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  // The real files exist in this core and are pure without the dashboard.
  for (const f of transport.CORE_ASSETS) assert.ok(fs.existsSync(path.join(__dirname, '..', '..', 'public', f)), f);
});

test('platform-tg-session mounts the voice routes and the core assets', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'apps', 'platform-tg-session.js'), 'utf8');
  assert.match(src, /require\('\.\/tg-voice-transport'\)\.mount\(router, base, \{ authed, voice: \(\) => deps\.voice \|\| null \}\)/);
  assert.match(src, /mountCoreAssets\(router, '\/pro\/tg-session\/core'/);
  const idx = fs.readFileSync(path.join(__dirname, '..', 'src', 'apps', 'index.js'), 'utf8');
  assert.match(idx, /platformTgSession\.init\(\{\s*voice: options\.voice \|\| null,/);
});
