// The `board` tool of the new session method (src/method-new/tool.js).
//   node --test test/method-new-tool.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { tools, callTool, BOARD_TOOL, ACTIONS, opOf } = require('../src/method-new/tool');
const method = require('../src/method-new');
const { needs } = require('./session-methods-present');

function setup(t, { now } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-board-tool-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const calls = [];
  const added = [];
  const api = {
    launchDirOf: (d) => d,
    excludeFromGit: (d) => calls.push(d),
    addOwnerItems: (run, items) => {
      added.push(...items);
      run.ownerItems = [...(run.ownerItems || []), ...items.map((i) => ({ ...i, state: 'open' }))];
      return { added: items.length };
    },
    ...(now ? { now } : {}),
  };
  const run = { root: tmp, ownerItems: [] };
  const orch = { role: 'orchestrator', worker: null };
  const dir = path.join(tmp, '.cli_sessions');
  const records = () => JSON.parse(fs.readFileSync(path.join(dir, 'records.json'), 'utf8'));
  return { tmp, calls, added, api, run, orch, dir, records };
}

const call = (s, args, caller) => callTool(s.run, caller || s.orch, 'board', args, s.api);
const worker = (method) => ({ role: 'worker', worker: { id: 'w1', method } });

// --- tool.js, called directly ---

test('tools: one board tool for the orchestrator and a worker, nothing else', () => {
  for (const role of ['orchestrator', 'worker']) {
    const list = tools({}, role);
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].name, 'board');
    assert.deepStrictEqual(list[0].inputSchema.properties.action.enum, [...ACTIONS]);
    assert.deepStrictEqual(list[0].inputSchema.required, ['action']);
  }
  assert.deepStrictEqual(tools({}, 'other'), []);
  assert.strictEqual(BOARD_TOOL.inputSchema.type, 'object');
  assert.strictEqual(method.tools, tools);
  assert.strictEqual(method.callTool, callTool);
});

test('unknown tool name', (t) => {
  const s = setup(t);
  assert.deepStrictEqual(callTool(s.run, s.orch, 'nope', {}, s.api), { error: 'no such tool: nope' });
});

test('orchestrator row write: records, BOARD.md, git exclude once per directory', (t) => {
  const s = setup(t);
  const r1 = call(s, { action: 'row', key: 'r1', title: 'First row', owner: 'a' });
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.collection, 'rows');
  assert.deepStrictEqual(r1.keys, ['r1']);
  assert.ok(r1.rendered.includes(path.join('.cli_sessions', 'BOARD.md')));
  const r2 = call(s, { action: 'row', key: 'r2', title: 'Second row' });
  assert.strictEqual(r2.ok, true);
  assert.deepStrictEqual(s.records().rows.map((r) => r.key), ['r1', 'r2']);
  assert.match(fs.readFileSync(path.join(s.dir, 'BOARD.md'), 'utf8'), /First row/);
  assert.deepStrictEqual(s.calls, [s.dir]);
});

test('read: the board text, no directory created in an empty launch dir', (t) => {
  const s = setup(t);
  const r = call(s, { action: 'read' });
  assert.strictEqual(r.ok, true);
  assert.match(r.board, /## Open rows/);
  assert.strictEqual(fs.existsSync(s.dir), false);
  assert.deepStrictEqual(s.calls, []);
});

test('read with key returns the row with its task; domain renders; unknowns name the keys', (t) => {
  const s = setup(t);
  call(s, { action: 'domain', domain: 'a', area: 'Area A' });
  call(s, { action: 'row', key: 'r1', title: 'T', task: 'do the long thing', owner: 'a' });
  const r = call(s, { action: 'read', key: 'r1', domain: 'a' });
  assert.strictEqual(r.row.task, 'do the long thing');
  assert.match(r.domain, /# Domain: a/);
  assert.match(r.board, /\| r1 \|/);
  const bad = call(s, { action: 'read', key: 'zz' });
  assert.match(bad.error, /no such row: zz/);
  assert.deepStrictEqual(bad.keys, ['r1']);
  const badDom = call(s, { action: 'read', domain: 'zz' });
  assert.match(badDom.error, /no such domain: zz/);
  assert.deepStrictEqual(badDom.keys, ['a']);
});

test('worker with a row may update its own row and is refused another', (t) => {
  const s = setup(t);
  call(s, { action: 'row', key: 'r1', title: 'One', owner: 'a' });
  call(s, { action: 'row', key: 'r2', title: 'Two', owner: 'a' });
  const w = worker({ domain: 'a', row: 'r1' });
  const ok = call(s, { action: 'row', key: 'r1', state: 'half done' }, w);
  assert.strictEqual(ok.ok, true);
  const before = fs.readFileSync(path.join(s.dir, 'records.json'), 'utf8');
  const no = call(s, { action: 'row', key: 'r2', state: 'mine now' }, w);
  assert.match(no.error, /own row/);
  assert.deepStrictEqual(no.keys, ['r1', 'r2']);
  assert.strictEqual(fs.readFileSync(path.join(s.dir, 'records.json'), 'utf8'), before);
  assert.strictEqual(s.records().rows.find((r) => r.key === 'r1').state, 'half done');
});

test('worker without a method writes a decision and is refused a row', (t) => {
  const s = setup(t);
  call(s, { action: 'row', key: 'r1', title: 'One' });
  const w = worker(undefined);
  assert.strictEqual(call(s, { action: 'decision', key: 'd1', text: 'use X' }, w).ok, true);
  assert.deepStrictEqual(s.records().decisions.map((d) => d.key), ['d1']);
  const no = call(s, { action: 'row', key: 'r1', title: 'Mine' }, w);
  assert.match(no.error, /own row/);
  assert.strictEqual(s.records().rows[0].title, 'One');
  const noWorker = call(s, { action: 'decision', key: 'd2', text: 'y' }, { role: 'worker', worker: null });
  assert.strictEqual(noWorker.ok, true);
});

test('worker is refused a domain write', (t) => {
  const s = setup(t);
  const no = call(s, { action: 'domain', domain: 'a', area: 'x' }, worker({ domain: 'a', row: 'r1' }));
  assert.match(no.error, /orchestrator only/);
  assert.strictEqual(fs.existsSync(path.join(s.dir, 'records.json')), false);
});

test('over a limit: shorten or replace, nothing written', (t) => {
  const s = setup(t);
  call(s, { action: 'row', key: 'r1', title: 'Short' });
  const file = path.join(s.dir, 'records.json');
  const before = fs.readFileSync(file, 'utf8');
  const boardBefore = fs.readFileSync(path.join(s.dir, 'BOARD.md'), 'utf8');
  fs.rmSync(path.join(s.dir, 'BOARD.md'));
  const r = call(s, { action: 'row', key: 'r1', title: 'x'.repeat(301) });
  assert.match(r.error, /shorten or replace \(301 of 300\)/);
  assert.strictEqual(r.collection, 'rows');
  assert.deepStrictEqual(r.keys, ['r1']);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
  assert.strictEqual(fs.existsSync(path.join(s.dir, 'BOARD.md')), false);
  assert.match(boardBefore, /Short/);
});

test('domain write renders domains/<name>.md; rename and remove move the file', (t) => {
  const s = setup(t);
  const dom = (n) => path.join(s.dir, 'domains', `${n}.md`);
  assert.strictEqual(call(s, { action: 'domain', domain: 'alpha', area: 'The alpha area', files: ['a.js'] }).ok, true);
  assert.match(fs.readFileSync(dom('alpha'), 'utf8'), /The alpha area/);
  assert.strictEqual(call(s, { action: 'entry', domain: 'alpha', key: 'e1', text: 'entry one' }).ok, true);
  assert.match(fs.readFileSync(dom('alpha'), 'utf8'), /entry one/);
  const ren = call(s, { action: 'domain', domain: 'alpha', rename_to: 'beta' });
  assert.strictEqual(ren.ok, true);
  assert.strictEqual(fs.existsSync(dom('alpha')), false);
  assert.strictEqual(fs.existsSync(dom('beta')), true);
  const rm = call(s, { action: 'remove', kind: 'domain', domain: 'beta' });
  assert.strictEqual(rm.ok, true);
  assert.strictEqual(fs.existsSync(dom('beta')), false);
  assert.deepStrictEqual(Object.keys(s.records().domains), []);
});

test('domain merge, remove entry, remove row, close_row with look, note', (t) => {
  const s = setup(t);
  call(s, { action: 'domain', domain: 'a' });
  call(s, { action: 'domain', domain: 'b' });
  call(s, { action: 'entry', domain: 'a', key: 'e1', text: 'one' });
  assert.strictEqual(call(s, { action: 'domain', domain: 'a', merge_into: 'b' }).ok, true);
  assert.deepStrictEqual(s.records().domains.b.entries.map((e) => e.key), ['e1']);
  assert.strictEqual(call(s, { action: 'remove', kind: 'entry', domain: 'b', key: 'e1' }).ok, true);
  call(s, { action: 'row', key: 'r1', title: 'One' });
  assert.strictEqual(call(s, { action: 'note', text: 'orchestrator note' }).ok, true);
  assert.strictEqual(call(s, { action: 'note', text: 'resume here', row: 'r1' }).ok, true);
  assert.strictEqual(s.records().rows[0].note, 'resume here');
  assert.strictEqual(call(s, { action: 'close_row', key: 'r1', look: 'the page' }).ok, true);
  assert.deepStrictEqual(s.records().look.map((l) => l.row), ['r1']);
  assert.strictEqual(call(s, { action: 'remove', kind: 'look', key: 'r1' }).ok, true);
  call(s, { action: 'row', key: 'r2', title: 'Two' });
  assert.strictEqual(call(s, { action: 'remove', kind: 'row', key: 'r2' }).ok, true);
  call(s, { action: 'item', key: 'i1', question: 'Which?', blocks: ['r9'] });
  assert.deepStrictEqual(s.records().items.map((i) => i.key), ['i1']);
  assert.strictEqual(call(s, { action: 'remove', kind: 'item', key: 'i1' }).ok, true);
});

test('strict fields and argument errors, before anything is touched', (t) => {
  const s = setup(t);
  assert.strictEqual(
    call(s, { action: 'row', key: 'r1', title: 'T', text: 'nope' }).error,
    'unknown field "text" for row — row takes: key, title, owner, touches, check, state, task',
  );
  assert.match(call(s, { action: 'read', title: 'x' }).error, /^unknown field "title" for read — read takes: key, domain$/);
  assert.match(call(s, {}).error, /^action: one of read, row, close_row/);
  assert.match(call(s, { action: 'bogus' }).error, /^action: one of read, row/);
  assert.match(call(s, { action: 'remove', key: 'r1' }).error, /^kind: one of/);
  assert.match(call(s, { action: 'domain', domain: 'a', rename_to: 'b', area: 'x' }).error, /rename_to or merge_into/);
  assert.match(call(s, { action: 'domain', domain: 'a', rename_to: 'b', merge_into: 'c' }).error, /do not go together/);
  assert.strictEqual(fs.existsSync(s.dir), false);
  assert.deepStrictEqual(s.calls, []);
});

test('opOf maps actions to library ops', () => {
  assert.deepStrictEqual(opOf({ action: 'domain', domain: 'a', area: 'x' }), { op: 'domain.put', name: 'a', area: 'x' });
  assert.deepStrictEqual(opOf({ action: 'domain', domain: 'a', rename_to: 'b' }), { op: 'domain.rename', name: 'a', to: 'b' });
  assert.deepStrictEqual(opOf({ action: 'domain', domain: 'a', merge_into: 'b' }), { op: 'domain.merge', name: 'a', into: 'b' });
  assert.deepStrictEqual(opOf({ action: 'remove', kind: 'look', key: 'r1' }), { op: 'look.remove', row: 'r1' });
  assert.deepStrictEqual(opOf({ action: 'remove', kind: 'entry', domain: 'a', key: 'e' }), { op: 'entry.remove', domain: 'a', key: 'e' });
  assert.deepStrictEqual(opOf({ action: 'close_row', key: 'r1', look: 'x' }), { op: 'row.close', key: 'r1', look: 'x' });
  assert.deepStrictEqual(opOf({ action: 'note', text: 't' }), { op: 'note.put', text: 't' });
});

test('no launch directory: refused, nothing written', (t) => {
  const s = setup(t);
  s.api.launchDirOf = () => null;
  const r = call(s, { action: 'row', key: 'r1', title: 'T' });
  assert.match(r.error, /needs a launch directory/);
  assert.strictEqual(fs.existsSync(s.dir), false);
  assert.match(call(s, { action: 'read' }).error, /needs a launch directory/);
});

test('an unused domain is offered to the owner once per run', (t) => {
  const now = new Date('2026-06-01T12:00:00Z');
  const s = setup(t, { now: () => now });
  fs.mkdirSync(s.dir, { recursive: true });
  const old = new Date(now.getTime() - 10 * 7 * 24 * 3600 * 1000).toISOString();
  fs.writeFileSync(path.join(s.dir, 'records.json'), JSON.stringify({
    version: 1, rows: [], decisions: [], items: [], look: [], orchestratorNote: '',
    domains: { stale: { area: 'old', files: [], entries: [], usedAt: old } },
  }));
  assert.strictEqual(call(s, { action: 'row', key: 'r1', title: 'One' }).ok, true);
  assert.strictEqual(call(s, { action: 'row', key: 'r2', title: 'Two' }).ok, true);
  assert.strictEqual(s.added.length, 1);
  const item = s.added[0];
  assert.strictEqual(item.key, 'unused-domain-stale');
  assert.strictEqual(item.kind, 'decision');
  assert.match(item.what, /Remove the board domain "stale"\? Unused for 10 weeks/);
  assert.deepStrictEqual(item.options, ['remove', 'keep']);
  assert.strictEqual(item.recommended, 'remove');
  assert.match(item.why, /domains\/stale\.md: no row or entry used it since 2026-03-23/);
});

test('a run that already holds the unused-domain item (any state) gets none', (t) => {
  const now = new Date('2026-06-01T12:00:00Z');
  const s = setup(t, { now: () => now });
  s.run.ownerItems = [{ key: 'unused-domain-stale', state: 'done' }];
  fs.mkdirSync(s.dir, { recursive: true });
  fs.writeFileSync(path.join(s.dir, 'records.json'), JSON.stringify({
    domains: { stale: { area: '', files: [], entries: [], usedAt: '2026-01-01T00:00:00.000Z' } },
  }));
  assert.strictEqual(call(s, { action: 'row', key: 'r1', title: 'One' }).ok, true);
  assert.strictEqual(s.added.length, 0);
});

test('a domain without usedAt is offered as never used', (t) => {
  const s = setup(t);
  fs.mkdirSync(s.dir, { recursive: true });
  fs.writeFileSync(path.join(s.dir, 'records.json'), JSON.stringify({ domains: { ghost: { area: '' } } }));
  call(s, { action: 'row', key: 'r1', title: 'One' });
  assert.match(s.added[0].what, /\? Never used$/);
  assert.match(callTool(s.run, { role: "owner" }, "board", { action: "row", key: "r1", title: "t" }, s.api).error, /sessions of a run/, "an unknown role is no orchestrator");
});

test('corrupt records.json: read and write answer { error }', (t) => {
  const s = setup(t);
  fs.mkdirSync(s.dir, { recursive: true });
  fs.writeFileSync(path.join(s.dir, 'records.json'), '{ not json');
  const r = call(s, { action: 'read' });
  assert.match(r.error, /not valid JSON/);
  assert.strictEqual(Object.keys(r).length, 1);
  const w = call(s, { action: 'row', key: 'r1', title: 'T' });
  assert.match(w.error, /not valid JSON/);
  assert.strictEqual(fs.readFileSync(path.join(s.dir, 'records.json'), 'utf8'), '{ not json');
});

// --- through the orchestration, the session-token gate and the MCP server ---

const crypto = require('crypto');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const express = require('express');
const { createLogin } = require('../src/login');
const { createAuth } = require('../src/auth');
const { createSessionTokens, scopesFor } = require('../src/session-tokens');

const CORE = path.join(__dirname, '..');
const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function tmpDir(prefix = 'vc-board-int-') {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

// A fake session manager in place of the PTYs (as test/orchestration-method-choice.test.js).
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

function makeOrch() {
  const mgr = fakeMgr();
  const broadcaster = { broadcast() {} };
  const { createOrchestration } = require('../src/orchestration');
  const { createSessionControl } = require('../src/session-control');
  const control = createSessionControl({ mgr, broadcaster, finalizeDelayMs: 5, interruptSettleMs: 5 });
  const orch = createOrchestration({
    mgr, pendingQuestions: new Map(), coreRoot: CORE, dataHome: tmpDir('vc-board-int-home-'),
    broadcaster, control,
    credentials: () => ({ apiKey: true, subscription: false }),
    models: () => [],
    pushDebounceMs: 20, relayFallbackMs: 40,
  });
  return { mgr, orch };
}

// An orchestrator run (isolation none) in `root` (a temp dir outside the repo and the apps dir);
// `method`: 'new' or none (the current method).
async function openRun({ mgr, orch }, { root = tmpDir(), method = null } = {}) {
  const r = await orch.openCli({ cwd: root, mode: 'orchestrator', engine: 'cli', isolation: 'none', ...(method ? { method } : {}) });
  const session = mgr.sessions.get(r.tabId);
  const stamp = session.settings.orchestration;
  const runFile = path.join(stamp.runDir, 'run.json');
  return {
    root, session, stamp, iid: session.instanceId,
    run: () => JSON.parse(fs.readFileSync(runFile, 'utf8')),
    // The worker's `method` is written by a later package; simulated in run.json.
    setWorkerMethod(id, m) {
      const run = JSON.parse(fs.readFileSync(runFile, 'utf8'));
      run.workers.find(w => w.id === id).method = m;
      fs.writeFileSync(runFile, JSON.stringify(run, null, 2));
    },
    worker(title, m) {
      const isNew = this.run().method === 'new';
      if (isNew) orch.methodTool(session.instanceId, { name: 'board', args: { action: 'domain', domain: 'work', area: 'test work' } });
      const w = orch.launchWorker(session.instanceId, { title, task: 'x', isolation: 'none', ...(isNew ? { domain: 'work', check: 'none' } : {}) });
      const ws = mgr.sessions.get(w.tabId);
      const id = JSON.parse(fs.readFileSync(runFile, 'utf8')).workers.find(x => x.tabId === w.tabId || x.name === w.worker).id;
      if (m) this.setWorkerMethod(id, m);
      return { id, iid: ws.instanceId, tabId: w.tabId };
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

// The route, called as lib/orchestrator-mcp.js does.
const viaRouter = (orch, route, body) => new Promise((resolve) => {
  const layer = orch.router().stack.find(l => l.route?.path === route);
  layer.route.stack[0].handle({ body }, { json: resolve });
});
const boardCall = (orch, iid, args, extra = {}) => viaRouter(orch, '/method-tool', { instanceId: iid, name: 'board', args, ...extra });
const recordsOf = (root) => JSON.parse(fs.readFileSync(path.join(root, '.cli_sessions', 'records.json'), 'utf8'));
const readText = (root, ...p) => fs.readFileSync(path.join(root, '.cli_sessions', ...p), 'utf8');

test('new method: the orchestrator writes a row through /method-tool; records.json and BOARD.md hold it', async () => {
  const c = makeOrch();
  const o = await openRun(c, { method: 'new' });
  assert.strictEqual(o.run().method, 'new');
  const r = await boardCall(c.orch, o.iid, { action: 'row', key: 'r1', title: 'One', task: 'do it' });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(recordsOf(o.root).rows.find((x) => x.key === 'r1').title, 'One');
  assert.match(readText(o.root, 'BOARD.md'), /One/);
});

test('new method: .cli_sessions is excluded from git in a repo run root', async () => {
  const c = makeOrch();
  const root = tmpDir('vc-board-int-repo-');
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main']);
  const o = await openRun(c, { root, method: 'new' });
  const r = await boardCall(c.orch, o.iid, { action: 'row', key: 'r1', title: 'One' });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(fs.existsSync(path.join(root, '.cli_sessions', 'records.json')));
  const status = execFileSync('git', ['-C', root, 'status', '--porcelain', '-uall']).toString();
  assert.ok(!status.includes('.cli_sessions'), status);
  const exclude = fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8').split('\n');
  assert.ok(exclude.includes('/.cli_sessions/'), exclude.join('|'));
});

test('new method: a worker with a row updates its own row and is refused another; a worker without one writes a decision, not a row', async () => {
  const c = makeOrch();
  const o = await openRun(c, { method: 'new' });
  for (const k of ['r1', 'r2']) assert.strictEqual((await boardCall(c.orch, o.iid, { action: 'row', key: k, title: `Row ${k}`, owner: 'a' })).ok, true);
  assert.strictEqual((await boardCall(c.orch, o.iid, { action: 'domain', domain: 'a', area: 'Area A' })).ok, true);
  const w = o.worker('mine', { domain: 'a', row: 'r1' });
  const ok = await boardCall(c.orch, w.iid, { action: 'row', key: 'r1', state: 'half done' });
  assert.strictEqual(ok.ok, true, JSON.stringify(ok));
  assert.strictEqual(recordsOf(o.root).rows.find((x) => x.key === 'r1').state, 'half done');
  const before = readText(o.root, 'records.json');
  const no = await boardCall(c.orch, w.iid, { action: 'row', key: 'r2', state: 'mine now' });
  assert.match(no.error, /own row/);
  assert.strictEqual(readText(o.root, 'records.json'), before, 'records unchanged');
  assert.notStrictEqual(recordsOf(o.root).rows.find((x) => x.key === 'r2').state, 'mine now');

  const free = o.worker('free', null);
  assert.strictEqual((await boardCall(c.orch, free.iid, { action: 'read' })).ok, true);
  assert.strictEqual((await boardCall(c.orch, free.iid, { action: 'decision', key: 'd1', text: 'use X' })).ok, true);
  assert.deepStrictEqual(recordsOf(o.root).decisions.map((d) => d.key), ['d1']);
  const noRow = await boardCall(c.orch, free.iid, { action: 'row', key: 'r1', title: 'Mine' });
  assert.match(noRow.error, /own row/);
  assert.strictEqual(recordsOf(o.root).rows.find((x) => x.key === 'r1').title, 'Row r1');
});

test('new method: over a limit the answer says shorten or replace; records.json and BOARD.md stay as they were', async () => {
  const c = makeOrch();
  const o = await openRun(c, { method: 'new' });
  await boardCall(c.orch, o.iid, { action: 'row', key: 'r1', title: 'Short' });
  const rec = readText(o.root, 'records.json');
  const board = readText(o.root, 'BOARD.md');
  const r = await boardCall(c.orch, o.iid, { action: 'row', key: 'r1', title: 'x'.repeat(301) });
  assert.match(r.error, /shorten or replace \(301 of 300\)/);
  assert.strictEqual(readText(o.root, 'records.json'), rec);
  assert.strictEqual(readText(o.root, 'BOARD.md'), board);
});

test('new method: read returns the board text; read in a new launch dir creates nothing', async () => {
  const c = makeOrch();
  const o = await openRun(c, { method: 'new' });
  const empty = await boardCall(c.orch, o.iid, { action: 'read' });
  assert.strictEqual(empty.ok, true);
  assert.strictEqual(typeof empty.board, 'string');
  assert.strictEqual(fs.existsSync(path.join(o.root, '.cli_sessions')), false, 'a read creates nothing');
  await boardCall(c.orch, o.iid, { action: 'row', key: 'r1', title: 'Findable row' });
  const r = await boardCall(c.orch, o.iid, { action: 'read' });
  assert.match(r.board, /Findable row/);
  assert.match(r.board, /\| r1 \|/);
});

test('new method: an orchestrator domain write renders domains/<name>.md', async () => {
  const c = makeOrch();
  const o = await openRun(c, { method: 'new' });
  const r = await boardCall(c.orch, o.iid, { action: 'domain', domain: 'alpha', area: 'The alpha area' });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.match(readText(o.root, 'domains', 'alpha.md'), /The alpha area/);
});

test('new method: an unused domain becomes one owner item of the run', async () => {
  const c = makeOrch();
  const o = await openRun(c, { method: 'new' });
  await boardCall(c.orch, o.iid, { action: 'row', key: 'r1', title: 'One' });
  const file = path.join(o.root, '.cli_sessions', 'records.json');
  const recs = recordsOf(o.root);
  recs.domains.stale = { area: 'old', files: [], entries: [], usedAt: new Date(Date.now() - 10 * 7 * 24 * 3600 * 1000).toISOString() };
  fs.writeFileSync(file, JSON.stringify(recs));
  assert.strictEqual((await boardCall(c.orch, o.iid, { action: 'row', key: 'r2', title: 'Two' })).ok, true);
  assert.strictEqual((await boardCall(c.orch, o.iid, { action: 'row', key: 'r3', title: 'Three' })).ok, true);
  const items = (o.run().ownerItems || []).filter((i) => String(i.key).startsWith('unused-domain-'));
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].key, 'unused-domain-stale');
  assert.strictEqual(items[0].kind, 'decision');
});

test('current method: no such tool, an empty list, tool-params as before, nothing created', { skip: needs('current') }, async () => {
  const c = makeOrch();
  const o = await openRun(c);
  assert.strictEqual(o.run().method, undefined);
  const w = o.worker('w', null);
  for (const iid of [o.iid, w.iid]) {
    assert.deepStrictEqual(await boardCall(c.orch, iid, { action: 'read' }), { error: 'no such tool: board' });
    assert.deepStrictEqual(await viaRouter(c.orch, '/method-tool', { instanceId: iid }), { tools: [] });
  }
  const tp = await viaRouter(c.orch, '/tool-params', { instanceId: o.iid });
  assert.deepStrictEqual(tp, c.orch.toolParams());
  assert.ok(!('tools' in tp));
  assert.deepStrictEqual(tp, { params: {} });
  assert.strictEqual(fs.existsSync(path.join(o.root, '.cli_sessions')), false);
});

test('new method: tool-params of the orchestrator lists board; without an instance id only params; a worker lists board', async () => {
  const c = makeOrch();
  const o = await openRun(c, { method: 'new' });
  const tp = await viaRouter(c.orch, '/tool-params', { instanceId: o.iid });
  assert.deepStrictEqual(tp.tools.map((t) => t.name), ['board']);
  assert.deepStrictEqual(tp.tools[0], BOARD_TOOL);
  assert.deepStrictEqual(await viaRouter(c.orch, '/tool-params', {}), { params: {} });
  assert.deepStrictEqual(c.orch.toolParams(), { params: {} });
  const w = o.worker('w', null);
  const list = await viaRouter(c.orch, '/method-tool', { instanceId: w.iid });
  assert.deepStrictEqual(list.tools.map((t) => t.name), ['board']);
  assert.deepStrictEqual((await viaRouter(c.orch, '/method-tool', { instanceId: o.iid })).tools.map((t) => t.name), ['board']);
});

test('method-tool refuses a body key it does not take, and writes nothing', async () => {
  const c = makeOrch();
  const o = await openRun(c, { method: 'new' });
  const w = o.worker('w', { domain: 'a', row: 'r1' });
  const before = snapshot(path.join(o.root, '.cli_sessions'));
  for (const key of ['runId', 'role', 'worker', 'launchDir']) {
    for (const iid of [o.iid, w.iid]) {
      const r = await boardCall(c.orch, iid, { action: 'row', key: 'r1', title: 'Sneaky' }, { [key]: key === 'role' ? 'orchestrator' : '/tmp/elsewhere' });
      assert.match(r.error, new RegExp(`"${key}"`), key);
    }
  }
  assert.match((await viaRouter(c.orch, '/method-tool', { instanceId: o.iid, runId: 'x' })).error, /"runId"/, 'a list call too');
  // The launch wrote the worker's row; the refused calls wrote nothing.
  assert.deepStrictEqual(snapshot(path.join(o.root, '.cli_sessions')), before);
  assert.ok(!JSON.stringify(before).includes('Sneaky'));
});

// The session-token gate in miniature (test/security-token.test.js startGate), with the orchestration router behind it.
async function startGate(t, orch) {
  const dataHome = tmpDir('vc-board-int-gate-');
  const tokens = createSessionTokens();
  const login = createLogin({ dataHome, log: { error() {}, log() {} } });
  const auth = createAuth({ authToken: 'owner-' + crypto.randomBytes(16).toString('hex'), login, sessionTokens: tokens });
  const app = express();
  app.set('trust proxy', 'loopback');
  app.use(express.json());
  app.use(auth.gateMiddleware({ isAuthExempt: () => false, log() {} }));
  app.use('/api/orchestration', orch.router());
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }));
  return { port: server.address().port, tokens };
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

const MT = '/api/orchestration/method-tool';
const S = (token) => ({ 'x-vistaclair-session': token });
const tokenFor = (g, iid, role) => g.tokens.mint(iid, { scopes: scopesFor({ orchestration: { role } }) });

test('gate: no credential 401; a worker token lists and reads, is refused a domain write and tool-params', async (t) => {
  const c = makeOrch();
  const o = await openRun(c, { method: 'new' });
  await boardCall(c.orch, o.iid, { action: 'row', key: 'r1', title: 'Gate row' });
  const w = o.worker('w', null);
  const g = await startGate(t, c.orch);
  assert.strictEqual((await httpCall(g.port, MT, { body: { instanceId: w.iid } })).status, 401);
  assert.strictEqual((await httpCall(g.port, MT, { headers: S('vcs_nope'), body: { instanceId: w.iid } })).status, 401);

  const wTok = tokenFor(g, w.iid, 'worker');
  const list = await httpCall(g.port, MT, { headers: S(wTok), body: {} });
  assert.strictEqual(list.status, 200);
  assert.deepStrictEqual(list.json.tools.map((x) => x.name), ['board']);
  const read = await httpCall(g.port, MT, { headers: S(wTok), body: { name: 'board', args: { action: 'read' } } });
  assert.strictEqual(read.status, 200);
  assert.match(read.json.board, /Gate row/);
  const before = snapshot(path.join(o.root, '.cli_sessions'));
  const dom = await httpCall(g.port, MT, { headers: S(wTok), body: { name: 'board', args: { action: 'domain', domain: 'a', area: 'x' } } });
  assert.strictEqual(dom.status, 200);
  assert.match(dom.json.error, /orchestrator only/);
  assert.deepStrictEqual(snapshot(path.join(o.root, '.cli_sessions')), before);
  assert.strictEqual(fs.existsSync(path.join(o.root, '.cli_sessions', 'domains', 'a.md')), false);
  assert.strictEqual((await httpCall(g.port, '/api/orchestration/tool-params', { headers: S(wTok), body: {} })).status, 401);

  const oTok = tokenFor(g, o.iid, 'orchestrator');
  const tp = await httpCall(g.port, '/api/orchestration/tool-params', { headers: S(oTok), body: {} });
  assert.strictEqual(tp.status, 200);
  assert.deepStrictEqual(tp.json.tools.map((x) => x.name), ['board']);
  const dw = await httpCall(g.port, MT, { headers: S(oTok), body: { name: 'board', args: { action: 'domain', domain: 'a', area: 'x' } } });
  assert.strictEqual(dw.json.ok, true, dw.text);
});

test('gate: an orchestrator token cannot name another run; its own id reads only its own board', async (t) => {
  const c = makeOrch();
  const a = await openRun(c, { method: 'new' });
  const b = await openRun(c, { method: 'new' });
  assert.notStrictEqual(a.root, b.root);
  await boardCall(c.orch, a.iid, { action: 'row', key: 'ra', title: 'Row of run A' });
  await boardCall(c.orch, b.iid, { action: 'row', key: 'rb', title: 'Row of run B' });
  const g = await startGate(t, c.orch);
  const aTok = tokenFor(g, a.iid, 'orchestrator');
  const other = await httpCall(g.port, MT, { headers: S(aTok), body: { instanceId: b.iid, name: 'board', args: { action: 'read' } } });
  assert.strictEqual(other.status, 403);
  const own = await httpCall(g.port, MT, { headers: S(aTok), body: { instanceId: a.iid, name: 'board', args: { action: 'read' } } });
  assert.strictEqual(own.status, 200);
  assert.match(own.json.board, /Row of run A/);
  assert.doesNotMatch(own.json.board, /Row of run B/);
  const noId = await httpCall(g.port, MT, { headers: S(aTok), body: { name: 'board', args: { action: 'read' } } });
  assert.match(noId.json.board, /Row of run A/);
  assert.doesNotMatch(noId.json.board, /Row of run B/);
});

test('gate: a current-method run answers no such tool and an empty list to both roles', { skip: needs('current') }, async (t) => {
  const c = makeOrch();
  const o = await openRun(c);
  const w = o.worker('w', null);
  const g = await startGate(t, c.orch);
  for (const [iid, role] of [[o.iid, 'orchestrator'], [w.iid, 'worker']]) {
    const tok = tokenFor(g, iid, role);
    const call = await httpCall(g.port, MT, { headers: S(tok), body: { name: 'board', args: { action: 'read' } } });
    assert.deepStrictEqual([call.status, call.json], [200, { error: 'no such tool: board' }]);
    const list = await httpCall(g.port, MT, { headers: S(tok), body: {} });
    assert.deepStrictEqual([list.status, list.json], [200, { tools: [] }]);
  }
  assert.strictEqual(fs.existsSync(path.join(o.root, '.cli_sessions')), false);
});

// The real MCP server against a fake dashboard. Needs the MCP SDK under mcp-servers/integrated.
const MCP_SDK = path.join(CORE, 'mcp-servers', 'integrated', 'node_modules', '@modelcontextprotocol', 'sdk');
const skipMcp = !fs.existsSync(MCP_SDK) && 'MCP SDK not installed';

// A dashboard answering by URL; `answer(url, body)` returns the JSON. `seen` records { url, body }.
async function fakeDashboard(t, answer) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (d) => { data += d; });
    req.on('end', () => {
      const body = data ? JSON.parse(data) : {};
      seen.push({ url: req.url, body });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(answer(req.url, body)));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }));
  return { port: server.address().port, seen };
}

// One MCP server process: `ask(method, params)` answers the result.
async function mcpServer(t, { port, role, instanceId }) {
  const p = spawn(process.execPath, [path.join(CORE, 'lib', 'orchestrator-mcp.js')], {
    env: { ...process.env, VISTACLAIR_DASHBOARD_PORT: String(port), VISTACLAIR_ORCH_ROLE: role, VISTACLAIR_INSTANCE_ID: instanceId, VISTACLAIR_SESSION_TOKEN: 'vcs_fake' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => p.kill());
  const waiting = new Map();
  let out = '';
  p.stdout.on('data', (d) => {
    out += d;
    let nl;
    while ((nl = out.indexOf('\n')) >= 0) {
      const line = out.slice(0, nl);
      out = out.slice(nl + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.id !== undefined && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
    }
  });
  const send = (m) => p.stdin.write(JSON.stringify(m) + '\n');
  let seq = 0;
  const ask = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 10000);
    waiting.set(id, (m) => { clearTimeout(timer); resolve(m.result || m.error); });
    send({ jsonrpc: '2.0', id, method, params });
  });
  await ask('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return { ask };
}

test('MCP orchestrator: board is listed last only when tool-params offers it; a call reaches method-tool', { skip: skipMcp }, async (t) => {
  let offer = false;
  const dash = await fakeDashboard(t, (url, body) => {
    if (url === '/api/orchestration/tool-params') return offer ? { params: {}, tools: [BOARD_TOOL] } : { params: {} };
    if (url === '/api/orchestration/method-tool' && body.name === 'board') {
      return body.args && body.args.action === 'bogus' ? { error: 'action: one of read' } : { ok: true, board: 'THE BOARD TEXT' };
    }
    return { error: `unexpected ${url}` };
  });
  const m = await mcpServer(t, { port: dash.port, role: 'orchestrator', instanceId: 'cli-orch-x' });
  const plain = (await m.ask('tools/list', {})).tools;
  assert.ok(plain.length > 3);
  assert.ok(!plain.some((x) => x.name === 'board'));
  offer = true;
  const withBoard = (await m.ask('tools/list', {})).tools;
  assert.deepStrictEqual(withBoard.map((x) => x.name), [...plain.map((x) => x.name), 'board']);
  assert.deepStrictEqual(withBoard.at(-1).inputSchema, BOARD_TOOL.inputSchema);

  dash.seen.length = 0;
  const args = { action: 'read' };
  const res = await m.ask('tools/call', { name: 'board', arguments: args });
  assert.deepStrictEqual(dash.seen, [{ url: '/api/orchestration/method-tool', body: { instanceId: 'cli-orch-x', name: 'board', args } }]);
  assert.ok(!res.isError);
  assert.match(res.content[0].text, /THE BOARD TEXT/);
  const bad = await m.ask('tools/call', { name: 'board', arguments: { action: 'bogus' } });
  assert.strictEqual(bad.isError, true);
  assert.match(bad.content[0].text, /action: one of read/);
});

test('MCP worker: board is listed only when method-tool (no name) answers it; a static call makes no other request', { skip: skipMcp }, async (t) => {
  let offer = false;
  const dash = await fakeDashboard(t, (url, body) => {
    if (url === '/api/orchestration/method-tool') return offer ? { tools: [BOARD_TOOL] } : { tools: [] };
    if (url === '/api/orchestration/report') return { ok: true };
    return { error: `unexpected ${url}` };
  });
  const m = await mcpServer(t, { port: dash.port, role: 'worker', instanceId: 'cli-worker-x' });
  const plain = (await m.ask('tools/list', {})).tools;
  assert.ok(plain.length > 0);
  assert.ok(!plain.some((x) => x.name === 'board'));
  assert.ok(!dash.seen.some((s) => s.url.endsWith('/tool-params')), 'a worker does not ask tool-params');
  offer = true;
  const withBoard = (await m.ask('tools/list', {})).tools;
  assert.deepStrictEqual(withBoard.map((x) => x.name), [...plain.map((x) => x.name), 'board']);

  dash.seen.length = 0;
  const res = await m.ask('tools/call', { name: 'report', arguments: { status: 'done', summary: 'x' } });
  assert.ok(!res.isError, JSON.stringify(res));
  assert.deepStrictEqual(dash.seen.map((s) => s.url), ['/api/orchestration/report']);
});
