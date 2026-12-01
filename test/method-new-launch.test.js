// launch_cli, the worker's first message and its restart in the new session method
// (src/method-new/launch.js, prompt.js), through the real orchestration with a fake
// session manager; and the current method's launch, unchanged.
//
//   node --test test/method-new-launch.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { launchFields, launchParams } = require('../src/method-new/launch');
const { workerPrompt } = require('../src/method-new/prompt');
const method = require('../src/method-new');
const { needs } = require('./session-methods-present');

const CORE = path.join(__dirname, '..');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function tmpDir(prefix = 'vistaclair-mn-launch-') {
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
    closeQuiet(tabId) { const s = sessions.get(tabId); if (s) s.running = false; sessions.delete(tabId); },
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
    mgr, pendingQuestions: new Map(), coreRoot: CORE, dataHome: tmpDir('vistaclair-mn-launch-home-'), broadcaster, control,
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
    lastLaunchCount: () => mgr.launches.length,
  };
  return ctx;
}

// The MCP tools' routes, called as lib/orchestrator-mcp.js does.
const viaRouter = (orch, route, body) => new Promise((resolve) => {
  const layer = orch.router().stack.find(l => l.route?.path === route);
  layer.route.stack[0].handle({ body }, { json: resolve });
});

// A new run with the domain "api" on its board.
async function openWithDomain() {
  const c = await open('new');
  const d = c.board({ action: 'domain', domain: 'api', area: 'The HTTP API', files: ['src/api.js'] });
  assert.strictEqual(d.ok, true, JSON.stringify(d));
  return c;
}

const NEW_ROW = { domain: 'api', title: 'Add paging', task: 'Add paging to GET /items: limit and cursor.', check: 'npm test -- paging passes' };
const refusal = (text) => (e) => { assert.strictEqual(e.message, text); return true; };
const stateOf = (c) => ({ workers: c.runJson().workers.length, queue: (c.runJson().queue || []).length, launches: c.lastLaunchCount() });

// --- the new method ---

test('launch_cli without a domain is refused, naming domain and row; nothing is created', async () => {
  const c = await openWithDomain();
  const before = stateOf(c);
  for (const args of [{ title: 't', task: 'x' }, { title: 't', task: 'x', domain: '' }, { title: 't', task: 'x', domain: 5 }]) {
    assert.throws(() => c.launch(args), (e) => /domain/.test(e.message) && /row/.test(e.message) && /api/.test(e.message) && /action: "domain"/.test(e.message) && /title, task and check/.test(e.message));
  }
  const viaRoute = await viaRouter(c.orch, '/launch', { instanceId: c.iid, title: 't', task: 'x' });
  assert.match(viaRoute.error, /domain is required/);
  assert.match(viaRoute.error, /row/);
  assert.deepStrictEqual(stateOf(c), before);
  assert.ok(!('worker' in viaRoute));
});

test('a domain not on the board is refused, naming the domains and the call that adds one', async () => {
  const c = await openWithDomain();
  assert.throws(() => c.launch({ ...NEW_ROW, domain: 'ui' }), (e) => /"ui" is not on the board/.test(e.message) && /api/.test(e.message) && /board \{ action: "domain"/.test(e.message));
  assert.strictEqual(stateOf(c).workers, 0);
});

test('domain, title, task, check and touches: the row is written, the board is rendered, the worker records it', async () => {
  const c = await openWithDomain();
  c.board({ action: 'domain', domain: 'docs', area: 'Docs' });
  const r = c.launch({ ...NEW_ROW, touches: ['docs'] });
  assert.ok(r.worker && r.tabId, JSON.stringify(r));
  const rec = c.records();
  assert.deepStrictEqual(rec.rows.map(x => x.key), ['r1']);
  const row = rec.rows[0];
  assert.strictEqual(row.title, 'Add paging');
  assert.strictEqual(row.owner, 'api');
  assert.deepStrictEqual(row.touches, ['docs']);
  assert.strictEqual(row.check, NEW_ROW.check);
  assert.strictEqual(row.task, NEW_ROW.task);
  assert.strictEqual(row.state, 'doing');
  const md = fs.readFileSync(path.join(c.cwd, '.cli_sessions', 'BOARD.md'), 'utf8');
  assert.match(md, /\| r1 \| Add paging \| api \| docs \|/);
  const w = c.runJson().workers[0];
  assert.deepStrictEqual(w.method, { domain: 'api', row: 'r1', touches: ['docs'] });
  assert.strictEqual(w.closeWhenDone, true);
  assert.strictEqual(w.title, 'api · Add paging');
  assert.strictEqual(w.task, NEW_ROW.task);

  // The next row takes the next free key; touches left out stay out of the record.
  const r2 = c.launch({ domain: 'api', title: 'Cache it', task: 'Cache the list', check: 'cache test passes' });
  assert.ok(r2.worker);
  assert.deepStrictEqual(c.records().rows.map(x => x.key), ['r1', 'r2']);
  assert.deepStrictEqual(c.runJson().workers[1].method, { domain: 'api', row: 'r2' });
});

test('a row key of the caller: a new row takes it; a closed row\'s key is not reused', async () => {
  const c = await openWithDomain();
  c.launch({ ...NEW_ROW, row: 'paging' });
  assert.deepStrictEqual(c.records().rows.map(x => x.key), ['paging']);
  assert.strictEqual(c.runJson().workers[0].method.row, 'paging');
  c.board({ action: 'row', key: 'r1', title: 'Old', owner: 'api' });
  c.board({ action: 'close_row', key: 'r1', look: 'the old look' });
  c.launch({ ...NEW_ROW, title: 'Second' });
  assert.ok(c.records().rows.some(x => x.key === 'r2'), 'r1 is on the to-look-at list, so the next key is r2');
});

test('a new row missing its title, task or check is refused naming them', async () => {
  const c = await openWithDomain();
  assert.throws(() => c.launch({ domain: 'api', title: 't' }), /needs task, check/);
  assert.throws(() => c.launch({ domain: 'api', row: 'zz', task: 'x', check: 'y' }), /row zz is not on the board.*needs title/);
  assert.throws(() => c.launch({ domain: 'api', title: ' ', task: 'x', check: 'y' }), /needs title/);
  assert.strictEqual(stateOf(c).workers, 0);
  assert.ok(!fs.existsSync(path.join(c.cwd, '.cli_sessions', 'BOARD.md')) || c.records().rows.length === 0);
});

test('an existing row key without title or task launches with the row\'s own', async () => {
  const c = await openWithDomain();
  c.board({ action: 'row', key: 'r7', title: 'Fix the cursor', owner: 'api', task: 'The cursor skips the last item: fix it.', check: 'cursor test', touches: [] });
  const r = c.launch({ domain: 'api', row: 'r7' });
  assert.ok(r.worker, JSON.stringify(r));
  const w = c.runJson().workers[0];
  assert.strictEqual(w.title, 'api · Fix the cursor');
  assert.strictEqual(w.task, 'The cursor skips the last item: fix it.');
  assert.deepStrictEqual(w.method, { domain: 'api', row: 'r7' });
  const row = c.records().rows[0];
  assert.strictEqual(row.state, 'doing');
  assert.strictEqual(row.task, 'The cursor skips the last item: fix it.', 'the row is not rewritten');

  // A row without task text: the title is the task.
  c.board({ action: 'row', key: 'r8', title: 'Only a title', owner: 'api' });
  c.launch({ domain: 'api', row: 'r8' });
  assert.strictEqual(c.runJson().workers[1].task, 'Only a title');
});

test('given title, task, check and touches patch an existing row', async () => {
  const c = await openWithDomain();
  c.board({ action: 'domain', domain: 'ui', area: 'UI' });
  c.board({ action: 'row', key: 'r1', title: 'Old title', owner: 'api', task: 'old task', check: 'old check' });
  c.launch({ domain: 'api', row: 'r1', title: 'New title', task: 'new task', check: 'new check', touches: ['ui'] });
  const row = c.records().rows[0];
  assert.deepStrictEqual({ title: row.title, task: row.task, check: row.check, touches: row.touches, owner: row.owner }, { title: 'New title', task: 'new task', check: 'new check', touches: ['ui'], owner: 'api' });
  assert.strictEqual(c.runJson().workers[0].task, 'new task');
});

test('a row of another domain is refused naming its owner', async () => {
  const c = await openWithDomain();
  c.board({ action: 'domain', domain: 'ui', area: 'UI' });
  c.board({ action: 'row', key: 'r1', title: 'A ui row', owner: 'ui' });
  assert.throws(() => c.launch({ domain: 'api', row: 'r1' }), /row r1 belongs to domain "ui", not "api"/);
  assert.strictEqual(stateOf(c).workers, 0);
  assert.strictEqual(c.records().rows[0].state, 'open', 'the row is untouched');
});

test('a task of 4001 characters is refused and nothing is created', async () => {
  const c = await openWithDomain();
  const before = stateOf(c);
  const rowsBefore = c.records().rows.length;
  assert.throws(() => c.launch({ ...NEW_ROW, task: 'x'.repeat(4001) }), refusal('task: shorten or replace (4001 of 4000)'));
  assert.throws(() => c.launch({ ...NEW_ROW, title: 't'.repeat(301) }), refusal('title: shorten or replace (301 of 300)'));
  assert.throws(() => c.launch({ ...NEW_ROW, check: 'c'.repeat(301) }), refusal('check: shorten or replace (301 of 300)'));
  assert.throws(() => c.launch({ ...NEW_ROW, touches: Array.from({ length: 51 }, (_, i) => `d${i}`) }), refusal('touches: shorten or replace (51 of 50)'));
  assert.deepStrictEqual(stateOf(c), before, 'no worker, no queue entry, no tab');
  assert.strictEqual(c.records().rows.length, rowsBefore, 'no row');
  assert.strictEqual(c.mgr.sessions.size, 1, 'only the orchestrator\'s tab');
  const viaRoute = await viaRouter(c.orch, '/launch', { instanceId: c.iid, ...NEW_ROW, task: 'x'.repeat(4001) });
  assert.match(viaRoute.error, /task: shorten or replace \(4001 of 4000\)/);
  assert.deepStrictEqual(stateOf(c), before);
  // 4000 is fine.
  assert.ok(c.launch({ ...NEW_ROW, task: 'x'.repeat(4000) }).worker);
});

test('the first message holds the row, its check, the task, the domain\'s entries and the decisions in force', async () => {
  const c = await openWithDomain();
  c.board({ action: 'entry', domain: 'api', key: 'paging-style', text: 'Lists page by cursor, never by offset.', source: 'board d1' });
  c.board({ action: 'decision', key: 'd1', text: 'All list endpoints take limit and cursor.', source: 'owner' });
  c.board({ action: 'domain', domain: 'docs', area: 'Docs' });
  const r = c.launch({ ...NEW_ROW, touches: ['docs'] });
  const text = c.prompt(r.tabId);
  assert.match(text, /Row: r1 — Add paging/);
  assert.match(text, /Domain: api/);
  assert.match(text, /Touches: docs/);
  assert.match(text, /Check: npm test -- paging passes/);
  assert.ok(text.includes(NEW_ROW.task));
  assert.match(text, /The HTTP API/);
  assert.match(text, /Files: src\/api\.js/);
  assert.match(text, /\| paging-style \| Lists page by cursor, never by offset\. \| board d1 \|/);
  assert.match(text, /## Decisions in force\n- d1: All list endpoints take limit and cursor\. \(source: owner\)/);
  assert.ok(!/\[vistaclair resume\]/.test(text), 'a first start is not a restart');
  const ruledOut = ['krof', 'rezis'].map((w) => [...w].reverse().join(''));
  assert.ok(!new RegExp(`\\b(agents?|lead|${ruledOut.join('|')})\\b`, 'i').test(text));

  // No decision: "none".
  const c2 = await openWithDomain();
  assert.match(c2.prompt(c2.launch(NEW_ROW).tabId), /## Decisions in force\nnone/);
});

test('a worker\'s entry marked "check me" shows in its first message', async () => {
  const c = await openWithDomain();
  fs.writeFileSync(path.join(c.cwd, 'api-notes.txt'), 'v1');
  c.board({ action: 'entry', domain: 'api', key: 'notes', text: 'The notes file says v1.', source: 'api-notes.txt' });
  const later = new Date(Date.now() + 60000);
  fs.utimesSync(path.join(c.cwd, 'api-notes.txt'), later, later);
  assert.match(c.prompt(c.launch(NEW_ROW).tabId), /The notes file says v1\. \[check me\]/);
});

test('after a fresh start the first message also holds the row\'s resume note and the orchestrator\'s line', async () => {
  const c = await openWithDomain();
  const r = c.launch(NEW_ROW);
  const wsession = c.mgr.sessions.get(r.tabId);
  const wi = wsession.instanceId;
  assert.deepStrictEqual(c.board({ action: 'note', text: 'done: the cursor; open: the limit; next: tests' }, wi).ok, true);
  wsession.running = false;
  const back = c.orch.resumeWorker(c.iid, { worker: r.worker, mode: 'fresh', message: 'Take the limit first.' });
  assert.strictEqual(back.mode, 'fresh');
  const text = c.prompt(back.tabId);
  assert.match(text, /Row: r1 — Add paging/);
  assert.ok(text.includes(NEW_ROW.task));
  assert.match(text, new RegExp(`\\[vistaclair resume\\] You are worker \`${r.worker}\` and this is a fresh restart with a clean context`));
  assert.match(text, /## Resume note\ndone: the cursor; open: the limit; next: tests/);
  assert.ok(text.trimEnd().endsWith('From your orchestrator `' + c.run().orchestrator + '`: Take the limit first.'));
  assert.ok(text.indexOf('## Resume note') < text.indexOf('From your orchestrator'));
});

test('a restart without a note says there is none; a lost conversation says so; a gone row asks the orchestrator', async () => {
  const c = await openWithDomain();
  const r = c.launch(NEW_ROW);
  c.mgr.sessions.get(r.tabId).running = false;
  const back = c.orch.resumeWorker(c.iid, { worker: r.worker, mode: 'continue' });   // no transcript: falls back to fresh
  assert.strictEqual(back.fellBack, true);
  const text = c.prompt(back.tabId);
  assert.match(text, /its earlier conversation could not be restored, so this is a fresh session with a clean context/);
  assert.match(text, /Your row has no resume note: check the files of your area and the state of your row\./);

  c.board({ action: 'remove', kind: 'row', key: 'r1' });
  c.mgr.sessions.get(back.tabId).running = false;
  const again = c.orch.resumeWorker(c.iid, { worker: r.worker, mode: 'fresh' });
  const gone = c.prompt(again.tabId);
  assert.match(gone, /Row r1 is no longer on the board/);
  assert.ok(gone.includes(NEW_ROW.task), 'the launch task stands in');
  assert.match(gone, /Ask the orchestrator `orch-/);
});

test('the worker writes its own row and its domain\'s entries, and is refused another worker\'s row', async () => {
  const c = await openWithDomain();
  c.board({ action: 'domain', domain: 'ui', area: 'UI' });
  const a = c.launch(NEW_ROW);
  c.launch({ domain: 'ui', title: 'Style it', task: 'Style the list', check: 'visual check' });
  const ai = c.mgr.sessions.get(a.tabId).instanceId;

  const own = c.board({ action: 'row', key: 'r1', state: 'checking' }, ai);
  assert.strictEqual(own.ok, true, JSON.stringify(own));
  assert.strictEqual(c.records().rows.find(x => x.key === 'r1').state, 'checking');
  assert.strictEqual(c.board({ action: 'note', text: 'resume here' }, ai).ok, true);
  assert.strictEqual(c.records().rows.find(x => x.key === 'r1').note, 'resume here');
  const entry = c.board({ action: 'entry', domain: 'api', key: 'e1', text: 'An entry of mine.' }, ai);
  assert.strictEqual(entry.ok, true, JSON.stringify(entry));

  const other = c.board({ action: 'row', key: 'r2', state: 'done' }, ai);
  assert.match(other.error, /a worker writes only its own row \(r1\)/);
  assert.strictEqual(c.records().rows.find(x => x.key === 'r2').state, 'doing');
  assert.match(c.board({ action: 'entry', domain: 'ui', key: 'e2', text: 'Not mine.' }, ai).error, /./);
  assert.ok(c.board({ action: 'row', key: 'r2', note: 'x' }, ai).error, 'the tool does not take a note field on a row');
  assert.ok(!c.board({ action: 'read' }, ai).error, 'a worker reads the board');
});

test('toolParams: a new run\'s orchestrator gets domain, row, check and touches; a current run, and a caller without an instance, do not', { skip: needs('new') }, async () => {
  const n = await openWithDomain();
  const withNew = n.orch.toolParams(n.iid);
  assert.deepStrictEqual(Object.keys(withNew.params.launch_cli).filter(k => ['domain', 'row', 'check', 'touches'].includes(k)), ['domain', 'row', 'check', 'touches']);
  assert.deepStrictEqual(withNew.params.launch_cli.touches, launchParams.touches);
  assert.strictEqual(withNew.params.launch_cli.domain.type, 'string');
  assert.deepStrictEqual(withNew.tools.map(t => t.name), ['board']);
  assert.deepStrictEqual(n.orch.toolParams().params.launch_cli || {}, {}, 'no instance: the base params');

  // A worker's or an unknown instance is not an orchestrator: the base params.
  assert.deepStrictEqual(n.orch.toolParams('nobody'), n.orch.toolParams());
});

test('toolParams: a new run\'s orchestrator gets domain, row, check and touches; a current run, and a caller without an instance, do not (current part)', { skip: needs('current') }, async () => {
  const cur = await open('current');
  assert.deepStrictEqual(cur.orch.toolParams(cur.iid), cur.orch.toolParams());
  assert.ok(!('domain' in (cur.orch.toolParams(cur.iid).params.launch_cli || {})));
});

test('checkParams: the same message with and without the method\'s own parameters; the route knows them per run (plain part)', () => {
  const { checkParams } = require('../src/orchestration');
  const args = { title: 't', task: 'x', domain: 'api', nonsense: 1 };
  const message = (fn) => { try { fn(); } catch (e) { return e.message; } return null; };
  const plain = message(() => checkParams('launch_cli', args));
  assert.match(plain, /^unknown parameters "domain", "nonsense" — launch_cli takes: title/);
  assert.strictEqual(message(() => checkParams('launch_cli', args, {})), plain);
  assert.strictEqual(message(() => checkParams('launch_cli', { title: 't', task: 'x' }, { domain: 'd' })), null);
  assert.match(message(() => checkParams('launch_cli', args, { domain: 'd' })), /^unknown parameter "nonsense" — launch_cli takes: .*domain/);
});

test('checkParams: the same message with and without the method\'s own parameters; the route knows them per run', { skip: needs('new') }, async () => {
  const n = await openWithDomain();
  const viaNew = await viaRouter(n.orch, '/launch', { instanceId: n.iid, ...NEW_ROW, touches: [], bogus: 1 });
  assert.match(viaNew.error, /^unknown parameter "bogus" — launch_cli takes: .*domain \(.*row \(.*check \(.*touches \(/);
  const ok = await viaRouter(n.orch, '/launch', { instanceId: n.iid, ...NEW_ROW });
  assert.ok(ok.worker && !ok.error, JSON.stringify(ok));
});

test('checkParams: the same message with and without the method\'s own parameters; the route knows them per run (current part)', { skip: needs('current') }, async () => {
  const { checkParams } = require('../src/orchestration');
  const message = (fn) => { try { fn(); } catch (e) { return e.message; } return null; };
  const cur = await open('current');
  const viaCurrent = await viaRouter(cur.orch, '/launch', { instanceId: cur.iid, title: 't', task: 'x', domain: 'api' });
  assert.strictEqual(viaCurrent.error, message(() => checkParams('launch_cli', { instanceId: cur.iid, title: 't', task: 'x', domain: 'api' })));
  assert.match(viaCurrent.error, /^unknown parameter "domain" — launch_cli takes: title/);
});

// --- launchFields on its own ---

function stubApi(launchDir) {
  const written = [];
  return { written, launchDirOf: () => launchDir, excludeFromGit: (d) => written.push(d), addOwnerItems: () => ({ added: 0 }) };
}

test('launchFields writes nothing until commit; the answer has the args without the board fields', () => {
  const dir = tmpDir();
  const api = stubApi(dir);
  const run = { root: dir };
  const seed = method.callTool(run, { role: 'orchestrator', worker: null }, 'board', { action: 'domain', domain: 'api', area: 'A' }, api);
  assert.strictEqual(seed.ok, true);
  const before = fs.readFileSync(path.join(dir, '.cli_sessions', 'records.json'), 'utf8');

  const f = launchFields(run, { ...NEW_ROW, touches: ['api'], model: 'haiku', area: ['src/**'] }, api);
  assert.deepStrictEqual(f.args, { model: 'haiku', area: ['src/**'], title: 'api · Add paging', task: NEW_ROW.task, closeWhenDone: true });
  assert.strictEqual(fs.readFileSync(path.join(dir, '.cli_sessions', 'records.json'), 'utf8'), before, 'nothing written yet');
  assert.deepStrictEqual(f.commit(), { domain: 'api', row: 'r1', touches: ['api'] });
  assert.notStrictEqual(fs.readFileSync(path.join(dir, '.cli_sessions', 'records.json'), 'utf8'), before);
});

test('launchFields: closeWhenDone stays as given; a remote launch does not get it', () => {
  const dir = tmpDir();
  const api = stubApi(dir);
  method.callTool({ root: dir }, { role: 'orchestrator', worker: null }, 'board', { action: 'domain', domain: 'api' }, api);
  const run = { root: dir };
  assert.strictEqual(launchFields(run, { ...NEW_ROW, closeWhenDone: false }, api).args.closeWhenDone, false);
  assert.strictEqual(launchFields(run, { ...NEW_ROW, closeWhenDone: true }, api).args.closeWhenDone, true);
  assert.ok(!('closeWhenDone' in launchFields(run, { ...NEW_ROW, host: 'mini' }, api).args));
  assert.strictEqual(launchFields(run, { ...NEW_ROW, host: 'mini' }, api).args.host, 'mini');
});

test('launchFields: refusals — no launch directory, bad touches, a commit the board refuses', () => {
  const dir = tmpDir();
  const api = stubApi(dir);
  const run = { root: dir };
  assert.throws(() => launchFields(run, NEW_ROW, stubApi(null)), /no board for this run/);
  assert.throws(() => launchFields(run, { title: 't', task: 'x' }, stubApi(null)), /domain is required/, 'a missing domain is refused first');
  method.callTool(run, { role: 'orchestrator', worker: null }, 'board', { action: 'domain', domain: 'api' }, api);
  assert.throws(() => launchFields(run, { ...NEW_ROW, touches: 'ui' }, api), /touches: must be a list of strings/);
  assert.throws(() => launchFields(run, { ...NEW_ROW, touches: [3] }, api), /touches: must be a list of strings/);
  assert.throws(() => launchFields(run, { ...NEW_ROW, row: 7 }, api), /row: an existing row key/);
  assert.throws(() => launchFields(run, { ...NEW_ROW, check: 5 }, api), /check: must be a string/);
  const bad = launchFields(run, { ...NEW_ROW, row: 'bad key!' }, api);
  assert.throws(() => bad.commit(), (e) => e.message.startsWith('the row was not written: row key: a key is 1-40 characters'));
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, '.cli_sessions', 'records.json'), 'utf8')).rows, []);
  // null stands for "not given".
  assert.deepStrictEqual(launchFields(run, { ...NEW_ROW, row: null, touches: null }, api).commit(), { domain: 'api', row: 'r1' });
});

// --- workerPrompt on its own ---

test('workerPrompt: a worker without a method record gets its task, a restart too', () => {
  const run = { root: tmpDir(), orchestrator: 'orch-x' };
  const w = { name: 'orch-x-w1-a', task: 'the task' };
  assert.strictEqual(workerPrompt(run, w, {}, stubApi(run.root)), 'the task');
  assert.strictEqual(workerPrompt(run, w, { restart: true, message: 'm' }, stubApi(run.root)), 'the task');
});

test('workerPrompt writes nothing', async () => {
  const c = await openWithDomain();
  const r = c.launch(NEW_ROW);
  const files = () => fs.readdirSync(path.join(c.cwd, '.cli_sessions'), { recursive: true }).map(f => `${f}:${fs.statSync(path.join(c.cwd, '.cli_sessions', f)).mtimeMs}`).sort();
  const before = files();
  const w = c.runJson().workers[0];
  const api = { launchDirOf: () => c.cwd };
  const a = workerPrompt(c.run(), w, { restart: true }, api);
  assert.strictEqual(workerPrompt(c.run(), w, { restart: true }, api), a, 'the same text twice');
  assert.deepStrictEqual(files(), before);
  assert.ok(r.worker);
});

// --- the current method ---

test('a current run: the first message is the task, byte for byte; a fresh restart starts with it and keeps today\'s resume text', { skip: needs('current') }, async () => {
  const c = await open('current');
  const task = 'Do the thing.\n\nSecond paragraph  with  spacing.';
  const r = c.launch({ title: 'cur', task });
  assert.strictEqual(c.prompt(r.tabId), task);
  assert.ok(!('method' in c.runJson().workers[0]));
  assert.ok(!('closeWhenDone' in c.runJson().workers[0]), 'the current method adds no closeWhenDone');
  assert.ok(!fs.existsSync(path.join(c.cwd, '.cli_sessions')));

  c.mgr.sessions.get(r.tabId).running = false;
  const back = c.orch.resumeWorker(c.iid, { worker: r.worker, mode: 'fresh', message: 'go on' });
  const text = c.prompt(back.tabId);
  assert.ok(text.startsWith(task));
  assert.ok(text.includes('[vistaclair resume]'));
  assert.ok(text.includes('## Resume'));
  assert.match(text, /You are worker `[^`]+` and this is a fresh restart with a clean context: the brief above is your original task, already partly done\. Your TODO\.md and NOTES\.md in /);
  assert.ok(text.endsWith('From your orchestrator `' + c.run().orchestrator + '`: go on'));
});

test('a current run launches without a domain and has no board tool', { skip: needs('current') }, async () => {
  const c = await open('current');
  assert.ok(c.launch({ title: 'cur', task: 'x' }).worker);
  assert.strictEqual(c.runJson().workers.length, 1);
  assert.deepStrictEqual(c.board({ action: 'read' }), { error: 'no such tool: board' });
  assert.deepStrictEqual(c.orch.methodTool(c.iid, {}), { tools: [] });
});

// --- the app tools of a domain reach the worker through the grant path ---

const toolPacks = require('../src/tool-packs');
function clearPacks() { for (const p of toolPacks.listToolPacks()) toolPacks.unregisterToolPack(p.id); }
const ORCH = { role: 'orchestrator', worker: null };

// Registers a worker pack that consumes `tools` and refuses every name but those of `good`.
function registerGate(good) {
  clearPacks();
  toolPacks.registerToolPack({
    id: 'apps', roles: ['worker'], default: true, consumes: ['tools'], build: () => ({}),
    validate: ({ settings }) => {
      const bad = (settings.grants?.tools || []).filter(n => !good.includes(n));
      if (bad.length) throw new Error(`unknown tool ${bad.join(', ')}`);
    },
  });
}

// The board domain `api` with an app tool each of good__tool / bad__tool, a script and a command.
function putDomainTools(callTool, run, api, { app = ['good__tool', 'bad__tool'] } = {}) {
  const put = (a) => { const r = callTool(run, ORCH, 'board', { action: 'tool', domain: 'api', ...a }, api); assert.strictEqual(r.ok, true, JSON.stringify(r)); };
  for (const w of app) put({ key: w.replace(/__/g, '-'), what: `app tool ${w}`, kind: 'app', where: w, run: `${w} { go: true }` });
  put({ key: 'lint', what: 'lints', kind: 'command', run: 'npm run lint' });
}

function unitSetup(opts) {
  const dir = tmpDir();
  const api = stubApi(dir);
  const run = { root: dir };
  const seed = method.callTool(run, ORCH, 'board', { action: 'domain', domain: 'api', area: 'A' }, api);
  assert.strictEqual(seed.ok, true);
  putDomainTools(method.callTool, run, api, opts);
  return { dir, api, run };
}

test('launchFields: the grantable app tool joins tools after the given ones; the other is named in the note; script and command are not handed', () => {
  const { dir, api, run } = unitSetup();
  const asked = [];
  api.grantableTools = (r, names, o) => { asked.push({ r, names, o }); return { ok: names.filter(n => n === 'good__tool'), skipped: names.filter(n => n !== 'good__tool').map(name => ({ name, why: 'x'.repeat(200) })) }; };
  const f = launchFields(run, { ...NEW_ROW, tools: ['crm__find'], model: 'haiku', engine: 'agy' }, api);
  assert.deepStrictEqual(f.args.tools, ['crm__find', 'good__tool']);
  assert.deepStrictEqual(asked.map(a => [a.r, a.names, a.o]), [[run, ['good__tool', 'bad__tool'], { model: 'haiku', engine: 'agy' }]]);
  assert.match(f.note, /^domain "api" app tools handed over: good__tool\./);
  assert.ok(f.note.includes(`Not granted (skipped): bad__tool (${'x'.repeat(160)}).`), f.note);
  assert.ok(!f.note.includes('x'.repeat(161)));
  assert.ok(!/lint|npm run/.test(f.note));
  const before = fs.readFileSync(path.join(dir, '.cli_sessions', 'records.json'), 'utf8');
  assert.strictEqual(fs.readFileSync(path.join(dir, '.cli_sessions', 'records.json'), 'utf8'), before, 'nothing is written by the grant check');

  // Absent tools stay absent when nothing is grantable; names already given are not asked again.
  api.grantableTools = (r, names) => ({ ok: [], skipped: names.map(name => ({ name, why: 'no' })) });
  const none = launchFields(run, NEW_ROW, api);
  assert.ok(!('tools' in none.args));
  assert.match(none.note, /^Not granted \(skipped\): good__tool \(no\), bad__tool \(no\)\.$/);
  const given = launchFields(run, { ...NEW_ROW, tools: ['good__tool'] }, { ...api, grantableTools: (r, names) => { assert.deepStrictEqual(names, ['bad__tool']); return { ok: [], skipped: [] }; } });
  assert.deepStrictEqual(given.args.tools, ['good__tool']);
  assert.ok(!given.note);
  // A wrong shape is left to the grant path.
  const odd = launchFields(run, { ...NEW_ROW, tools: 'a__b' }, { ...api, grantableTools: () => assert.fail('not asked') });
  assert.strictEqual(odd.args.tools, 'a__b');
  assert.ok(!odd.note);
});

test('launchFields: a domain without app tools has no note and tools stay as given or absent', () => {
  const { api, run } = unitSetup({ app: [] });
  api.grantableTools = () => assert.fail('nothing to ask');
  const f = launchFields(run, NEW_ROW, api);
  assert.ok(!('tools' in f.args));
  assert.ok(!('note' in f));
  const g = launchFields(run, { ...NEW_ROW, tools: ['crm__find'] }, api);
  assert.deepStrictEqual(g.args.tools, ['crm__find']);
  assert.ok(!('note' in g));
});

test('launchFields: a remote launch merges nothing; an api without grantableTools gives a hint', () => {
  const { api, run } = unitSetup();
  api.grantableTools = () => assert.fail('not asked for a remote launch');
  const r = launchFields(run, { ...NEW_ROW, host: 'mini', tools: ['crm__find'] }, api);
  assert.deepStrictEqual(r.args.tools, ['crm__find']);
  assert.match(r.note, /not handed to a remote worker/);
  assert.ok(r.note.includes('good__tool, bad__tool'));
  const plain = stubApi(api.launchDirOf());
  const h = launchFields(run, NEW_ROW, plain);
  assert.ok(!('tools' in h.args));
  assert.strictEqual(h.note, "domain api's app tools (not handed over): good__tool, bad__tool; pass them in tools");
});

async function openWithAppTools() {
  const c = await openWithDomain();
  putDomainTools(method.callTool, c.run(), { launchDirOf: () => c.cwd, excludeFromGit() {}, addOwnerItems: () => ({ added: 0 }) });
  return c;
}

test('through the orchestration: the grantable app tool is granted, the refused one is skipped and named, the worker starts', { skip: needs('new') }, async () => {
  const c = await openWithAppTools();
  registerGate(['good__tool', 'crm__find']);
  try {
    const r = c.launch({ ...NEW_ROW, tools: ['crm__find'] });
    assert.ok(r.worker && r.tabId, JSON.stringify(r));
    assert.match(r.note, /domain "api" app tools handed over: good__tool\./);
    assert.match(r.note, /Not granted \(skipped\): bad__tool \(unknown tool bad__tool\)\./);
    const grants = { tools: ['crm__find', 'good__tool'] };
    assert.deepStrictEqual(c.runJson().workers[0].grants, grants);
    assert.deepStrictEqual(c.mgr.sessions.get(r.tabId).settings.grants, grants);
    assert.ok(!JSON.stringify(c.runJson().workers[0].grants).includes('bad__tool'));
    assert.strictEqual(c.runJson().workerSeq, 1, 'the probe took no worker id');
  } finally { clearPacks(); }
});

test('through the orchestration: no pack consumes tools, so both are skipped, and the launch still starts', { skip: needs('new') }, async () => {
  const c = await openWithAppTools();
  clearPacks();
  const r = c.launch(NEW_ROW);
  assert.ok(r.worker && r.tabId, JSON.stringify(r));
  assert.match(r.note, /Not granted \(skipped\): good__tool \(tools: no tool pack of this worker handles tools\), bad__tool \(/);
  assert.ok(!/handed over/.test(r.note));
  assert.ok(!('grants' in c.runJson().workers[0]));
  assert.ok(!('grants' in c.mgr.sessions.get(r.tabId).settings));
});

test('through the orchestration: a queued launch carries the note too', { skip: needs('new') }, async () => {
  const c = await openWithAppTools();
  registerGate(['good__tool']);
  try {
    // w1 runs, so a launch that waits `after` it queues.
    const first = c.launch({ domain: 'api', title: 'first', task: 't', check: 'c' });
    assert.ok(first.worker);
    const q = c.launch({ ...NEW_ROW, title: 'queued', after: ['w1'] });
    assert.ok(q.queued, JSON.stringify(q));
    assert.match(q.note, /handed over: good__tool\./);
    assert.match(q.note, /bad__tool/);
    assert.deepStrictEqual(c.runJson().queue.at(-1).tools, ['good__tool']);
  } finally { clearPacks(); }
});

test('the current method: its launch hands no domain tools and adds no note (launchFields is null)', { skip: needs('current') }, async () => {
  const c = await open('current');
  registerGate(['good__tool']);
  try {
    const r = c.launch({ title: 'cur', task: 'x', area: ['src/**'] });
    assert.ok(r.worker);
    assert.ok(!('note' in r), JSON.stringify(r));
    assert.ok(!('grants' in c.runJson().workers[0]));
    assert.ok(!('method' in c.runJson().workers[0]));
  } finally { clearPacks(); }
});

// --- a worker names its domain; a queued launch is not "doing" until it starts ---

const slug = (s, max = 20) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '') || 'task';
const DESK_ROW = { domain: 'desk', title: 'slide-out control tray', task: 'Build the slide-out control tray.', check: 'tray test passes' };
const TRAY = 'desk · slide-out control tray';

async function openDesk() {
  const c = await open('new');
  const d = c.board({ action: 'domain', domain: 'desk', area: 'The desk' });
  assert.strictEqual(d.ok, true, JSON.stringify(d));
  return c;
}

const rowOf = (c, key) => c.records().rows.find((r) => r.key === key);
const tabTitle = (c, tabId) => c.mgr.launches.filter((l) => l.tabId === tabId).at(-1).opts.title;

// Reports the first worker done (it closes itself) so a launch waiting `after` it starts.
function finish(c, launched) {
  const wi = c.mgr.sessions.get(launched.tabId).instanceId;
  const row = c.board({ action: 'close_row', key: 'r1', look: 'the tray' }, wi);
  assert.ok(!row.error, JSON.stringify(row));
  const res = c.orch.report(wi, { status: 'done', summary: 'did it', verified: 'none: nothing to run' });
  assert.ok(!res?.error, JSON.stringify(res));
}

test('a worker of a domain is titled "<domain> · <row title>": card, address, tab; the board row keeps its own title', { skip: needs('new') }, async () => {
  const c = await openDesk();
  const r = c.launch(DESK_ROW);
  const w = c.runJson().workers[0];
  assert.strictEqual(w.title, TRAY);
  assert.strictEqual(w.name, `${c.run().orchestrator}-w1-${slug(TRAY)}`);
  assert.ok(w.name.startsWith(`${c.run().orchestrator}-w1-desk-`), w.name);
  assert.strictEqual(r.worker, w.name);
  assert.strictEqual(tabTitle(c, r.tabId), `${TRAY} (w1)`);
  assert.strictEqual(rowOf(c, 'r1').title, 'slide-out control tray');
});

test('a direct launch is "doing"; a queued one waits as "queued after w1"', { skip: needs('new') }, async () => {
  const c = await openDesk();
  const first = c.launch(DESK_ROW);
  assert.strictEqual(rowOf(c, 'r1').state, 'doing');
  const q = c.launch({ domain: 'desk', title: 'second row', task: 'x', check: 'y', after: [first.worker] });
  assert.strictEqual(q.queued, true, JSON.stringify(q));
  assert.strictEqual(rowOf(c, 'r2').state, 'queued after w1');
  const q2 = c.launch({ domain: 'desk', title: 'third row', task: 'x', check: 'y', after: ['w1', 'q1'] });
  assert.strictEqual(q2.queued, true);
  assert.strictEqual(rowOf(c, 'r3').state, 'queued after w1, q1');
});

test('launchFields commit: no argument is "doing"; { queued } is "queued", with after it names them', () => {
  const dir = tmpDir();
  const api = stubApi(dir);
  const run = { root: dir };
  method.callTool(run, ORCH, 'board', { action: 'domain', domain: 'api' }, api);
  const state = (key) => JSON.parse(fs.readFileSync(path.join(dir, '.cli_sessions', 'records.json'), 'utf8')).rows.find((r) => r.key === key).state;
  launchFields(run, NEW_ROW, api).commit();
  assert.strictEqual(state('r1'), 'doing');
  launchFields(run, { ...NEW_ROW, title: 'b' }, api).commit({ queued: true });
  assert.strictEqual(state('r2'), 'queued');
  launchFields(run, { ...NEW_ROW, title: 'c' }, api).commit({ queued: true, after: ['w1', 'q2'] });
  assert.strictEqual(state('r3'), 'queued after w1, q2');
  launchFields(run, { ...NEW_ROW, title: 'd' }, api).commit({ queued: false, after: ['w1'] });
  assert.strictEqual(state('r4'), 'doing');
});

test('a queued launch\'s row turns "doing" when its worker really starts', { skip: needs('new') }, async () => {
  const c = await openDesk();
  const first = c.launch(DESK_ROW);
  const q = c.launch({ domain: 'desk', title: 'second row', task: 'x', check: 'y', after: [first.worker] });
  assert.strictEqual(q.queued, true, JSON.stringify(q));
  assert.strictEqual(rowOf(c, 'r2').state, 'queued after w1');
  assert.strictEqual(c.runJson().queue.length, 1);
  finish(c, first);
  assert.strictEqual(c.runJson().queue.length, 0, 'the queue pumped');
  const w2 = c.runJson().workers.find((w) => w.id === 'w2');
  assert.ok(w2, 'the queued worker started');
  assert.strictEqual(w2.title, 'desk · second row');
  assert.deepStrictEqual(w2.method, { domain: 'desk', row: 'r2' });
  assert.strictEqual(rowOf(c, 'r2').state, 'doing');
});

test('cancel_launch of a queued launch sets its row back to "open"', { skip: needs('new') }, async () => {
  const c = await openDesk();
  const first = c.launch(DESK_ROW);
  const q = c.launch({ domain: 'desk', title: 'second row', task: 'x', check: 'y', after: [first.worker] });
  assert.strictEqual(rowOf(c, 'r2').state, 'queued after w1');
  c.orch.cancelLaunch(c.iid, { id: q.id });
  assert.strictEqual(rowOf(c, 'r2').state, 'open');
  assert.strictEqual(rowOf(c, 'r1').state, 'doing', 'the running worker\'s row is untouched');
  assert.strictEqual(c.runJson().queue.length, 0);
});

test('end_run with a queued launch sets its row to "open"', { skip: needs('new') }, async () => {
  const c = await openDesk();
  const first = c.launch(DESK_ROW);
  c.launch({ domain: 'desk', title: 'second row', task: 'x', check: 'y', after: [first.worker] });
  assert.strictEqual(rowOf(c, 'r2').state, 'queued after w1');
  c.orch.endRun(c.iid);
  assert.strictEqual(c.runJson().queue.length, 0);
  assert.strictEqual(rowOf(c, 'r2').state, 'open');
});

test('a direct launch whose start fails after the commit leaves its row "open"', { skip: needs('new') }, async () => {
  const c = await openDesk();
  clearPacks();
  toolPacks.registerToolPack({ id: 'refuse', roles: ['worker'], default: true, build: () => ({}), validate: () => { throw new Error('pack says no'); } });
  try {
    assert.throws(() => c.launch(DESK_ROW), /pack says no/);
    assert.strictEqual(rowOf(c, 'r1').state, 'open');
    assert.strictEqual(c.runJson().workers.length, 0);
  } finally { clearPacks(); }
});

test('a fresh restart keeps the worker\'s title and address with one prefix', { skip: needs('new') }, async () => {
  const c = await openDesk();
  const r = c.launch(DESK_ROW);
  const before = c.runJson().workers[0];
  c.mgr.sessions.get(r.tabId).running = false;
  const back = c.orch.resumeWorker(c.iid, { worker: r.worker, mode: 'fresh' });
  assert.strictEqual(back.mode, 'fresh');
  const after = c.runJson().workers[0];
  assert.strictEqual(after.title, TRAY);
  assert.strictEqual(after.name, before.name);
  assert.strictEqual(tabTitle(c, back.tabId), `${TRAY} (w1)`);
  assert.match(c.prompt(back.tabId), /Row: r1 — slide-out control tray/);
});

test('relaunching the same row gives one prefix again; a title that has the prefix gets it once and the row never carries it', { skip: needs('new') }, async () => {
  const c = await openDesk();
  const r = c.launch(DESK_ROW);
  c.orch.closeWorker(c.iid, { worker: r.worker });
  c.launch({ domain: 'desk', row: 'r1' });
  const ws = c.runJson().workers;
  assert.strictEqual(ws.length, 2);
  assert.strictEqual(ws[1].title, TRAY);
  assert.strictEqual(ws[1].name, `${c.run().orchestrator}-w2-${slug(TRAY)}`);
  assert.strictEqual(rowOf(c, 'r1').title, 'slide-out control tray');

  for (const given of [TRAY, 'Desk·slide-out control tray', 'DESK  ·   slide-out control tray']) {
    const d = await openDesk();
    d.launch({ ...DESK_ROW, title: given });
    assert.strictEqual(d.runJson().workers[0].title, TRAY, given);
    assert.strictEqual(rowOf(d, 'r1').title, 'slide-out control tray', given);
  }

  // A given title patches an existing row without the prefix as well.
  c.board({ action: 'row', key: 'r1', state: 'open' });
  c.orch.closeWorker(c.iid, { worker: c.runJson().workers[1].name });
  c.launch({ domain: 'desk', row: 'r1', title: TRAY });
  assert.strictEqual(c.runJson().workers[2].title, TRAY);
  assert.strictEqual(rowOf(c, 'r1').title, 'slide-out control tray');
});

test('launchState: started makes a row "doing"; dropped reopens a queued or doing row; a missing row and bad input are never fatal', () => {
  const dir = tmpDir();
  const api = stubApi(dir);
  const run = { root: dir };
  method.callTool(run, ORCH, 'board', { action: 'domain', domain: 'api' }, api);
  launchFields(run, NEW_ROW, api).commit({ queued: true, after: ['w1'] });
  const rows = () => JSON.parse(fs.readFileSync(path.join(dir, '.cli_sessions', 'records.json'), 'utf8')).rows;
  const m = { domain: 'api', row: 'r1' };
  assert.strictEqual(method.launchState(run, m, 'started', api), undefined);
  assert.strictEqual(rows()[0].state, 'doing');
  method.launchState(run, m, 'dropped', api);
  assert.strictEqual(rows()[0].state, 'open');
  method.launchState(run, m, 'dropped', api);
  assert.strictEqual(rows()[0].state, 'open');
  method.callTool(run, ORCH, 'board', { action: 'row', key: 'r1', state: 'checking' }, api);
  method.launchState(run, m, 'dropped', api);
  assert.strictEqual(rows()[0].state, 'checking', 'a row that moved on is not reopened');

  const before = fs.readFileSync(path.join(dir, '.cli_sessions', 'records.json'), 'utf8');
  method.launchState(run, { domain: 'api', row: 'nope' }, 'started', api);
  method.launchState(run, undefined, 'started', api);
  method.launchState(run, m, 'started', {});
  method.launchState(run, m, 'started', undefined);
  method.launchState({ root: tmpDir() }, m, 'started', api);
  assert.doesNotThrow(() => method.launchState(null, null, null, null));
  assert.ok(!fs.existsSync(path.join(dir, '.cli_sessions', 'nope')));
  assert.strictEqual(rows().length, 1, 'no row was made');
  assert.strictEqual(rows()[0].state, 'doing', 'started moved the checking row back');
  assert.notStrictEqual(fs.readFileSync(path.join(dir, '.cli_sessions', 'records.json'), 'utf8'), before);
});

test('a current run: title, worker name and queue entry are unchanged; launchState is not fatal', { skip: needs('current') }, async () => {
  const c = await open('current');
  const r = c.launch({ title: 'slide-out control tray', task: 'x' });
  const w = c.runJson().workers[0];
  assert.strictEqual(w.title, 'slide-out control tray');
  assert.strictEqual(w.name, `${c.run().orchestrator}-w1-${slug('slide-out control tray')}`);
  assert.strictEqual(r.worker, w.name);
  const q = c.launch({ title: 'later one', task: 'y', after: [r.worker] });
  assert.strictEqual(q.queued, true);
  const entry = c.runJson().queue[0];
  assert.strictEqual(entry.title, 'later one');
  assert.ok(!('method' in entry));
  c.orch.cancelLaunch(c.iid, { id: q.id });
  assert.strictEqual(c.runJson().queue.length, 0);
  c.orch.endRun(c.iid);
});
