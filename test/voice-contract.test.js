'use strict';
// The voice middleman's three parts, built separately, against each other:
//   engine   src/voice/*, src/ws/voice-handler.js, POST /api/voice/utterance   (core)
//   services platform/src/apps/platform-tools.js speak / fastPrompt            (platform)
//   panel    public/voice-panel.js (its exported pure functions; no browser)
// Fakes only at the outer edges: the platform's appBridge (aiTts / aiPrompt), the sessions, the
// broadcaster and the transcription. The shapes are the "Shared contract" of the design.
//
//   node --test test/voice-contract.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');

const { createMiddleman, SYSTEM, METER_KEY } = require('../src/voice/middleman');
const voiceHandler = require('../src/ws/voice-handler');
const createApiRouter = require('../src/api');
const { ownerSend } = require('../src/ws/cli-handler');
const DashboardBroadcaster = require('../src/dashboard-ws');
const { createSessionPrefs } = require('../src/session-prefs');
const createProxyRouter = require('../src/proxy');
const V = require('../public/voice-panel.js');
const platformTools = require('../platform/src/apps/platform-tools');
const appBridge = require('../platform/src/apps/app-bridge');
const appManager = require('../platform/src/apps/app-manager');

const PANEL_SRC = fs.readFileSync(path.join(__dirname, '../public/voice-panel.js'), 'utf8');
const tick = () => new Promise(r => setImmediate(r));
const settle = async (n = 20) => { for (let i = 0; i < n; i++) await tick(); };

// ---- the platform's edge: a fake appBridge behind the REAL platform-tools.js ----
const bridge = { tts: [], prompt: [], reply: () => ({ text: '{"actions":[{"type":"nothing"}]}' }) };
const real = { aiTts: appBridge.aiTts, aiPrompt: appBridge.aiPrompt };
before(() => {
  // What ai-media.aiTts returns: { audio (base64), mimeType, model, voice, dataUri, … }; aiPrompt: { text, json?, usage }.
  appBridge.aiTts = async (app, params) => { bridge.tts.push({ app, params }); return { audio: Buffer.from(`mp3:${params.input}`).toString('base64'), mimeType: 'audio/mpeg', model: 'tts-model', voice: 'alloy', dataUri: 'data:audio/mpeg;base64,xx' }; };
  appBridge.aiPrompt = async (app, appsDir, params) => { bridge.prompt.push({ app, appsDir, params }); return { usage: { inTok: 10, outTok: 5 }, ...bridge.reply(params) }; };
});
after(() => { appBridge.aiTts = real.aiTts; appBridge.aiPrompt = real.aiPrompt; });

function fakeWs() {
  const ws = { readyState: 1, sent: [], handlers: {}, send(s) { ws.sent.push(JSON.parse(s)); }, on(ev, fn) { ws.handlers[ev] = fn; } };
  return ws;
}

// The engine on real platformTools, a fake session S1 (a simple one), a fake broadcaster that also records.
function rig(t, { transcribe } = {}) {
  const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-contract-'));
  t.after(() => fs.rmSync(dataHome, { recursive: true, force: true }));
  const sessDir = path.join(dataHome, 'sess');
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, 'TODO.md'), '| id | description | depends on | status |\n|----|---|---|---|\n| 1 | build | | done |\n| 2 | test | 1 | doing |\n');
  const calls = { submit: [], interrupt: 0 };
  const session = {
    sessId: 'S1', tabId: 'tab1', state: 'busy', engine: 'sdk',
    submit(text, opts) { calls.submit.push({ text, opts }); return { ok: true }; },
    interrupt() { calls.interrupt++; }, interruptCount: () => calls.interrupt,
    getSettings: () => ({ name: 'Main' }), sessionDir: () => sessDir,
  };
  const mgr = { getBySessId: (id) => (id === 'S1' ? session : null), get: (tab) => (tab === 'tab1' ? session : null), getExternal: () => null, getByInstanceId: () => null };
  const listeners = new Set();
  const lanes = [];
  const clients = new Set();
  const broadcaster = {
    wss: { clients }, orchestration: null,
    broadcast(m) { if (m.type === 'voice:lane') lanes.push(m); for (const l of [...listeners]) l(m); },
    onBroadcast(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const answerAsk = (askId, answer, o) => DashboardBroadcaster.prototype.answerAsk.call({ cliSessionManager: mgr, askLifecycle: null, broadcast: (m) => broadcaster.broadcast(m) }, askId, answer, o);
  const engine = createMiddleman({
    mgr, broadcaster, orchestration: null, prefs: createSessionPrefs(dataHome), dataHome,
    services: () => platformTools, answerAsk, ownerSend, pendingQuestions: createProxyRouter.pendingQuestions,
    transcribe: transcribe || (async ({ buffer }) => ({ text: buffer.toString() })),
    timers: false, stateDebounceMs: 0, storeDebounceMs: 0, log: () => {},
  });
  t.after(() => engine.close());
  const ws = fakeWs();
  clients.add(ws);
  broadcaster.voice = engine;
  return { engine, ws, calls, session, broadcaster, lanes, mgr, dataHome };
}

// ---- the route, through the real api router on a throwaway loopback server ----
async function withRoute(engine, fn) {
  const app = express();
  app.use('/api', createApiRouter({ voice: engine }));
  const server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise(r => server.close(r)); }
}

// What the panel does in finish() (public/voice-panel.js): POST /api/voice/utterance?sessId=…&language=…
async function panelUtterance(base, sessId, text, language = 'en') {
  const q = new URLSearchParams({ sessId });
  if (/^[a-z]{2}$/.test(language)) q.set('language', language);
  const res = await fetch(`${base}/api/voice/utterance?${q}`, { method: 'POST', headers: { 'Content-Type': 'audio/webm' }, body: Buffer.from(text) });
  let body = {};
  try { body = await res.json(); } catch {}
  return { res, body };
}

const acts = (...a) => JSON.stringify({ actions: a });

// ---------- engine ↔ platform services ----------

test('the real platformTools satisfies the engine: available, speak and fastPrompt shapes', async (t) => {
  const { engine, ws } = rig(t);
  assert.deepEqual(engine.available(), { available: true });
  // speak(text, { meterKey }) → { audio, mimeType, model, voice }
  const sp = await platformTools.speak('Hello there.', { meterKey: METER_KEY });
  assert.deepEqual(Object.keys(sp).sort(), ['audio', 'mimeType', 'model', 'voice']);
  assert.equal(sp.mimeType, 'audio/mpeg');
  assert.equal(Buffer.from(sp.audio, 'base64').toString(), 'mp3:Hello there.');
  assert.deepEqual(bridge.tts.at(-1), { app: 'platform', params: { input: 'Hello there.', format: 'mp3' } });
  // fastPrompt({ system, message, meterKey }) → { json, text, usage }; json null when the model gave none
  bridge.reply = () => ({ text: 'plain' });
  const fp = await platformTools.fastPrompt({ system: 's', message: 'm', meterKey: METER_KEY });
  assert.deepEqual(Object.keys(fp).sort(), ['json', 'text', 'usage']);
  assert.equal(fp.json, null);
  const call = bridge.prompt.at(-1);
  assert.equal(call.app, 'platform');
  assert.equal(call.appsDir, appManager.APPS_DIR);
  assert.deepEqual(call.params, { model: 'haiku', allowedTools: [], expectJson: true, systemPrompt: 's', message: 'm', meterKey: METER_KEY });
  assert.equal(METER_KEY, 'voice-middleman');
  assert.equal(engine.stateMessage(ws).available, true);
});

test('the engine accepts both reply shapes of fastPrompt (json object, or only text) and speaks through the real speak', async (t) => {
  const { engine, ws } = rig(t);
  assert.equal(engine.turnOn('S1', ws), true);
  await settle();
  const said = () => ws.sent.filter(m => m.type === 'voice:say').map(m => m.text);
  assert.match(said()[0], /^Horst here\./, 'the audio-on line went through speak');
  bridge.tts.length = 0;

  bridge.reply = () => ({ json: { intent: 'question', actions: [{ type: 'say', text: 'Json reply spoken.' }] }, text: '' });
  await engine.utterance({ sessId: 'S1', buffer: Buffer.from('status please'), mime: 'audio/webm' }); await settle();
  assert.ok(said().includes('Json reply spoken.'));

  bridge.reply = () => ({ text: acts({ type: 'say', text: 'Text reply spoken.' }) });   // the real fastPrompt turns a missing json into null
  await engine.utterance({ sessId: 'S1', buffer: Buffer.from('and now'), mime: 'audio/webm' }); await settle();
  assert.ok(said().includes('Text reply spoken.'));

  // the request the model got: system prompt and ONE json message with the trigger
  const last = bridge.prompt.at(-1).params;
  assert.equal(last.systemPrompt, SYSTEM);
  assert.equal(last.meterKey, 'voice-middleman');
  assert.equal(JSON.parse(last.message).trigger.kind, 'utterance');
  assert.deepEqual(bridge.tts.map(c => c.params.format), ['mp3', 'mp3'], 'only the format is passed: voice and model are the platform default');
  assert.ok(bridge.tts.every(c => c.app === 'platform'));
  const say = ws.sent.filter(m => m.type === 'voice:say').at(-1);
  assert.equal(say.mimeType, 'audio/mpeg');
  assert.equal(Buffer.from(say.audio, 'base64').toString().startsWith('mp3:'), true);
});

test('a spend refusal from the platform services (SpendError) turns audio off with the budget line', async (t) => {
  const { engine, ws } = rig(t);
  engine.turnOn('S1', ws); await settle();
  const err = Object.assign(new Error('Spend limit reached'), { name: 'SpendError', code: 'E_BUDGET' });
  bridge.reply = () => { throw err; };
  await engine.utterance({ sessId: 'S1', buffer: Buffer.from('hello'), mime: 'audio/webm' }); await settle(30);
  assert.equal(engine.session('S1').on, false);
  assert.ok(ws.sent.some(m => m.type === 'voice:say' && m.text === 'Voice budget reached.'));
});

// ---------- engine → panel ----------

test('every message the engine emits is accepted by the panel without loss', async (t) => {
  const { engine, ws, lanes } = rig(t);
  const answered = [];
  createProxyRouter.pendingQuestions.set('ask-c1', { resolve: (v) => answered.push(v), formData: {}, questions: [], message: { tabId: 'tab1' } });
  t.after(() => createProxyRouter.pendingQuestions.delete('ask-c1'));

  let model = V.emptyModel();
  const played = [];
  const queue = V.createPlayQueue({ play: async (c) => { played.push(c); }, stop() {} });
  const seen = new Set();
  let consumed = 0;
  // Feed the panel everything the engine sent since the last call, in order (lane messages are broadcast, the rest goes to the socket).
  const pump = () => {
    const all = [...ws.sent.slice(consumed)];
    consumed = ws.sent.length;
    return all;
  };
  const feed = (msg) => {
    seen.add(msg.type);
    switch (msg.type) {
      case 'voice:state': model = V.applyState(model, msg); break;
      case 'voice:lane': V.applyLane(model, msg); break;
      case 'voice:say': queue.push(msg); break;
      case 'voice:flush': queue.flush(msg.gen); break;
      case 'voice:tick': break;
      default: assert.fail(`the panel has no case for ${msg.type}`);
    }
  };
  let laneCursor = 0;
  const drain = async () => {
    await settle();
    for (const m of pump()) feed(m);
    for (const m of lanes.slice(laneCursor)) feed(m);
    laneCursor = lanes.length;
  };

  // a script of model replies, one per decide call
  const script = [
    acts({ type: 'say', text: 'First sentence. Second sentence. Third sentence.' }, { type: 'send', text: 'run the tests' }),   // said + sent
    acts({ type: 'ask_orch', text: 'what blocks you?' }),                                                                      // asked
    acts({ type: 'say', text: 'It says nothing blocks it.' }),                                                                  // the digest of the Voice: answer
    acts({ type: 'answer', askId: 'ask-c1', answers: [{ id: 'q0', answer: 'Blue' }] }),                                         // answered
    acts({ type: 'pause_run' }),                                                                                                // dropped: not a run
  ];
  bridge.reply = () => ({ text: script.shift() || acts({ type: 'nothing' }) });

  const utter = (text) => engine.utterance({ sessId: 'S1', buffer: Buffer.from(text), mime: 'audio/webm' });
  engine.turnOn('S1', ws); await drain();
  await utter('run the tests and tell me'); await drain();
  await utter('ask what blocks it'); await drain();
  engine.onBroadcast({ type: 'sdk:event', sessId: 'S1', ts: Date.now(), ev: { sdk: { type: 'assistant', message: { content: [{ type: 'text', text: 'Voice: nothing blocks me.' }] } } } }); await drain();
  engine.onBroadcast({ type: 'ask:question', askId: 'ask-c1', tabId: 'tab1', forms: [{ formData: { questions: [{ question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Blue' }] }] } }] }); await drain();
  // the pending ask is in the state the panel reduces
  const ps = model.sessions.get('S1');
  assert.equal(V.askView(ps.pendingAsk).title, 'Session asks');
  assert.deepEqual(V.askView(ps.pendingAsk).questions[0].options, ['Red', 'Blue']);
  await utter('blue'); await drain();
  await utter('pause the run please, but the model way'); await drain();
  await utter('stop'); await drain();                           // the fast path: flush + interrupt, no model call
  engine.tick(Date.now() + 61_000); await drain();              // a changed heartbeat → one decide call, nothing spoken
  engine.tick(Date.now() + 130_000); await drain();             // an unchanged one → voice:tick
  engine.bargeIn('S1'); await drain();
  engine.broadcastState(); await drain();

  // 1. every type the engine emits, and only types the panel handles
  assert.deepEqual([...seen].sort(), ['voice:flush', 'voice:lane', 'voice:say', 'voice:state', 'voice:tick']);
  for (const type of seen) assert.ok(PANEL_SRC.includes(`case '${type}'`), `${type} has a case in the panel's message handler`);

  // 2. every lane kind of the panel is produced by the engine and every entry arrives
  const kinds = new Set(lanes.map(m => m.entry.kind));
  for (const k of Object.keys(V.LANE_KINDS)) assert.ok(kinds.has(k), `the engine produced a lane entry of kind ${k}`);
  for (const k of kinds) assert.ok(V.LANE_KINDS[k], `the panel knows the lane kind ${k}`);
  const ps2 = model.sessions.get('S1');
  const ids = new Set(ps2.lane.map(e => e.id));
  for (const m of lanes) assert.ok(ids.has(m.entry.id), `lane entry ${m.entry.kind} "${m.entry.text}" reached the panel`);
  for (const m of lanes) {
    const it = V.laneItem(m.entry);
    assert.equal(it.kind, m.entry.kind, 'no kind is coerced to a note');
    assert.equal(it.text, m.entry.text);
    for (const n of ['stt', 'decide', 'tts']) if (Number.isFinite(m.entry.ms?.[n])) assert.match(it.ms, new RegExp(`${n} \\d+`));
  }
  assert.equal(V.laneItem(lanes.find(m => m.entry.kind === 'asked').entry).label, 'middleman asks');
  assert.match(lanes.find(m => m.entry.kind === 'asked').entry.text, /^middleman asks: /);
  assert.equal(V.laneOrder(ps2.lane).length, ps2.lane.length);

  // 3. the state reduces to what the panel shows
  assert.equal(model.available, true);
  assert.deepEqual(model.settings, { heartbeatSec: 60, questionGapMin: 5 });
  assert.deepEqual(V.sessionMode(model, ps2, {}).mode, 'live');
  assert.equal(V.toggleView(model, 'S1').on, true);
  assert.match(V.heartbeatText(ps2.heartbeat, Date.now()), /^(Next check in \d+ s|Idle — no checks|Checks off)$/);
  for (const e of ps2.ledger) assert.notEqual(V.ledgerItem(e, Date.now()).status, e.kind, `the panel names the ledger kind ${e.kind}`);

  // 4. speech: the chunks of one say arrive in order, whole, and the panel can play them
  await queue.drain();
  const first = played.filter(c => c.text === 'First sentence.' || c.text === 'Second sentence.' || c.text === 'Third sentence.');
  assert.ok(first.length >= 1);
  for (const c of played) {
    assert.equal(typeof c.sayId, 'string'); assert.ok(Number.isInteger(c.gen)); assert.ok(Number.isInteger(c.seq)); assert.equal(typeof c.last, 'boolean');
    assert.equal(c.mimeType, 'audio/mpeg'); assert.ok(Buffer.from(c.audio, 'base64').length > 0);
  }
  assert.deepEqual(answered.length, 1, 'the spoken answer resolved the ask');
});

test('the chunks of one say, played by the panel queue, come out whole and in order; flush and a newer gen behave', async (t) => {
  const { engine, ws } = rig(t);
  engine.turnOn('S1', ws); await settle();
  ws.sent.length = 0;
  bridge.reply = () => ({ text: acts({ type: 'say', text: 'One thing. Two things. Three things.' }) });
  await engine.utterance({ sessId: 'S1', buffer: Buffer.from('tell me'), mime: 'audio/webm' }); await settle(30);
  const says = ws.sent.filter(m => m.type === 'voice:say');
  assert.deepEqual(says.map(m => [m.text, m.seq, m.last]), [['One thing.', 0, false], ['Two things.', 1, false], ['Three things.', 2, true]]);
  assert.equal(new Set(says.map(m => m.sayId)).size, 1);
  const played = [];
  const q = V.createPlayQueue({ play: async (c) => { played.push(c.text); }, stop() {} });
  for (const m of says) q.push(m);
  await q.drain();
  assert.deepEqual(played, ['One thing.', 'Two things.', 'Three things.']);
  const flush = ws.sent.filter(m => m.type === 'voice:flush').at(-1);
  q.flush(flush.gen);
  assert.equal(q.push({ ...says[0], gen: flush.gen - 1 }), false, 'speech older than the flush is ignored');
  assert.equal(q.push({ ...says[0], sayId: 'new', gen: flush.gen + 1 }), true);
});

// ---------- panel → engine ----------

test('the messages the panel sends are the ones the engine\'s socket handler reads, with the fields it reads', async (t) => {
  // What the panel's source sends: voice:get | voice:on | voice:off | voice:bargein with `sessId` only; voice:text with `sessId`, `text`.
  const sent = [...PANEL_SRC.matchAll(/send\(\{\s*type:\s*'(voice:[a-z]+)'([^}]*)\}\)/g)].map(m => ({ type: m[1], fields: [...m[2].matchAll(/(\w+):/g)].map(x => x[1]) }));
  const byType = Object.fromEntries(sent.map(s => [s.type, s.fields]));
  assert.deepEqual(Object.keys(byType).sort(), ['voice:bargein', 'voice:get', 'voice:off', 'voice:on', 'voice:text']);
  assert.deepEqual(byType['voice:get'], []);
  for (const t of ['voice:on', 'voice:off', 'voice:bargein']) assert.deepEqual(byType[t], ['sessId'], t);
  assert.deepEqual(byType['voice:text'], ['sessId', 'text']);
  assert.deepEqual(voiceHandler.PREFIXES, ['voice:']);
  assert.ok(PANEL_SRC.includes("registerModule?.('voice:'"), 'the panel registers for the prefix the handler serves');

  const { engine, ws, broadcaster } = rig(t);
  const handle = (msg) => voiceHandler.handleMessage(ws, msg, broadcaster);
  handle({ type: 'voice:get' });
  await settle();
  assert.equal(ws.sent.at(-1).type, 'voice:state');
  assert.equal(ws.sent.at(-1).available, true);
  handle({ type: 'voice:on', sessId: 'S1' }); await settle();
  assert.equal(engine.session('S1').on, true);
  assert.equal(ws.sent.filter(m => m.type === 'voice:state').at(-1).sessions[0].client, 'you');
  const gen = engine.session('S1').gen;
  handle({ type: 'voice:bargein', sessId: 'S1' }); await settle();
  assert.equal(engine.session('S1').gen, gen + 1);
  assert.equal(ws.sent.filter(m => m.type === 'voice:flush').at(-1).gen, gen + 1);
  handle({ type: 'voice:off', sessId: 'S1' }); await settle();
  assert.equal(engine.session('S1').on, false);
  assert.equal(ws.sent.filter(m => m.type === 'voice:state').at(-1).sessions[0].on, false);
});

test('the utterance route: the panel\'s query and headers in, { id, text, fast } and { error } out', async (t) => {
  // what the panel's fetch sends (source scan): sessId (+ language), Content-Type audio/*, a POST with a raw body
  assert.match(PANEL_SRC, /new URLSearchParams\(\{ sessId: /);
  assert.match(PANEL_SRC, /q\.set\('language', lang\)/);
  assert.match(PANEL_SRC, /\/api\/voice\/utterance\?\$\{q\}/);
  assert.match(PANEL_SRC, /method: 'POST'/);
  assert.match(PANEL_SRC, /body\.fast === 'stop'/);
  assert.match(PANEL_SRC, /body\.fast === 'pause'/);
  assert.match(PANEL_SRC, /body\.error/);

  const { engine, ws, session } = rig(t);
  await withRoute(engine, async (base) => {
    // off → 409 { error }, which the panel shows
    const off = await panelUtterance(base, 'S1', 'hello');
    assert.equal(off.res.status, 409);
    assert.equal(off.body.error, 'voice is off for this session');

    engine.turnOn('S1', ws); await settle();
    bridge.reply = () => ({ text: acts({ type: 'say', text: 'Heard you.' }) });
    const ok = await panelUtterance(base, 'S1', 'how is it going', 'en');
    assert.equal(ok.res.status, 200);
    assert.deepEqual(Object.keys(ok.body).sort(), ['fast', 'id', 'text']);
    assert.equal(ok.body.text, 'how is it going');
    assert.equal(ok.body.fast, null);
    assert.equal(typeof ok.body.id, 'string');
    await settle(30);
    assert.ok(ws.sent.some(m => m.type === 'voice:say' && m.text === 'Heard you.'));

    const stop = await panelUtterance(base, 'S1', 'Stop');
    assert.deepEqual([stop.body.text, stop.body.fast], ['Stop', 'stop']);
    assert.equal(session.interruptCount(), 1, 'stop interrupted the session');
    const pause = await panelUtterance(base, 'S1', 'pause the run');
    assert.equal(pause.body.fast, 'pause');
  });
  assert.ok(engine.session('S1').lane.some(e => e.kind === 'heard' && e.text === 'how is it going'));
});

test('the route hands the panel\'s language and content type to the transcription; an unknown session gets { error }', async (t) => {
  const seen = [];
  const { engine, ws } = rig(t, { transcribe: async (args) => { seen.push({ language: args.language, mime: args.mime, bytes: args.buffer.length }); return { text: 'hello' }; } });
  engine.turnOn('S1', ws); await settle();
  await withRoute(engine, async (url) => {
    const r = await panelUtterance(url, 'S1', 'audio-bytes', 'de');
    assert.equal(r.res.status, 200);
    const unknown = await panelUtterance(url, 'nope', 'hi');
    assert.ok(unknown.res.status >= 400);
    assert.equal(typeof unknown.body.error, 'string');
  });
  assert.deepEqual(seen, [{ language: 'de', mime: 'audio/webm', bytes: 'audio-bytes'.length }], 'one transcription, with the language of the query; none for the unknown session');
});
