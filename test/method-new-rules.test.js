// The close rule and the edit rule of the new session method (src/method-new/rules.js),
// through the real orchestration with a fake session manager, and the current method's
// unchanged rules.
//
//   node --test test/method-new-rules.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const rules = require('../src/method-new/rules');
const { needs } = require('./session-methods-present');

const CORE = path.join(__dirname, '..');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function tmpDir(prefix = 'vistaclair-mn-rules-') {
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
      s.running = true;
      s.cwd = opts.cwd;
      s.sessId = crypto.randomUUID();
      history.unshift({ id: s.sessId, cwd: opts.cwd, title: s.title, settings: s.getSettings(), startedAt: Date.now() });
      launches.push({ tabId, opts });
      return s;
    },
    listSaved: () => history,
    findSaved: (id) => history.find(h => h.id === id) || null,
    forgetSaved(id) { history = history.filter(h => h.id !== id); },
    transcriptExists: () => false,
    broadcastTabs() {},
    noteSessionState() {},
    saveToHistory() {},
  };
  return mgr;
}

// A run of `methodName` ('new' or 'current') in a fresh directory, and its orchestrator session.
async function open(methodName) {
  const mgr = fakeMgr();
  const broadcaster = { broadcast() {}, onBroadcast() {} };
  const { createOrchestration } = require('../src/orchestration');
  const { createSessionControl } = require('../src/session-control');
  const control = createSessionControl({ mgr, broadcaster, finalizeDelayMs: 5, interruptSettleMs: 5 });
  const orch = createOrchestration({
    mgr, pendingQuestions: new Map(), coreRoot: CORE, dataHome: tmpDir('vistaclair-mn-rules-home-'), broadcaster, control,
    credentials: () => ({ apiKey: true, subscription: false }),
    models: () => [],
    agyAuthStatus: { peek: () => null },
    pushDebounceMs: 20, relayFallbackMs: 40,
  });
  const cwd = tmpDir();
  const r = await orch.openCli({ cwd, mode: 'orchestrator', engine: 'cli', isolation: 'none', ...(methodName === 'new' ? { method: 'new' } : {}) });
  const session = mgr.sessions.get(r.tabId);
  const runId = session.settings.orchestration.runId;
  const iid = session.instanceId;
  const ctx = {
    mgr, orch, cwd, iid, runId, session,
    run: () => orch.getRun(runId),
    runJson: () => JSON.parse(fs.readFileSync(path.join(session.settings.orchestration.runDir, 'run.json'), 'utf8')),
    records: () => JSON.parse(fs.readFileSync(path.join(cwd, '.cli_sessions', 'records.json'), 'utf8')),
    board: (args, from = iid) => orch.methodTool(from, { name: 'board', args }),
    launch: (args) => orch.launchWorker(iid, args),
    prompt: (tabId) => mgr.launches.filter(l => l.tabId === tabId).at(-1).opts.prompt,
    workerIid: (tabId) => mgr.sessions.get(tabId).instanceId,
    hook: (iid, tool_name, file_path, cwd) => orch.handleHook(iid, { hook_event_name: 'PreToolUse', tool_name, tool_input: { file_path }, cwd }),
    saveRunJson(mut) {
      const f = path.join(session.settings.orchestration.runDir, 'run.json');
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      mut(j);
      fs.writeFileSync(f, JSON.stringify(j, null, 2));
    },
  };
  return ctx;
}

// A new run with the domain "api" on its board.
async function openWithDomain() {
  const c = await open('new');
  const d = c.board({ action: 'domain', domain: 'api', area: 'The HTTP API', files: ['src/api.js'] });
  assert.strictEqual(d.ok, true, JSON.stringify(d));
  return c;
}

const NEW_ROW = { domain: 'api', title: 'Add paging', task: 'Add paging to GET /items: limit and cursor.', check: 'npm test -- paging passes' };

const VERIFIED = 'npm test: 12 passed';
const DONE = { status: 'done', summary: 'paging added', filesChanged: ['src/api.js'], verified: VERIFIED };
const projectFile = (c, name = 'src/api.js') => path.join(c.cwd, name);

// A new run with one worker on row r1; the worker's instance id.
async function withWorker() {
  const c = await openWithDomain();
  const r = c.launch(NEW_ROW);
  assert.ok(r.worker && r.tabId, JSON.stringify(r));
  c.wid = c.workerIid(r.tabId);
  c.wtab = r.tabId;
  return c;
}

const closeText = (row) => `done needs your row closed first: call board { action: "close_row", key: "${row}" } (a check only the owner's eyes can confirm adds look: "<what the owner should look at>"; it counts as done, not yet seen). Then report done again.`;

// --- the close rule ---

test('done with the row still open is refused with the close_row text; nothing is stored', async () => {
  const c = await withWorker();
  const events = c.runJson().events;
  const lastReport = c.runJson().workers[0].lastReport;
  assert.throws(() => c.orch.report(c.wid, DONE), (e) => { assert.strictEqual(e.message, closeText('r1')); return true; });
  const after = c.runJson();
  assert.deepStrictEqual(after.events, events);
  assert.deepStrictEqual(after.workers[0].lastReport, lastReport);
  assert.ok(!('landing' in after.workers[0]));
  assert.deepStrictEqual(c.records().rows.map(x => x.key), ['r1'], 'the row is untouched');
});

test('done with the row closed is accepted', async () => {
  const c = await withWorker();
  const b = c.board({ action: 'close_row', key: 'r1' }, c.wid);
  assert.strictEqual(b.ok, true, JSON.stringify(b));
  assert.deepStrictEqual(c.records().rows, []);
  const r = c.orch.report(c.wid, DONE);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(c.runJson().workers[0].lastReport.status, 'done');
});

test('done with the row closed with look is accepted; the look is on the list', async () => {
  const c = await withWorker();
  const b = c.board({ action: 'close_row', key: 'r1', look: 'GET /items?limit=2 in the browser' }, c.wid);
  assert.strictEqual(b.ok, true, JSON.stringify(b));
  const r = c.orch.report(c.wid, DONE);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  const look = c.records().look;
  assert.strictEqual(look.length, 1);
  assert.strictEqual(look[0].row, 'r1');
  assert.strictEqual(look[0].what, 'GET /items?limit=2 in the browser');
});

test('blocked, failed and update reports with the row open are accepted', async () => {
  const c = await withWorker();
  for (const status of ['blocked', 'failed', 'update']) {
    const r = c.orch.report(c.wid, { status, summary: `a ${status} report` });
    assert.strictEqual(r.ok, true, `${status}: ${JSON.stringify(r)}`);
    assert.strictEqual(c.runJson().workers[0].lastReport.status, status);
  }
  assert.deepStrictEqual(c.records().rows.map(x => x.key), ['r1']);
});

test('a worker without worker.method is not refused for a missing row', async () => {
  const c = await withWorker();
  c.saveRunJson((j) => { delete j.workers[0].method; });
  const r = c.orch.report(c.wid, DONE);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
});

test('the setting\'s own refusal for an empty verified keeps its text', async () => {
  const c = await withWorker();
  assert.throws(() => c.orch.report(c.wid, { status: 'done', summary: 's', verified: '' }), (e) => {
    assert.strictEqual(e.message, 'done needs "verified": the command you ran and its result, or "none: <why>"');
    return true;
  });
});

test('checkReport: an unreadable board refuses done with the error and the blocked advice', () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, '.cli_sessions'));
  fs.writeFileSync(path.join(dir, '.cli_sessions', 'records.json'), '{ not json');
  const api = { launchDirOf: () => dir };
  const t = rules.checkReport({ root: dir }, { method: { row: 'r9' } }, { status: 'done' }, api);
  assert.match(t, /^done needs your row r9 closed, and the board cannot be read \(.+\): report blocked with this error\.$/);
  assert.strictEqual(rules.checkReport({ root: dir }, { method: { row: 'r9' } }, { status: 'blocked' }, api), null);
  assert.strictEqual(rules.checkReport({ root: dir }, {}, { status: 'done' }, api), null);
});

// --- the edit rule ---

test('the orchestrator edits a project file while no worker runs and before any refresh', async () => {
  const c = await openWithDomain();
  for (const tool of ['Edit', 'Write', 'MultiEdit']) {
    assert.deepStrictEqual(c.hook(c.iid, tool, projectFile(c), c.cwd), {}, tool);
  }
  assert.deepStrictEqual(c.hook(c.iid, 'Edit', 'src/api.js', c.cwd), {}, 'a relative path resolves against the hook cwd');
});

test('the orchestrator is denied a project edit while a worker runs', async () => {
  const c = await withWorker();
  const name = c.runJson().workers[0].name;
  const abs = projectFile(c);
  const r = c.hook(c.iid, 'Edit', abs, c.cwd);
  assert.strictEqual(r.exitCode, 2);
  assert.strictEqual(r.stderr, `The orchestrator edits project files only while no worker runs (running: ${name}) (${abs}). Delegate this change to a worker with launch_cli, or message the worker that owns it.`);
  // The worker stops: the orchestrator may edit again.
  c.mgr.sessions.get(c.wtab).running = false;
  assert.deepStrictEqual(c.hook(c.iid, 'Edit', abs, c.cwd), {});
});

test('the orchestrator is denied a project edit after a refresh', async () => {
  const c = await openWithDomain();
  c.saveRunJson((j) => { j.refreshes = 1; });
  const abs = projectFile(c);
  const r = c.hook(c.iid, 'Edit', abs, c.cwd);
  assert.strictEqual(r.exitCode, 2);
  assert.strictEqual(r.stderr, `The orchestrator edits project files only before its first refresh (this session follows refresh #1) (${abs}). Delegate this change to a worker with launch_cli, or message the worker that owns it.`);
});

test('the orchestrator edits its own notes even with a worker running', async () => {
  const c = await withWorker();
  const run = c.run();
  const own = run.orchestratorDir || run.runDir;
  const files = ['TODO.md', 'NOTES.md', 'ARCHIVE.md'].map(f => path.join(own, f));
  files.push(path.join(run.runDir, 'x.md'));
  for (const f of files) assert.deepStrictEqual(c.hook(c.iid, 'Edit', f, c.cwd), {}, f);
});

test('a worker edits inside the project', async () => {
  const c = await withWorker();
  for (const tool of ['Edit', 'Write', 'MultiEdit']) {
    assert.deepStrictEqual(c.hook(c.wid, tool, projectFile(c), c.cwd), {}, tool);
  }
});

test('the board\'s files are refused to every role, with or without a running worker', async () => {
  const c = await withWorker();
  const dir = path.join(c.cwd, '.cli_sessions');
  const files = [path.join(dir, 'BOARD.md'), path.join(dir, 'api.md'), path.join(dir, 'records.json')];
  const text = (abs, tool) => `${abs} belongs to the board (.cli_sessions/): its files are written by the board tool alone. Use board (action read, row, close_row, decision, entry, note) instead of ${tool}.`;
  const check = (iid) => {
    for (const f of files) for (const tool of ['Edit', 'Write']) {
      const r = c.hook(iid, tool, f, c.cwd);
      assert.strictEqual(r.exitCode, 2, `${tool} ${f}`);
      assert.strictEqual(r.stderr, text(f, tool));
    }
  };
  check(c.iid);
  check(c.wid);
  c.mgr.sessions.get(c.wtab).running = false;
  check(c.iid);
});

test('another launch directory with a running session is closed to both roles; without one it is open as usual', async () => {
  const c = await withWorker();
  const B = tmpDir('vistaclair-mn-rules-other-');
  const abs = path.join(B, 'x.js');
  const other = c.mgr.launchSession(c.mgr.nextTabId(), { cwd: B, title: 'other', settings: {} });
  const text = `${abs} lies in ${B}, where another session is running (other). Do not edit it from this run: file a change request for that directory, or ask the owner.`;
  for (const iid of [c.iid, c.wid]) {
    const r = c.hook(iid, 'Edit', abs, B);
    assert.strictEqual(r.exitCode, 2);
    assert.strictEqual(r.stderr, text);
  }
  other.running = false;
  assert.deepStrictEqual(c.hook(c.wid, 'Edit', abs, B), {}, 'a worker, session stopped');
  // The orchestrator is outside any launch dir of its run's own: with a worker running it is
  // still held by the running-workers rule; with none it is allowed.
  assert.strictEqual(c.hook(c.iid, 'Edit', abs, B).exitCode, 2);
  c.mgr.sessions.get(c.wtab).running = false;
  assert.deepStrictEqual(c.hook(c.iid, 'Edit', abs, B), {});
});

test('editDecision: the orchestrator on agy is denied a project edit', () => {
  const run = { runDir: '/r/run', root: '/p', orchestratorEngine: 'agy', refreshes: 0 };
  const api = { orchestratorDir: () => '/r/orch', busyLaunchDir: () => null, runningWorkers: () => [] };
  const abs = '/p/src/a.js';
  assert.strictEqual(rules.editDecision(run, { role: 'orchestrator', abs, tool: 'Edit' }, api), `The orchestrator on agy does not edit project files (${abs}). Delegate this change to a worker with launch_cli.`);
  assert.strictEqual(rules.editDecision(run, { role: 'worker', abs, tool: 'Edit' }, api), null);
  assert.strictEqual(rules.editDecision(run, { role: 'orchestrator', abs: '/r/orch/TODO.md', tool: 'Edit' }, api), null);
  assert.strictEqual(rules.editDecision({ ...run, orchestratorEngine: 'cli' }, { role: 'orchestrator', abs, tool: 'Edit' }, api), null);
});

// --- the current method, unchanged ---

test('current: the orchestrator is denied outside its notes; a worker is not fenced anywhere', { skip: needs('current') }, async () => {
  const c = await open('current');
  const run = c.run();
  const own = run.orchestratorDir || run.runDir;
  const deny = (abs) => `The orchestrator does not edit project files (${abs}). Delegate this change to a worker with launch_cli, or message the worker that owns it. You may only edit your TODO.md, NOTES.md and ARCHIVE.md under ${own}.`;
  const abs = projectFile(c);
  let r = c.hook(c.iid, 'Edit', abs, c.cwd);
  assert.strictEqual(r.exitCode, 2);
  assert.strictEqual(r.stderr, deny(abs));
  assert.deepStrictEqual(c.hook(c.iid, 'Edit', path.join(run.runDir, 'x.md'), c.cwd), {});
  const board = path.join(c.cwd, '.cli_sessions', 'BOARD.md');
  r = c.hook(c.iid, 'Write', board, c.cwd);
  assert.strictEqual(r.exitCode, 2);
  assert.strictEqual(r.stderr, deny(board));

  const l = c.launch({ title: 'w', task: 'do it' });
  assert.ok(l.worker && l.tabId, JSON.stringify(l));
  const wid = c.workerIid(l.tabId);
  for (const f of [abs, board, path.join(os.tmpdir(), 'elsewhere.js')]) assert.deepStrictEqual(c.hook(wid, 'Edit', f, c.cwd), {}, f);

  // Another launch dir with a running session changes nothing.
  const B = tmpDir('vistaclair-mn-rules-other-');
  c.mgr.launchSession(c.mgr.nextTabId(), { cwd: B, title: 'other', settings: {} });
  const x = path.join(B, 'x.js');
  assert.strictEqual(c.hook(c.iid, 'Edit', x, B).stderr, deny(x));
  assert.deepStrictEqual(c.hook(wid, 'Edit', x, B), {});
});

test('current: done and blocked reports are accepted without a board', { skip: needs('current') }, async () => {
  const c = await open('current');
  const l = c.launch({ title: 'w', task: 'do it' });
  const wid = c.workerIid(l.tabId);
  assert.strictEqual(c.orch.report(wid, { status: 'blocked', summary: 'stuck' }).ok, true);
  assert.strictEqual(c.orch.report(wid, DONE).ok, true);
  assert.ok(!fs.existsSync(path.join(c.cwd, '.cli_sessions')));
});

test('the method points\' fills for the two rules return null', () => {
  const { POINTS } = require('../src/session-methods');
  assert.strictEqual(POINTS.checkReport.fill()(), null);
  assert.strictEqual(POINTS.editDecision.fill()(), null);
});
