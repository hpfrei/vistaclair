'use strict';
// M6a: what the run board's route (GET /api/orchestration/run) and list_workers show of a run of
// the new method, and the owner's edits of its board (POST /api/orchestration/method-action).
// A run of the current method answers as before (test/fixtures/method-new-view-current.json).
// Nothing here spawns `claude`: a fake session manager stands in for the PTYs.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { createLogin } = require('../src/login');
const { createAuth } = require('../src/auth');
const { createSessionTokens, scopesFor } = require('../src/session-tokens');
const { capture } = require('./fixtures/method-new-view-capture');
const { needs } = require('./session-methods-present');

const CORE = path.join(__dirname, '..');
const FIXTURE = path.join(__dirname, 'fixtures', 'method-new-view-current.json');
const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function tmpDir(prefix = 'vc-view-') {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

// A fake session manager in place of the PTYs (as test/method-new-tool.test.js).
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
    // As src/cli-sessions.js has them.
    getBySessId(sessId) {
      for (const s of sessions.values()) if (sessId && s.sessId === sessId) return s;
      return null;
    },
    sessionDirOf(sessId) {
      const live = mgr.getBySessId(sessId);
      return live ? live.getSettings().sessionDir || null : mgr.findSaved(sessId)?.settings?.sessionDir || null;
    },
    broadcastTabs() {},
    noteSessionState() {},
  };
  return mgr;
}

function makeOrch() {
  const mgr = fakeMgr();
  // `sent`: every message broadcast, in order.
  const sent = [];
  const broadcaster = { sent, broadcast(m) { sent.push(m); } };
  const { createOrchestration } = require('../src/orchestration');
  const { createSessionControl } = require('../src/session-control');
  const control = createSessionControl({ mgr, broadcaster, finalizeDelayMs: 5, interruptSettleMs: 5 });
  const orch = createOrchestration({
    mgr, pendingQuestions: new Map(), coreRoot: CORE, dataHome: tmpDir('vc-view-home-'),
    broadcaster, control,
    credentials: () => ({ apiKey: true, subscription: false }),
    models: () => [],
    pushDebounceMs: 20, relayFallbackMs: 40,
  });
  return { mgr, orch, sent };
}

// An orchestrator run (isolation none) in `root` (a temp dir outside the repo); `method`: 'new' or none (current).
async function openRun({ mgr, orch }, { root = tmpDir(), method = null } = {}) {
  const r = await orch.openCli({ cwd: root, mode: 'orchestrator', engine: 'cli', isolation: 'none', ...(method ? { method } : {}) });
  const session = mgr.sessions.get(r.tabId);
  const stamp = session.settings.orchestration;
  const runFile = path.join(stamp.runDir, 'run.json');
  const patchWorker = (id, fn) => {
    const run = JSON.parse(fs.readFileSync(runFile, 'utf8'));
    fn(run.workers.find(w => w.id === id));
    fs.writeFileSync(runFile, JSON.stringify(run, null, 2));
  };
  return {
    root, session, stamp, iid: session.instanceId, runId: stamp.runId,
    run: () => JSON.parse(fs.readFileSync(runFile, 'utf8')),
    // The worker's `method` is written by a later package; simulated in run.json.
    setWorkerMethod(id, m) { patchWorker(id, (w) => { w.method = m; }); },
    setContextPeak(id, n) { patchWorker(id, (w) => { w.contextPeak = n; }); },
    worker(title, m) {
      const isNew = this.run().method === 'new';
      if (isNew) orch.methodTool(session.instanceId, { name: 'board', args: { action: 'domain', domain: 'work', area: 'test work' } });
      const w = orch.launchWorker(session.instanceId, { title, task: 'x', isolation: 'none', ...(isNew ? { domain: 'work', check: 'none' } : {}) });
      const ws = mgr.sessions.get(w.tabId);
      const id = JSON.parse(fs.readFileSync(runFile, 'utf8')).workers.find(x => x.tabId === w.tabId || x.name === w.worker).id;
      if (m) this.setWorkerMethod(id, m);
      return { id, iid: ws.instanceId, tabId: w.tabId, session: ws };
    },
  };
}

// Every file under `dir` with its content ({} when absent): a refused call leaves it equal.
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f); else out[path.relative(dir, f)] = fs.readFileSync(f, 'utf8');
    }
  };
  walk(dir);
  return out;
}
const boardDir = (root) => path.join(root, '.cli_sessions');
const snap = (root) => snapshot(boardDir(root));

// A route's whole handler chain, as express runs it (a handler answers or calls next).
function chain(orch, method, route, req) {
  return new Promise((resolve, reject) => {
    const layer = orch.router().stack.find(l => l.route?.path === route && l.route.methods[method]);
    const res = { code: 200, status(c) { this.code = c; return this; }, json(x) { resolve({ status: this.code, json: x }); } };
    const stack = layer.route.stack;
    let i = 0;
    const next = (err) => {
      if (err) return reject(err);
      const h = stack[++i];
      if (!h) return reject(new Error('the chain ended without an answer'));
      return h.handle(req, res, next);
    };
    stack[0].handle(req, res, next);
  });
}
const viaRouter = async (orch, route, body) => (await chain(orch, 'post', route, { body })).json;
const getRun = async (orch, runId) => (await chain(orch, 'get', '/run', { query: { runId } })).json;
const act = (orch, o, body) => viaRouter(orch, '/method-action', { runId: o.runId, ...body });
const board = (orch, o, args) => viaRouter(orch, '/method-tool', { instanceId: o.iid, name: 'board', args });
const recordsOf = (root) => JSON.parse(fs.readFileSync(path.join(boardDir(root), 'records.json'), 'utf8'));
const readText = (root, ...p) => fs.readFileSync(path.join(boardDir(root), ...p), 'utf8');

// An orchestrator and a domain 'work' (the ground of the rows below).
async function newRun(c, opts) {
  const o = await openRun(c, { method: 'new', ...opts });
  assert.strictEqual((await board(c.orch, o, { action: 'domain', domain: 'work', area: 'The work area', files: ['src/a.js'] })).ok, true);
  return o;
}

// --- a: GET /run of a new run ---

test('GET /run, new run: todoText is BOARD.md, never the TODO.md placeholder, before and after a write', async () => {
  const c = makeOrch();
  const o = await openRun(c, { method: 'new' });
  const first = await getRun(c.orch, o.runId);
  assert.strictEqual(typeof first.todoText, 'string');
  assert.ok(first.todoText.length > 0);
  assert.ok(!first.todoText.includes('(TODO.md missing)'), first.todoText);
  assert.strictEqual(first.method, 'new');
  assert.deepStrictEqual(first.domains, []);
  assert.strictEqual(fs.existsSync(boardDir(o.root)), false, 'a read creates nothing');

  assert.strictEqual((await board(c.orch, o, { action: 'row', key: 'r1', title: 'Findable row' })).ok, true);
  const after = await getRun(c.orch, o.runId);
  assert.strictEqual(after.todoText, readText(o.root, 'BOARD.md'));
  assert.match(after.todoText, /Findable row/);
  assert.ok(!after.todoText.includes('(TODO.md missing)'));
});

test('GET /run, new run: board, domains (sorted, checkMe), workers and the keys that replace todo / notes', async () => {
  const c = makeOrch();
  const o = await openRun(c, { method: 'new' });
  const w = o.worker('w', { domain: 'work', row: 'r1' });
  const call = async (args) => { const r = await board(c.orch, o, args); assert.strictEqual(r.ok, true, JSON.stringify(r)); return r; };
  await call({ action: 'domain', domain: 'zeta', area: 'Last area', files: ['z.js'] });
  await call({ action: 'row', key: 'r1', title: 'One', owner: 'work', touches: ['zeta'], check: 'run it', state: 'doing', task: 'do the first thing' });
  await call({ action: 'row', key: 'r2', title: 'Two', owner: 'zeta' });
  await call({ action: 'close_row', key: 'r2', look: 'open the page' });
  await call({ action: 'decision', key: 'd1', text: 'use X', source: 'owner chat' });
  await call({ action: 'item', key: 'q1', question: 'Which colour?', blocks: ['r1'] });
  await call({ action: 'note', text: 'orchestrator resume note' });
  fs.writeFileSync(path.join(o.root, 'changed.js'), 'x');
  fs.writeFileSync(path.join(o.root, 'quiet.js'), 'x');
  await call({ action: 'entry', domain: 'work', key: 'e1', text: 'entry one', source: 'changed.js' });
  await call({ action: 'entry', domain: 'work', key: 'e2', text: 'entry two', source: 'quiet.js' });
  await call({ action: 'entry', domain: 'work', key: 'e3', text: 'entry three', source: 'board d1' });
  const future = new Date(Date.now() + 3600 * 1000);
  const past = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(path.join(o.root, 'changed.js'), future, future);
  fs.utimesSync(path.join(o.root, 'quiet.js'), past, past);
  o.setContextPeak(w.id, 123456);

  const a = await getRun(c.orch, o.runId);
  assert.strictEqual(a.method, 'new');
  assert.strictEqual(a.boardFile, path.join(o.root, '.cli_sessions', 'BOARD.md'));
  assert.ok(path.isAbsolute(a.boardFile));
  assert.ok(!('todo' in a) && !('notes' in a), Object.keys(a).join());
  assert.strictEqual(a.todoText, readText(o.root, 'BOARD.md'));

  const b = a.board;
  assert.strictEqual(b.file, a.boardFile);
  assert.deepStrictEqual(b.rows.map((r) => r.key), ['r1']);
  const r1 = b.rows[0];
  assert.deepStrictEqual({ ...r1, at: typeof r1.at }, {
    key: 'r1', title: 'One', owner: 'work', touches: ['zeta'], check: 'run it', state: 'doing', task: 'do the first thing', note: '', at: 'string',
  });
  assert.deepStrictEqual(b.decisions.map((d) => [d.key, d.text, d.source]), [['d1', 'use X', 'owner chat']]);
  assert.deepStrictEqual(b.items.map((i) => [i.key, i.question, i.blocks]), [['q1', 'Which colour?', ['r1']]]);
  assert.deepStrictEqual(b.look.map((l) => [l.row, l.what]), [['r2', 'open the page']]);
  assert.strictEqual(typeof b.look[0].closedAt, 'string');
  assert.strictEqual(b.note, 'orchestrator resume note');

  assert.ok(Array.isArray(a.domains));
  assert.deepStrictEqual(a.domains.map((d) => d.name), ['work', 'zeta']);
  const work = a.domains[0];
  assert.strictEqual(work.area, 'test work');
  assert.strictEqual(work.file, path.join(o.root, '.cli_sessions', 'domains', 'work.md'));
  assert.deepStrictEqual(work.entries.map((e) => [e.key, e.text, e.source, e.checkMe]), [
    ['e1', 'entry one', 'changed.js', true],
    ['e2', 'entry two', 'quiet.js', false],
    ['e3', 'entry three', 'board d1', false],
  ]);
  assert.strictEqual(a.domains[1].area, 'Last area');
  assert.deepStrictEqual(a.domains[1].files, ['z.js']);
  assert.deepStrictEqual(a.domains[1].entries, []);

  assert.strictEqual(a.workers.length, 1);
  const wk = a.workers[0];
  assert.strictEqual(wk.id, w.id);
  assert.strictEqual(wk.domain, 'work');
  assert.strictEqual(wk.row, 'r1');
  assert.strictEqual(wk.contextPeak, 123456);
  for (const k of ['todo', 'notes', 'progress']) assert.ok(!(k in wk), `${k} is gone from a worker of a new run`);
  for (const k of ['cost', 'lastReport', 'state', 'brief', 'lastActivityAt', 'live']) assert.ok(k in wk, `${k} stays`);
});

test('GET /run, new run: a launched worker shows its domain; one without a recorded method carries domain and row as null, and no contextPeak key until one is recorded', async () => {
  const c = makeOrch();
  const o = await newRun(c);
  const w = o.worker('free', null);
  const launched = (await getRun(c.orch, o.runId)).workers.find((x) => x.id === w.id);
  assert.strictEqual(launched.domain, 'work', 'the launch recorded the worker\'s domain');
  assert.ok('row' in launched);
  o.setWorkerMethod(w.id, undefined);
  const wk = (await getRun(c.orch, o.runId)).workers.find((x) => x.id === w.id);
  assert.strictEqual(wk.domain, null);
  assert.strictEqual(wk.row, null);
  assert.ok(!('contextPeak' in wk));
  for (const k of ['todo', 'notes', 'progress']) assert.ok(!(k in wk), k);
});

// --- b: a run of the current method is unchanged ---

test('current run: the run board\'s answer and list_workers equal the fixture made before the view points', { skip: needs('current') }, async () => {
  const want = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  const got = await capture(CORE);
  assert.deepStrictEqual(Object.keys(got), Object.keys(want));
  for (const k of Object.keys(want)) assert.deepStrictEqual(got[k], want[k], `${k} differs from the fixture`);
  // What the fixture holds: the TODO.md of the orchestrator's folder, its paths, the old list_workers note.
  assert.match(want.run.todoText, /\| t1 \| Parse files/);
  assert.match(want.run.todo, /TODO\.md$/);
  assert.match(want.run.workers[0].notes, /NOTES\.md$/);
  assert.ok('progress' in want.run.workers[0]);
  assert.match(want.list.note, /paths of TODO\.md and NOTES\.md/);
  assert.ok(!('boardFile' in want.run) && !('boardFile' in want.list));
  assert.ok(!('contextPeak' in want.run.workers[0]));
});

test('current run: a recorded contextPeak is the only difference in the answers', { skip: needs('current') }, async () => {
  const want = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  const got = await capture(CORE, { peak: 4242 });
  assert.strictEqual(got.run.workers[0].contextPeak, 4242);
  assert.strictEqual(got.listAll.detail[0].contextPeak, 4242);
  assert.strictEqual(got.listOne.detail[0].contextPeak, 4242);
  delete got.run.workers[0].contextPeak;
  delete got.listAll.detail[0].contextPeak;
  delete got.listOne.detail[0].contextPeak;
  assert.deepStrictEqual(got, want);
});

// --- c: the owner's actions ---

test('owner actions: row create and patch, close_row with look, looked', async () => {
  const c = makeOrch();
  const o = await newRun(c);
  const r = await act(c.orch, o, { action: 'row', key: 'r1', title: 'One', owner: 'work', state: 'open', task: 'the task' });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(Array.isArray(r.rendered) && r.rendered.some((f) => /BOARD\.md$/.test(f)), JSON.stringify(r.rendered));
  assert.deepStrictEqual(recordsOf(o.root).rows.map((x) => [x.key, x.title, x.state, x.task]), [['r1', 'One', 'open', 'the task']]);
  assert.match(readText(o.root, 'BOARD.md'), /One/);

  const p = await act(c.orch, o, { action: 'row', key: 'r1', state: 'half done' });
  assert.strictEqual(p.ok, true, JSON.stringify(p));
  const row = recordsOf(o.root).rows[0];
  assert.deepStrictEqual([row.title, row.state, row.task], ['One', 'half done', 'the task'], 'a patch keeps the other fields');
  assert.match(readText(o.root, 'BOARD.md'), /half done/);

  const cl = await act(c.orch, o, { action: 'close_row', key: 'r1', look: 'open the settings page' });
  assert.strictEqual(cl.ok, true, JSON.stringify(cl));
  assert.ok(Array.isArray(cl.rendered));
  assert.deepStrictEqual(recordsOf(o.root).rows, []);
  assert.deepStrictEqual(recordsOf(o.root).look.map((l) => [l.row, l.what]), [['r1', 'open the settings page']]);
  assert.match(readText(o.root, 'BOARD.md'), /open the settings page/);
  const seen = await getRun(c.orch, o.runId);
  assert.deepStrictEqual(seen.board.look.map((l) => l.row), ['r1']);

  const lk = await act(c.orch, o, { action: 'looked', key: 'r1' });
  assert.strictEqual(lk.ok, true, JSON.stringify(lk));
  assert.ok(Array.isArray(lk.rendered));
  assert.deepStrictEqual(recordsOf(o.root).look, []);
  assert.ok(!readText(o.root, 'BOARD.md').includes('open the settings page'));
});

test('owner actions: decision (source defaults to owner), remove_decision', async () => {
  const c = makeOrch();
  const o = await newRun(c);
  const d = await act(c.orch, o, { action: 'decision', key: 'd1', text: 'Use the blue theme' });
  assert.strictEqual(d.ok, true, JSON.stringify(d));
  assert.ok(Array.isArray(d.rendered));
  const rec = recordsOf(o.root).decisions;
  assert.deepStrictEqual(rec.map((x) => [x.key, x.text, x.source]), [['d1', 'Use the blue theme', 'owner']]);
  assert.match(readText(o.root, 'BOARD.md'), /Use the blue theme/);

  const d2 = await act(c.orch, o, { action: 'decision', key: 'd2', text: 'Keep the logo', source: 'chat 4' });
  assert.strictEqual(d2.ok, true, JSON.stringify(d2));
  assert.deepStrictEqual(recordsOf(o.root).decisions.map((x) => [x.key, x.source]), [['d1', 'owner'], ['d2', 'chat 4']]);

  const rm = await act(c.orch, o, { action: 'remove_decision', key: 'd1' });
  assert.strictEqual(rm.ok, true, JSON.stringify(rm));
  assert.ok(Array.isArray(rm.rendered));
  assert.deepStrictEqual(recordsOf(o.root).decisions.map((x) => x.key), ['d2']);
  assert.ok(!readText(o.root, 'BOARD.md').includes('Use the blue theme'));
  assert.match(readText(o.root, 'BOARD.md'), /Keep the logo/);
});

test('owner actions: remove_entry takes it out of records.json and domains/<d>.md', async () => {
  const c = makeOrch();
  const o = await newRun(c);
  for (const [k, t] of [['e1', 'first fact'], ['e2', 'second fact']]) {
    assert.strictEqual((await board(c.orch, o, { action: 'entry', domain: 'work', key: k, text: t })).ok, true);
  }
  assert.match(readText(o.root, 'domains', 'work.md'), /first fact/);
  const r = await act(c.orch, o, { action: 'remove_entry', domain: 'work', key: 'e1' });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(Array.isArray(r.rendered) && r.rendered.some((f) => /work\.md$/.test(f)), JSON.stringify(r.rendered));
  assert.deepStrictEqual(recordsOf(o.root).domains.work.entries.map((e) => e.key), ['e2']);
  assert.ok(!readText(o.root, 'domains', 'work.md').includes('first fact'));
  assert.match(readText(o.root, 'domains', 'work.md'), /second fact/);
  const gone = await act(c.orch, o, { action: 'remove_entry', domain: 'work', key: 'e1' });
  assert.ok(gone.error, 'an entry that is not there is refused');
});

test('owner actions: a refusal of the library answers error, op, collection and keys, and writes nothing', async () => {
  const c = makeOrch();
  const o = await newRun(c);
  assert.strictEqual((await act(c.orch, o, { action: 'decision', key: 'd1', text: 'one' })).ok, true);
  const before = snap(o.root);
  const r = await act(c.orch, o, { action: 'remove_decision', key: 'nope' });
  assert.ok(r.error, JSON.stringify(r));
  assert.strictEqual(r.op, 'decision.remove');
  assert.strictEqual(r.collection, 'decisions');
  assert.deepStrictEqual(r.keys, ['d1']);
  assert.deepStrictEqual(snap(o.root), before);
});

// --- d: the limits apply to the owner ---

test('owner actions: a decision over its limit is refused (shorten or replace) and the records stay', async () => {
  const c = makeOrch();
  const o = await newRun(c);
  assert.strictEqual((await act(c.orch, o, { action: 'decision', key: 'd1', text: 'short' })).ok, true);
  const before = snap(o.root);
  const r = await act(c.orch, o, { action: 'decision', key: 'd2', text: 'x'.repeat(301) });
  assert.match(r.error, /shorten or replace \(301 of 300\)/);
  assert.ok(!r.rendered);
  assert.deepStrictEqual(snap(o.root), before);
  const same = await act(c.orch, o, { action: 'decision', key: 'd1', text: 'x'.repeat(301) });
  assert.match(same.error, /shorten or replace \(301 of 300\)/);
  assert.deepStrictEqual(snap(o.root), before);
});

test('owner actions: a 41st open row is refused (merge or remove one first) with the keys', async () => {
  const c = makeOrch();
  const o = await newRun(c);
  for (let i = 1; i <= 40; i++) assert.strictEqual((await act(c.orch, o, { action: 'row', key: `r${i}`, title: `Row ${i}` })).ok, true, `row ${i}`);
  const before = snap(o.root);
  const r = await act(c.orch, o, { action: 'row', key: 'r41', title: 'Row 41' });
  assert.match(r.error, /merge or remove one first \(40 of 40\)/);
  assert.strictEqual(r.collection, 'rows');
  assert.strictEqual(r.keys.length, 40);
  assert.ok(r.keys.includes('r1') && r.keys.includes('r40'));
  assert.deepStrictEqual(snap(o.root), before);
  // The same key still replaces, and closing one makes room.
  assert.strictEqual((await act(c.orch, o, { action: 'row', key: 'r40', title: 'Renamed' })).ok, true);
  assert.strictEqual((await act(c.orch, o, { action: 'close_row', key: 'r1' })).ok, true);
  assert.strictEqual((await act(c.orch, o, { action: 'row', key: 'r41', title: 'Row 41' })).ok, true);
});

// --- e: a current run, an unknown run ---

const ACTIONS = [
  { action: 'row', key: 'r1', title: 'One' },
  { action: 'close_row', key: 'r1', look: 'look here' },
  { action: 'decision', key: 'd1', text: 'use X' },
  { action: 'remove_decision', key: 'd1' },
  { action: 'remove_entry', domain: 'work', key: 'e1' },
  { action: 'looked', key: 'r1' },
];

test('current run: every owner action answers no such action and creates nothing', { skip: needs('current') }, async () => {
  const c = makeOrch();
  const o = await openRun(c);
  assert.strictEqual(o.run().method, undefined);
  for (const body of ACTIONS) {
    assert.deepStrictEqual(await act(c.orch, o, body), { error: 'no such action' }, body.action);
    assert.strictEqual(fs.existsSync(boardDir(o.root)), false, `${body.action} created .cli_sessions`);
  }
  assert.deepStrictEqual(await act(c.orch, o, { action: 'bogus' }), { error: 'no such action' });
  assert.deepStrictEqual(await act(c.orch, o, {}), { error: 'no such action' });
});

test('an unknown run id answers run not found, with every action and none', async () => {
  const c = makeOrch();
  const o = await newRun(c);
  const before = snap(o.root);
  for (const body of ACTIONS) assert.deepStrictEqual(await viaRouter(c.orch, '/method-action', { runId: 'ffffff', ...body }), { error: 'run not found' }, body.action);
  assert.deepStrictEqual(await viaRouter(c.orch, '/method-action', { ...ACTIONS[0] }), { error: 'run not found' });
  assert.deepStrictEqual(await viaRouter(c.orch, '/method-action', {}), { error: 'run not found' });
  assert.deepStrictEqual(snap(o.root), before);
});

// --- f: body keys ---

test('a key the action does not take is refused, naming what it takes; nothing is written', async () => {
  const c = makeOrch();
  const o = await newRun(c);
  assert.strictEqual((await act(c.orch, o, { action: 'decision', key: 'd1', text: 'one' })).ok, true);
  const before = snap(o.root);
  for (const extra of [{ instanceId: o.iid }, { bogus: 1 }, { role: 'worker' }, { launchDir: '/tmp/elsewhere' }, { root: '/tmp/elsewhere' }]) {
    const name = Object.keys(extra)[0];
    const r = await act(c.orch, o, { action: 'decision', key: 'd2', text: 'two', ...extra });
    assert.match(r.error, new RegExp(`"${name}"`), name);
    assert.match(r.error, /decision takes: key, text, source/, name);
    assert.ok(!r.rendered);
  }
  const rowBad = await act(c.orch, o, { action: 'row', key: 'r1', text: 'wrong field' });
  assert.match(rowBad.error, /"text"/);
  assert.match(rowBad.error, /row takes: key, title, owner, touches, check, state, task/);
  const closeBad = await act(c.orch, o, { action: 'close_row', key: 'r1', title: 'x' });
  assert.match(closeBad.error, /close_row takes: key, look/);
  assert.deepStrictEqual(snap(o.root), before);
});

test('an unknown or missing action is refused and nothing is written', async () => {
  const c = makeOrch();
  const o = await newRun(c);
  const before = snap(o.root);
  for (const body of [{ action: 'nuke' }, { action: 'row.put', key: 'r1' }, { action: 'domain', domain: 'x' }, { action: 'remove', kind: 'row', key: 'r1' }, {}, { action: 7 }, { action: '__proto__' }]) {
    const r = await act(c.orch, o, body);
    assert.match(r.error, /action: one of row, close_row, decision, remove_decision, remove_entry, remove_tool, remove_domain_note, looked/, JSON.stringify(body));
  }
  assert.deepStrictEqual(snap(o.root), before);
});

// --- g: only the owner ---

async function startGate(t, orch) {
  const dataHome = tmpDir('vc-view-gate-');
  const tokens = createSessionTokens();
  const login = createLogin({ dataHome, log: { error() {}, log() {} } });
  const owner = 'owner-' + crypto.randomBytes(16).toString('hex');
  const auth = createAuth({ authToken: owner, login, sessionTokens: tokens });
  const app = express();
  app.set('trust proxy', 'loopback');
  app.use(express.json());
  app.use(auth.gateMiddleware({ isAuthExempt: () => false, log() {} }));
  app.use('/api/orchestration', orch.router());
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }));
  return { port: server.address().port, tokens, owner };
}

function httpCall(port, p, { headers = {}, body } = {}) {
  const payload = JSON.stringify(body || {});
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: p, method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...headers },
    }, (res) => {
      let data = '';
      res.on('data', (d) => { data += d; });
      res.on('end', () => { let json = null; try { json = JSON.parse(data); } catch {} resolve({ status: res.statusCode, json, text: data }); });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const MA = '/api/orchestration/method-action';
const MT = '/api/orchestration/method-tool';
const S = (token) => ({ 'x-vistaclair-session': token });
const tokenFor = (g, iid, role) => g.tokens.mint(iid, { scopes: scopesFor({ orchestration: { role } }) });

test('gate: a session token (worker, orchestrator, plain) or no credential gets 401 on method-action; the owner gets through', async (t) => {
  const c = makeOrch();
  const o = await newRun(c);
  const w = o.worker('w', { domain: 'work', row: 'r1' });
  const g = await startGate(t, c.orch);
  const wTok = tokenFor(g, w.iid, 'worker');
  const oTok = tokenFor(g, o.iid, 'orchestrator');
  const plain = g.tokens.mint('cli-plain');
  const body = { runId: o.runId, action: 'decision', key: 'd1', text: 'written by the owner only' };
  const before = snap(o.root);

  const none = await httpCall(g.port, MA, { body });
  assert.strictEqual(none.status, 401);
  const bad = await httpCall(g.port, MA, { headers: S('vcs_nope'), body });
  assert.strictEqual(bad.status, 401);
  for (const [what, tok] of [['worker', wTok], ['orchestrator', oTok], ['plain session', plain]]) {
    const r = await httpCall(g.port, MA, { headers: S(tok), body });
    assert.strictEqual(r.status, 401, `${what} token: ${r.text}`);
    assert.ok(!r.text.includes('rendered'), what);
    assert.deepStrictEqual(snap(o.root), before, `${what} token wrote`);
  }
  assert.ok(!JSON.stringify(snap(o.root)).includes('written by the owner only'));

  // The 401 is the route, not a dead token: the worker's token still reaches /method-tool.
  const list = await httpCall(g.port, MT, { headers: S(wTok), body: {} });
  assert.strictEqual(list.status, 200);
  assert.deepStrictEqual(list.json.tools.map((x) => x.name), ['board']);
  const read = await httpCall(g.port, MT, { headers: S(wTok), body: { name: 'board', args: { action: 'read' } } });
  assert.strictEqual(read.status, 200);
  assert.strictEqual(read.json.ok, true);

  const ok = await httpCall(g.port, MA, { headers: { authorization: `Bearer ${g.owner}` }, body });
  assert.strictEqual(ok.status, 200, ok.text);
  assert.strictEqual(ok.json.ok, true, ok.text);
  assert.ok(Array.isArray(ok.json.rendered));
  assert.deepStrictEqual(recordsOf(o.root).decisions.map((d) => [d.key, d.source]), [['d1', 'owner']]);
  assert.match(readText(o.root, 'BOARD.md'), /written by the owner only/);
});

test('the route itself refuses a request that carries a session, and writes nothing', async () => {
  const c = makeOrch();
  const o = await newRun(c);
  const before = snap(o.root);
  const body = { runId: o.runId, action: 'decision', key: 'd1', text: 'sneaked in' };
  for (const vcSession of [{ instanceId: o.iid, scopes: ['session', 'run', 'orchestrator'] }, { instanceId: 'x', scopes: ['session'] }, {}]) {
    const r = await chain(c.orch, 'post', '/method-action', { body, vcSession });
    assert.strictEqual(r.status, 401);
    assert.deepStrictEqual(r.json, { error: 'Unauthorized' });
  }
  assert.deepStrictEqual(snap(o.root), before);
  // Without a session the same chain writes.
  const ok = await chain(c.orch, 'post', '/method-action', { body });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.json.ok, true);
});

// --- h: one run cannot write another ---

test('an owner action naming run A changes only A\'s records', async () => {
  const c = makeOrch();
  const a = await newRun(c);
  const b = await newRun(c);
  assert.notStrictEqual(a.root, b.root);
  assert.notStrictEqual(a.runId, b.runId);
  assert.strictEqual((await act(c.orch, b, { action: 'decision', key: 'db', text: 'belongs to B' })).ok, true);
  const bBefore = snap(b.root);
  const aBefore = snap(a.root);
  const r = await act(c.orch, a, { action: 'decision', key: 'da', text: 'belongs to A' });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.deepStrictEqual(snap(b.root), bBefore);
  assert.notDeepStrictEqual(snap(a.root), aBefore);
  assert.deepStrictEqual(recordsOf(a.root).decisions.map((d) => d.key), ['da']);
  assert.deepStrictEqual(recordsOf(b.root).decisions.map((d) => d.key), ['db']);
  // Naming B's instance or root in the body does not move the write.
  for (const extra of [{ instanceId: b.iid }, { root: b.root }, { launchDir: b.root }]) {
    const x = await act(c.orch, a, { action: 'decision', key: 'dx', text: 'steered', ...extra });
    assert.ok(x.error);
  }
  assert.deepStrictEqual(snap(b.root), bBefore);
  assert.deepStrictEqual(recordsOf(a.root).decisions.map((d) => d.key), ['da']);
  // Each run's own view shows its own board.
  assert.match((await getRun(c.orch, a.runId)).todoText, /belongs to A/);
  assert.ok(!(await getRun(c.orch, a.runId)).todoText.includes('belongs to B'));
  assert.match((await getRun(c.orch, b.runId)).todoText, /belongs to B/);
});

// --- i: list_workers of a new run ---

test('list_workers, new run: the short note names the board row, not TODO.md / NOTES.md; the header has boardFile', async () => {
  const c = makeOrch();
  const o = await newRun(c);
  o.worker('w', { domain: 'work', row: 'r1' });
  const l = c.orch.listWorkers(o.iid);
  assert.doesNotMatch(l.note, /TODO\.md|NOTES\.md/);
  assert.match(l.note, /board/);
  assert.match(l.note, /row/);
  assert.strictEqual(l.boardFile, path.join(o.root, '.cli_sessions', 'BOARD.md'));
  assert.ok(!('todo' in l) && !('notes' in l), Object.keys(l).join());
  assert.strictEqual(l.workers.length, 1);
  assert.ok(Array.isArray(l.workers) && typeof l.workers[0] === 'string');
});

test('list_workers, new run: detail of a worker has domain and row, not todo / notes / progress; a worker that is not running has them too', async () => {
  const c = makeOrch();
  const o = await newRun(c);
  const w = o.worker('live', { domain: 'work', row: 'r1' });
  const gone = o.worker('gone', { domain: 'work', row: 'r2' });
  gone.session.running = false;
  c.orch.onSessionExit(gone.tabId, gone.session);

  const one = c.orch.listWorkers(o.iid, { detail: [w.id] });
  assert.ok(!('todo' in one) && !('notes' in one));
  assert.strictEqual(one.boardFile, path.join(o.root, '.cli_sessions', 'BOARD.md'));
  assert.strictEqual(one.detail.length, 1);
  const e = one.detail[0];
  assert.strictEqual(e.domain, 'work');
  assert.strictEqual(e.row, 'r1');
  for (const k of ['todo', 'notes', 'progress']) assert.ok(!(k in e), k);
  assert.strictEqual(e.running, true);

  const all = c.orch.listWorkers(o.iid, { detail: 'all' });
  assert.strictEqual(all.detail.length, 2);
  const live = all.detail.find((x) => x.id === w.id);
  const compact = all.detail.find((x) => x.id === gone.id);
  assert.strictEqual(compact.state, 'exited');
  assert.ok(!('running' in compact), 'the compact form');
  assert.strictEqual(compact.domain, 'work');
  assert.strictEqual(compact.row, 'r2');
  for (const k of ['todo', 'notes', 'progress']) assert.ok(!(k in compact), `compact ${k}`);
  assert.strictEqual(live.domain, 'work');
  assert.ok(!('todo' in live));
});

// --- g: the session panel's TODO / NOTES panes (sdk:todo) and their freshness ---

const { handleMessage } = require('../src/ws/cli-handler');
const PANES_FIXTURE = path.join(__dirname, 'fixtures', 'method-new-panes-current.json');

// What the panel's `sdk:todo` gets back, through the real handler.
function todoOf(c, sessId) {
  const out = [];
  const ws = { readyState: 1, send(s) { out.push(JSON.parse(s)); } };
  handleMessage(ws, { type: 'sdk:todo', sessId }, { cliSessionManager: c.mgr, orchestration: c.orch });
  assert.strictEqual(out.length, 1, 'one answer');
  return out[0];
}
const asWorker = (c, w, args) => viaRouter(c.orch, '/method-tool', { instanceId: w.iid, name: 'board', args });
const progressOf = (c) => c.sent.filter((m) => m.type === 'cli:progress').map((m) => m.sessId).sort();

test('sdk:todo, new run: the orchestrator\'s panes are the board (rows, decisions, owner items), the worker\'s its row and domain', async () => {
  const c = makeOrch();
  const o = await newRun(c);
  const w = o.worker('w', { domain: 'work', row: 'r1' });
  const call = async (args) => { const r = await board(c.orch, o, args); assert.strictEqual(r.ok, true, JSON.stringify(r)); return r; };
  await call({ action: 'row', key: 'r1', title: 'First row', owner: 'work', check: 'run it', state: 'doing', task: 'do the first thing' });
  await call({ action: 'row', key: 'r2', title: 'Second row', owner: 'work' });
  await call({ action: 'decision', key: 'd1', text: 'use X everywhere', source: 'owner chat' });
  await call({ action: 'item', key: 'q1', question: 'Which colour?', blocks: ['r1'] });
  await call({ action: 'entry', domain: 'work', key: 'e1', text: 'entry one', source: 'board d1' });
  await call({ action: 'entry', domain: 'work', key: 'e2', text: 'entry two', source: 'board d1' });
  assert.strictEqual((await asWorker(c, w, { action: 'note', row: 'r1', text: 'half way\nthrough' })).ok, true);

  const a = todoOf(c, o.session.sessId);
  assert.strictEqual(a.type, 'sdk:todo');
  assert.strictEqual(a.sessId, o.session.sessId);
  assert.deepStrictEqual(a.rows.map((r) => [r.id, r.description]), [['r1', 'First row'], ['r2', 'Second row']]);
  assert.ok(a.rows[0].status.startsWith('doing'), a.rows[0].status);
  assert.ok(a.rows[0].status.endsWith(' — half way through'), a.rows[0].status);
  assert.ok(!a.rows[1].status.includes('—'), a.rows[1].status);
  assert.match(a.notes, /## Decisions in force/);
  assert.match(a.notes, /\*\*d1\*\* use X everywhere/);
  assert.match(a.notes, /## Owner items/);
  assert.match(a.notes, /\*\*q1\*\* Which colour\?/);
  assert.ok(a.empty && typeof a.empty.todo === 'string' && typeof a.empty.notes === 'string', JSON.stringify(a.empty));
  assert.ok(!('archived' in a));

  const b = todoOf(c, w.session.sessId);
  assert.deepStrictEqual(b.rows.map((r) => r.id), ['r1'], 'its row only');
  assert.match(b.notes, /## Row r1/);
  assert.match(b.notes, /do the first thing/);
  assert.match(b.notes, /## Domain work/);
  assert.match(b.notes, /entry one/);
  assert.match(b.notes, /entry two/);
  assert.ok(typeof b.empty.todo === 'string' && typeof b.empty.notes === 'string');
  assert.ok(!b.notes.includes('Decisions in force'), 'the worker\'s notes are its row and domain');

  // A worker whose session is no longer live is answered from its saved stamp.
  c.mgr.sessions.delete(w.tabId);
  assert.deepStrictEqual(todoOf(c, w.session.sessId).rows.map((r) => r.id), ['r1']);
});

test('sdk:todo, new run: a worker whose row was closed has no rows and its empty text names the row', async () => {
  const c = makeOrch();
  const o = await newRun(c);
  const w = o.worker('w', { domain: 'work', row: 'r1' });
  assert.strictEqual((await board(c.orch, o, { action: 'row', key: 'r1', title: 'Only row', owner: 'work', task: 'the task' })).ok, true);
  assert.deepStrictEqual(todoOf(c, w.session.sessId).rows.map((r) => r.id), ['r1']);
  assert.strictEqual((await asWorker(c, w, { action: 'close_row', key: 'r1', look: 'open it' })).ok, true);
  const b = todoOf(c, w.session.sessId);
  assert.deepStrictEqual(b.rows, []);
  assert.match(b.empty.todo, /r1/);
  assert.ok(!b.notes.includes('the task'), 'the closed row\'s text is gone');
  // The orchestrator's rows are empty too, and its empty text says so.
  const a = todoOf(c, o.session.sessId);
  assert.deepStrictEqual(a.rows, []);
  assert.ok(a.empty.todo.length > 0);
});

test('sdk:todo, new run: an empty board answers no rows, no notes and the empty texts; nothing is created', async () => {
  const c = makeOrch();
  const o = await openRun(c, { method: 'new' });
  const a = todoOf(c, o.session.sessId);
  assert.deepStrictEqual(a.rows, []);
  assert.strictEqual(a.notes, '');
  assert.ok(a.empty.todo && a.empty.notes);
  assert.strictEqual(fs.existsSync(boardDir(o.root)), false, 'a read creates nothing');
});

test('sdk:todo, current run, a session that is no run\'s member and an unknown id: the answers equal the fixture made before the panes point', { skip: needs('current') }, async () => {
  const { capture: capturePanes } = require('./fixtures/method-new-panes-capture');
  const want = JSON.parse(fs.readFileSync(PANES_FIXTURE, 'utf8'));
  const got = await capturePanes(CORE);
  assert.deepStrictEqual(Object.keys(got), Object.keys(want));
  for (const k of Object.keys(want)) assert.strictEqual(JSON.stringify(got[k]), JSON.stringify(want[k]), `${k} differs from the fixture`);
  // What the fixture holds: the open rows, the archive, the notes file as it is, and no `empty`.
  assert.deepStrictEqual(want.orchestrator[0].rows.map((r) => r.id), ['t1', 't2']);
  assert.deepStrictEqual(want.orchestrator[0].archived.map((r) => r.id), ['t0']);
  assert.match(want.orchestrator[0].notes, /## Resume/);
  assert.deepStrictEqual(want.worker[0].rows.map((r) => r.id), ['a1', 'a2']);
  assert.deepStrictEqual(want.plain[0].rows.map((r) => r.id), ['p1']);
  assert.deepStrictEqual(want.unknown[0].rows, []);
  for (const k of Object.keys(want)) assert.ok(!('empty' in want[k][0]), k);
});

test('freshness: a successful board write by a worker or an owner action tells every running session of the run to re-ask', async () => {
  const c = makeOrch();
  const o = await newRun(c);
  const w = o.worker('w', { domain: 'work', row: 'r1' });
  const both = [o.session.sessId, w.session.sessId].sort();
  c.sent.length = 0;
  assert.strictEqual((await board(c.orch, o, { action: 'row', key: 'r1', title: 'Row', owner: 'work' })).ok, true);
  assert.deepStrictEqual(progressOf(c), both, 'the orchestrator\'s own write');

  c.sent.length = 0;
  assert.strictEqual((await asWorker(c, w, { action: 'note', row: 'r1', text: 'a note' })).ok, true);
  assert.deepStrictEqual(progressOf(c), both, 'the worker\'s write');

  c.sent.length = 0;
  const r = await act(c.orch, o, { action: 'decision', key: 'd1', text: 'by the owner' });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.deepStrictEqual(progressOf(c), both, 'an owner action');
  // What a re-ask finds.
  assert.match(todoOf(c, o.session.sessId).notes, /by the owner/);

  // A session of another run is not told.
  const other = await newRun(c);
  c.sent.length = 0;
  assert.strictEqual((await board(c.orch, o, { action: 'decision', key: 'd2', text: 'again' })).ok, true);
  assert.ok(!progressOf(c).includes(other.session.sessId));
});

test('freshness: a board read and a refused write tell nobody', async () => {
  const c = makeOrch();
  const o = await newRun(c);
  const w = o.worker('w', { domain: 'work', row: 'r1' });
  assert.strictEqual((await board(c.orch, o, { action: 'row', key: 'r1', title: 'Row', owner: 'work' })).ok, true);
  c.sent.length = 0;
  assert.strictEqual((await board(c.orch, o, { action: 'read' })).ok, true);
  assert.strictEqual((await asWorker(c, w, { action: 'read' })).ok, true);
  const before = snap(o.root);
  const refused = [
    await board(c.orch, o, { action: 'row', key: 'r1', title: 'x'.repeat(301) }),
    await board(c.orch, o, { action: 'nonsense' }),
    await asWorker(c, w, { action: 'item', key: 'q1', question: 'not a worker\'s' }),
    await act(c.orch, o, { action: 'decision', key: 'd1', text: 'y'.repeat(2000) }),
    await act(c.orch, o, { action: 'no-such-action' }),
  ];
  for (const r of refused) assert.ok(r.error, JSON.stringify(r));
  assert.deepStrictEqual(snap(o.root), before, 'nothing was written');
  assert.deepStrictEqual(progressOf(c), []);
});

test('freshness: a call on a run of the current method tells nobody', { skip: needs('current') }, async () => {
  const c = makeOrch();
  const o = await openRun(c);
  c.sent.length = 0;
  const r = await viaRouter(c.orch, '/method-tool', { instanceId: o.iid, name: 'board', args: { action: 'row', key: 'r1', title: 'x' } });
  assert.ok(r.error, JSON.stringify(r));
  assert.deepStrictEqual(progressOf(c), []);
  assert.ok(!(await act(c.orch, o, { action: 'decision', key: 'd1', text: 'x' })).ok);
  assert.deepStrictEqual(progressOf(c), []);
});
