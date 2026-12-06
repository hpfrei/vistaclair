// The Mini App's sessions hub and the Telegram policy for agent sessions
// (tg-hub.js, platform-tg-session.js; docs/miniapp-voice.md "Sessions hub",
// docs/horst-surfaces.md "Agent sessions on Telegram").
//
// What must hold: the hub lists plain Agent SDK sessions and runs (by their
// orchestrator) with a question badge and a "finished since you last looked"
// badge; while a Mini App page is open nothing about agent sessions reaches
// the chat; while none is, exactly one message per question and per finished
// stretch of work, with a web_app Open button on that session, and nothing for
// the middleman's other lines; the single-session routes of before are gone.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

const telegram = require('../src/apps/telegram');
const tgSession = require('../src/apps/platform-tg-session');
const tgHub = require('../src/apps/tg-hub');
const tgRuns = require('../src/apps/platform-tg-runs');

const CHAT = 5151;
telegram.getPublicUrl = () => 'https://vc.test';

function sdkSession(sessId, tabId, name, orchestration = null, state = 'busy') {
  return { sessId, tabId, state, running: true, title: name, getSettings: () => ({ name, ...(orchestration ? { orchestration } : {}) }) };
}

function world() {
  const appsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-tghub-'));
  const sessions = new Map([
    ['app-gym', sdkSession('S1', 'app-gym', 'gym')],
    ['tab-O', sdkSession('O1', 'tab-O', 'orch-r1', { runId: 'r1', role: 'orchestrator' })],
    ['tab-W', sdkSession('W1', 'tab-W', 'w1', { runId: 'r1', role: 'worker' })],
    ['tab-shell', { sessId: 'X', running: true, kind: 'shell', getSettings: () => ({}) }],   // not an agent session
  ]);
  const cliSessionManager = {
    sessions,
    get: (t) => sessions.get(t) || null,
    getBySessId: (id) => [...sessions.values()].find((s) => s.sessId === id) || null,
  };
  const run = {
    runId: 'r1', orchestrator: 'orch-r1', title: 'Big refactor', engine: 'sdk', closed: false, pausing: null, paused: null,
    orchestratorRunning: true, orchestratorTabId: 'tab-O', orchestratorSessId: 'O1', orchestratorState: 'busy', pendingEvents: 0,
    workers: [{ id: 'w1', name: 'w1', running: true, state: 'busy', sessId: 'W1' }],
  };
  const orchestration = {
    listRuns: () => [{ runId: 'r1', name: 'orch-r1', title: 'Big refactor', engine: 'sdk', state: run.orchestratorState, orchestratorTabId: 'tab-O', workerCount: 1, updatedAt: 1 }],
    describeRun: (id) => (id === 'r1' ? JSON.parse(JSON.stringify(run)) : null),
  };
  const lanes = { S1: [{ id: 'l1', at: 10, kind: 'heard', text: 'add a rest timer' }, { id: 'l2', at: 11, kind: 'said', text: 'Sent. Brace yourself.' }, { id: 'l3', at: 12, kind: 'note', text: 'audio off' }] };
  const textOut = [];
  const voice = {
    state: (id) => ({ available: true, sessId: id, on: !!lanes[id], mode: lanes[id] ? 'text' : 'off', lane: lanes[id] || [] }),
    onTextOut: (fn) => { textOut.push(fn); return () => {}; },
  };
  const sent = [];
  let nextId = 300;
  const tgCall = async (method, params) => {
    sent.push({ method, params });
    return method === 'sendMessage' ? { ok: true, result: { message_id: ++nextId } } : { ok: true, result: true };
  };
  const listeners = [];
  const broadcaster = { broadcast: (m) => { for (const l of listeners) l(m); }, onBroadcast: (fn) => listeners.push(fn) };
  const secretStore = {
    readSecretFile: (p, _d, { fallback }) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } },
    writeSecretFile: (p, obj) => fs.writeFileSync(p, JSON.stringify(obj)),
  };
  const pendingQuestions = new Map();
  let clock = 1_000_000;
  const w = {
    appsDir, sessions, run, orchestration, sent, broadcaster, pendingQuestions, textOut, lanes,
    statePath: path.join(appsDir, '.tg-sessions.enc'),
    advance: (ms) => { clock += ms; },
    init() {
      listeners.length = 0;
      tgSession.init({
        voice, cliSessionManager, store: { getAll: () => [], loadSessionIntoMemory: () => [] },
        secretStore, broadcaster, appsDir, pendingQuestions, orchestration,
        controlChatId: () => CHAT,
        hubOptions: { tgCall, settleMs: 0, now: () => clock },
        runsOptions: { tgCall, cardEditMs: 0, settleMs: 0, refreshDebounceMs: 0, sweepMs: 0 },
      });
    },
    status(sessId, state) {
      const s = cliSessionManager.getBySessId(sessId);
      s.state = state;
      broadcaster.broadcast({ type: 'sdk:event', sessId, ts: clock, ev: { platform: { kind: 'status', state } } });
    },
    ask(askId, tabId, question = 'Which colour?') {
      const questions = [{ id: 'q', type: 'select', question, options: ['Red', 'Blue'] }];
      const entry = { formData: { questions }, questions, ctx: { tabId }, resolve() { pendingQuestions.delete(askId); } };
      pendingQuestions.set(askId, entry);
      broadcaster.broadcast({ type: 'ask:question', askId, tabId, forms: [{ toolUseId: askId, formData: entry.formData, questions }] });
    },
    messages: () => sent.filter((s) => s.method === 'sendMessage'),
  };
  w.init();
  tgHub.away();
  return w;
}

const settle = async () => { for (let i = 0; i < 4; i++) { await new Promise((r) => setTimeout(r, 5)); await tgHub._settled(); await tgRuns._settled(); } };

// --- The hub ----------------------------------------------------------------

test('the hub lists a plain SDK session and a run, with question and finished badges', async () => {
  const w = world();
  tgHub.touch();                                  // the Mini App is open: badges only
  let { sessions: list } = await tgHub.list();
  assert.deepEqual(list.map((i) => [i.key, i.kind, i.sessId, i.state]).sort(), [['r:r1', 'run', 'O1', 'busy'], ['s:S1', 'session', 'S1', 'busy']]);
  const s1 = list.find((i) => i.key === 's:S1');
  assert.equal(s1.app, 'gym');
  assert.equal(s1.voice, 'text');
  assert.deepEqual(s1.last, { kind: 'said', text: 'Sent. Brace yourself.', at: 11 }, 'the last lane line, notes skipped');
  const r1 = list.find((i) => i.key === 'r:r1');
  assert.equal(r1.title, 'Big refactor');
  assert.deepEqual(r1.workers, { total: 1, busy: 1 });
  assert.equal(r1.voice, 'off');

  // A worker's question is the run's; the plain session finishes its work.
  w.ask('a-1', 'tab-W');
  w.status('S1', 'busy');
  w.status('S1', 'idle');
  await settle();
  list = (await tgHub.list()).sessions;
  assert.deepEqual(list.map((i) => [i.key, i.question, i.finished]), [['r:r1', 1, false], ['s:S1', 0, true]], 'the question first, then the finished one');

  // Opened (seen): the finished badge clears; a new stretch of work sets it again.
  assert.equal(tgHub.seen('s:S1'), true);
  w.advance(1000);
  assert.equal((await tgHub.list()).sessions.find((i) => i.key === 's:S1').finished, false);
  w.status('S1', 'busy');
  w.status('S1', 'idle');
  await settle();
  assert.equal((await tgHub.list()).sessions.find((i) => i.key === 's:S1').finished, true);
  assert.equal(tgHub.seen('../etc'), false, 'a malformed key is refused');

  // The badges survive a restart (the state file).
  w.init();
  assert.equal((await tgHub.list()).sessions.find((i) => i.key === 's:S1').finished, true);
  assert.equal(w.messages().length, 0, 'present all along: nothing in the chat');
});

// --- The Telegram policy ------------------------------------------------------

test('present: no Telegram message on a question or a turn end; absent: exactly one, with the web_app Open button', async () => {
  const w = world();
  tgHub.touch();
  w.ask('a-1', 'app-gym');
  w.status('S1', 'busy');
  w.status('S1', 'idle');
  await settle();
  assert.equal(w.messages().length, 0, 'the Mini App is open: no message');

  // The last sign of life is older than the presence window: absent.
  w.advance(tgHub.PRESENCE_MS + 1000);
  assert.equal(tgHub.present(), false);
  w.ask('a-2', 'app-gym', 'Ship it now?');
  w.broadcaster.broadcast({ type: 'ask:question', askId: 'a-2', tabId: 'app-gym' });   // a replay
  await settle();
  let msgs = w.messages();
  assert.equal(msgs.length, 1, 'one message per question');
  assert.match(msgs[0].params.text, /^❓ gym asks: Ship it now\?/);
  assert.deepEqual(msgs[0].params.reply_markup, { inline_keyboard: [[{ text: 'Open', web_app: { url: 'https://vc.test/pro/tg-session/?voice=S1' } }]] });

  w.sent.length = 0;
  w.status('S1', 'busy');
  w.status('S1', 'busy');
  w.status('S1', 'idle');
  await settle();
  msgs = w.messages();
  assert.equal(msgs.length, 1, 'one message per finished stretch');
  assert.match(msgs[0].params.text, /^✅ gym has finished/);
  assert.equal(msgs[0].params.reply_markup.inline_keyboard[0][0].web_app.url, 'https://vc.test/pro/tg-session/?voice=S1');

  // The middleman's other lines never reach the chat: no text-mode consumer, a lane line or live output is no event.
  w.sent.length = 0;
  w.broadcaster.broadcast({ type: 'voice:lane', sessId: 'S1', entry: { id: 'x', at: 1, kind: 'said', text: 'Still working.' } });
  w.broadcaster.broadcast({ type: 'sdk:event', sessId: 'S1', ev: { sdk: { type: 'assistant', message: { content: [{ type: 'text', text: 'Done with step 1.' }] } } } });
  w.status('S1', 'idle');
  await settle();
  assert.equal(w.messages().length, 0, 'no other line, no second finished message');
  assert.equal(w.textOut.length, 0, 'no onTextOut consumer is registered');
  const srcDir = path.join(__dirname, '..', 'src');
  const users = [];
  const scan = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) scan(f); else if (f.endsWith('.js') && /onTextOut\(/.test(fs.readFileSync(f, 'utf8'))) users.push(f); } };
  scan(srcDir);
  assert.deepEqual(users, [], 'the platform consumes no text-mode lines');
  assert.throws(() => require('../src/apps/agent/horst-voice-tg'), /Cannot find module/);
});

test('the Map hops: presence lights the Mini App; a question or finish goes out to Telegram only while absent', async () => {
  const trace = require('../src/apps/agent/horst-trace');
  const hops = [];
  trace.init({ broadcaster: { broadcast: (m) => { if (m.type === 'horst:hop') hops.push(m.hop); } } });
  trace.watch('hub-test');
  const pairs = () => hops.map((h) => `${h.from}>${h.to} ${h.kind}`);
  const w = world();
  w.advance(tgHub.PRESENCE_MS + 1000);
  tgHub.touch();
  tgHub.touch();
  assert.deepEqual(pairs(), ['null>miniapp presence'], 'a page coming back: one hop, not one per sign of life');
  hops.length = 0;
  w.ask('h-1', 'app-gym', 'Present?');
  await settle();
  assert.deepEqual(pairs(), ['null>miniapp hub.question'], 'present: the hub badge, no Telegram');
  hops.length = 0;
  w.advance(tgHub.PRESENCE_MS + 1000);
  w.ask('h-2', 'app-gym', 'Absent?');
  w.status('S1', 'busy');
  w.status('S1', 'idle');
  await settle();
  assert.deepEqual(pairs(), ['session>tg:out hub.question', 'session>tg:out hub.stopped']);
  assert.ok(!JSON.stringify(hops).includes('Absent?'), 'the question text never travels');
  trace.watch('hub-test', { stop: true });
});

test('a run: absent → one message for its question and for its finished work, Open on ?run=; a followed run is left to its card', async () => {
  const w = world();
  w.advance(tgHub.PRESENCE_MS + 1000);
  w.ask('a-r', 'tab-W', 'Merge now?');
  await settle();
  let msgs = w.messages();
  assert.equal(msgs.length, 1);
  assert.match(msgs[0].params.text, /^❓ Big refactor asks: Merge now\?/);
  assert.equal(msgs[0].params.reply_markup.inline_keyboard[0][0].web_app.url, 'https://vc.test/pro/tg-session/?run=r1');

  // The orchestrator idles while a worker still works: not finished. Then everything idles.
  w.sent.length = 0;
  w.broadcaster.broadcast({ type: 'orchestration:run', runId: 'r1' });
  w.run.orchestratorState = 'idle';
  w.status('O1', 'idle');
  await settle();
  assert.equal(w.messages().length, 0, 'a worker is still in a turn');
  w.run.workers[0].state = 'idle';
  w.status('W1', 'idle');
  await settle();
  msgs = w.messages();
  assert.equal(msgs.length, 1);
  assert.match(msgs[0].params.text, /^✅ Big refactor has finished/);

  // Followed in the chat: its card's pushes say it, the hub sends nothing more.
  await tgRuns.bind(CHAT, 'r1');
  await settle();
  w.sent.length = 0;
  w.ask('a-r2', 'tab-W', 'Delete the branch?');
  await settle();
  const qs = w.messages().filter((m) => /Delete the branch/.test(m.params.text));
  assert.equal(qs.length, 1, 'one message for the question (the run card\'s), not two');
  assert.doesNotMatch(qs[0].params.text, / asks: /);
});

// --- Routes -------------------------------------------------------------------

test('the Mini App: hub, seen and presence routes work; the single-session routes are gone (404)', async (t) => {
  const w = world();
  const TOKEN = '123456:AAHfake-bot-token-for-tests';
  const saved = { getToken: telegram.getToken, getBot: telegram.getBot, isAllowed: telegram.isAllowed, isOwnerAct: telegram.isOwnerAct, claimedOwner: telegram.claimedOwner };
  telegram.getToken = () => TOKEN;
  telegram.getBot = () => ({ restricted: true });
  telegram.isAllowed = (_k, id) => Number(id) === CHAT;
  t.after(() => Object.assign(telegram, saved));
  const initData = (user) => {
    const p = new URLSearchParams({ user: JSON.stringify(user), auth_date: String(Math.floor(Date.now() / 1000)) });
    const check = [...p].map(([k, v]) => `${k}=${v}`).sort().join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(TOKEN).digest();
    p.set('hash', crypto.createHmac('sha256', secret).update(check).digest('hex'));
    return p.toString();
  };
  const app = express();
  app.use(express.json());
  const router = express.Router();
  tgSession.mountApi(router);
  app.use(router);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/pro/tg-session/api`;
  const call = async (method, p, body, headers = {}) => {
    const res = await fetch(`${base}/${p}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  assert.equal((await call('GET', 'hub')).status, 401);
  assert.equal((await call('POST', 'presence', {})).status, 401);
  const auth = await call('POST', 'auth', { initData: initData({ id: CHAT }) });
  assert.equal(auth.status, 200);
  const h = { 'x-tg-session': auth.body.token };

  tgHub.away();
  const p = await call('POST', 'presence', {}, h);
  assert.deepEqual(p.body, { ok: true, present: true });
  assert.deepEqual((await call('POST', 'presence', { away: true }, h)).body, { ok: true, present: false });
  const hub = await call('GET', 'hub', null, h);
  assert.equal(hub.status, 200);
  assert.deepEqual(hub.body.sessions.map((i) => i.key).sort(), ['r:r1', 's:S1']);
  assert.ok(Array.isArray(hub.body.remote));
  assert.equal(tgHub.present(), true, 'a hub read is a sign of life');
  assert.deepEqual((await call('POST', 'hub/seen', { key: 's:S1' }, h)).body, { ok: true });
  assert.equal((await call('POST', 'hub/seen', { key: 'nope' }, h)).status, 400);

  for (const [m, route] of [['GET', 'state'], ['POST', 'send'], ['POST', 'answer'], ['POST', 'esc'], ['POST', 'end']]) {
    assert.equal((await call(m, route, m === 'POST' ? { text: 'hi', askId: 'x', answer: [] } : null, h)).status, 404, `${m} ${route} is gone`);
  }
  assert.ok(w);
});

test('the state file of before: its single-session bindings are dropped', async () => {
  const w = world();
  fs.writeFileSync(w.statePath, JSON.stringify({ sessions: { [CHAT]: { tabId: 'tg-pro', target: { type: 'pro' } } }, runs: {} }));
  w.init();
  tgHub.seen('s:S1');
  const saved = JSON.parse(fs.readFileSync(w.statePath, 'utf8'));
  assert.equal('sessions' in saved, false);
  assert.ok(saved.hub.seen['s:S1']);
  assert.equal(typeof tgSession.launch, 'undefined');
  assert.equal(typeof tgSession.sendTurn, 'undefined');
});
