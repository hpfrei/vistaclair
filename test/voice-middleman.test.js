'use strict';
// The voice middleman engine (src/voice/): fakes for the services, the sessions and the broadcaster.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createMiddleman, HINT, isAllowed, parseActions, parseReply, routeUtterance, isRepeat, speakable, T, splitSentences, parseTodo, notesExcerpt } = require('../src/voice/middleman');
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
// intent 'question': the replies of these tests are not requests, so the code's auto-send of the owner's words stays out of them
const actions = (...a) => ({ json: { intent: 'question', actions: a }, text: '', usage: {} });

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

  const calls = { submit: [], interrupt: 0, pauseRun: [], fastPrompt: [], speak: [], speakOpts: [] };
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
    speak: speak ? (async (text, opts) => { calls.speakOpts.push(opts); return speak(text, opts); }) : (async (text, opts) => { calls.speak.push(text); calls.speakOpts.push(opts); return { audio: 'QUJD', mimeType: 'audio/mpeg', model: 'm', voice: 'v' }; }),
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
    async on() { assert.equal(engine.turnOn('S1', ws), true); await settle(); ws.sent.length = 0; calls.speak.length = 0; calls.speakOpts.length = 0; calls.fastPrompt.length = 0; },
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
  assert.deepEqual(h.sayings(), ['Horst here. Voice is on. Working on test the thing; 1 of 3 steps done.']);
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

// ---------- memory: log, memo, intent, repeats, speakable templates, speech retry ----------

const reply = (intent, ...a) => ({ json: { ...(intent ? { intent } : {}), actions: a }, text: '', usage: {} });
// the input of the n-th model call; its log without the audio-on line
const inputOf = (h, n) => { const i = JSON.parse(h.calls.fastPrompt[n].message); i.log = i.log.filter(e => e.trigger !== 'audio-on'); return i; };
const assistantText = (h, text) => h.sdkEvent({ sdk: { type: 'assistant', message: { content: [{ type: 'text', text }] } } });

test('T1 (E1). an utterance classed request whose reply only speaks: the owner\'s words go to the session, lane "sent"', async (t) => {
  const h = harness(t, { fastPrompt: async () => reply('request', { type: 'say', text: 'Yes, partly. The worker is checking the certificate.' }) });
  await h.on();
  await h.say('Can something be made that a new IP just works?');
  await settle(30);
  assert.deepEqual(h.calls.submit, [`Can something be made that a new IP just works?${HINT}`]);
  const lane = h.engine.session('S1').lane;
  assert.ok(lane.some(e => e.kind === 'sent' && e.text === 'Can something be made that a new IP just works?'), 'lane: sent');
  assert.ok(lane.some(e => e.kind === 'note' && /sent your words/.test(e.text)), 'lane: the note that code did it');
  assert.ok(h.sayings().includes('Yes, partly. The worker is checking the certificate.'), 'the spoken answer still plays');
  // a missing intent counts as a request; a question / control / unclear does not; a reply with its own send or clarify is not doubled
  for (const [intent, acts, want] of [
    [null, [{ type: 'say', text: 'ok' }], 1], ['question', [{ type: 'say', text: 'ok' }], 0], ['control', [{ type: 'nothing' }], 0], ['unclear', [], 0], ['bogus', [{ type: 'say', text: 'ok' }], 1],
    ['request', [{ type: 'send', text: 'my own wording' }, { type: 'say', text: 'ok' }], 1], ['request', [{ type: 'clarify', text: 'Which one?' }], 0],
    [null, [{ type: 'interrupt' }], 0], ['request', [{ type: 'nothing' }], 1],
  ]) {
    h.calls.submit.length = 0;
    h.calls.fastPrompt.length = 0;
    h.services.fastPrompt = async (a) => { h.calls.fastPrompt.push(a); return reply(intent, ...acts); };
    await h.say(`please do it ${intent}`);
    await settle(30);
    assert.equal(h.calls.submit.length, want, `${intent} ${JSON.stringify(acts.map(a => a.type))}`);
  }
});

test('T2 (E2). the next input\'s log shows what was EXECUTED: a say without a send, a send with its text; refused actions are not listed', async (t) => {
  let n = 0;
  const h = harness(t, { fastPrompt: async () => {
    n++;
    if (n === 1) return reply('question', { type: 'say', text: 'It is on step two.' });
    if (n === 2) return reply('request', { type: 'send', text: 'make the cert survive an IP change' }, { type: 'say', text: 'Sent.' });
    if (n === 3) return reply('control', { type: 'pause_run' }, { type: 'answer', askId: 'nope', answers: [] }, { type: 'say', text: 'Done that.' });
    return reply('question', { type: 'nothing' });
  } });
  await h.on();
  await h.say('how far are you?'); await settle(30);
  await h.say('make the cert survive an IP change'); await settle(30);
  await h.say('pause it quietly'); await settle(30);   // a simple session: pause_run is dropped; the answer is refused
  await h.say('and now?'); await settle(30);
  assert.deepEqual(inputOf(h, 0).log, []);
  const log1 = inputOf(h, 1).log;
  assert.equal(log1.length, 1);
  assert.deepEqual(log1[0].did, [{ type: 'say', text: 'It is on step two.' }], 'speech only: no send');
  assert.equal(log1[0].heard, 'how far are you?');
  assert.equal(log1[0].trigger, 'utterance');
  assert.equal(typeof log1[0].ago_s, 'number');
  const log2 = inputOf(h, 2).log;
  assert.deepEqual(log2[1].did, [{ type: 'send', text: 'make the cert survive an IP change' }, { type: 'say', text: 'Sent.' }]);
  const last = inputOf(h, 3).log[2];
  assert.equal(last.heard, 'pause it quietly');
  assert.equal(last.did.some(d => d.type === 'pause_run'), false, 'a dropped pause is not listed as done');
  assert.equal(last.did.some(d => d.type === 'answer'), false, 'a refused answer is not listed as done');
  assert.equal(last.did.some(d => d.type === 'say' && d.text === 'Done that.'), true);
  assert.equal(inputOf(h, 0).recent, undefined, '`recent` is gone');
  // at most 20 exchanges, texts clipped
  for (let i = 0; i < 25; i++) { await h.say(`word ${i} ${'x'.repeat(300)}`); await settle(20); }
  const logN = inputOf(h, h.calls.fastPrompt.length - 1).log;
  assert.equal(logN.length, 20);
  assert.ok(logN.every(e => (e.heard || '').length <= 200));
});

test('T3 (E3). two heartbeat decides with the same sentence: the second is not spoken, a tick is sent; the same sentence to an utterance is spoken', async (t) => {
  const S1 = 'Still working on the LAN certificate. The worker has re-issued it with all the old addresses plus the new LAN address.';
  const S2 = 'Still working on the LAN certificate. The worker has re-issued it with all the old addresses plus the new LAN address now.';
  let n = 0;
  const h = harness(t, { fastPrompt: async () => reply(null, { type: 'say', text: ++n === 1 ? S1 : n === 2 ? S2 : S1 }) });
  await h.on();
  assistantText(h, 'compiling one'); h.advance(61_000); h.engine.tick(); await settle(30);
  assert.deepEqual(h.sayings(), [S1]);
  h.ws.sent.length = 0;
  assistantText(h, 'compiling two'); h.advance(61_000); h.engine.tick(); await settle(30);
  assert.equal(h.calls.fastPrompt.length, 2);
  assert.deepEqual(h.sayings(), [], 'the repeat is not spoken');
  assert.equal(h.ws.of('voice:tick').length, 1, 'the heartbeat ticks instead');
  assert.equal(h.calls.submit.length, 0);
  await h.say('what is going on?'); await settle(30);
  assert.deepEqual(h.sayings(), [S1], 'the same sentence answering an utterance is spoken');
  // a turn end repeating it is dropped too; something new is not
  assert.equal(isRepeat('Build finished with two warnings.', [S1]), false);
  assert.equal(isRepeat(S1, ['Hello there.', S2]), true);
  assert.equal(isRepeat('Done.', ['Done.']), true);
  assert.equal(isRepeat('Done.', [S1]), false, 'a very short line is a repeat only when equal');
});

test('T4 (E4). the "still working" and audio-on templates are readable aloud', async (t) => {
  const row = 'assetq _body() no-SW fix + check (w1-lan-cert)';
  const still = T.still(row);
  assert.match(still, /^Still working on assetq no-SW fix check\.$/);
  assert.doesNotMatch(still, /[()_[\]/]/);
  assert.ok(speakable(row).length <= 60);
  const long = speakable('rebuild the whole certificate chain for every host on the local network again and again');
  assert.ok(long.length <= 60 && !/\s$/.test(long) && 'rebuild the whole certificate chain for every host on the local network again and again'.startsWith(long));
  for (const junk of ['_body() src/foo.js [x] (y)', '', '+ - =', 'a/b c_d']) assert.equal(T.still(junk), 'Still working.', junk);
  assert.equal(T.on({ doing: '_x_ (y)', done: 1, total: 3, kind: 'run', state: 'busy' }), 'Horst here. Voice is on. 1 of 3 steps done.');
  assert.equal(T.on({ doing: 'fix lib/foo.js now', done: 0, total: 2, kind: 'run', state: 'busy' }), 'Horst here. Voice is on. Working on fix now; 0 of 2 steps done.');
  // through the engine
  const h = harness(t, { todo: '| id | description | depends on | status |\n|---|---|---|---|\n| 1 | assetq _body() no-SW fix + check (w1-lan-cert) | | doing |\n' });
  assert.equal(h.engine.turnOn('S1', h.ws), true); await settle();
  assert.deepEqual(h.sayings(), ['Horst here. Voice is on. Working on assetq no-SW fix check; 0 of 1 steps done.']);
  h.ws.sent.length = 0;
  for (let i = 0; i < 3; i++) { h.advance(61_000); h.engine.tick(); await settle(); }
  assert.deepEqual(h.sayings(), ['Still working on assetq no-SW fix check.']);
});

test('T5. memo: stored (clipped to 600), fed back, kept without a new one, survives a re-created engine, cleared by a new audio-on after off', async (t) => {
  const long = 'm'.repeat(900);
  let n = 0;
  const h = harness(t, { fastPrompt: async () => { n++; return n === 1 ? { json: { intent: 'question', memo: long, actions: [{ type: 'nothing' }] } } : n === 2 ? reply('question', { type: 'nothing' }) : { json: { intent: 'question', memo: 'owner wants X', actions: [] } }; } });
  await h.on();
  await h.say('one'); await settle(20);
  assert.equal(h.engine.session('S1').memo.length, 600);
  assert.equal(h.engine.session('S1').memo, long.slice(0, 599) + '…');
  assert.equal(inputOf(h, 0).memo, '', 'the first input has no memo');
  await h.say('two'); await settle(20);
  assert.equal(inputOf(h, 1).memo.length, 600, 'present in the next input');
  assert.equal(h.engine.session('S1').memo.length, 600, 'a reply without memo keeps the old one');
  await h.say('three'); await settle(20);
  assert.equal(h.engine.session('S1').memo, 'owner wants X');
  h.engine.flush();
  // a new engine on the same store: memo and log are back
  const e2 = h.make();
  t.after(() => e2.close());
  assert.equal(e2.session('S1').memo, 'owner wants X');
  assert.deepEqual(e2.session('S1').log.filter(e => e.heard).map(e => e.heard), ['one', 'two', 'three']);
  // off, then on anew: the memo is gone
  assert.equal(h.engine.turnOff('S1'), true);
  assert.equal(h.engine.session('S1').memo, 'owner wants X', 'off keeps it until the next on');
  assert.equal(h.engine.turnOn('S1', h.ws), true);
  assert.equal(h.engine.session('S1').memo, '');
  // the memo never lets a trigger do more: a heartbeat reply with a memo and a send executes no send
  h.services.fastPrompt = async () => ({ json: { intent: 'request', memo: 'send it!', actions: [{ type: 'send', text: 'x' }] } });
  await settle();
  assistantText(h, 'working'); h.advance(61_000); h.engine.tick(); await settle(30);
  assert.deepEqual(h.calls.submit, []);
});

test('T6. heartbeat / turn-end / ask / orch-answer triggers with intent "request" send nothing', async (t) => {
  const h = harness(t, { fastPrompt: async () => reply('request', { type: 'say', text: 'Something new happened.' }) });
  await h.on();
  // turn end
  h.sdkEvent({ sdk: { type: 'result', is_error: false, result: 'all done' } }); await settle(30);
  // heartbeat
  assistantText(h, 'compiling'); h.advance(61_000); h.engine.tick(); await settle(30);
  // ask
  createProxyRouter.pendingQuestions.set('ask-t6', { resolve() {}, formData: {}, questions: [], message: { tabId: 'tab1' } });
  t.after(() => createProxyRouter.pendingQuestions.delete('ask-t6'));
  h.broadcaster.broadcast({ type: 'ask:question', askId: 'ask-t6', tabId: 'tab1', forms: [{ formData: { questions: [{ question: 'Pick?', options: ['a', 'b'] }] } }] });
  await settle(30);
  assert.deepEqual(h.calls.submit, [], 'turn-end, heartbeat and ask sent nothing');
  const kinds = h.calls.fastPrompt.map(c => JSON.parse(c.message).trigger.kind);
  assert.deepEqual(kinds, ['turn-end', 'heartbeat']);
  // an orch-answer: a question to the session (the one submit is its wrapper), its "Voice:" answer is digested, say only
  h.services.fastPrompt = async (a) => { h.calls.fastPrompt.push(a); return reply('request', { type: 'say', text: 'The session is fine.' }); };
  h.services.fastPrompt = ((orig) => async (a) => { const r = await orig(a); return JSON.parse(a.message).trigger.kind === 'utterance' ? reply('question', { type: 'ask_orch', text: 'What blocks you?' }) : r; })(h.services.fastPrompt);
  await h.say('ask it what blocks it'); await settle(30);
  assert.equal(h.calls.submit.length, 1);
  assert.match(h.calls.submit[0], /^question from the voice middleman/);
  assistantText(h, 'Voice: nothing blocks me.'); await settle(30);
  assert.ok(h.calls.fastPrompt.some(c => JSON.parse(c.message).trigger.kind === 'orch-answer'), 'the orch-answer was decided');
  assert.equal(h.calls.submit.length, 1, 'and sent nothing');
});

test('T7 (E6). speak failing once with a network error is retried and spoken; a spend refusal is not retried', async (t) => {
  let n = 0;
  const spoken = [];
  const speak = async (text) => { n++; if (n === 1) throw new Error('TTS request failed: fetch failed'); spoken.push(text); return { audio: 'QUJD', mimeType: 'audio/mpeg' }; };
  const h = harness(t, { speak, fastPrompt: async () => reply('question', { type: 'say', text: 'Hello owner.' }) });
  const e2 = h.make({ retryMs: 1 });
  t.after(() => e2.close());
  assert.equal(e2.turnOn('S1', h.ws), true); await settle();
  await e2.utterance({ sessId: 'S1', buffer: Buffer.from('hi'), mime: 'audio/webm' });
  await new Promise(r => setTimeout(r, 30)); await settle(30);
  assert.equal(n >= 2, true, 'retried');
  assert.ok(spoken.includes('Hello owner.'), 'spoken after the retry');
  assert.equal(e2.session('S1').lane.some(e => /speech failed/.test(e.text)), false);
  // spend refusal: one attempt, "Voice budget reached"
  const calls = [];
  const spend = async (text) => { calls.push(text); throw Object.assign(new Error('budget exceeded'), { name: 'SpendError' }); };
  const h2 = harness(t, { speak: spend, fastPrompt: async () => reply('question', { type: 'say', text: 'Hi.' }) });
  const e3 = h2.make({ retryMs: 1 });
  t.after(() => e3.close());
  assert.equal(e3.turnOn('S1', h2.ws), true);
  await new Promise(r => setTimeout(r, 30)); await settle(30);
  assert.equal(calls.filter(c => c !== 'Voice budget reached.').length, 1, 'a spend refusal is not retried');
  assert.equal(e3.session('S1').on, false, 'audio off');
});

test('routing and reply parsing: pure parts', () => {
  assert.deepEqual(parseReply({ json: { intent: ' Request ', memo: 'a  b', actions: [{ type: 'nothing' }] } }), { intent: 'request', memo: 'a b', actions: [{ type: 'nothing' }] });
  assert.equal(parseReply({ json: { actions: [] } }).intent, null);
  assert.equal(parseReply({ json: { intent: 'x', actions: [] } }).intent, null);
  assert.equal(parseReply({ json: { actions: [] } }).memo, null);
  assert.equal(routeUtterance('question', [], 'hi').auto, false);
  assert.deepEqual(routeUtterance('request', [{ type: 'say', text: 'a' }], 'do it').actions[0], { type: 'send', text: 'do it' });
});

// ---------- F2: the persona "Horst", the xAI voice, speech tags, the time ----------

const { SYSTEM, TAGS_INLINE, TAGS_WRAP, stripTags, sanitizeTags, nowString, clockOf } = require('../src/voice/middleman');
const hasTag = (s) => /\[[a-z ]+\]|<\/?[a-z]+>/i.test(String(s));
const sayVia = async (h, text) => { await h.say(text); await settle(30); };

test('F2.1 the engine speaks with tags true and no provider, voice or speed (the platform default voice)', async (t) => {
  const h = harness(t, { fastPrompt: async () => reply('question', { type: 'say', text: 'All good.' }) });
  await h.on();
  await sayVia(h, 'how is it going');
  assert.deepEqual(h.calls.speakOpts, [{ tags: true, meterKey: 'voice-middleman' }]);
});

test('F2.2 a speech failure is retried once, then noted; a spend refusal goes the budget path (as before the persona)', async (t) => {
  const seen = [];
  const speak = async (text, opts) => { seen.push({ text, opts }); throw new Error('TTS request failed: fetch failed'); };
  const h = harness(t, { speak, fastPrompt: async () => reply('question', { type: 'say', text: 'Well [sigh] that broke.' }) });
  const e = h.make({ retryMs: 1 });
  t.after(() => e.close());
  assert.equal(e.turnOn('S1', h.ws), true);
  await new Promise(r => setTimeout(r, 20)); await settle(30);
  seen.length = 0;
  await e.utterance({ sessId: 'S1', buffer: Buffer.from('status'), mime: 'audio/webm' });
  await new Promise(r => setTimeout(r, 20)); await settle(30);
  assert.equal(seen.length, 2, 'one try and the one retry');
  assert.ok(seen.every(c => c.text === 'Well [sigh] that broke.' && c.opts.tags === true));
  const lane = e.session('S1').lane;
  assert.ok(lane.some(l => /^speech failed: .*fetch failed/.test(l.text)), 'the existing failure lane entry');
  assert.ok(!lane.some(l => /xai|default voice/i.test(l.text)));
  assert.equal(e.session('S1').on, true);

  const seen2 = [];
  const speak2 = async (text, opts) => { seen2.push(text); throw Object.assign(new Error('budget exceeded'), { name: 'SpendError' }); };
  const h2 = harness(t, { speak: speak2, fastPrompt: async () => reply('question', { type: 'say', text: 'Hi.' }) });
  const e2 = h2.make({ retryMs: 1 });
  t.after(() => e2.close());
  assert.equal(e2.turnOn('S1', h2.ws), true);
  await new Promise(r => setTimeout(r, 30)); await settle(30);
  assert.equal(seen2.filter(x => x !== 'Voice budget reached.').length, 1, 'a spend refusal is not retried');
  assert.equal(e2.session('S1').on, false, 'audio off');
  assert.ok(e2.session('S1').lane.some(l => /Voice budget reached/.test(l.text)));
});

test('F2.3 tags: unknown removed before speech, allowed kept; lane, ledger, log, state and voice:say carry none; repeats ignore tags', async (t) => {
  const h = harness(t, { fastPrompt: async (a) => {
    const m = JSON.parse(a.message);
    if (m.trigger.kind === 'utterance' && /clarify/.test(m.trigger.text)) return reply('unclear', { type: 'clarify', text: '<loud>Which</loud> one [sigh]?' });
    return reply('question', { type: 'say', text: 'Fine. [giggle] <angry>No way</angry> [sigh] it works <whisper>mostly</whisper>.' });
  } });
  await h.on();
  await sayVia(h, 'how is it');
  const spoken = h.calls.speak.join(' | ');
  assert.ok(!/giggle|angry/.test(spoken), `unknown tags are gone: ${spoken}`);
  assert.ok(/\[sigh\]/.test(spoken) && /<whisper>mostly<\/whisper>/.test(spoken), `allowed tags kept: ${spoken}`);
  const lane = h.engine.session('S1').lane;
  assert.ok(lane.length && lane.every(l => !hasTag(l.text)), 'no tag in the lane');
  assert.ok(h.ws.of('voice:say').every(m => !hasTag(m.text)), 'no tag in voice:say');
  assert.equal(lane.filter(l => l.kind === 'said').at(-1).text, 'Fine. No way it works mostly.');
  await sayVia(h, 'please clarify');
  const st = h.engine.stateMessage(h.ws).sessions[0];
  assert.equal(st.pendingAsk.text, 'Which one?');
  assert.ok(st.ledger.every(e => !hasTag(e.text)), 'no tag in the ledger');
  assert.ok(st.lane.every(l => !hasTag(l.text)));
  assert.ok(h.calls.speak.some(x => /<loud>Which<\/loud>/.test(x)), 'the clarify is spoken with its tag');
  await sayVia(h, 'and again');
  const input = JSON.parse(h.calls.fastPrompt.at(-1).message);
  assert.ok(input.log.length >= 2 && input.log.every(e => e.did.every(d => !hasTag(d.text))), 'no tag in the log');
  // the repeat comparison runs on stripped text
  assert.equal(isRepeat(stripTags('[sigh] Still compiling the thing here.'), ['Still compiling the thing here.']), true);
  const h2 = harness(t, { fastPrompt: async () => reply(null, { type: 'say', text: 'The <emphasis>build</emphasis> is still running the tests now.' }) });
  await h2.on();
  h2.sdkEvent({ sdk: { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } } });
  h2.advance(61_000); h2.engine.tick(); await settle(30);
  assert.equal(h2.calls.speak.length, 1);
  h2.engine.session('S1').lane.push({ id: 'x', at: 0, kind: 'note', text: 'n' });
  h2.sdkEvent({ sdk: { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm run lint' } }] } } });
  h2.services.fastPrompt = async () => reply(null, { type: 'say', text: '[sigh] The build is still running the tests <loud>now</loud>.' });
  h2.advance(61_000); h2.engine.tick(); await settle(30);
  assert.equal(h2.calls.speak.length, 1, 'the same words with other tags are a repeat');
});

test('F2.3b splitSentences keeps a wrapping tag whole per chunk, an inline tag with its sentence; tags do not count for the limits; tags only is not spoken', () => {
  const balanced = (c) => ['whisper', 'loud', 'slow', 'emphasis'].every(n => (c.match(new RegExp(`<${n}>`, 'g')) || []).length === (c.match(new RegExp(`</${n}>`, 'g')) || []).length);
  const chunks = splitSentences('Right. <whisper>One thing. Another thing.</whisper> Done. [sigh] Next one.');
  assert.ok(chunks.length >= 4 && chunks.every(balanced), JSON.stringify(chunks));
  assert.deepEqual(chunks.map(stripTags), ['Right.', 'One thing.', 'Another thing.', 'Done.', 'Next one.']);
  assert.ok(chunks.find(c => /^<whisper>One thing\.<\/whisper>$/.test(c)) && chunks.find(c => /^<whisper>Another thing\.<\/whisper>$/.test(c)), 'closed and reopened');
  assert.ok(chunks.find(c => /^\[sigh\] Next one\.$/.test(c)), 'the inline tag stays with the sentence it precedes');
  assert.deepEqual(splitSentences('Hmm. [pause]').map(stripTags), ['Hmm.']);
  assert.ok(splitSentences('Hmm. [pause]')[0].includes('[pause]'), 'a trailing tag goes with the sentence before');
  assert.deepEqual(splitSentences('[sigh] [pause]'), []);
  assert.deepEqual(splitSentences('<whisper></whisper>'), []);
  // a long wrapped sentence: cut by visible characters, each chunk balanced
  const long = `<loud>${'word '.repeat(100).trim()}</loud>`;
  const parts = splitSentences(long);
  assert.ok(parts.length >= 2 && parts.every(c => stripTags(c).length <= 300 && balanced(c) && c.startsWith('<loud>') && c.endsWith('</loud>')));
  // tags do not count toward the 600-character limit
  const text = `${'a'.repeat(590)} [sigh] <loud>bbbbbbbb</loud>`;
  const [act] = parseActions({ json: { actions: [{ type: 'say', text }] } });
  assert.ok(act.text.includes('[sigh]') && act.text.includes('<loud>') && stripTags(act.text).length <= 600);
  assert.equal(parseActions({ json: { actions: [{ type: 'say', text: '[sigh] <loud></loud>' }, { type: 'clarify', text: '[pause]' }] } }).length, 0, 'a text of tags only is no action');
  assert.equal(sanitizeTags('a <angry>b</angry> [Sigh] <LOUD>c</LOUD> <loud>d [x] e'), 'a b [sigh] <loud>c</loud> d e');
});

test('F2.4 the input carries now, at on log and window lines, turn_running_s, state_since_s and owner_waiting_s', async (t) => {
  const oldTz = process.env.TZ;
  process.env.TZ = 'Asia/Kolkata';
  t.after(() => { if (oldTz === undefined) delete process.env.TZ; else process.env.TZ = oldTz; });
  const worker = { sessId: 'W1', name: 'w1-build', state: 'busy', todo: null, notes: null };
  let kind = 'send';
  const h = harness(t, { runId: 'run1', workers: [worker], fastPrompt: async () => (kind === 'send' ? reply('request', { type: 'send', text: 'go' }) : reply('question', { type: 'say', text: 'Hm.' })) });
  const wsess = { sessId: 'W1', tabId: 'tabW', state: 'busy', engine: 'sdk', submit() {}, interrupt() {}, getSettings: () => ({ orchestration: { role: 'worker', runId: 'run1' } }) };
  h.sessions.set('W1', wsess);
  h.advance(1_700_000_000_000 - 1_000_000);   // 2023-11-14 22:13:20 UTC → 03:43:20 +05:30
  await h.on();
  const T0 = 1_700_000_000_000;
  assert.equal(nowString(T0), 'Wed 2023-11-15 03:43:20 +05:30');
  assert.equal(clockOf(T0), '03:43:20');
  h.advance(30_000);
  h.sdkEvent({ sdk: { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } } });
  h.advance(90_000);
  h.sdkEvent({ platform: { kind: 'status', state: 'busy' } }, 'W1');
  await h.say('please fix the build');
  await settle(30);
  let input = JSON.parse(h.calls.fastPrompt.at(-1).message);
  assert.equal(input.now, 'Wed 2023-11-15 03:45:20 +05:30');
  assert.deepEqual(input.window, ['03:43:50 tool Bash npm test']);
  assert.equal(input.turn_running_s, 120, 'the session has been busy since audio was on');
  assert.equal(input.owner_waiting_s, 0, 'the owner just spoke');
  assert.equal(input.workers[0].state_since_s, 120);
  assert.deepEqual(input.log.map(e => e.trigger), ['audio-on']);
  // the send leaves a log entry with a clock time; nothing was said to the owner yet
  h.advance(45_000);
  kind = 'say';
  h.sdkEvent({ sdk: { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm run lint' } }] } } });
  h.advance(61_000); h.engine.tick(); await settle(30);
  input = JSON.parse(h.calls.fastPrompt.at(-1).message);
  assert.equal(input.trigger.kind, 'heartbeat');
  assert.deepEqual(input.log.map(e => [e.at, e.ago_s, e.trigger]), [['03:43:20', 226, 'audio-on'], ['03:45:20', 106, 'utterance']]);
  assert.equal(input.owner_waiting_s, 106, 'nothing was said to the owner since he spoke');
  assert.equal(input.turn_running_s, 226);
  assert.match(input.window.at(-1), /^03:46:05 tool Bash npm run lint$/);
  // after he was spoken to: null; an idle session has no turn running
  h.advance(61_000);
  h.sdkEvent({ sdk: { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm run x' } }] } } });
  h.engine.tick(); await settle(30);
  h.session.state = 'idle';
  h.sdkEvent({ platform: { kind: 'status', state: 'idle' } });
  h.advance(61_000);
  h.sdkEvent({ sdk: { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm run y' } }] } } });
  kind = 'say';
  h.engine.tick(); await settle(30);
  const last = JSON.parse(h.calls.fastPrompt.at(-1).message);
  assert.equal(last.owner_waiting_s, null);
  assert.equal(last.turn_running_s, null, 'idle: no turn running');
  // no ISO strings in the input
  assert.ok(!/\d{4}-\d\d-\d\dT/.test(JSON.stringify(last)));
});

test('F2.5 the persona never reaches the session: the auto-send is the owner\'s words; SYSTEM holds the persona, the tags and the rule', async (t) => {
  const h = harness(t, { fastPrompt: async () => ({ json: { intent: 'request', actions: [{ type: 'say', text: 'Oh joy, <loud>another</loud> IP. [sigh] I will tell it, Horst style.' }] }, text: '', usage: {} }) });
  await h.on();
  await h.say('Can something be made that if I get another IP again it just works automatically?');
  await settle(30);
  assert.equal(h.calls.submit.length, 1);
  assert.equal(h.calls.submit[0], `Can something be made that if I get another IP again it just works automatically?${HINT}`);
  assert.ok(!hasTag(h.calls.submit[0].replace(HINT, '')) && !/Horst|joy/.test(h.calls.submit[0]));
  assert.ok(h.calls.speak.some(x => /<loud>another<\/loud>/.test(x)), 'the reply is spoken with its tag');
  assert.match(SYSTEM, /You are Horst/);
  assert.match(SYSTEM, /old-ish hardcore developer/);
  for (const tg of TAGS_INLINE) assert.ok(SYSTEM.includes(`[${tg}]`), tg);
  for (const tg of TAGS_WRAP) assert.ok(SYSTEM.includes(`<${tg}>...</${tg}>`), tg);
  assert.match(SYSTEM, /Put one tag in EVERY reply that carries a remark, a send confirmation too/);
  assert.match(SYSTEM, /at most two per reply/);
  assert.doesNotMatch(SYSTEM, /roughly every second reply|or none\./, 'tags are the default, not an option');
  assert.ok(/after a send: "Sent\." -> "Sent\. \[\w+\]/.test(SYSTEM), 'the send example carries a tag');
  // every flat -> Horst example that is a remark (not the plain "no") shows at least one tag
  const exs = SYSTEM.split('\n').filter(l => /^  .+: ".+" -> ".+"/.test(l));
  assert.ok(exs.length >= 9 && exs.filter(l => /->[^|]*(\[\w+\]|<\w+>)/.test(l)).length >= exs.length - 2, 'the examples carry tags');
  assert.match(SYSTEM, /The text of "send" is the owner's exact words: no persona, no remark, no tags, never swearing/);
  assert.match(SYSTEM, /Never state a duration the input does not hold/);
  assert.match(SYSTEM, /Never read raw seconds or clock strings aloud/);
  assert.match(SYSTEM, /A joke never replaces or bends a fact, and is never an insult aimed at the owner/);
  assert.match(SYSTEM, /swear only in those two moods, never in another mood, never in "send"/);
});

// ---------- F3: the persona as a requirement, examples, mood, greeting, short facts ----------

const { moodOf, MOOD, stripGreeting } = require('../src/voice/middleman');
const E = (t) => `${t} tool error: build failed: missing module`;

test('F3.1 SYSTEM holds the persona block, the examples, the mood table, the "Sent." rule and the no-"heartbeat" rule', () => {
  assert.match(SYSTEM, /=== YOUR VOICE: HORST \(a requirement for every "say" and "clarify"\) ===/);
  assert.match(SYSTEM, /thirty years of production outages/);
  assert.match(SYSTEM, /trusts nothing that is "almost done"/);
  assert.match(SYSTEM, /EVERY spoken reply is in his voice/);
  assert.match(SYSTEM, /never introduce yourself and never say "Horst here"|never introduces yourself|You never introduce yourself and never say "Horst here"/);
  const pairs = SYSTEM.split('\n').filter(l => /^ {2}.+: ".+" -> ".+"/.test(l));
  assert.ok(pairs.length >= 8, `at least 8 flat -> Horst pairs, got ${pairs.length}`);
  for (const k of ['after a send', 'good news', 'failure', 'long wait', 'nothing new', 'truthful no', 'furious', 'delighted', 'German']) assert.ok(SYSTEM.includes(k), k);
  assert.match(SYSTEM, /never reuse them word for word/);
  for (const m of ['calm', 'impatient', 'annoyed', 'furious', 'delighted']) assert.match(SYSTEM, new RegExp(`${m}: `), m);
  assert.match(SYSTEM, /Swear only in furious and delighted|swear only in those two moods/);
  assert.match(SYSTEM, /say "Sent\." plus at most one dry remark/);
  assert.match(SYSTEM, /never restates or summarises|never repeats, restates or summarises/);
  assert.match(SYSTEM, /Never the word "heartbeat"/);
  assert.match(SYSTEM, /never a list of open points/);
  assert.match(SYSTEM, /send confirmation at most 10 words \(60 characters\)/);
  assert.match(SYSTEM, /status or turn-end reply at most 25 words \(160 characters\)/);
  assert.match(SYSTEM, /furious or delighted at most 30 words \(200 characters\)/);
  assert.match(SYSTEM, /nothing is new at most 14 words \(90 characters\)/);
  assert.match(SYSTEM, /The fact always wins/);
  // still: send is the owner's words, swearing never in send
  assert.match(SYSTEM, /"send" is the owner's exact words/);
  assert.match(SYSTEM, /never in "send"/);
  assert.match(SYSTEM, /forward the owner's request to the session, in the owner's own words/);
});

test('F3.2 moodOf: each value, thresholds at their edges', () => {
  const base = (o = {}) => ({ trigger: { kind: 'heartbeat' }, turn_running_s: null, owner_waiting_s: null, todo: [], window: [], workers: [], ...o });
  assert.equal(moodOf(base()), 'calm');
  assert.equal(moodOf(base({ turn_running_s: MOOD.impatientTurn - 1 })), 'calm');
  assert.equal(moodOf(base({ turn_running_s: MOOD.impatientTurn })), 'impatient');
  assert.equal(moodOf(base({ owner_waiting_s: MOOD.impatientWait - 1 })), 'calm');
  assert.equal(moodOf(base({ owner_waiting_s: MOOD.impatientWait })), 'impatient');
  assert.equal(moodOf(base({ window: [E('10:00:00')] })), 'impatient', 'one error');
  assert.equal(moodOf(base({ turn_running_s: MOOD.annoyedTurn - 1 })), 'impatient');
  assert.equal(moodOf(base({ turn_running_s: MOOD.annoyedTurn })), 'annoyed');
  assert.equal(moodOf(base({ owner_waiting_s: MOOD.annoyedWait - 1 })), 'impatient');
  assert.equal(moodOf(base({ owner_waiting_s: MOOD.annoyedWait })), 'annoyed');
  assert.equal(moodOf(base({ window: [E('10:00:00'), E('10:01:00')] })), 'impatient', 'two the same');
  assert.equal(moodOf(base({ window: [E('10:00:00'), E('10:01:00'), E('10:02:00')] })), 'annoyed', 'the same error 3 times');
  const other = (n) => `10:0${n}:00 tool error: other thing ${n}`;
  assert.equal(moodOf(base({ window: [other(1), other(2), other(3)] })), 'impatient', '3 different errors');
  assert.equal(moodOf(base({ window: [other(1), other(2), other(3), other(4)] })), 'annoyed', '4 errors');
  assert.equal(moodOf(base({ window: [E('10:00:00'), E('10:01:00'), E('10:02:00'), E('10:03:00')] })), 'annoyed', 'the same error 4 times');
  assert.equal(moodOf(base({ window: Array.from({ length: 5 }, (_, i) => E(`10:0${i}:00`)) })), 'furious', 'the same error 5 times');
  assert.equal(moodOf(base({ workers: [{ recent: Array.from({ length: 5 }, (_, i) => E(`10:0${i}:00`)) }] })), 'furious', 'errors in a worker count');
  assert.equal(moodOf(base({ turn_running_s: MOOD.furiousTurn - 1 })), 'annoyed');
  assert.equal(moodOf(base({ turn_running_s: MOOD.furiousTurn })), 'furious');
  assert.equal(moodOf(base({ owner_waiting_s: MOOD.furiousWait - 1 })), 'annoyed');
  assert.equal(moodOf(base({ owner_waiting_s: MOOD.furiousWait })), 'furious');
  // a turn end: with an error → annoyed; ok after trouble (2+ errors, the last within 10 min) → delighted
  const end = (o) => base({ trigger: { kind: 'turn-end' }, ...o });
  assert.equal(moodOf(end({ window: ['10:00:00 turn end (error)'] })), 'annoyed');
  assert.equal(moodOf(end({ window: ['10:00:00 turn end'] })), 'calm');
  assert.equal(moodOf(end({ window: [E('09:50:00'), E('09:51:00'), '10:01:00 turn end'] })), 'delighted', 'last error 10 min before: the edge');
  assert.equal(moodOf(end({ window: [E('09:50:00'), E('09:51:00'), '10:01:01 turn end'] })), 'impatient', 'one second later: no longer quick');
  assert.equal(moodOf(end({ window: [E('09:55:00'), '10:00:00 turn end'] })), 'impatient', 'a single error is no trouble');
  assert.equal(moodOf(end({ window: [E('23:59:00'), E('23:59:30'), '00:02:00 turn end'] })), 'delighted', 'across midnight');
  const done = (n) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, description: 'x', status: 'done' }));
  assert.equal(moodOf(end({ todo: done(MOOD.delightedTodo), window: ['10:00:00 turn end'] })), 'delighted', 'everything passed at once');
  assert.equal(moodOf(end({ todo: done(MOOD.delightedTodo - 1), window: ['10:00:00 turn end'] })), 'calm');
  assert.equal(moodOf(end({ todo: [...done(3), { id: 'x', description: 'y', status: 'doing' }], window: ['10:00:00 turn end'] })), 'calm');
  assert.equal(moodOf(base({ todo: done(3), window: ['10:00:00 turn end'] })), 'calm', 'delighted only on a turn-end trigger');
  assert.equal(moodOf(null), 'calm');
});

test('F3.3 buildInput carries mood, from a fake clock: calm, impatient, annoyed, furious', async (t) => {
  const h = harness(t, { fastPrompt: async () => reply('question', { type: 'nothing' }) });
  await h.on();
  const moodAfter = async (ms) => { h.advance(ms); await h.say('how is it going'); await settle(30); return JSON.parse(h.calls.fastPrompt.at(-1).message).mood; };
  assert.equal(await moodAfter(1_000), 'calm');
  assert.equal(await moodAfter((MOOD.impatientTurn - 1) * 1000), 'impatient');   // the turn has run 300 s with audio on
  assert.equal(await moodAfter((MOOD.annoyedTurn - MOOD.impatientTurn) * 1000), 'annoyed');
  assert.equal(await moodAfter((MOOD.furiousTurn - MOOD.annoyedTurn) * 1000), 'furious');
  assert.ok(Object.keys(JSON.parse(h.calls.fastPrompt.at(-1).message)).includes('mood'));
});

test('F3.4 a leading "Horst here." of a model reply is removed before speech and lane; the audio-on template keeps it', async (t) => {
  assert.equal(stripGreeting('Horst here. Right, done.'), 'Right, done.');
  assert.equal(stripGreeting('  HORST HERE, all quiet.'), 'all quiet.');
  assert.equal(stripGreeting('horst here! [sigh] Slow.'), '[sigh] Slow.');
  assert.equal(stripGreeting('[sigh] Horst here: ugh.'), '[sigh] ugh.');
  assert.equal(stripGreeting('Not Horst here, but there.'), 'Not Horst here, but there.');
  assert.equal(stripGreeting('Horst here.'), '');
  const h = harness(t, { fastPrompt: async () => reply('question', { type: 'say', text: 'Horst here. [sigh] Still compiling.' }, { type: 'clarify', text: 'HORST HERE - which map?' }) });
  assert.equal(h.engine.turnOn('S1', h.ws), true);
  await settle();
  assert.deepEqual(h.sayings(), ['Horst here. Voice is on. Working on test the thing; 1 of 3 steps done.'], 'the template keeps it');
  h.ws.sent.length = 0; h.calls.speak.length = 0;
  await h.say('how is it going'); await settle(30);
  assert.ok(h.calls.speak.length >= 1 && h.calls.speak.every(x => !/horst here/i.test(x)), h.calls.speak.join(' | '));
  const st = h.engine.session('S1');
  assert.ok(st.lane.filter(e => (e.kind === 'said' || e.kind === 'asked') && !/^Horst here\. Voice is on/.test(e.text)).every(e => !/horst here/i.test(e.text)));
  assert.ok(st.lane.some(e => e.kind === 'said' && e.text === 'Still compiling.'));
  assert.ok(st.log.every(e => e.did.every(d => !/horst here/i.test(d.text || '')) || e.trigger === 'audio-on'));
  assert.deepEqual(parseActions({ json: { actions: [{ type: 'say', text: 'Horst here.' }] } }), [], 'a greeting alone is no action');
});

