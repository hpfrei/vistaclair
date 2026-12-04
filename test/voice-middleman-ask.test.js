'use strict';
// The middleman's questions to the session (src/voice/ask-orch.js, docs/voice-middleman.md "Questions"):
// fakes for the services, the sessions and the broadcaster, as in test/voice-middleman.test.js.
//
//   node --test test/voice-middleman-ask.test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createMiddleman } = require('../src/voice/middleman');
const { WRAPPER_HEAD, TEMPLATES, answerOf } = require('../src/voice/ask-orch');
const { ownerSend } = require('../src/ws/cli-handler');
const DashboardBroadcaster = require('../src/dashboard-ws');
const { createSessionPrefs } = require('../src/session-prefs');
const createProxyRouter = require('../src/proxy');

const WRAPPER = (q) => `question from the voice middleman: answer briefly and begin the answer with "Voice:", change nothing, start nothing, then carry on.\n${q}`;
const tick = () => new Promise(r => setImmediate(r));
const settle = async (n = 12) => { for (let i = 0; i < n; i++) await tick(); };
// intent 'question': the replies of these tests are not requests, so the code's auto-send of the owner's words stays out of them
const actions = (...a) => ({ json: { intent: 'question', actions: a }, text: '', usage: {} });

function fakeWs() {
  const ws = { readyState: 1, sent: [], handlers: {}, send(s) { ws.sent.push(JSON.parse(s)); }, on(ev, fn) { ws.handlers[ev] = fn; } };
  ws.of = (type) => ws.sent.filter(m => m.type === type);
  return ws;
}

// One running session S1 (a run's orchestrator when `runId`), TODO.md / NOTES.md, a worker session W1 in a run.
function harness(t, { runId = null, fastPrompt, runDir = null, realOrchestration = null } = {}) {
  const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-ask-'));
  t.after(() => fs.rmSync(dataHome, { recursive: true, force: true }));
  const sessDir = path.join(dataHome, 'sess');
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, 'TODO.md'), '| id | description | depends on | status |\n|----|---|---|---|\n| 1 | build | | done |\n| 2 | test | 1 | doing |\n');
  fs.writeFileSync(path.join(sessDir, 'NOTES.md'), '# Notes\n');

  const calls = { submit: [], deliver: [], interrupt: 0, pauseRun: [], fastPrompt: [], speak: [], workerSubmit: [] };
  let settings = { name: runId ? 'Orch' : 'Main', ...(runId ? { orchestration: { role: 'orchestrator', runId, ...(runDir ? { runDir } : {}) } } : {}) };
  const session = {
    sessId: 'S1', tabId: 'tab1', state: 'busy', engine: 'sdk',
    submit(text, opts) { calls.submit.push({ text, opts }); return { ok: true }; },
    interrupt() { calls.interrupt++; },
    getSettings: () => settings,
    sessionDir: () => sessDir,
  };
  const worker = { sessId: 'W1', tabId: 'tabw', state: 'busy', engine: 'sdk', submit(text, opts) { calls.workerSubmit.push({ text, opts }); }, interrupt() {}, getSettings: () => ({ name: 'w1', orchestration: { role: 'worker', runId } }), sessionDir: () => null };
  const sessions = new Map([['S1', session], ['W1', worker]]);
  const mgr = { getBySessId: (id) => sessions.get(id) || null, get: (tab) => [...sessions.values()].find(s => s.tabId === tab) || null, getExternal: () => null, getByInstanceId: () => null };
  const listeners = new Set();
  const clients = new Set();
  const broadcaster = {
    wss: { clients }, orchestration: null,
    broadcast(m) { for (const l of [...listeners]) l(m); },
    onBroadcast(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const orchestration = realOrchestration ? realOrchestration(mgr) : {
    pauseRun: (id) => { calls.pauseRun.push(id); return {}; },
    describeRunById: () => ({ runId, workers: [{ sessId: 'W1', name: 'w1', state: 'busy' }] }),
    deliver: (ts, name, body, from) => { calls.deliver.push({ sessId: ts.sessId, name, body, from }); return 'submitted'; },
  };
  const prefs = createSessionPrefs(dataHome);
  let clock = 1_000_000;
  const services = {
    speak: async (text) => { calls.speak.push(text); return { audio: 'QUJD', mimeType: 'audio/mpeg', model: 'm', voice: 'v' }; },
    fastPrompt: async (a) => { calls.fastPrompt.push(a); return (fastPrompt || (async () => actions({ type: 'nothing' })))(a, calls.fastPrompt.length); },
  };
  const pq = createProxyRouter.pendingQuestions;
  const answerAsk = (askId, answer, o) => DashboardBroadcaster.prototype.answerAsk.call({ cliSessionManager: mgr, askLifecycle: null, broadcast: (m) => broadcaster.broadcast(m) }, askId, answer, o);
  const engine = createMiddleman({
    mgr, broadcaster, orchestration, prefs, dataHome, services: () => services, answerAsk, ownerSend, pendingQuestions: pq,
    transcribe: async ({ buffer }) => ({ text: buffer.toString() }),
    now: () => clock, timers: false, stateDebounceMs: 0, storeDebounceMs: 0, log: () => {},
  });
  t.after(() => engine.close());
  const ws = fakeWs();
  clients.add(ws);
  const h = {
    engine, ws, calls, session, worker, broadcaster, prefs, services, pq,
    setSettings: (s) => { settings = s; },
    advance: (ms) => { clock += ms; },
    now: () => clock,
    say: (text) => engine.utterance({ sessId: 'S1', buffer: Buffer.from(text), mime: 'audio/webm' }),
    sayings: () => ws.of('voice:say').map(m => m.text),
    lane: () => engine.session('S1').lane,
    ledger: () => engine.session('S1').ledger,
    triggers: () => calls.fastPrompt.map(a => JSON.parse(a.message).trigger),
    async on() { assert.equal(engine.turnOn('S1', ws), true); await settle(); ws.sent.length = 0; calls.speak.length = 0; calls.fastPrompt.length = 0; },
    sdk: (sdk, sessId = 'S1') => broadcaster.broadcast({ type: 'sdk:event', sessId, ts: clock, ev: { sdk } }),
    assistant: (text, sessId = 'S1') => h.sdk({ type: 'assistant', message: { content: [{ type: 'text', text }] } }, sessId),
    result: (text = 'done') => h.sdk({ type: 'result', result: text }),
    // an unchanged heartbeat check: a minute and a second pass, nothing happens in the session
    async check() { h.advance(61_000); engine.tick(); await settle(); },
    // the owner's utterance whose decide result is `ask_orch`
    async ownerAsks(question) {
      calls.nextAction = question;
      await h.say('ask the session something'); await settle(20);
    },
  };
  return h;
}

const askModel = (q) => async (a) => (JSON.parse(a.message).trigger.kind === 'utterance' ? actions({ type: 'ask_orch', text: q }) : actions({ type: 'nothing' }));
const asked = (h) => h.lane().filter(e => e.kind === 'asked');

// ---------- the wrapper and where it goes ----------

test('the wrapper text is exact; a simple session gets submit(…, { priority: next, from: voice middleman })', async (t) => {
  const h = harness(t, { fastPrompt: askModel('is the migration blocked?') });
  await h.on();
  await h.say('is it blocked by the migration?'); await settle(20);
  assert.equal(h.calls.submit.length, 1);
  assert.equal(h.calls.submit[0].text, WRAPPER('is the migration blocked?'));
  assert.equal(h.calls.submit[0].text, `${WRAPPER_HEAD}\nis the migration blocked?`);
  assert.deepEqual(h.calls.submit[0].opts, { priority: 'next', from: 'voice middleman' });
  assert.notEqual(h.calls.submit[0].opts.priority, 'now');
  assert.deepEqual(h.calls.deliver, []);
  assert.deepEqual(h.calls.workerSubmit, [], 'never a worker');
});

test('a run goes through the run\'s deliver with from: voice middleman, never to a worker', async (t) => {
  const h = harness(t, { runId: 'R1', fastPrompt: askModel('what is the status of the workers?') });
  await h.on();
  await h.say('how are the workers?'); await settle(20);
  assert.deepEqual(h.calls.deliver, [{ sessId: 'S1', name: 'Orch', body: WRAPPER('what is the status of the workers?'), from: 'voice middleman' }]);
  assert.deepEqual(h.calls.submit, [], 'the orchestrator is reached by deliver, not by a plain submit');
  assert.deepEqual(h.calls.workerSubmit, []);
});

test('never to a worker: a session stamped as a worker gets nothing, the lane says so', async (t) => {
  const h = harness(t, { fastPrompt: askModel('what now?') });
  await h.on();
  h.setSettings({ name: 'w', orchestration: { role: 'worker', runId: 'R1' } });
  await h.say('ask it'); await settle(20);
  assert.deepEqual(h.calls.submit, []);
  assert.deepEqual(h.calls.deliver, []);
  assert.ok(h.lane().some(e => e.kind === 'dropped' && /never to a worker/.test(e.text)));
  assert.deepEqual(h.ledger().filter(e => e.kind === 'ask-orch'), []);
});

// ---------- own-initiative questions ----------

test('an own-initiative question only after 3 unchanged checks and the gap, from the templates only', async (t) => {
  const h = harness(t);
  await h.on();
  await h.check(); await h.check();
  assert.deepEqual(h.calls.submit, [], 'two unchanged checks: nothing');
  await h.check();
  assert.equal(h.calls.submit.length, 1, 'the third unchanged check asks');
  const first = h.calls.submit[0];
  assert.equal(first.text, WRAPPER(TEMPLATES.status));
  assert.deepEqual(first.opts, { priority: 'next', from: 'voice middleman' });
  const firstAt = h.now();
  assert.equal(h.calls.fastPrompt.length, 0, 'no model call for it');

  // the session answers; the gap (5 min by default) keeps the next one back although 3 more checks pass
  h.assistant('Voice: halfway through the tests.');
  await settle();
  const sent = () => h.calls.submit.map(c => c.text);
  let n = 0;
  while (h.calls.submit.length === 1 && n++ < 20) {
    const before = h.calls.submit.length;
    await h.check();
    if (h.calls.submit.length > before) assert.ok(h.now() - firstAt >= 5 * 60_000, `asked again after ${(h.now() - firstAt) / 1000} s, before the gap`);
  }
  assert.equal(h.calls.submit.length, 2);
  assert.ok(h.now() - firstAt >= 5 * 60_000);
  assert.equal(sent()[1], WRAPPER(TEMPLATES.blocks));
  // only the three fixed questions are ever asked
  const allowed = new Set(Object.values(TEMPLATES).map(WRAPPER));
  for (const s of sent()) assert.ok(allowed.has(s), s);
  assert.deepEqual(Object.values(TEMPLATES), ['What is the status?', 'What blocks you right now?', 'What is next?']);
});

test('the gap is the voiceQuestionGapMin pref', async (t) => {
  const h = harness(t);
  h.prefs.set('voiceQuestionGapMin', 20);
  await h.on();
  await h.check(); await h.check(); await h.check();
  assert.equal(h.calls.submit.length, 1);
  h.assistant('Voice: fine'); await settle();
  for (let i = 0; i < 12; i++) await h.check();     // about 12 minutes more, well over 3 unchanged checks
  assert.equal(h.calls.submit.length, 1, 'under 20 minutes: no second question');
});

test('no own-initiative question while a question to the owner is pending', async (t) => {
  const h = harness(t);
  await h.on();
  h.pq.set('ask-x', { resolve() {}, formData: {}, questions: [], message: { tabId: 'tab1' } });
  t.after(() => h.pq.delete('ask-x'));
  h.broadcaster.broadcast({ type: 'ask:question', askId: 'ask-x', tabId: 'tab1', forms: [{ formData: { questions: [{ question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Blue' }] }] } }] });
  await settle();
  for (let i = 0; i < 6; i++) await h.check();
  assert.deepEqual(h.calls.submit, [], 'the owner has a question open');
  // the form closes; the next checks may ask
  h.broadcaster.broadcast({ type: 'ask:answered', askId: 'ask-x' });
  await settle();
  for (let i = 0; i < 4; i++) await h.check();
  assert.equal(h.calls.submit.length, 1);
  assert.equal(h.calls.submit[0].text, WRAPPER(TEMPLATES.status));
});

test('no own-initiative question while the middleman\'s own clarify is pending, with voice off, or without a voice client', async (t) => {
  const h = harness(t, { fastPrompt: async () => actions({ type: 'clarify', text: 'Which one do you mean?' }) });
  await h.on();
  await h.say('do the thing'); await settle(20);
  assert.ok(h.engine.stateMessage(h.ws).sessions[0].pendingAsk?.kind === 'clarify');
  for (let i = 0; i < 5; i++) await h.check();
  assert.deepEqual(h.calls.submit, [], 'a clarify to the owner is pending');

  const h2 = harness(t);
  await h2.on();
  h2.ws.readyState = 3;
  for (let i = 0; i < 5; i++) await h2.check();
  assert.deepEqual(h2.calls.submit, [], 'no voice client connected');

  const h3 = harness(t);
  await h3.on();
  h3.engine.turnOff('S1');
  for (let i = 0; i < 5; i++) await h3.check();
  assert.deepEqual(h3.calls.submit, [], 'voice is off');
});

// ---------- owner-triggered questions ----------

test('an owner-triggered question has no gap and free wording', async (t) => {
  const words = ['Did the flaky test in billing come from the clock change?', 'and now the other one: why is CI red?'];
  const h = harness(t, { fastPrompt: async (a, n) => actions({ type: 'ask_orch', text: words[n - 1] }) });
  await h.on();
  await h.say('ask whether it was the clock'); await settle(20);
  await h.say('and ask why CI is red'); await settle(20);
  assert.deepEqual(h.calls.submit.map(c => c.text), words.map(WRAPPER), 'two questions within a second: no gap, the model\'s own wording');
  assert.deepEqual(h.calls.submit.map(c => c.opts), [{ priority: 'next', from: 'voice middleman' }, { priority: 'next', from: 'voice middleman' }]);
});

test('ask_orch only comes from an owner utterance: a heartbeat or turn-end trigger cannot ask', async (t) => {
  const h = harness(t, { fastPrompt: async () => actions({ type: 'ask_orch', text: 'are you stuck?' }) });
  await h.on();
  h.session.state = 'busy';
  h.assistant('working'); h.result('finished'); await settle(20);
  assert.ok(h.calls.fastPrompt.length >= 1, 'the turn end asked the model');
  assert.deepEqual(h.calls.submit, []);
});

// ---------- the answer ----------

test('only a text beginning with "Voice:" becomes the orch-answer trigger; any other text is ordinary live output', async (t) => {
  const h = harness(t, { fastPrompt: askModel('what is next?') });
  await h.on();
  await h.say('what is next for it?'); await settle(20);
  h.calls.fastPrompt.length = 0;
  for (const text of ['Next I will run the tests.', 'The voice: is mentioned mid-sentence', 'Voice without colon', 'Not Voice: at the start']) { h.assistant(text); await settle(); }
  assert.equal(h.triggers().filter(x => x.kind === 'orch-answer').length, 0);
  assert.equal(h.engine.session('S1').orchQs.length, 1, 'still waiting for the answer');
  assert.equal(h.ledger().filter(e => e.kind === 'ask-orch').length, 1);

  h.assistant('  **VOICE:** Running the tests, then shipping.'); await settle(20);
  const tr = h.triggers().filter(x => x.kind === 'orch-answer');
  assert.equal(tr.length, 1);
  assert.equal(tr[0].text, 'Running the tests, then shipping.');
  assert.equal(h.engine.session('S1').orchQs.length, 0);
  assert.deepEqual(h.ledger().filter(e => e.kind === 'ask-orch'), [], 'the ledger entry closed');
  // a second "Voice:" text with no question open is ordinary output
  h.calls.fastPrompt.length = 0;
  h.assistant('Voice: another'); await settle(20);
  assert.equal(h.triggers().filter(x => x.kind === 'orch-answer').length, 0);
});

test('answerOf tolerates whitespace, markdown emphasis and letter case', () => {
  for (const [text, want] of [['Voice: ok', 'ok'], ['  voice: ok', 'ok'], ['**Voice:** ok', 'ok'], ['**Voice**: ok', 'ok'], ['`VOICE:` ok', 'ok'], ['> _voice_: ok', 'ok'], ['\n\nVoice:\nok', 'ok']]) assert.equal(answerOf(text), want, text);
  for (const text of ['Hello Voice: ok', 'Voices: ok', 'voice - ok', '', 'Voice:']) assert.equal(answerOf(text), null, text);
});

test('the orch-answer trigger executes say only: send, interrupt, answer, pause_run and ask_orch from the model do nothing', async (t) => {
  const answered = [];
  let outputs = 0;
  const h = harness(t, {
    runId: 'R1',
    fastPrompt: async (a) => {
      const kind = JSON.parse(a.message).trigger.kind;
      if (kind === 'utterance') return actions({ type: 'ask_orch', text: 'what is the status?' });
      // at most 3 actions per decide: the two outputs together hold every action an owner utterance could do
      if (kind === 'orch-answer') return actions(...(++outputs === 1
        ? [{ type: 'say', text: 'It is halfway done.' }, { type: 'send', text: 'do more' }, { type: 'interrupt' }]
        : [{ type: 'pause_run' }, { type: 'answer', askId: 'a1', answers: [{ id: 'q0', answer: 'Red' }] }, { type: 'ask_orch', text: 'again?' }]));
      return actions({ type: 'nothing' });
    },
  });
  h.pq.set('a1', { resolve: (v) => answered.push(v), formData: {}, questions: [], message: { tabId: 'tab1' } });
  t.after(() => h.pq.delete('a1'));
  await h.on();
  await h.say('how far is it?'); await settle(20);
  assert.equal(h.calls.deliver.length, 1);
  h.assistant('Voice: halfway done, tests running.'); await settle(30);
  assert.deepEqual(h.sayings(), ['It is halfway done.'], 'the digest is spoken');
  h.session.state = 'busy';
  await h.say('and one more question to it'); await settle(20);   // a second question to the session (its text is the model's)
  h.assistant('Voice: still halfway.'); await settle(30);
  assert.equal(h.calls.interrupt, 0, 'no interrupt');
  assert.deepEqual(h.calls.pauseRun, [], 'no pause');
  assert.deepEqual(h.calls.submit, [], 'no send');
  assert.equal(h.calls.deliver.length, 2, 'only the owner\'s own two questions went out, no third');
  assert.deepEqual(answered, [], 'no answer to an ask');
  assert.equal(h.lane().filter(e => e.kind === 'dropped' && /not allowed on a orch-answer trigger/.test(e.text)).length, 5, 'send, interrupt, pause_run, answer, ask_orch: each refused');
});

test('the Voice: answer is not summarised a second time by the turn-end of the same turn', async (t) => {
  const h = harness(t, { fastPrompt: askModel('status?') });
  await h.on();
  await h.say('ask for the status'); await settle(20);
  h.calls.fastPrompt.length = 0;
  h.assistant('Voice: all fine.'); h.result('Voice: all fine.'); await settle(30);
  assert.deepEqual(h.triggers().map(x => x.kind), ['orch-answer']);
});

// ---------- late, stale or missing answers ----------

test('an answer after voice was turned off is dropped (lane "dropped"), nothing is spoken', async (t) => {
  const h = harness(t, { fastPrompt: askModel('status?') });
  await h.on();
  await h.say('ask the status'); await settle(20);
  h.engine.turnOff('S1');
  h.calls.fastPrompt.length = 0; h.ws.sent.length = 0;
  h.assistant('Voice: all fine.'); await settle(20);
  assert.equal(h.calls.fastPrompt.length, 0);
  assert.deepEqual(h.ws.of('voice:say'), []);
  assert.ok(h.lane().some(e => e.kind === 'dropped' && /answer to .* dropped/.test(e.text)));
  assert.equal(h.engine.session('S1').orchQs.length, 0);
});

test('an answer after a stop is dropped', async (t) => {
  const h = harness(t, { fastPrompt: askModel('status?') });
  await h.on();
  await h.say('ask the status'); await settle(20);
  await h.say('stop');
  assert.deepEqual(h.ledger().filter(e => e.kind === 'ask-orch'), [], 'stop closes the ledger');
  h.calls.fastPrompt.length = 0; h.ws.sent.length = 0;
  h.assistant('Voice: all fine.'); await settle(20);
  assert.equal(h.calls.fastPrompt.length, 0);
  assert.deepEqual(h.sayings(), []);
  assert.ok(h.lane().some(e => e.kind === 'dropped' && /answer to .* dropped/.test(e.text)));
});

test('an answer for an older gen (barge-in, a new utterance) is dropped', async (t) => {
  const h = harness(t, { fastPrompt: askModel('status?') });
  await h.on();
  await h.say('ask the status'); await settle(20);
  h.engine.bargeIn('S1');
  h.calls.fastPrompt.length = 0; h.ws.sent.length = 0;
  h.assistant('Voice: all fine.'); await settle(20);
  assert.equal(h.calls.fastPrompt.length, 0);
  assert.deepEqual(h.sayings(), []);
  assert.ok(h.lane().some(e => e.kind === 'dropped' && /answer to .* dropped/.test(e.text)));
  assert.deepEqual(h.ledger().filter(e => e.kind === 'ask-orch'), []);
});

test('no answer within 5 minutes or two turn ends, whichever is later: the ledger entry closes, nothing is spoken', async (t) => {
  const h = harness(t, { fastPrompt: askModel('status?') });
  await h.on();
  await h.say('ask the status'); await settle(20);
  const open = () => h.ledger().filter(e => e.kind === 'ask-orch').length;
  h.calls.fastPrompt.length = 0; h.ws.sent.length = 0;
  assert.equal(open(), 1);
  // two turn ends, but not yet 5 minutes
  h.result('a'); h.result('b'); h.advance(60_000); h.engine.tick();
  assert.equal(open(), 1, 'turn ends alone do not close it');
  h.advance(5 * 60_000); h.engine.tick();
  assert.equal(open(), 0, '5 minutes and two turn ends: closed');
  await settle(30);
  assert.deepEqual(h.ws.of('voice:say').filter(m => !/^Still working/.test(m.text)), [], 'nothing is spoken for it');
  assert.ok(h.lane().some(e => e.kind === 'note' && /no answer to/.test(e.text)));

  // 5 minutes but only one turn end
  const h2 = harness(t, { fastPrompt: askModel('status?') });
  await h2.on();
  await h2.say('ask the status'); await settle(20);
  h2.result('a'); h2.advance(10 * 60_000); h2.engine.tick();
  assert.equal(h2.ledger().filter(e => e.kind === 'ask-orch').length, 1, 'one turn end is not enough');
  h2.result('b'); h2.engine.tick();
  assert.equal(h2.ledger().filter(e => e.kind === 'ask-orch').length, 0);
  assert.deepEqual(h2.ws.of('voice:say').filter(m => /no answer/i.test(m.text)), []);
});

// ---------- the lane and the ledger ----------

test('the lane entry is kind "asked" with "middleman asks"; the ledger holds it as ask-orch until answered', async (t) => {
  const h = harness(t, { fastPrompt: askModel('what blocks you?') });
  await h.on();
  await h.say('ask what blocks it'); await settle(20);
  const e = asked(h);
  assert.equal(e.length, 1);
  assert.equal(e[0].text, 'middleman asks: what blocks you?');
  const led = h.ledger().filter(x => x.kind === 'ask-orch');
  assert.equal(led.length, 1);
  assert.equal(led[0].text, 'what blocks you?');
  assert.equal(led[0].state, 'open');
  // the state the panel gets carries both
  const view = h.engine.stateMessage(h.ws).sessions[0];
  assert.ok(view.lane.some(x => x.kind === 'asked'));
  assert.ok(view.ledger.some(x => x.kind === 'ask-orch'));
  h.assistant('Voice: nothing blocks me.'); await settle(20);
  assert.deepEqual(h.ledger().filter(x => x.kind === 'ask-orch'), []);
});

test('the own-initiative question shows in the lane the same way', async (t) => {
  const h = harness(t);
  await h.on();
  await h.check(); await h.check(); await h.check();
  assert.equal(asked(h)[0].text, `middleman asks: ${TEMPLATES.status}`);
});

// ---------- the real exported deliver ----------

test('a run\'s question goes through the REAL orchestration.deliver: a refreshing orchestrator gets it queued, not submitted', async (t) => {
  const { createOrchestration } = require('../src/orchestration');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-ask-orch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runDir = path.join(root, 'run');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({ runId: 'R1', runDir, refreshing: { reason: 'owner' }, workers: [], events: [] }));
  let real;
  const h = harness(t, {
    runId: 'R1', runDir, fastPrompt: askModel('what blocks you?'),
    realOrchestration: (mgr) => {
      real = createOrchestration({ mgr, pendingQuestions: new Map(), coreRoot: path.join(__dirname, '..'), dataHome: root, broadcaster: { broadcast() {} }, credentials: () => ({ apiKey: false, subscription: true }), models: () => [] });
      return real;
    },
  });
  assert.equal(typeof real.deliver, 'function', 'orchestration exports deliver');
  await h.on();
  await h.say('ask what blocks it'); await settle(20);
  assert.deepEqual(h.calls.submit, [], 'a plain submit (the fallback) would have cut into the refresh');
  const inbox = JSON.parse(fs.readFileSync(path.join(runDir, 'inbox.json'), 'utf8'));
  assert.deepEqual(inbox, { Orch: [WRAPPER('what blocks you?')] }, 'deliver queued it for the fresh orchestrator');
  assert.equal(asked(h).length, 1);
});
