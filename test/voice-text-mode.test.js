'use strict';
// The voice middleman's typed input, client interface and text mode (docs/voice-middleman.md "Typed input",
// "Clients", "Text mode", "The API"): fakes for the services, the sessions and the broadcaster. No TTS / STT calls.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

const { createMiddleman, HINT } = require('../src/voice/middleman');
const { ownerSend } = require('../src/ws/cli-handler');
const DashboardBroadcaster = require('../src/dashboard-ws');
const { createSessionPrefs } = require('../src/session-prefs');
const createProxyRouter = require('../src/proxy');
const createApiRouter = require('../src/api');
const voiceHandler = require('../src/ws/voice-handler');
const { createAddonCtx } = require('../src/addon-host');

const tick = () => new Promise(r => setImmediate(r));
const settle = async (n = 20) => { for (let i = 0; i < n; i++) await tick(); };
const deferred = () => { let resolve; const promise = new Promise((a) => { resolve = a; }); return { promise, resolve }; };
const reply = (intent, ...a) => ({ json: { intent, actions: a }, text: '', usage: {} });

function fakeWs() {
  const ws = { readyState: 1, sent: [], handlers: {}, send(s) { ws.sent.push(JSON.parse(s)); }, on(ev, fn) { ws.handlers[ev] = fn; } };
  ws.of = (type) => ws.sent.filter(m => m.type === type);
  return ws;
}

// A client of the interface, not a socket: what it is delivered.
function fakeClient(id = 'tg-1') {
  const c = { id, got: [], deliver(m) { c.got.push(m); } };
  c.of = (type) => c.got.filter(m => m.type === type);
  return c;
}

function harness(t, { fastPrompt, dataHome } = {}) {
  dataHome = dataHome || fs.mkdtempSync(path.join(os.tmpdir(), 'voice-tm-'));
  t.after(() => fs.rmSync(dataHome, { recursive: true, force: true }));
  const sessDir = path.join(dataHome, 'sess');
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, 'TODO.md'), '| id | description | depends on | status |\n|---|---|---|---|\n| 1 | build the thing | | doing |\n');
  const calls = { submit: [], interrupt: 0, fastPrompt: [], speak: [] };
  const session = {
    sessId: 'S1', tabId: 'tab1', state: 'busy', engine: 'sdk',
    submit(text) { calls.submit.push(text); return { ok: true, id: 'm1' }; },
    interrupt() { calls.interrupt++; },
    getSettings: () => ({ name: 'Main' }),
    sessionDir: () => sessDir,
  };
  const second = { ...session, sessId: 'S2', tabId: 'tab2', state: 'idle', getSettings: () => ({ name: 'Second' }) };
  const sessions = new Map([['S1', session], ['S2', second]]);
  const mgr = { getBySessId: (id) => sessions.get(id) || null, get: (tab) => [...sessions.values()].find(s => s.tabId === tab) || null, getExternal: () => null, getByInstanceId: () => null };
  const listeners = new Set();
  const clients = new Set();
  const broadcaster = {
    wss: { clients }, orchestration: null,
    broadcast(m) { for (const l of [...listeners]) l(m); },
    onBroadcast(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  let clock = 1_000_000;
  const services = {
    speak: async (text) => { calls.speak.push(text); return { audio: 'QUJD', mimeType: 'audio/mpeg', model: 'm', voice: 'v' }; },
    fastPrompt: async (a) => { calls.fastPrompt.push(a); return (fastPrompt || (async () => reply('question', { type: 'nothing' })))(a, calls.fastPrompt.length); },
  };
  const answerAsk = (askId, answer, o) => DashboardBroadcaster.prototype.answerAsk.call({ cliSessionManager: mgr, askLifecycle: null, broadcast: (m) => broadcaster.broadcast(m) }, askId, answer, o);
  const make = () => createMiddleman({
    mgr, broadcaster, orchestration: { pauseRun: () => ({}), describeRunById: () => null }, prefs: createSessionPrefs(dataHome), dataHome,
    services: () => services, answerAsk, ownerSend, pendingQuestions: createProxyRouter.pendingQuestions,
    transcribe: async ({ buffer }) => ({ text: buffer.toString() }),
    now: () => clock, timers: false, stateDebounceMs: 0, storeDebounceMs: 0, log: () => {},
  });
  const engine = make();
  t.after(() => engine.close());
  const reset = () => { calls.submit.length = 0; calls.speak.length = 0; calls.fastPrompt.length = 0; calls.interrupt = 0; };
  return {
    engine, calls, session, broadcaster, clients, dataHome, make, reset,
    advance: (ms) => { clock += ms; },
    sdkEvent: (ev) => broadcaster.broadcast({ type: 'sdk:event', sessId: 'S1', ts: clock, ev }),
  };
}

// ---------- typed input ----------

test('typed text takes the utterance path: decide trigger, auto-send of the owner\'s words, lane marked typed', async (t) => {
  const h = harness(t, { fastPrompt: async () => reply('request', { type: 'say', text: 'Sent. [pause] Fine.' }) });
  const ws = fakeWs(); h.clients.add(ws);
  assert.equal(h.engine.turnOn('S1', ws), true);
  await settle(); h.reset(); ws.sent.length = 0;

  const typed = await h.engine.api.text('S1', '  please add a health check  ', { via: 'telegram-launch' });
  await settle();
  assert.equal(typed.fast, null);
  assert.equal(typed.text, 'please add a health check');
  const msg = JSON.parse(h.calls.fastPrompt[0].message);
  assert.deepEqual({ kind: msg.trigger.kind, text: msg.trigger.text }, { kind: 'utterance', text: 'please add a health check' });
  assert.deepEqual(h.calls.submit, [`please add a health check${HINT}`], 'auto-send as for a transcribed request');
  const heard = h.engine.session('S1').lane.find(e => e.kind === 'heard');
  assert.equal(heard.typed, true);
  assert.equal(heard.via, 'telegram-launch');
  assert.ok(ws.of('voice:say').length >= 1, 'the answer is spoken to the audio client');

  // the same words transcribed: the same decide input and the same send
  h.reset();
  await h.engine.api.utterance('S1', Buffer.from('please add a health check'), 'audio/webm');
  await settle();
  assert.deepEqual(JSON.parse(h.calls.fastPrompt[0].message).trigger.kind, 'utterance');
  assert.deepEqual(h.calls.submit, [`please add a health check${HINT}`]);
  assert.notEqual(h.engine.session('S1').lane.filter(e => e.kind === 'heard').at(-1).typed, true);
});

test('typed "stopp" interrupts with no model call; limits and refusals', async (t) => {
  const h = harness(t);
  assert.equal(h.engine.api.on('S1', null).ok, true);
  await settle(); h.reset();
  const r = await h.engine.api.text('S1', 'Stopp bitte', { via: 'dashboard' });
  assert.equal(r.fast, 'stop');
  assert.equal(h.calls.interrupt, 1);
  assert.equal(h.calls.fastPrompt.length, 0);
  await assert.rejects(h.engine.api.text('S1', 'x'.repeat(4001)), (e) => e.status === 413);
  await assert.rejects(h.engine.api.text('S1', '   '), (e) => e.status === 400);
  await assert.rejects(h.engine.api.text('S2', 'hi'), (e) => e.status === 409);
  assert.equal((await h.engine.api.text('S1', 'y'.repeat(4000))).text.length, 4000);
  assert.equal(h.engine.session('S1').lane.filter(e => e.kind === 'heard').at(-1).via, 'api', 'an unknown via is "api"');
});

test('voice:text over the socket and POST /api/voice/utterance with a text body', async (t) => {
  const h = harness(t);
  const ws = fakeWs(); h.clients.add(ws);
  const bc = { voice: h.engine };
  voiceHandler.handleMessage(ws, { type: 'voice:on', sessId: 'S1' }, bc);
  await settle(); h.reset();
  voiceHandler.handleMessage(ws, { type: 'voice:text', sessId: 'S1', text: 'how far is it' }, bc);
  await settle();
  assert.equal(JSON.parse(h.calls.fastPrompt[0].message).trigger.text, 'how far is it');
  assert.equal(h.engine.session('S1').lane.filter(e => e.kind === 'heard').at(-1).via, 'dashboard');
  voiceHandler.handleMessage(ws, { type: 'voice:text', sessId: 'S1', text: '' }, bc);
  await settle();
  assert.equal(ws.of('voice:error').at(-1).error, 'the text is empty');

  const app = express();
  app.use('/api', createApiRouter({ voice: h.engine }));
  const server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/voice/utterance?sessId=S1`;
  let res = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'stop' });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).fast, 'stop');
  res = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'look at the logs' }) });
  assert.equal((await res.json()).text, 'look at the logs');
  res = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'z'.repeat(4001) }) });
  assert.equal(res.status, 413);
  res = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'audio/webm' }, body: 'spoken words' });
  assert.equal((await res.json()).text, 'spoken words', 'audio is still transcribed');
  assert.equal(h.engine.session('S1').lane.filter(e => e.kind === 'heard').at(-1).typed, undefined);
});

// ---------- the client interface ----------

test('a non-socket client receives voice:state (as "you"), voice:say with audio, voice:flush and voice:lane', async (t) => {
  const h = harness(t, { fastPrompt: async () => reply('question', { type: 'say', text: 'Two of three done.' }) });
  const c = fakeClient();
  assert.deepEqual(h.engine.api.on('S1', c), { ok: true, mode: 'audio' });
  await settle();
  assert.equal(c.of('voice:state').at(-1).sessions[0].client, 'you');
  assert.equal(c.of('voice:state').at(-1).sessions[0].mode, 'audio');
  c.got.length = 0;
  await h.engine.api.text('S1', 'how far is it');
  await settle();
  const say = c.of('voice:say').at(-1);
  assert.equal(say.text, 'Two of three done.');
  assert.equal(say.audio, 'QUJD');
  assert.ok(c.of('voice:flush').length >= 1);
  assert.ok(c.of('voice:lane').some(m => m.entry.kind === 'said'));
  assert.equal(h.engine.api.state('S1').clientId, 'tg-1');

  // a dashboard window takes over: the client sees "other" and gets no more speech
  const ws = fakeWs(); h.clients.add(ws);
  assert.equal(h.engine.turnOn('S1', ws), true);
  assert.equal(c.of('voice:state').at(-1).sessions[0].client, 'other');
  // attach takes it back
  assert.deepEqual(h.engine.api.attach('S1', c), { ok: true, mode: 'audio' });
  assert.equal(ws.of('voice:state').at(-1).sessions[0].client, 'other');
  assert.throws(() => h.engine.api.attach('S1', { id: 'ws:x', deliver() {} }), /id/);
  // refusals as today, delivered as voice:error too
  const d = fakeClient('tg-2');
  assert.deepEqual(h.engine.api.attach('S9', d), { ok: false, error: 'voice is off for this session' });
  assert.equal(h.engine.api.on('S9', d).error, 'that session is not running');
  assert.equal(d.of('voice:error').at(-1).error, 'that session is not running');
});

// ---------- text mode ----------

test('text mode: no TTS; say / clarify / ask go to onTextOut once, a heartbeat line does not', async (t) => {
  let next = reply('question', { type: 'say', text: '<emphasis>Two</emphasis> of three done. [sigh]' });
  const hold = deferred();
  const h = harness(t, { fastPrompt: (a) => (JSON.parse(a.message).trigger.kind === 'heartbeat' ? hold.promise : Promise.resolve(next)) });
  const out = [];
  const unsubscribe = h.engine.api.onTextOut((m) => out.push(m));
  assert.deepEqual(h.engine.api.on('S1', null), { ok: true, mode: 'text' });
  await settle();
  assert.equal(h.engine.api.state('S1').mode, 'text');
  assert.equal(h.calls.speak.length, 0, 'the audio-on line is not spoken');
  assert.deepEqual(out, [], 'and not emitted');
  assert.ok(h.engine.session('S1').lane.some(e => e.kind === 'said' && e.mode === 'text' && !e.forwarded), 'it is in the lane');

  await h.engine.api.text('S1', 'how far is it', { via: 'telegram-launch' });
  await settle();
  assert.deepEqual(out.map(({ sessId, tabId, kind, text }) => ({ sessId, tabId, kind, text })), [{ sessId: 'S1', tabId: 'tab1', kind: 'say', text: 'Two of three done.' }]);
  assert.equal(typeof out[0].at, 'number');

  next = reply('unclear', { type: 'clarify', text: 'Which [pause] build?' });
  await h.engine.api.text('S1', 'the thing');
  await settle();
  assert.deepEqual(out.at(-1).kind, 'clarify');
  assert.equal(out.at(-1).text, 'Which build?');

  createProxyRouter.pendingQuestions.set('ask-t', { resolve() {}, formData: {}, questions: [], message: { tabId: 'tab1' } });
  t.after(() => createProxyRouter.pendingQuestions.delete('ask-t'));
  h.broadcaster.broadcast({ type: 'ask:question', askId: 'ask-t', tabId: 'tab1', forms: [{ formData: { questions: [{ question: 'Use [A] or B?', options: ['A', 'B'] }] } }] });
  await settle();
  assert.deepEqual({ kind: out.at(-1).kind, askId: out.at(-1).askId, text: out.at(-1).text }, { kind: 'ask', askId: 'ask-t', text: 'The session asks: Use [A] or B? Options: A, B.' });

  next = reply(null, { type: 'say', text: 'Turn done, nothing for you.' });
  h.sdkEvent({ sdk: { type: 'result', is_error: false, result: 'done' } });
  await settle();
  assert.deepEqual({ kind: out.at(-1).kind, text: out.at(-1).text }, { kind: 'say', text: 'Turn done, nothing for you.' }, 'a turn-end summary');
  const n = out.length;

  // no heartbeat without a client: no tick, no model call, no line
  h.reset();
  h.sdkEvent({ sdk: { type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } } });
  for (let i = 0; i < 5; i++) { h.advance(200_000); h.engine.tick(); }
  await settle();
  assert.equal(h.calls.fastPrompt.length, 0);
  assert.equal(out.length, n);

  // a heartbeat decide that started with a client and answers after it left: lane only
  const c = fakeClient();
  h.engine.api.attach('S1', c);
  h.sdkEvent({ sdk: { type: 'assistant', message: { content: [{ type: 'text', text: 'still at it' }] } } });
  h.advance(61_000); h.engine.tick();
  await settle();
  assert.equal(h.calls.fastPrompt.length, 1, 'the heartbeat asked the model');
  assert.deepEqual(h.engine.api.detach('tg-1'), ['S1']);
  hold.resolve(reply(null, { type: 'say', text: 'Ten minutes of spinner, cathedrals went up faster.' }));
  await settle();
  assert.equal(out.length, n, 'the heartbeat line is not emitted');
  assert.ok(h.engine.session('S1').lane.some(e => e.kind === 'said' && e.mode === 'text' && /cathedrals/.test(e.text) && !e.forwarded));
  assert.equal(h.calls.speak.length, 0, 'no TTS in text mode');

  // a second consumer replaces the first; the old unsubscribe is inert
  const out2 = [];
  h.engine.api.onTextOut((m) => out2.push(m));
  unsubscribe();
  next = reply('question', { type: 'say', text: 'Still on it.' });
  await h.engine.api.text('S1', 'status?');
  await settle();
  assert.equal(out.length, n);
  assert.equal(out2.at(-1).text, 'Still on it.');
});

test('attach after text mode: audio again from the next line, nothing replayed; a closed socket means text mode', async (t) => {
  let n = 0;
  const h = harness(t, { fastPrompt: async () => reply('question', { type: 'say', text: `Line ${++n}.` }) });
  const out = [];
  h.engine.api.onTextOut((m) => out.push(m));
  h.engine.api.on('S1', null);
  await settle();
  await h.engine.api.text('S1', 'one');
  await settle();
  assert.deepEqual(out.map(m => m.text), ['Line 1.']);
  const c = fakeClient('mini-1');
  assert.deepEqual(h.engine.api.attach('S1', c), { ok: true, mode: 'audio' });
  await settle();
  assert.deepEqual(c.of('voice:say'), [], 'nothing replayed');
  await h.engine.api.text('S1', 'two');
  await settle();
  assert.deepEqual(c.of('voice:say').map(m => m.text), ['Line 2.']);
  assert.deepEqual(h.calls.speak, ['Line 2.']);
  assert.deepEqual(out.map(m => m.text), ['Line 1.'], 'spoken lines are not emitted');

  // a socket client that closes leaves the session in text mode
  const ws = fakeWs(); h.clients.add(ws);
  h.engine.turnOn('S1', ws);
  assert.equal(h.engine.api.state('S1').mode, 'audio');
  ws.readyState = 3; ws.handlers.close();
  assert.equal(h.engine.api.state('S1').mode, 'text');
  await h.engine.api.text('S1', 'three');
  await settle();
  assert.deepEqual(out.map(m => m.text), ['Line 1.', 'Line 3.']);

  // off: the API client gets the state; off again is a no-op
  h.engine.api.attach('S1', c);
  assert.deepEqual(h.engine.api.off('S1'), { ok: true });
  assert.equal(c.of('voice:state').at(-1).sessions[0].on, false);
  assert.deepEqual(h.engine.api.off('S1'), { ok: false });
});

test('one client hears one session: switching moves the audio, the other stays on in text mode', async (t) => {
  const h = harness(t, { fastPrompt: async (a) => reply('question', { type: 'say', text: String(a.message).includes('"Second"') ? 'Two here.' : 'One here.' }) });
  const out = [];
  h.engine.api.onTextOut((m) => out.push(m));
  // an API client (the Mini App's stream) on S1, then on S2: S1 stays on, in text mode
  const c = fakeClient('mini-sw');
  h.engine.api.on('S1', c);
  h.engine.api.on('S2', null);
  assert.deepEqual(h.engine.api.attach('S2', c), { ok: true, mode: 'audio' });
  assert.equal(h.engine.api.state('S1').on, true, 'switching never turns the other session off');
  assert.equal(h.engine.api.state('S1').mode, 'text');
  assert.equal(h.engine.api.state('S2').mode, 'audio');
  assert.equal(h.engine.api.state('S2').clientId, 'mini-sw');
  assert.ok(c.of('voice:flush').some(m => m.sessId === 'S1'), 'what was queued for the left session is flushed');
  await settle(); h.reset(); c.got.length = 0; out.length = 0;
  await h.engine.api.text('S1', 'how is one');
  await settle();
  assert.equal(c.of('voice:say').length, 0, 'the left session speaks no more to the client');
  assert.equal(h.calls.speak.length, 0);
  assert.equal(out.length, 1, 'its line goes out as text');
  assert.equal(out[0].sessId, 'S1');
  assert.equal(h.engine.session('S1').lane.at(-1).kind, 'said', 'and lands in its lane');
  assert.equal(h.engine.session('S1').lane.at(-1).mode, 'text');

  // a dashboard socket: voice:on for S2 takes the audio there; S1 stays on, text mode
  const ws = fakeWs(); h.clients.add(ws);
  h.engine.turnOn('S1', ws);
  assert.equal(h.engine.api.state('S1').mode, 'audio');
  h.engine.turnOn('S2', ws);
  assert.equal(h.engine.api.state('S1').on, true);
  assert.equal(h.engine.api.state('S1').mode, 'text');
  const view = ws.of('voice:state').at(-1).sessions;
  assert.equal(view.find(s => s.sessId === 'S2').client, 'you');
  assert.equal(view.find(s => s.sessId === 'S1').client, 'none');
});

test('a restart keeps voice on, in text mode until a client attaches', async (t) => {
  const h = harness(t, { fastPrompt: async () => reply('question', { type: 'say', text: 'Back.' }) });
  h.engine.api.on('S1', fakeClient());
  await settle();
  h.engine.close();
  h.reset();
  const again = h.make();
  t.after(() => again.close());
  assert.equal(again.api.state('S1').on, true);
  assert.equal(again.api.state('S1').mode, 'text');
  const out = [];
  again.api.onTextOut((m) => out.push(m));
  await again.api.text('S1', 'are you there');
  await settle();
  assert.deepEqual(out.map(m => m.text), ['Back.']);
  assert.equal(h.calls.speak.length, 0);
});

test('ctx.voice: the engine API on the dashboard ctx, absent without an engine and in the headless profile', () => {
  const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-ctx-'));
  try {
    const api = Object.freeze({ state() {} });
    const ctx = createAddonCtx({ dataHome, dashboard: { broadcaster: { broadcast() {} }, voice: { api } } });
    assert.equal(ctx.voice, api);
    assert.equal(createAddonCtx({ dataHome, dashboard: { broadcaster: { broadcast() {} } } }).voice, undefined);
    assert.equal(createAddonCtx({ dataHome }).voice, undefined);
  } finally { fs.rmSync(dataHome, { recursive: true, force: true }); }
});

test('the API names are final', (t) => {
  const h = harness(t);
  assert.deepEqual(Object.keys(h.engine.api), ['state', 'on', 'attach', 'detach', 'off', 'bargein', 'text', 'utterance', 'onTextOut']);
  assert.ok(Object.isFrozen(h.engine.api));
});
