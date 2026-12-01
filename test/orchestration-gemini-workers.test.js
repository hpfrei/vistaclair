// "Gemini workers" (src/orchestration.js geminiAllowed / setRunGeminiWorkers,
// src/session-prefs.js `geminiWorkers`, docs/session-limits.md): a launch of an
// agy worker is refused unless the run's method allows it or the owner switched
// it on for the run. A fake session manager stands in for the PTYs; no agy
// process is started (the launch is recorded by the fake).
//
//   node --test test/orchestration-gemini-workers.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const CORE = path.join(__dirname, '..');
const { createSessionPrefs } = require('../src/session-prefs');
const { needs } = require('./session-methods-present');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function tmpDir(prefix = 'vistaclair-gemini-') {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

// A stand-in agy binary: findAgyBin() only checks that the file exists.
const FAKE_BIN = path.join(tmpDir('vistaclair-gemini-bin-'), 'agy');
fs.writeFileSync(FAKE_BIN, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
process.env.VISTACLAIR_AGY_BIN = FAKE_BIN;

function repo() {
  const r = tmpDir('vistaclair-gemini-repo-');
  const g = (...a) => execFileSync('git', ['-C', r, ...a], { stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(r, 'README.md'), 'x\n');
  g('add', '.');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');
  return r;
}

function fakeMgr() {
  const sessions = new Map();
  const launches = [];
  let seq = 0;
  const mk = (tabId) => ({
    tabId, instanceId: `cli-${tabId}`, running: false, busy: false, sessId: null, cwd: null, title: null, settings: {},
    getSettings() { return { ...this.settings }; },
    updateSettings(s) { Object.assign(this.settings, s); },
    writeWhenReady() {}, write() {}, submit() {},
  });
  const mgr = {
    sessions, launches,
    nextTabId: () => `tab-g-${++seq}`,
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
      launches.push({ tabId, opts });
      return s;
    },
    listSaved: () => [],
    findSaved: () => null,
    broadcastTabs() {},
    noteSessionState() {},
  };
  return mgr;
}

function setup() {
  const mgr = fakeMgr();
  const broadcaster = { broadcast() {} };
  const { createOrchestration } = require('../src/orchestration');
  const { createSessionControl } = require('../src/session-control');
  const control = createSessionControl({ mgr, broadcaster, finalizeDelayMs: 5, interruptSettleMs: 5 });
  const dataHome = tmpDir('vistaclair-gemini-home-');
  const prefs = createSessionPrefs(dataHome);
  const orch = createOrchestration({
    mgr, pendingQuestions: new Map(), coreRoot: CORE, dataHome, broadcaster, control, sessionPrefs: prefs,
    credentials: () => ({ apiKey: true, subscription: false }),
    models: () => [],
    pushDebounceMs: 20, relayFallbackMs: 40,
  });
  return { mgr, orch, prefs };
}

// An orchestrator run of the given method in a git repo (worktree isolation, as an agy worker needs).
async function openRun(ctx, method) {
  const cwd = repo();
  const r = await ctx.orch.openCli({ cwd, mode: 'orchestrator', engine: 'cli', isolation: 'worktree', ...(method ? { method } : {}) });
  const orchSession = ctx.mgr.sessions.get(r.tabId);
  const runId = orchSession.settings.orchestration.runId;
  return {
    cwd, orchSession, runId, run: () => ctx.orch.getRun(runId),
    launch: (args) => {
      const isNew = ctx.orch.getRun(runId).method === 'new';
      if (isNew) ctx.orch.methodTool(orchSession.instanceId, { name: 'board', args: { action: 'domain', domain: 'work', area: 'test work' } });
      return ctx.orch.launchWorker(orchSession.instanceId, { title: 'g', task: 'x', ...(isNew ? { domain: 'work', check: 'none' } : {}), ...args });
    },
  };
}

const REFUSAL = 'Gemini workers are off for this session: the owner did not ask for one. Launch with a Claude model (sonnet, opus, haiku, fable). Only the owner switches them on ("Gemini workers" in the orchestrator\'s header).';
const GEMINI_LAUNCHES = [{ model: 'neon' }, { engine: 'agy' }, { model: 'gemini-4-argon-low' }];

// Nothing was created by a refused launch: no worker, queue entry, session or worktree.
function assertNothing(ctx, h, before) {
  assert.strictEqual(h.run().workers.length, before.workers, 'no worker');
  assert.deepStrictEqual(h.run().queue || [], [], 'no queue entry');
  assert.strictEqual(ctx.mgr.launches.length, before.launches, 'no session launched');
  assert.strictEqual(fs.readdirSync(path.join(h.cwd, '..')).filter(n => n.startsWith(path.basename(h.cwd) + '-w')).length, 0, 'no worktree next to the repo');
  const listed = execFileSync('git', ['-C', h.cwd, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  assert.strictEqual(listed.split('\n').filter(l => l.startsWith('worktree ')).length, 1, 'no git worktree');
}

test('the setting: on by default; a stored value wins; all() lists it', () => {
  const p = createSessionPrefs(tmpDir('vistaclair-gemini-prefs-'));
  assert.strictEqual(p.get('geminiWorkers', 'current'), true);
  assert.strictEqual(p.get('geminiWorkers', 'nope'), null);
  p.set('geminiWorkers', 'current', false);
  assert.strictEqual(p.get('geminiWorkers', 'current'), false);
  assert.throws(() => p.set('geminiWorkers', 'current', 'yes'), /boolean/);
  assert.deepStrictEqual(p.all().perMethod.geminiWorkers, { current: false });
});

test('with the setting on (the current method) nothing changes; the owner can switch it off for the run', { skip: needs('current') }, async () => {
  const ctx = setup();
  const h = await openRun(ctx);
  assert.ok(!('method' in h.run()));
  assert.strictEqual(ctx.orch.describeRun(h.run()).geminiWorkers, true);
  const res = h.launch({ model: 'neon' });
  assert.ok(res.tabId, JSON.stringify(res));
  ctx.orch.setRunGeminiWorkers(h.runId, false);
  assert.throws(() => h.launch({ model: 'neon', title: 'g2' }), (e) => e.message === REFUSAL);
  assert.ok(h.launch({ model: 'haiku', title: 'c' }).tabId);
});
