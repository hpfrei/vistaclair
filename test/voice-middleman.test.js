'use strict';
// The voice middleman engine (src/voice/): fakes for the services, the sessions and the broadcaster.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createMiddleman, HINT, isAllowed, parseActions, splitSentences, parseTodo, notesExcerpt } = require('../src/voice/middleman');
const { fastPath } = require('../src/voice/phrases');
const { createWindow } = require('../src/voice/window');
const { createStore } = require('../src/voice/store');
const { ownerSend } = require('../src/ws/cli-handler');
const DashboardBroadcaster = require('../src/dashboard-ws');
const { createSessionPrefs } = require('../src/session-prefs');
const createProxyRouter = require('../src/proxy');

const tick = () => new Promise(r => setImmediate(r));
const settle = async (n = 12) => { for (let i = 0; i < n; i++) await tick(); };
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const actions = (...a) => ({ json: { actions: a }, text: '', usage: {} });

function fakeWs() {
  const ws = { readyState: 1, sent: [], handlers: {}, send(s) { ws.sent.push(JSON.parse(s)); }, on(ev, fn) { ws.handlers[ev] = fn; } };
  ws.of = (type) => ws.sent.filter(m => m.type === type);
  return ws;
}

// A harness: one running session S1 (a run's orchestrator when `runId`), a TODO.md and a NOTES.md.
function harness(t, { runId = null, fastPrompt, speak, state = 'busy', todo, workers = [] } = {}) {
  const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-mm-'));
  t.after(() => fs.rmSync(dataHome, { recursive: true, force: true }));
  const sessDir = path.join(dataHome, 'sess');
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, 'TODO.md'), todo ?? '| id | description | depends on | status |\n|----|---|---|---|\n| 1 | build the thing | | done |\n| 2 | test the thing | 1 | doing |\n| 3 | ship it | 2 | todo |\n');
  fs.writeFileSync(path.join(sessDir, 'NOTES.md'), '# Notes\nsome\n## Resume\nnext: run the tests\n## Other\nx\n');
  fs.writeFileSync(path.join(sessDir, 'transcript.jsonl'), '{"secret":"never read"}\n');

  const calls = { submit: [], interrupt: 0, pauseRun: [], fastPrompt: [], speak: [] };
  const session = {
    sessId: 'S1', tabId: 'tab1', state, engine: 'sdk',
    submit(text) { calls.submit.push(text); return { ok: true, id: 'm1' }; },
    interrupt() { calls.interrupt++; },
    getSettings: () => ({ name: 'Main', ...(runId ? { orchestration: { role: 'orchestrator', runId } } : {}) }),
    sessionDir: () => sessDir,
  };
  const sessions = new Map([['S1', session]]);
  const mgr = {
    getBySessId: (id) => sessions.get(id) || null, get: (tab) => [...sessions.values()].find(s => s.tabId === tab) || null,
    getExternal: () => null, getByInstanceId: () => null,
  };
  const listeners = new Set();
  const broadcasts = [];
  const clients = new Set();
  const broadcaster = {
    wss: { clients }, orchestration: null,
    broadcast(m) { broadcasts.push(m); for (const l of [...listeners]) l(m); },
    onBroadcast(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const orchestration = {
    pauseRun: (id) => { calls.pauseRun.push(id); return {}; },
    describeRunById: () => ({ runId, workers }),
  };
  const prefs = createSessionPrefs(dataHome);
  let clock = 1_000_000;
  const services = {
    speak: speak || (async (text) => { calls.speak.push(text); return { audio: 'QUJD', mimeType: 'audio/mpeg', model: 'm', voice: 'v' }; }),
    fastPrompt: async (a) => { calls.fastPrompt.push(a); return (fastPrompt || (async () => actions({ type: 'nothing' })))(a, calls.fastPrompt.length); },
  };
  const pq = createProxyRouter.pendingQuestions;
  const answerAsk = (askId, answer, o) => DashboardBroadcaster.prototype.answerAsk.call({ cliSessionManager: mgr, askLifecycle: null, broadcast: (m) => broadcaster.broadcast(m) }, askId, answer, o);
  const make = (extra = {}) => createMiddleman({
    mgr, broadcaster, orchestration, prefs, dataHome, services: () => services, answerAsk, ownerSend, pendingQuestions: pq,
    transcribe: async ({ buffer }) => ({ text: buffer.toString() }),
    now: () => clock, timers: false, stateDebounceMs: 0, storeDebounceMs: 0, log: () => {}, ...extra,
  });
  const engine = make();
  t.after(() => engine.close());
  const ws = fakeWs();
  clients.add(ws);
  const h = {
    engine, ws, calls, session, sessions, broadcaster, broadcasts, orchestration, prefs, dataHome, sessDir, services, make, mgr, clients,
    advance: (ms) => { clock += ms; },
    say: (text) => engine.utterance({ sessId: 'S1', buffer: Buffer.from(text), mime: 'audio/webm' }),
    sayings: () => { const by = new Map(); for (const m of ws.of('voice:say')) by.set(m.sayId, [...(by.get(m.sayId) || []), m.text]); return [...by.values()].map(a => a.join(' ')); },
    async on() { assert.equal(engine.turnOn('S1', ws), true); await settle(); ws.sent.length = 0; calls.speak.length = 0; calls.fastPrompt.length = 0; },
    sdkEvent: (ev, sessId = 'S1') => broadcaster.broadcast({ type: 'sdk:event', sessId, ts: clock, ev }),
  };
  return h;
}

// ---------- 1. stop ----------

test('1. "stop" interrupts with no model call; an earlier in-flight decide yields no voice:say', async (t) => {
  const first = deferred();
  const h = harness(t, { fastPrompt: (a, n) => (n === 1 ? first.promise : Promise.resolve(actions({ type: 'nothing' }))) });
  await h.on();
  const r1 = await h.say('please look at the build');
  assert.equal(r1.fast, null);
  await settle();
  assert.equal(h.calls.fastPrompt.length, 1, 'the first utterance is in the model');
  const r2 = await h.say('Stop.');
  assert.deepEqual({ text: r2.text, fast: r2.fast }, { text: 'Stop.', fast: 'stop' });
  assert.equal(h.calls.interrupt, 1);
  assert.equal(h.calls.fastPrompt.length, 1, 'stop made no model call');
  assert.equal(h.ws.of('voice:flush').length >= 1, true, 'the client is flushed');
  first.resolve(actions({ type: 'say', text: 'The build is fine.' }, { type: 'send', text: 'do more' }));
  await settle();
  assert.deepEqual(h.sayings(), [], 'the late result is never spoken');
  assert.deepEqual(h.calls.submit, [], 'and nothing of it is sent');
  assert.ok(h.engine.session('S1').lane.some(e => e.kind === 'dropped'));
});

test('1b. "stop" alone: interrupt(), zero fastPrompt calls; German and polite forms', async (t) => {
  const h = harness(t);
  await h.on();
  for (const phrase of ['stop', 'Stopp bitte', 'hör auf']) await h.say(phrase);
  assert.equal(h.calls.interrupt, 3);
  assert.equal(h.calls.fastPrompt.length, 0);
});

test('1c. a new utterance makes the older, late speech stale; the order of the sends is kept', async (t) => {
  const first = deferred();
  const h = harness(t, { fastPrompt: (a, n) => (n === 1 ? first.promise : Promise.resolve(actions({ type: 'send', text: 'second' }))) });
  await h.on();
  await h.say('one');
  await settle();
  await h.say('two');
  first.resolve(actions({ type: 'say', text: 'old speech' }, { type: 'send', text: 'first' }));
  await settle(30);
  assert.deepEqual(h.sayings(), [], 'the older say is dropped');
  assert.deepEqual(h.calls.submit.map(s => s.replace(HINT, '')), ['first', 'second'], 'the owner\'s orders keep their order');
});

test('1d. two utterances transcribed out of order are handled in the order spoken', async (t) => {
  const slow = deferred();
  const h = harness(t, { fastPrompt: async (a) => { const m = JSON.parse(a.message); return actions({ type: 'send', text: m.trigger.text }); } });
  const engine = h.make({ transcribe: async ({ buffer }) => { const s = buffer.toString(); if (s === 'first') await slow.promise; return { text: s }; } });
  t.after(() => engine.close());
  engine.turnOn('S1', h.ws);
  await settle(); h.calls.fastPrompt.length = 0;
  const p1 = engine.utterance({ sessId: 'S1', buffer: Buffer.from('first'), mime: 'audio/webm' });
  const p2 = engine.utterance({ sessId: 'S1', buffer: Buffer.from('second'), mime: 'audio/webm' });
  await p2; await settle();
  assert.deepEqual(h.calls.submit, [], 'the second waits for the first');
  slow.resolve();
  await p1; await settle(30);
  assert.deepEqual(h.calls.submit.map(s => s.replace(HINT, '')), ['first', 'second']);
});

// ---------- 2. pause the run ----------

test('2. "pause the run" calls pauseRun(runId), no model call; a plain session says it is no run', async (t) => {
  const h = harness(t, { runId: 'run1' });
  await h.on();
  const r = await h.say('Pause the run');
  assert.equal(r.fast, 'pause');
  await settle();
  assert.deepEqual(h.calls.pauseRun, ['run1']);
  assert.equal(h.calls.fastPrompt.length, 0);
  assert.equal(h.calls.interrupt, 0, 'pause is not a stop');
  assert.deepEqual(h.sayings(), ['Pausing the run.']);

  const s = harness(t);
  await s.on();
  await s.say('pause the run');
  await settle();
  assert.deepEqual(s.calls.pauseRun, []);
  assert.match(s.sayings()[0], /not part of a run/);
});

// ---------- 3. only an owner utterance may act ----------

test('3. turn-end and heartbeat triggers whose model output holds send / interrupt / answer execute none of them', async (t) => {
  const evil = actions({ type: 'say', text: 'All good.' }, { type: 'send', text: 'rm -rf' }, { type: 'interrupt' }, { type: 'pause_run' });
  const h = harness(t, { runId: 'run1', fastPrompt: async () => evil });
  await h.on();
  // a pending ask the model "answers" from a turn end
  const answered = [];
  createProxyRouter.pendingQuestions.set('ask-3', { resolve: (a) => answered.push(a), formData: {}, questions: [], message: { tabId: 'tab1' } });
  t.after(() => createProxyRouter.pendingQuestions.delete('ask-3'));
  h.broadcaster.broadcast({ type: 'ask:question', askId: 'ask-3', tabId: 'tab1', forms: [{ formData: { questions: [{ question: 'Pick', options: ['a', 'b'] }] } }] });
  await settle();
  h.calls.fastPrompt.length = 0; h.ws.sent.length = 0;

  // turn end
  h.sdkEvent({ sdk: { type: 'result', is_error: false, result: 'done' } });
  await settle(30);
  assert.equal(h.calls.fastPrompt.length, 1, 'the turn end asked the model');
  // heartbeat, changed
  h.sdkEvent({ sdk: { type: 'assistant', message: { content: [{ type: 'text', text: 'working on it' }] } } });
  h.advance(61_000);
  h.engine.tick();
  await settle(30);
  assert.equal(h.calls.fastPrompt.length, 2, 'a changed heartbeat asked the model');
  assert.deepEqual(h.calls.submit, []);
  assert.equal(h.calls.interrupt, 0);
  assert.deepEqual(h.calls.pauseRun, []);
  assert.deepEqual(answered, []);
  assert.equal(h.engine.session('S1').ledger.length, 0);
  assert.ok(h.sayings().includes('All good.'), 'say is allowed');
  assert.ok(h.engine.session('S1').lane.filter(e => e.kind === 'dropped' && /not allowed/.test(e.text)).length >= 4);

  // the table, for every trigger
  for (const kind of ['turn-end', 'heartbeat', 'ask', 'orch-answer', 'still', 'audio-on', 'fast']) {
    for (const type of ['send', 'interrupt', 'pause_run', 'answer', 'clarify', 'ask_orch']) assert.equal(isAllowed(kind, type), false, `${kind}/${type}`);
    for (const type of ['say', 'nothing']) assert.equal(isAllowed(kind, type), true, `${kind}/${type}`);
  }
  for (const type of ['send', 'interrupt', 'pause_run', 'answer', 'clarify', 'ask_orch', 'say', 'nothing']) assert.equal(isAllowed('utterance', type), true);
});

test('3b. a spoken pending question needs no model call (the ask trigger)', async (t) => {
  const h = harness(t);
  await h.on();
  createProxyRouter.pendingQuestions.set('ask-3b', { resolve() {}, formData: {}, questions: [], message: { tabId: 'tab1' } });
  t.after(() => createProxyRouter.pendingQuestions.delete('ask-3b'));
  h.broadcaster.broadcast({ type: 'ask:question', askId: 'ask-3b', tabId: 'tab1', forms: [{ formData: { questions: [{ question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Blue' }] }] } }] });
  await settle();
  assert.equal(h.calls.fastPrompt.length, 0);
  assert.deepEqual(h.sayings(), ['The session asks: Which colour? Options: Red, Blue.']);
  const view = h.engine.stateMessage(h.ws).sessions[0].pendingAsk;
  assert.deepEqual(view, { askId: 'ask-3b', from: 'session', questions: [{ id: 'q0', question: 'Which colour?', options: ['Red', 'Blue'], multiSelect: false }] });
});

// ---------- 4. the heartbeat ----------

test('4. an unchanged heartbeat → voice:tick and no model call; none idle, none without a client; 0 = off', async (t) => {
  const h = harness(t);
  await h.on();
  h.advance(59_000); h.engine.tick();
  assert.equal(h.ws.of('voice:tick').length, 0, 'not due yet');
  h.advance(2_000); h.engine.tick();
  assert.equal(h.ws.of('voice:tick').length, 1);
  assert.equal(h.calls.fastPrompt.length, 0);
  const hb = h.engine.stateMessage(h.ws).sessions[0].heartbeat;
  assert.equal(hb.unchanged, 1);
  assert.deepEqual(hb, { everySec: 60, nextAt: hb.nextAt, unchanged: 1 });
  assert.equal(typeof hb.nextAt, 'number', 'nextAt: epoch ms while a check is pending');
  h.session.state = 'idle';
  assert.equal(h.engine.stateMessage(h.ws).sessions[0].heartbeat.nextAt, null, 'idle: no check pending');
  h.session.state = 'busy';

  // idle → none
  h.session.state = 'idle';
  h.advance(120_000); h.engine.tick();
  assert.equal(h.ws.of('voice:tick').length, 1, 'idle: no check');
  h.session.state = 'busy';
  h.engine.tick(); // becomes busy again: the clock starts now
  h.advance(61_000); h.engine.tick();
  assert.equal(h.ws.of('voice:tick').length, 2);

  // no voice client → none
  h.ws.readyState = 3;
  h.advance(120_000); h.engine.tick();
  assert.equal(h.ws.of('voice:tick').length, 2, 'no client: no check');
  h.ws.readyState = 1;
  h.engine.turnOn('S1', h.ws);   // takes the audio over again
  await settle(); h.ws.sent.length = 0;

  // 0 = off
  h.prefs.set('voiceHeartbeatSec', 0);
  h.advance(10_000_000); h.engine.tick();
  assert.equal(h.ws.of('voice:tick').length, 0, '0 is off');
  assert.equal(h.engine.stateMessage(h.ws).sessions[0].heartbeat.nextAt, null);
  assert.equal(h.calls.fastPrompt.length, 0);

  // 1..14 are refused by the prefs
  for (const v of [1, 7, 14]) assert.throws(() => h.prefs.set('voiceHeartbeatSec', v), /voiceHeartbeatSec/);
  h.prefs.set('voiceHeartbeatSec', 15);
  h.advance(16_000); h.engine.tick();
  assert.equal(h.ws.of('voice:tick').length, 1);
});

test('4b. "still working on X" by template every 180 s of unchanged checks; a change asks the model once, say only', async (t) => {
  const h = harness(t, { fastPrompt: async () => actions({ type: 'say', text: 'It is compiling.' }) });
  await h.on();
  for (let i = 0; i < 3; i++) { h.advance(61_000); h.engine.tick(); await settle(); }
  assert.deepEqual(h.sayings(), ['Still working on test the thing.']);
  assert.equal(h.calls.fastPrompt.length, 0);
  h.sdkEvent({ sdk: { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } } });
  h.advance(61_000); h.engine.tick(); await settle(20);
  assert.equal(h.calls.fastPrompt.length, 1);
  const input = JSON.parse(h.calls.fastPrompt[0].message);
  assert.equal(input.trigger.kind, 'heartbeat');
  assert.ok(input.window.some(l => /tool Bash npm test/.test(l)));
  assert.equal(h.calls.fastPrompt[0].meterKey, 'voice-middleman');
  assert.ok(h.sayings().includes('It is compiling.'));
});

// ---------- 5. answering a pending question ----------

test('5. a voice answer resolves the entry and broadcasts ask:answered; a second answer and a foreign askId are refused', async (t) => {
  const answered = [];
  const pq = createProxyRouter.pendingQuestions;
  const questions = [{ question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Blue' }] }];
  pq.set('ask-5', { resolve: (a) => { answered.push(a); pq.delete('ask-5'); }, formData: { questions }, questions, message: { tabId: 'tab1' } });
  pq.set('ask-foreign', { resolve: (a) => answered.push(['foreign', a]), formData: { questions }, questions, message: { tabId: 'other-tab' } });
  t.after(() => { pq.delete('ask-5'); pq.delete('ask-foreign'); });
  const h = harness(t, { fastPrompt: async (a) => {
    const m = JSON.parse(a.message);
    const id = m.trigger.text.includes('foreign') ? 'ask-foreign' : 'ask-5';
    return actions({ type: 'answer', askId: id, answers: [{ id: 'q0', answer: m.trigger.text.includes('wrong') ? 'Green' : 'blue' }] });
  } });
  await h.on();
  h.broadcaster.broadcast({ type: 'ask:question', askId: 'ask-5', tabId: 'tab1', forms: [{ formData: { questions } }] });
  h.broadcaster.broadcast({ type: 'ask:question', askId: 'ask-foreign', tabId: 'other-tab', forms: [{ formData: { questions } }] });
  await settle();
  // a label that is not an option is refused, nothing resolves
  await h.say('the wrong one'); await settle(20);
  assert.deepEqual(answered, []);
  // the right one
  await h.say('blue please'); await settle(20);
  assert.deepEqual(answered, [[{ id: 'q0', question: 'Which colour?', answer: 'Blue' }]]);
  const ev = h.broadcasts.find(m => m.type === 'ask:answered');
  assert.deepEqual(ev, { type: 'ask:answered', askId: 'ask-5', via: 'voice' });
  assert.equal(h.engine.stateMessage(h.ws).sessions[0].pendingAsk, null);
  // a second answer: refused, resolved nothing more
  await h.say('blue again'); await settle(20);
  assert.equal(answered.length, 1);
  assert.equal(h.broadcasts.filter(m => m.type === 'ask:answered').length, 1);
  // an askId of another session
  await h.say('foreign one'); await settle(20);
  assert.equal(answered.length, 1);
  assert.ok(h.engine.session('S1').lane.filter(e => e.kind === 'dropped' && /answer refused/.test(e.text)).length >= 3);
  assert.ok(h.sayings().some(s => /could not answer/.test(s)));
});

test('5b. the form answered first wins: a later voice answer is refused by answerAsk', async (t) => {
  const pq = createProxyRouter.pendingQuestions;
  const questions = [{ question: 'Free?', options: [] }];
  let resolved = 0;
  pq.set('ask-5b', { resolve: () => { resolved++; pq.delete('ask-5b'); }, formData: { questions }, questions, message: { tabId: 'tab1' } });
  t.after(() => pq.delete('ask-5b'));
  const h = harness(t, { fastPrompt: async () => actions({ type: 'answer', askId: 'ask-5b', answers: [{ id: 'q0', answer: 'yes' }] }) });
  await h.on();
  h.broadcaster.broadcast({ type: 'ask:question', askId: 'ask-5b', tabId: 'tab1', forms: [{ formData: { questions } }] });
  await settle();
  // the dashboard form answers first (the same shared path)
  assert.deepEqual(DashboardBroadcaster.prototype.answerAsk.call({ cliSessionManager: h.mgr, broadcast: (m) => h.broadcaster.broadcast(m) }, 'ask-5b', [{ id: 'q0', answer: 'no' }], { tabId: 'tab1' }), { ok: true });
  await settle();
  await h.say('yes'); await settle(20);
  assert.equal(resolved, 1);
  assert.equal(h.broadcasts.filter(m => m.type === 'ask:answered').length, 1);
});

// ---------- 6. forwarded text, after off ----------

test('6. forwarded text ends with the voice hint; after off nothing is submitted and late items are dropped', async (t) => {
  const late = deferred();
  const h = harness(t, { fastPrompt: (a, n) => (n === 1 ? Promise.resolve(actions({ type: 'send', text: 'list the files' })) : late.promise) });
  await h.on();
  await h.say('list the files here'); await settle(20);
  assert.equal(h.calls.submit.length, 1);
  assert.equal(h.calls.submit[0], `list the files${HINT}`);
  assert.ok(h.calls.submit[0].endsWith('nothing that needs a screen.'));
  assert.deepEqual(h.engine.session('S1').ledger.map(e => e.kind), ['send']);

  await h.say('and then count them'); await settle();
  assert.equal(h.calls.fastPrompt.length, 2);
  h.engine.turnOff('S1');
  late.resolve(actions({ type: 'send', text: 'count them' }, { type: 'say', text: 'counting' }));
  await settle(20);
  assert.equal(h.calls.submit.length, 1, 'nothing is submitted after off');
  assert.deepEqual(h.sayings(), []);
  await assert.rejects(h.say('hello?'), (e) => e.status === 409 && /voice is off for this session/.test(e.message));
  // late events: a turn end after off starts nothing
  h.sdkEvent({ sdk: { type: 'result', result: 'x' } });
  await settle();
  assert.equal(h.calls.fastPrompt.length, 2);
  assert.equal(h.engine.session('S1').on, false);
  assert.equal(h.engine.session('S1').ledger.length, 0);
});

test('6b. a run: the text goes to the orchestrator through the owner path, workers are read only', async (t) => {
  const worker = { sessId: 'W1', name: 'w1-build', state: 'busy', todo: null, notes: null };
  const h = harness(t, { runId: 'run1', workers: [worker], fastPrompt: async () => actions({ type: 'send', text: 'status please' }) });
  const ownerSubmitCalls = [];
  h.broadcaster.orchestration = { ownerSubmit: (s, text) => { ownerSubmitCalls.push([s.sessId, text]); s.submit(text); return { how: 'submitted', id: 'x' }; } };
  const wsess = { sessId: 'W1', tabId: 'tabW', state: 'busy', engine: 'sdk', submit() { throw new Error('worker must not be written to'); }, interrupt() { throw new Error('nor interrupted'); }, getSettings: () => ({ orchestration: { role: 'worker', runId: 'run1' } }) };
  h.sessions.set('W1', wsess);
  await h.on();
  const view = h.engine.stateMessage(h.ws).sessions[0];
  assert.deepEqual(view.workers.map(w => [w.name, w.sessId, w.state]), [['w1-build', 'W1', 'busy']]);
  await h.say('what is going on'); await settle(20);
  assert.deepEqual(ownerSubmitCalls.map(c => c[0]), ['S1']);
  // a stop interrupts the orchestrator only
  await h.say('stop');
  assert.equal(h.calls.interrupt, 1);
  // a worker's question: `from` is its name
  createProxyRouter.pendingQuestions.set('ask-w', { resolve() {}, formData: {}, questions: [], message: { tabId: 'tabW' } });
  t.after(() => createProxyRouter.pendingQuestions.delete('ask-w'));
  h.sessions.get('W1').tabId = 'tabW';
  h.broadcaster.broadcast({ type: 'ask:question', askId: 'ask-w', tabId: 'tabW', forms: [{ formData: { questions: [{ id: 'k', question: 'Use A?', options: ['yes', 'no'], multiSelect: false }] } }] });
  await settle();
  assert.deepEqual(h.engine.stateMessage(h.ws).sessions[0].pendingAsk, { askId: 'ask-w', from: 'w1-build', questions: [{ id: 'k', question: 'Use A?', options: ['yes', 'no'], multiSelect: false }] });
  assert.ok(h.sayings().some(x => /^w1-build asks: Use A\?/.test(x)));
  // a worker cannot get audio
  const ws2 = fakeWs();
  assert.equal(h.engine.turnOn('W1', ws2), false);
  assert.equal(ws2.of('voice:error').length, 1);
});

// ---------- 7. no transcript is read ----------

test('7. an fs spy sees no read of any transcript.jsonl (TODO.md and NOTES.md are read)', async (t) => {
  const touched = [];
  const names = ['readFileSync', 'readFile', 'createReadStream', 'openSync', 'open', 'readdirSync', 'statSync', 'existsSync', 'readSync'];
  const orig = {};
  for (const n of names) {
    orig[n] = fs[n];
    fs[n] = function (p, ...rest) { if (typeof p === 'string') touched.push(p); return orig[n].call(this, p, ...rest); };
  }
  t.after(() => { for (const n of names) fs[n] = orig[n]; });
  const h = harness(t, { runId: 'run1', fastPrompt: async () => actions({ type: 'say', text: 'ok' }) });
  await h.on();
  await h.say('how is it going'); await settle(20);
  h.sdkEvent({ sdk: { type: 'result', result: 'x' } });
  h.advance(61_000); h.engine.tick(); await settle(20);
  h.engine.stateMessage(h.ws);
  h.engine.close();
  for (const n of names) fs[n] = orig[n];
  assert.ok(touched.some(p => p.endsWith('TODO.md')), 'TODO.md was read');
  assert.ok(touched.some(p => p.endsWith('NOTES.md')), 'NOTES.md was read');
  assert.deepEqual(touched.filter(p => /transcript/i.test(p) || /sdk:history/.test(p)), []);
  const input = JSON.parse(h.calls.fastPrompt[0].message);
  assert.deepEqual(input.todo.map(r => r.status), ['done', 'doing', 'todo']);
  assert.equal(input.notes, 'next: run the tests');
});

// ---------- 8. state survives ----------

test('8. state survives re-creating the engine: on/off, the lane, the ledger', async (t) => {
  const h = harness(t, { fastPrompt: async () => actions({ type: 'send', text: 'build it' }, { type: 'clarify', text: 'which branch?' }) });
  await h.on();
  await h.say('build'); await settle(20);
  const before = h.engine.stateMessage(h.ws).sessions[0];
  assert.equal(before.on, true);
  assert.deepEqual(before.ledger.map(e => e.kind).sort(), ['clarify', 'send']);
  assert.deepEqual(before.pendingAsk, { kind: 'clarify', text: 'which branch?' });
  assert.ok(before.lane.every(e => Number.isInteger(e.at) && e.at > 1e5), 'lane `at` is epoch ms');
  h.engine.close();
  const e2 = h.make();
  t.after(() => e2.close());
  const after = e2.stateMessage(h.ws).sessions[0];
  assert.equal(after.on, true);
  assert.equal(after.client, 'none', 'no audio client until a window takes over');
  assert.deepEqual(after.lane.map(e => [e.kind, e.text]), before.lane.map(e => [e.kind, e.text]));
  assert.deepEqual(after.ledger, before.ledger);
  // off persists too
  e2.turnOff('S1');
  e2.close();
  const e3 = h.make();
  t.after(() => e3.close());
  assert.equal(e3.stateMessage(h.ws).sessions[0].on, false);
});

// ---------- more rules ----------

test('barge-in bumps gen, flushes the client and drops speech of the older gen', async (t) => {
  const tts = deferred();
  let n = 0;
  const h = harness(t, { speak: async (text) => { n++; if (n === 1) await tts.promise; return { audio: 'QQ==', mimeType: 'audio/mpeg' }; }, fastPrompt: async () => actions({ type: 'say', text: 'First sentence. Second sentence. Third sentence.' }) });
  h.engine.turnOn('S1', h.ws);
  await settle();
  tts.resolve();
  await settle(20);
  h.ws.sent.length = 0; n = 100;
  const gen0 = h.engine.session('S1').gen;
  await h.say('talk to me'); await settle(30);
  assert.deepEqual(h.ws.of('voice:say').map(m => [m.seq, m.last, m.gen]).map(x => x[0]), [0, 1, 2]);
  assert.equal(h.ws.of('voice:say').at(-1).last, true);
  // now interrupted in the middle of a long speech
  h.ws.sent.length = 0;
  const slow = deferred(); let k = 0;
  h.services.speak = async () => { k++; if (k === 2) await slow.promise; return { audio: 'QQ==', mimeType: 'audio/mpeg' }; };
  await h.say('again'); await settle(10);
  assert.equal(h.ws.of('voice:say').length, 1, 'the first sentence was sent, the second is being made');
  h.engine.bargeIn('S1');
  assert.equal(h.engine.session('S1').gen > gen0, true);
  assert.equal(h.ws.of('voice:flush').length >= 1, true);
  slow.resolve(); await settle(20);
  assert.equal(h.ws.of('voice:say').length, 1, 'the rest of the older speech is dropped');
});

test('the audio-on line comes from the TODO, by template, with no model call; a second window takes over without repeating it', async (t) => {
  const h = harness(t);
  assert.equal(h.engine.turnOn('S1', h.ws), true);
  await settle();
  assert.deepEqual(h.sayings(), ['Voice is on. Working on test the thing; 1 of 3 steps done.']);
  assert.equal(h.calls.fastPrompt.length, 0);
  const ws2 = fakeWs(); h.clients.add(ws2);
  assert.equal(h.engine.stateMessage(h.ws).sessions[0].client, 'you');
  assert.equal(h.engine.stateMessage(ws2).sessions[0].client, 'other');
  h.engine.turnOn('S1', ws2); await settle();
  assert.equal(h.engine.stateMessage(h.ws).sessions[0].client, 'other');
  assert.equal(h.sayings().length, 1, 'no second line');
  assert.equal(ws2.of('voice:say').length, 0);
  assert.ok(ws2.of('voice:state').length >= 1, 'the state is broadcast to every window');
  ws2.handlers.close?.();
});

test('a spend refusal: "Voice budget reached" said once, noted in the lane, audio off', async (t) => {
  const err = Object.assign(new Error('budget exceeded'), { name: 'SpendError', code: 'E_NO_CREDITS' });
  const h = harness(t, { fastPrompt: async () => { throw err; } });
  await h.on();
  await h.say('hello'); await settle(30);
  assert.deepEqual(h.sayings(), ['Voice budget reached.']);
  assert.equal(h.engine.session('S1').on, false);
  assert.ok(h.engine.session('S1').lane.some(e => e.kind === 'note' && /Voice budget reached/.test(e.text)));
  assert.equal(h.ws.of('voice:state').at(-1).sessions[0].on, false);
});

test('ask_orch from the model is dropped with a lane note (D4 plugs in later)', async (t) => {
  const h = harness(t, { fastPrompt: async () => actions({ type: 'ask_orch', text: 'what blocks you?' }) });
  await h.on();
  await h.say('ask the orchestrator what blocks it'); await settle(20);
  assert.deepEqual(h.calls.submit, []);
  assert.ok(h.engine.session('S1').lane.some(e => e.kind === 'dropped' && /ask_orch is not available/.test(e.text)));
});

test('services missing: available false with a reason, turn-on refused, no crash', async (t) => {
  const h = harness(t);
  const e = h.make({ services: () => null });
  t.after(() => e.close());
  const m = e.stateMessage(h.ws);
  assert.equal(m.available, false);
  assert.match(m.reason, /platform/);
  assert.equal(e.turnOn('S1', h.ws), false);
  const half = h.make({ services: () => ({ speak() {} }) });
  t.after(() => half.close());
  assert.equal(half.stateMessage(h.ws).available, false);
  assert.deepEqual(m.settings, { heartbeatSec: 60, questionGapMin: 5 });
});

test('the model replies without JSON, with more than 3 actions, or with unknown ones', () => {
  assert.deepEqual(parseActions({ json: null, text: '```json\n{"actions":[{"type":"say","text":"hi"}]}\n```' }), [{ type: 'say', text: 'hi' }]);
  assert.deepEqual(parseActions({ json: null, text: 'nonsense' }), []);
  const many = { json: { actions: [1, 2, 3, 4, 5].map(() => ({ type: 'interrupt' })) } };
  assert.equal(parseActions(many).length, 3);
  assert.deepEqual(parseActions({ json: { actions: [{ type: 'rm' }, { type: 'say' }, null, { type: 'answer', askId: 'a', answers: [{ id: 'q0', answer: 'x' }] }] } }), [{ type: 'answer', askId: 'a', answers: [{ id: 'q0', answer: 'x' }] }]);
});

test('the fast path: whole utterances only, English and German', () => {
  for (const s of ['stop', 'Stop!', 'stop please', 'Please stop', 'stopp', 'Halt', 'hör auf', 'abbrechen']) assert.equal(fastPath(s), 'stop', s);
  for (const s of ['pause the run', 'Pause the run.', 'pausiere den Run', 'run pausieren', 'pause everything']) assert.equal(fastPath(s), 'pause', s);
  for (const s of ['stop the build and tell me why', 'do not stop', 'pause', 'bus stop times', 'please', '', 'now', 'what does stop mean']) assert.equal(fastPath(s), null, s);
});

test('the window: 40 lines, 6 kB, 15 minutes; deltas, subagents and ok results are ignored', () => {
  let clock = 0;
  const w = createWindow({ now: () => clock });
  for (let i = 0; i < 60; i++) w.feed('a', { ts: clock, ev: { sdk: { type: 'assistant', message: { content: [{ type: 'text', text: `line ${i}` }] } } } });
  assert.equal(w.lines('a', 100).length, 40);
  assert.equal(w.lines('a', 3).at(-1), 'line 59');
  for (let i = 0; i < 30; i++) w.feed('b', { ts: clock, ev: { sdk: { type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(290) }] } } } });
  assert.ok(w.lines('b', 100).join('').length <= 6000 + 300);
  clock += 16 * 60 * 1000;
  assert.deepEqual(w.lines('a', 5), []);
  w.feed('c', { ts: clock, ev: { sdk: { type: 'stream_event', event: {} } } });
  w.feed('c', { ts: clock, ev: { sdk: { type: 'assistant', parent_tool_use_id: 'x', message: { content: [{ type: 'text', text: 'sub' }] } } } });
  w.feed('c', { ts: clock, ev: { sdk: { type: 'user', message: { content: [{ type: 'tool_result', is_error: false, content: 'fine' }] } } } });
  w.feed('c', { ts: clock, ev: { sdk: { type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'boom' }] } } } });
  w.feed('c', { ts: clock, ev: { user: { text: `hello${HINT}` } } });
  w.feed('c', { ts: clock, ev: { platform: { kind: 'status', state: 'busy' } } });
  w.feed('c', { ts: clock, ev: { platform: { kind: 'status', state: 'busy' } } });
  assert.deepEqual(w.lines('c'), ['tool error: boom', 'owner: hello', 'state busy']);
  const r = w.feed('c', { ts: clock, ev: { sdk: { type: 'result', result: 'all done' } } });
  assert.deepEqual(r.turnEnd, { ok: true, text: 'all done' });
});

test('TODO.md rows, the notes excerpt and the sentence splitter', () => {
  assert.deepEqual(parseTodo('| id | description | depends on | status |\n|---|---|---|---|\n| a1 | do x | | done |\n| a2 | do y | a1 | doing: half |\n'), [{ id: 'a1', description: 'do x', status: 'done' }, { id: 'a2', description: 'do y', status: 'doing: half' }]);
  assert.equal(notesExcerpt('# n\n## Resume\nnext step\n## More\nx'), 'next step');
  assert.equal(notesExcerpt('plain notes'), 'plain notes');
  assert.equal(notesExcerpt('y'.repeat(3000)).length, 1500);
  assert.deepEqual(splitSentences('One. Two! Three?'), ['One.', 'Two!', 'Three?']);
  const long = `${'word '.repeat(200)}end.`;
  for (const c of splitSentences(long)) assert.ok(c.length <= 300);
});

test('the store: atomic file, a corrupt file reads as empty', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = createStore(dir, { debounceMs: 0 });
  assert.deepEqual(s.load(), { sessions: {} });
  s.save({ sessions: { a: { on: true } } });
  assert.deepEqual(createStore(dir).load(), { sessions: { a: { on: true } } });
  fs.writeFileSync(s.file, '{ not json');
  assert.deepEqual(s.load(), { sessions: {} });
});
