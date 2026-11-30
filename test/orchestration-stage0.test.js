// Session settings in the orchestration (src/orchestration.js, src/session-prefs.js,
// src/session-methods.js): "done needs verified" per method, the second start in a
// directory that already has a running session, persistFolderTotals, and the
// registry's `prefs` member. A fake session manager stands in for the PTYs.
//
//   node --test test/orchestration-stage0.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const CORE = path.join(__dirname, '..');
const { createSessionPrefs } = require('../src/session-prefs');
const { createMethods } = require('../src/session-methods');
const { needs } = require('./session-methods-present');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function tmpDir(prefix = 'vistaclair-stage0-') {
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
      if (opts.hidden != null) s.hidden = opts.hidden;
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
  const dataHome = tmpDir('vistaclair-stage0-home-');
  const prefs = createSessionPrefs(dataHome);
  const orch = createOrchestration({
    mgr, pendingQuestions, coreRoot: CORE, dataHome, broadcaster, control, sessionPrefs: prefs,
    credentials: () => ({ apiKey: true, subscription: false }),
    models: () => [],
    pushDebounceMs: 20, relayFallbackMs: 40,
  });
  return { mgr, orch, broadcasts, pendingQuestions, dataHome, prefs, store: path.join(dataHome, 'data', 'launch-methods.json') };
}

function reply(pendingQuestions, entries) {
  const [entry] = pendingQuestions.values();
  assert.ok(entry, 'a question is pending');
  entry.resolve(entries.map(e => ({ question: 'x', ...e })));
}

const asks = (broadcasts) => broadcasts.filter(m => m.type === 'ask:question');
const formOf = (broadcasts) => asks(broadcasts).at(-1).forms[0].formData;

// An orchestrator run (the given method) with one worker; its report() and run.
async function runWithWorker(ctx, method) {
  const cwd = tmpDir();
  const r = await ctx.orch.openCli({ cwd, mode: 'orchestrator', engine: 'cli', isolation: 'none', ...(method ? { method } : {}) });
  const orchSession = ctx.mgr.sessions.get(r.tabId);
  const stamp = orchSession.settings.orchestration;
  const isNew = ctx.orch.getRun(stamp.runId).method === 'new';
  if (isNew) ctx.orch.methodTool(orchSession.instanceId, { name: 'board', args: { action: 'domain', domain: 'work', area: 'test work' } });
  const launched = ctx.orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x', ...(isNew ? { domain: 'work', check: 'none' } : {}) });
  const worker = ctx.mgr.sessions.get(launched.tabId);
  const run = () => ctx.orch.getRun(stamp.runId);
  const report = (args) => ctx.orch.report(worker.instanceId, args);
  // A new-method worker closes its row before a done goes through (the close rule, B8).
  const closeRow = () => ctx.orch.methodTool(worker.instanceId, { name: 'board', args: { action: 'close_row', key: run().workers[0].method.row } });
  return { cwd, r, orchSession, worker, run, report, closeRow };
}

const VERIFIED_REFUSAL = 'done needs "verified": the command you ran and its result, or "none: <why>"';

// ---- B20: done needs verified ----

test('a current-method run accepts done without verified', { skip: needs('current') }, async () => {
  const ctx = setup();
  const { run, report } = await runWithWorker(ctx);
  assert.ok(!('method' in run()), 'the current method leaves no trace');
  const out = report({ status: 'done', summary: 'finished' });
  assert.strictEqual(out.ok, true);
  assert.strictEqual(run().workers[0].lastReport.status, 'done');
  assert.strictEqual(run().workers[0].lastReport.verified, '');
});

test('a new-method run refuses done without verified, and stores nothing', { skip: needs('new') }, async () => {
  const ctx = setup();
  const { run, report, closeRow } = await runWithWorker(ctx, 'new');
  assert.strictEqual(run().method, 'new');
  const before = JSON.stringify({ w: run().workers[0], events: run().events });
  for (const verified of [undefined, '', '   ', null]) {
    assert.throws(() => report({ status: 'done', summary: 'finished', verified }), (e) => e.message === VERIFIED_REFUSAL);
  }
  assert.ok(!run().workers[0].lastReport, 'no lastReport');
  assert.strictEqual(JSON.stringify({ w: run().workers[0], events: run().events }), before, 'nothing changed in run.json');
  // With a verified entry (and the row closed) it goes through.
  assert.strictEqual(closeRow().ok, true);
  assert.strictEqual(report({ status: 'done', summary: 'finished', verified: 'none: no test suite' }).ok, true);
  assert.strictEqual(run().workers[0].lastReport.verified, 'none: no test suite');
});

test('a new-method run still takes blocked and failed without verified', { skip: needs('new') }, async () => {
  const ctx = setup();
  const { run, report } = await runWithWorker(ctx, 'new');
  assert.strictEqual(report({ status: 'blocked', summary: 'waiting for the owner' }).ok, true);
  assert.strictEqual(run().workers[0].lastReport.status, 'blocked');
  assert.strictEqual(report({ status: 'failed', summary: 'tests red' }).ok, true);
});

test('the setting decides: on for current refuses, off for new accepts', { skip: needs('new') }, async () => {
  const ctx = setup();
  const neu = await runWithWorker(ctx, 'new');
  ctx.prefs.set('doneNeedsVerified', 'new', false);
  assert.strictEqual(neu.closeRow().ok, true);
  assert.strictEqual(neu.report({ status: 'done', summary: 'finished' }).ok, true);
});

test('the setting decides: on for current refuses, off for new accepts (current part)', { skip: needs('current') }, async () => {
  const ctx = setup();
  const cur = await runWithWorker(ctx);
  ctx.prefs.set('doneNeedsVerified', 'current', true);
  assert.throws(() => cur.report({ status: 'done', summary: 'finished' }), (e) => e.message === VERIFIED_REFUSAL);
});

test('the router returns the refusal as the tool error', { skip: needs('new') }, async () => {
  const ctx = setup();
  const { worker } = await runWithWorker(ctx, 'new');
  const router = ctx.orch.router();
  const layer = router.stack.find(l => l.route?.path === '/report');
  const handler = layer.route.stack[0].handle;
  const sent = [];
  await handler({ body: { instanceId: worker.instanceId, status: 'done', summary: 'finished' } }, { json: (o) => sent.push(o) });
  assert.deepStrictEqual(sent, [{ error: VERIFIED_REFUSAL }]);
});

// ---- The second start ----

// A directory with a running simple session, an orchestrator, a worker, and a session elsewhere.
function seedSessions(mgr, dir, other) {
  mgr.launchSession('tab-simple', { cwd: dir, title: 'Simple one', settings: { engine: 'cli' } });
  mgr.launchSession('tab-worker', { cwd: dir, title: 'A worker', settings: { engine: 'cli', orchestration: { role: 'worker', runId: 'r1' } } });
  mgr.launchSession('tab-elsewhere', { cwd: other, title: 'Elsewhere', settings: { engine: 'cli' } });
}

test('a manual start lists the running sessions of the directory, not workers or other directories', async () => {
  const { mgr, orch, broadcasts, pendingQuestions } = setup();
  const dir = tmpDir();
  seedSessions(mgr, dir, tmpDir());
  mgr.launchSession('tab-orch', { cwd: dir, title: 'Orch', settings: { engine: 'sdk', orchestration: { role: 'orchestrator', runId: 'r2' } } });
  mgr.launchSession('tab-hidden', { cwd: dir, title: 'Hidden', hidden: true, settings: { engine: 'cli' } });
  mgr.getOrCreate('tab-stopped').cwd = dir;   // not running
  const p = orch.openCli({ cwd: dir, engine: 'cli', askMethod: true });
  const { newCli } = formOf(broadcasts);
  assert.deepStrictEqual(newCli.running, [
    { tabId: 'tab-simple', title: 'Simple one', kind: 'simple', engine: 'cli' },
    { tabId: 'tab-orch', title: 'Orch', kind: 'orchestrator', engine: 'sdk' },
  ]);
  reply(pendingQuestions, [{ id: 'mode', answer: 'Simple CLI' }]);
  const r = await p;
  assert.ok(!('existing' in r), 'no second field without the answer');
});

test('secondStartAsk off: the form carries no running list', async () => {
  const { mgr, orch, broadcasts, pendingQuestions, prefs } = setup();
  const dir = tmpDir();
  seedSessions(mgr, dir, tmpDir());
  prefs.set('secondStartAsk', null, false);
  const p = orch.openCli({ cwd: dir, engine: 'cli', askMethod: true });
  assert.ok(!('running' in formOf(broadcasts).newCli));
  reply(pendingQuestions, [{ id: 'mode', answer: 'Simple CLI' }]);
  await p;
});

test('a directory without a running session draws no running list', async () => {
  const { mgr, orch, broadcasts, pendingQuestions } = setup();
  const dir = tmpDir();
  seedSessions(mgr, tmpDir(), tmpDir());
  const p = orch.openCli({ cwd: dir, engine: 'cli', askMethod: true });
  assert.ok(!('running' in formOf(broadcasts).newCli));
  reply(pendingQuestions, [{ id: 'mode', answer: 'Simple CLI' }]);
  await p;
});

test('answering with a running tab opens it: nothing launched, remembered or resized', async () => {
  const { mgr, orch, broadcasts, pendingQuestions, store } = setup();
  const dir = tmpDir();
  seedSessions(mgr, dir, tmpDir());
  const launched = mgr.launches.length;
  let before = 0;
  const p = orch.openCli({ cwd: dir, engine: 'cli', askMethod: true, beforeLaunch: () => { before++; } });
  assert.ok(formOf(broadcasts).newCli.running.some(r => r.tabId === 'tab-simple'));
  // The mode and method answers are irrelevant.
  reply(pendingQuestions, [{ id: 'method', answer: 'new' }, { id: 'second', answer: 'tab-simple' }]);
  assert.deepStrictEqual(await p, { tabId: 'tab-simple', existing: true });
  assert.strictEqual(mgr.launches.length, launched, 'launchSession not called');
  assert.strictEqual(before, 0, 'no beforeLaunch');
  assert.strictEqual(fs.existsSync(store), false, 'no method remembered');
});

test('a second answer naming a tab that was not offered, or is no longer running, is no open', async () => {
  const { mgr, orch, pendingQuestions } = setup();
  const dir = tmpDir();
  seedSessions(mgr, dir, tmpDir());
  let p = orch.openCli({ cwd: dir, engine: 'cli', askMethod: true });
  reply(pendingQuestions, [{ id: 'mode', answer: 'Simple CLI' }, { id: 'second', answer: 'tab-elsewhere' }]);
  let r = await p;
  assert.ok(!r.existing && r.tabId !== 'tab-elsewhere');
  p = orch.openCli({ cwd: dir, engine: 'cli', askMethod: true });
  mgr.sessions.get('tab-simple').running = false;
  reply(pendingQuestions, [{ id: 'mode', answer: 'Simple CLI' }, { id: 'second', answer: 'tab-simple' }]);
  r = await p;
  assert.ok(!r.existing, 'a session that stopped meanwhile is not opened');
});

test('answering separate launches under a fresh tab when the fixed tab is running', async () => {
  const { mgr, orch, pendingQuestions } = setup();
  const dir = tmpDir();
  mgr.launchSession('tab-fixed', { cwd: dir, title: 'Fixed', settings: { engine: 'cli' } });
  let p = orch.openCli({ cwd: dir, engine: 'cli', askMethod: true, tabId: 'tab-fixed' });
  reply(pendingQuestions, [{ id: 'mode', answer: 'Simple CLI' }, { id: 'second', answer: 'separate' }]);
  let r = await p;
  assert.notStrictEqual(r.tabId, 'tab-fixed');
  assert.strictEqual(r.tabId, mgr.launches.at(-1).tabId);
  assert.ok(/^tab-t-\d+$/.test(r.tabId));
  assert.strictEqual(r.mode, 'simple');
  // Without a second answer: today's, the given tab id.
  p = orch.openCli({ cwd: dir, engine: 'cli', askMethod: true, tabId: 'tab-fixed' });
  reply(pendingQuestions, [{ id: 'mode', answer: 'Simple CLI' }]);
  r = await p;
  assert.strictEqual(r.tabId, 'tab-fixed');
});

test('a start without the form asks nothing and launches as today', async () => {
  const { mgr, orch, broadcasts } = setup();
  const dir = tmpDir();
  seedSessions(mgr, dir, tmpDir());
  const r = await orch.openCli({ cwd: dir, mode: 'simple', engine: 'cli', tabId: 'tab-simple' });
  assert.strictEqual(asks(broadcasts).length, 0);
  assert.strictEqual(r.tabId, 'tab-simple');
  const r2 = await orch.openCli({ cwd: dir, mode: 'orchestrator', engine: 'sdk', auth: 'apikey', isolation: 'none' });
  assert.strictEqual(asks(broadcasts).length, 0);
  assert.strictEqual(r2.mode, 'orchestrator');
});

// ---- persistFolderTotals ----

const status = (sessId, costUsd, apiUsd) => JSON.stringify({ sessId, ts: 1, ev: { platform: { kind: 'status', state: 'busy', costUsd, ...(apiUsd ? { apiUsd } : {}) } } }) + '\n';
const SESS = '11111111-2222-3333-4444-555555555555';

test('persistFolderTotals keeps a member folder\'s totals in run.json, for the deleted folder too', async () => {
  const ctx = setup();
  const { run, worker } = await runWithWorker(ctx);
  const w = run().workers[0];
  assert.ok(w.sessionDir, 'the worker has a folder');
  fs.mkdirSync(w.sessionDir, { recursive: true });
  fs.writeFileSync(path.join(w.sessionDir, 'transcript.jsonl'), status(SESS, 2.5, 4));
  const out = ctx.orch.persistFolderTotals(w.sessionDir);
  assert.deepStrictEqual(out, { runId: run().runId, member: w.name, costUsd: 2.5, apiUsd: 4 });
  const onDisk = JSON.parse(fs.readFileSync(path.join(run().runDir, 'run.json'), 'utf8'));
  assert.strictEqual(onDisk.workers[0].costUsd, 2.5);
  assert.strictEqual(onDisk.workers[0].apiUsd, 4);
  // The folder is deleted: the API-equivalent cost stays.
  worker.running = false;
  fs.rmSync(w.sessionDir, { recursive: true, force: true });
  assert.strictEqual(ctx.orch.describeRun(run()).workers[0].apiCost, 4);
  // A lower folder total never lowers the stored one.
  fs.mkdirSync(w.sessionDir, { recursive: true });
  fs.writeFileSync(path.join(w.sessionDir, 'transcript.jsonl'), status(SESS, 1, 1));
  const again = ctx.orch.persistFolderTotals(w.sessionDir);
  assert.strictEqual(again.costUsd, 2.5);
  assert.strictEqual(again.apiUsd, 4);
});

test('persistFolderTotals: the orchestrator folder, an unknown folder', async () => {
  const ctx = setup();
  const { run } = await runWithWorker(ctx);
  const dir = run().orchestratorDir || run().runDir;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), status(SESS, 7, 9));
  const out = ctx.orch.persistFolderTotals(dir);
  assert.deepStrictEqual(out, { runId: run().runId, member: 'orchestrator', costUsd: 7, apiUsd: 9 });
  assert.strictEqual(run().orchestratorCost, 7);
  assert.strictEqual(run().orchestratorApiUsd, 9);
  assert.strictEqual(ctx.orch.persistFolderTotals(tmpDir()), null);
  assert.strictEqual(ctx.orch.persistFolderTotals(null), null);
});

// ---- The registry ----

test('the registry fills prefs with the method name; current and new carry theirs', () => {
  const methods = createMethods({ dataHome: tmpDir(), coreRoot: CORE, ownDir: path.join(tmpDir(), 'none'), env: {} });
  const given = { name: 'fixture', label: 'F', detail: 'd', oneSessionKind: false };
  assert.strictEqual(methods.register(given), true);
  assert.strictEqual(methods.of('fixture').prefs, 'fixture');
  assert.ok(!('prefs' in given), 'the given object is not changed');
  assert.throws(() => methods.register({ name: 'bad', label: 'F', detail: 'd' }), /missing \[oneSessionKind\]/);
  assert.throws(() => methods.register({ ...given, name: 'bad2', prefs: 5 }), /prefs must be a string/);
});

test('the registry fills prefs with the method name; current and new carry theirs (current part)', { skip: needs('current') }, () => {
  const { orch } = setup();
  assert.strictEqual(orch.methodFor(tmpDir()), 'current');
  const src = fs.readFileSync(path.join(CORE, 'src', 'orchestration.js'), 'utf8');
  assert.match(src, /name: 'current'[^}]*prefs: 'current'/);
});

test('the registry fills prefs with the method name; current and new carry theirs (new part)', { skip: needs('new') }, () => {
  assert.strictEqual(require('../src/method-new').prefs, 'new');
});

// --- public/new-cli.js (no DOM: its pure helpers) ---

function dialogApi() {
  const vm = require('vm');
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(CORE, 'public', 'new-cli.js'), 'utf8'), ctx);
  return ctx.window.newCliDialog;
}

const DIALOG_LABELS = { mode: { simple: 'Simple CLI', orchestrator: 'Orchestrator CLI' }, auth: { apikey: 'API key', subscription: 'Claude subscription' } };
const plainJson = (v) => JSON.parse(JSON.stringify(v));

test('new-cli.js: secondOptions is empty without running sessions', () => {
  const d = dialogApi();
  assert.deepStrictEqual(plainJson(d.secondOptions({})), []);
  assert.deepStrictEqual(plainJson(d.secondOptions(null)), []);
  assert.deepStrictEqual(plainJson(d.secondOptions({ running: [] })), []);
});

test('new-cli.js: secondOptions for one and for two running sessions', () => {
  const d = dialogApi();
  const one = plainJson(d.secondOptions({ running: [{ tabId: 'tab-1', title: 'shop', kind: 'orchestrator', engine: 'sdk' }] }));
  assert.strictEqual(one.length, 2);
  assert.strictEqual(one[0].value, 'tab-1');
  assert.strictEqual(one[0].label, 'Open the running one');
  assert.ok(one[0].detail.includes('shop'));
  assert.deepStrictEqual(one[1], { value: 'separate', label: 'Start a separate one' });

  const two = plainJson(d.secondOptions({ running: [
    { tabId: 'tab-1', title: 'shop', kind: 'orchestrator', engine: 'sdk' },
    { tabId: 'tab-2', title: 'blog', kind: 'simple', engine: 'cli' },
  ] }));
  assert.deepStrictEqual(two.map(o => o.value), ['tab-1', 'tab-2', 'separate']);
  assert.strictEqual(two[0].label, 'Open “shop” (orchestrator, Agent SDK)');
  assert.strictEqual(two[1].label, 'Open “blog” (simple, terminal)');
  assert.strictEqual(two[2].label, 'Start a separate one');
});

test('new-cli.js: answerOf without second is unchanged; with second it sits before method', () => {
  const d = dialogApi();
  const base = { mode: 'orchestrator', engine: 'sdk', auth: 'apikey', model: 'opus[1m]', map: {}, method: 'new' };
  const without = plainJson(d.answerOf(base, DIALOG_LABELS));
  assert.deepStrictEqual(plainJson(d.answerOf({ ...base, second: null }, DIALOG_LABELS)), without);
  assert.ok(!without.some(a => a.id === 'second'));

  for (const second of ['tab-1', 'separate']) {
    const withSecond = plainJson(d.answerOf({ ...base, second }, DIALOG_LABELS));
    assert.strictEqual(withSecond.length, without.length + 1);
    assert.deepStrictEqual(withSecond[withSecond.length - 2], { id: 'second', question: 'Second start', answer: second });
    assert.deepStrictEqual(withSecond[withSecond.length - 1], { id: 'method', question: 'Method', answer: 'new' });
    assert.deepStrictEqual(withSecond.filter(a => a.id !== 'second'), without);
  }
});
