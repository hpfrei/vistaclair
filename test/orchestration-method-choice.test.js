// The session method in the one start path (src/orchestration.js openCli /
// askMode): the start modal offers it, the run records it, the launch directory
// remembers it. A fake session manager stands in for the PTYs.
//
//   node --test test/orchestration-method-choice.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { needs } = require('./session-methods-present');

const CORE = path.join(__dirname, '..');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function tmpDir(prefix = 'vistaclair-method-') {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

function fakeMgr() {
  const sessions = new Map();
  const launches = [];
  let history = [];
  let seq = 0;
  const mk = (tabId) => ({
    tabId, instanceId: `cli-${tabId}`, running: false, busy: false, sessId: null, cwd: null, title: null, settings: {},
    getSettings() { return { ...this.settings }; },
    updateSettings(s) { Object.assign(this.settings, s); },
    writeWhenReady() {}, write() {}, submit() {},
  });
  const mgr = {
    sessions, launches,
    nextTabId: () => `tab-t-${++seq}`,
    get: (tabId) => sessions.get(tabId) || null,
    getOrCreate(tabId) {
      if (!sessions.has(tabId)) sessions.set(tabId, mk(tabId));
      return sessions.get(tabId);
    },
    getByInstanceId(id) {
      for (const s of sessions.values()) if (s.instanceId === id) return s;
      return null;
    },
    launchSession(tabId, opts) {
      const s = mgr.getOrCreate(tabId);
      if (opts.title !== undefined) s.title = opts.title;
      s.updateSettings(opts.settings || {});
      if (s.settings.engine === 'sdk') { s.kind = 'sdk'; s.emitEvent = () => {}; }
      s.running = true;
      s.cwd = opts.cwd;
      s.sessId = crypto.randomUUID();
      history.unshift({ id: s.sessId, cwd: opts.cwd, title: s.title, settings: s.getSettings(), startedAt: Date.now() });
      launches.push({ tabId, opts });
      return s;
    },
    listSaved: () => history,
    findSaved: (id) => history.find(h => h.id === id) || null,
    broadcastTabs() {},
    noteSessionState() {},
  };
  return mgr;
}

function setup() {
  const mgr = fakeMgr();
  const broadcasts = [];
  const pendingQuestions = new Map();
  const broadcaster = { broadcast: (m) => broadcasts.push(m) };
  const { createOrchestration } = require('../src/orchestration');
  const { createSessionControl } = require('../src/session-control');
  const control = createSessionControl({ mgr, broadcaster, finalizeDelayMs: 5, interruptSettleMs: 5 });
  const dataHome = tmpDir('vistaclair-method-home-');
  const orch = createOrchestration({
    mgr, pendingQuestions, coreRoot: CORE, dataHome, broadcaster, control,
    credentials: () => ({ apiKey: true, subscription: false }),
    models: () => [],
    pushDebounceMs: 20, relayFallbackMs: 40,
  });
  return { mgr, orch, broadcasts, pendingQuestions, dataHome, store: path.join(dataHome, 'data', 'launch-methods.json') };
}

function reply(pendingQuestions, entries) {
  const [entry] = pendingQuestions.values();
  assert.ok(entry, 'a question is pending');
  entry.resolve(entries.map(e => ({ question: 'x', ...e })));
}

const asks = (broadcasts) => broadcasts.filter(m => m.type === 'ask:question');
const formOf = (broadcasts) => asks(broadcasts).at(-1).forms[0].formData;
const runOf = (mgr, r) => JSON.parse(fs.readFileSync(path.join(mgr.sessions.get(r.tabId).settings.orchestration.runDir, 'run.json'), 'utf8'));
const readStore = (store) => JSON.parse(fs.readFileSync(store, 'utf8'));

test('askMethod: the form offers the registered methods, preselecting the remembered one', { skip: needs('current', 'new') }, async () => {
  const { orch, broadcasts, pendingQuestions } = setup();
  const cwd = tmpDir();
  const p = orch.openCli({ cwd, engine: 'cli', askMethod: true });
  const { newCli } = formOf(broadcasts);
  assert.deepStrictEqual(newCli.methods.map(m => m.name), ['current', 'new']);
  assert.deepStrictEqual(newCli.methods.map(m => m.oneSessionKind), [false, true]);
  assert.strictEqual(newCli.method, 'current');
  reply(pendingQuestions, [{ id: 'mode', answer: 'Simple CLI' }]);
  await p;
});

test('answering new: the run, the directory, describeRun and the result carry it', { skip: needs('current', 'new') }, async () => {
  const { mgr, orch, broadcasts, pendingQuestions, store } = setup();
  const cwd = tmpDir();
  const p = orch.openCli({ cwd, engine: 'cli', askMethod: true });
  assert.strictEqual(asks(broadcasts).length, 1);
  reply(pendingQuestions, [{ id: 'mode', answer: 'Orchestrator CLI' }, { id: 'method', answer: 'new' }]);
  const r = await p;
  assert.strictEqual(r.mode, 'orchestrator');
  assert.strictEqual(r.method, 'new');
  const run = runOf(mgr, r);
  assert.strictEqual(run.method, 'new');
  assert.deepStrictEqual(readStore(store), { [cwd]: 'new' });
  assert.strictEqual(orch.methodFor(cwd), 'new');
  assert.strictEqual(orch.describeRunById(run.runId).method, 'new');

  // c. The directory remembers it: a start naming everything asks nothing.
  const before = asks(broadcasts).length;
  const r2 = await orch.openCli({ cwd, mode: 'orchestrator', engine: 'sdk', auth: 'apikey' });
  assert.strictEqual(asks(broadcasts).length, before, 'nothing asked');
  assert.strictEqual(runOf(mgr, r2).method, 'new');
});

test('the default method leaves no trace', { skip: needs('current') }, async () => {
  const { mgr, orch, store } = setup();
  const cwd = tmpDir();
  const r = await orch.openCli({ cwd, mode: 'orchestrator', engine: 'cli' });
  const run = runOf(mgr, r);
  assert.ok(!('method' in run));
  assert.ok(!('method' in orch.describeRunById(run.runId)));
  assert.strictEqual(orch.methodFor(cwd), 'current');
  assert.strictEqual(fs.existsSync(store), false);
});

test('a remembered one-session-kind method: a terminal never asks the session type', { skip: needs('current', 'new') }, async () => {
  const { mgr, orch, broadcasts, pendingQuestions } = setup();
  const cwd = tmpDir();
  const p = orch.openCli({ cwd, engine: 'cli', askMethod: true });
  // Only the method answered: no mode entry.
  reply(pendingQuestions, [{ id: 'method', answer: 'new' }]);
  const first = await p;
  assert.strictEqual(first.mode, 'orchestrator');
  assert.strictEqual(runOf(mgr, first).method, 'new');

  const before = asks(broadcasts).length;
  const r = await orch.openCli({ cwd, engine: 'cli' });
  assert.strictEqual(asks(broadcasts).length, before, 'no form at all');
  assert.strictEqual(r.mode, 'orchestrator');
  assert.strictEqual(mgr.sessions.get(r.tabId).settings.orchestration.role, 'orchestrator');
  assert.strictEqual(pendingQuestions.size, 0);
});

test('a start without askMethod: the form has no method keys', async () => {
  const { orch, broadcasts, pendingQuestions } = setup();
  const p = orch.openCli({ cwd: tmpDir(), engine: 'cli' });
  const { newCli, questions } = formOf(broadcasts);
  assert.ok(!('methods' in newCli));
  assert.ok(!('method' in newCli));
  assert.ok(questions.some(q => q.id === 'mode'));
  reply(pendingQuestions, [{ id: 'mode', answer: 'Simple CLI' }]);
  await p;
});

test('askMethod with an explicit simple session: the method is not offered', async () => {
  const { orch, broadcasts } = setup();
  const r = await orch.openCli({ cwd: tmpDir(), mode: 'simple', engine: 'cli', askMethod: true });
  assert.strictEqual(r.mode, 'simple');
  assert.ok(!('method' in r));
  assert.ok(asks(broadcasts).every(m => !m.forms[0].formData.newCli?.methods));
});

test('answering current after new removes the directory entry', { skip: needs('current', 'new') }, async () => {
  const { orch, broadcasts, pendingQuestions, store } = setup();
  const cwd = tmpDir();
  let p = orch.openCli({ cwd, engine: 'cli', askMethod: true });
  reply(pendingQuestions, [{ id: 'method', answer: 'new' }]);
  await p;
  assert.strictEqual(orch.methodFor(cwd), 'new');

  p = orch.openCli({ cwd, engine: 'cli', askMethod: true });
  assert.strictEqual(formOf(broadcasts).newCli.method, 'new', 'the remembered one is preselected');
  reply(pendingQuestions, [{ id: 'mode', answer: 'Orchestrator CLI' }, { id: 'method', answer: 'current' }]);
  const r = await p;
  assert.strictEqual(r.method, 'current');
  assert.deepStrictEqual(readStore(store), {});
  assert.strictEqual(orch.methodFor(cwd), 'current');
});

// --- public/new-cli.js (no DOM: its pure helpers) ---

function dialogApi() {
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(CORE, 'public', 'new-cli.js'), 'utf8'), ctx);
  return ctx.window.newCliDialog;
}

const DIALOG_LABELS = { mode: { simple: 'Simple CLI', orchestrator: 'Orchestrator CLI' }, auth: { apikey: 'API key', subscription: 'Claude subscription' } };
const plain = (v) => JSON.parse(JSON.stringify(v));

test('new-cli.js: the answer without a method is what it always was; with one it ends with the method', () => {
  const d = dialogApi();
  const base = { mode: 'orchestrator', engine: 'sdk', auth: 'apikey', model: 'opus[1m]', map: {} };
  const without = plain(d.answerOf(base, DIALOG_LABELS));
  assert.ok(!without.some(a => a.id === 'method'));
  assert.deepStrictEqual(without, [
    { id: 'mode', question: 'Session type', answer: 'Orchestrator CLI' },
    { id: 'auth', question: 'Billing', answer: 'API key' },
    { id: 'model', question: 'Orchestrator model', answer: 'opus[1m]' },
  ]);
  const withMethod = plain(d.answerOf({ ...base, method: 'new' }, DIALOG_LABELS));
  assert.deepStrictEqual(withMethod.slice(0, -1), without, 'existing entries keep their positions');
  assert.deepStrictEqual(withMethod[withMethod.length - 1], { id: 'method', question: 'Method', answer: 'new' });
  assert.ok(!plain(d.answerOf({ ...base, method: null }, DIALOG_LABELS)).some(a => a.id === 'method'));
});

test('new-cli.js: methodState and oneKind', () => {
  const d = dialogApi();
  const methods = [
    { name: 'current', label: 'Current', detail: '', oneSessionKind: false },
    { name: 'new', label: 'New', detail: '', oneSessionKind: true },
  ];
  assert.strictEqual(d.methodState({}), null, 'not offered');
  assert.strictEqual(d.methodState(undefined), null);
  assert.strictEqual(d.methodState({ methods: [methods[0]], method: 'current' }), null, 'one method is no choice');
  assert.strictEqual(d.methodState({ methods, method: 'new' }), 'new', 'the preselected one');
  assert.strictEqual(d.methodState({ methods, method: 'bogus' }), 'current', 'unknown: the first');
  assert.strictEqual(d.methodState({ methods }), 'current');
  assert.strictEqual(d.oneKind({ methods }, 'new'), true);
  assert.strictEqual(d.oneKind({ methods }, 'current'), false);
  assert.strictEqual(d.oneKind({ methods }, 'nope'), false);
  assert.strictEqual(d.oneKind({}, 'new'), false);
});

test('methodTraitsFor: the neutral traits of a directory\'s method, never its name', { skip: needs('current', 'new') }, async () => {
  const { orch, pendingQuestions } = setup();
  const cwd = tmpDir();
  assert.deepStrictEqual(orch.methodTraitsFor(cwd), { oneSessionKind: false });
  const p = orch.openCli({ cwd, engine: 'cli', askMethod: true });
  reply(pendingQuestions, [{ id: 'mode', answer: 'Orchestrator CLI' }, { id: 'method', answer: 'new' }]);
  await p;
  assert.strictEqual(orch.methodFor(cwd), 'new');
  assert.deepStrictEqual(orch.methodTraitsFor(cwd), { oneSessionKind: true });
  assert.deepStrictEqual(orch.methodTraitsFor(tmpDir()), { oneSessionKind: false });
});
