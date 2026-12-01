// Helper tools of a run (src/session-tools.js, docs/session-tools.md): the block in the start
// prompt of the orchestrator and of each worker, the card lines, list_workers' idle
// time and context. A fake session manager stands in for the PTYs.
//
//   node --test test/session-tools.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const CORE = path.join(__dirname, '..');
const { toolsBlock, MAX_TOOLS, MAX_CHARS } = require('../src/session-tools');
const { orchestratorCard, workerCard } = require('../src/orchestration');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function tmpDir(prefix = 'vistaclair-tools-') {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}
const put = (dir, rel, text) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };

function fakeMgr() {
  const sessions = new Map();
  const launches = [];
  const writes = [];
  const submits = [];        // { tabId, data, opts }
  const emitted = [];        // SDK panel events: { tabId, ev }
  let history = [];          // newest first, like cli-sessions
  const closed = [];
  let seq = 0;
  const mk = (tabId) => ({
    tabId, instanceId: `cli-${tabId}`, running: false, busy: false, sessId: null, cwd: null, title: null, settings: {},
    getSettings() { return { ...this.settings }; },
    updateSettings(s) { Object.assign(this.settings, s); },
    writeWhenReady(data) { writes.push({ tabId, data }); },
    write(data) { writes.push({ tabId, data }); },
    // CliSession.submit: the text, then the CR.
    submit(data, opts) { submits.push({ tabId, data, opts }); writes.push({ tabId, data }); writes.push({ tabId, data: '\r' }); },
    // SdkSession.seedCost: a resumed member's carried-over cost.
    seedCost(usd) { this.seeded = usd; },
    // SdkSession: how its exit reads (a completed pause, a refresh's handover).
    notePaused() { this.exitNote = 'paused'; },
    noteRetired() { this.exitNote = 'replaced'; },
    // SdkSession.setAuth: the billing switch (the real one respawns).
    setAuth(auth, opts) { (this.authCalls ||= []).push([auth, opts]); this.settings.auth = auth; return { auth, applied: this.busy ? 'pending' : 'now' }; },
  });
  const mgr = {
    sessions, launches, writes, closed, submits, emitted,
    get history() { return history; },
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
    spawn(tabId, cwd, cols, rows, { resumeSessionId } = {}) {
      const s = mgr.getOrCreate(tabId);
      s.running = true;
      s.cwd = cwd;
      s.sessId = resumeSessionId || crypto.randomUUID();
      mgr.saveToHistory({ sessId: s.sessId, cwd, title: s.title, settings: s.getSettings() });
    },
    launchSession(tabId, opts) {
      const s = mgr.getOrCreate(tabId);
      if (opts.title !== undefined) s.title = opts.title;
      s.updateSettings(opts.settings || {});
      if (opts.hidden != null) s.hidden = opts.hidden;
      // An SDK session (src/sdk-session.js) has a panel: events land there.
      if (s.settings.engine === 'sdk') {
        s.kind = 'sdk';
        s.emitEvent = (ev) => emitted.push({ tabId, ev });
      }
      mgr.spawn(tabId, opts.cwd, opts.cols, opts.rows);
      launches.push({ tabId, opts });
      if (opts.prompt && opts.autoSubmit) writes.push({ tabId, data: opts.prompt });
      return s;
    },
    saveToHistory(e) {
      const prev = history.find(h => h.id === e.sessId);
      history = history.filter(h => h.id !== e.sessId);
      const f = e.flags || {};
      history.unshift({ id: e.sessId, cwd: e.cwd, title: e.title, settings: e.settings || {}, startedAt: prev?.startedAt || Date.now(), ...(f.paused ? { paused: true } : {}), ...(f.interrupted ? { interrupted: true } : {}) });
    },
    listSaved: () => history,
    findSaved: (id) => history.find(h => h.id === id) || null,
    forgetSaved(id) { history = history.filter(h => h.id !== id); },
    patchSavedSettings(id, fn) { const h = history.find(x => x.id === id); if (h) h.settings = fn(h.settings || {}); return !!h; },
    settingsNoted: [],
    noteSettingsChanged(s) { mgr.settingsNoted.push(s.tabId); },
    deleteSavedSession(id) { history = history.filter(h => h.id !== id); },
    lost: new Set(),        // sessIds whose transcript was deleted
    transcriptExists: (cwd, id) => !mgr.lost.has(id),
    closeReasons: [],
    closeQuiet(tabId, reason) { const s = sessions.get(tabId); sessions.delete(tabId); if (s) { s.running = false; closed.push(tabId); mgr.closeReasons.push(reason); } },
    broadcastTabs() {},
    noteSessionState() {},
  };
  return mgr;
}

// `extra.mgr`: another instance on the same sessions, as after a restart.
function setup(extra = {}) {
  const mgr = extra.mgr || fakeMgr();
  const broadcasts = [];
  const pendingQuestions = new Map();
  const broadcaster = { broadcast: (m) => broadcasts.push(m) };
  const { createOrchestration } = require('../src/orchestration');
  const { createSessionControl } = require('../src/session-control');
  const control = createSessionControl({ mgr, broadcaster, finalizeDelayMs: 5, interruptSettleMs: 5 });
  const orch = createOrchestration({
    mgr, pendingQuestions, coreRoot: CORE, dataHome: tmpDir('vistaclair-orch-home-'),
    broadcaster, control,
    // An API key and no subscription: an SDK session's billing is never asked.
    credentials: () => ({ apiKey: true, subscription: false }),
    models: () => [],
    pushDebounceMs: 20,
    relayFallbackMs: 40,
    ...extra,
  });
  return { mgr, orch, control, broadcasts, pendingQuestions };
}


async function openOrchestrator(cwd, opts = {}) {
  const ctx = setup(opts.setup);
  const r = await ctx.orch.openCli({ cwd, mode: 'orchestrator', engine: opts.engine || 'cli' });
  const orchSession = ctx.mgr.sessions.get(r.tabId);
  return { ...ctx, orchSession, stamp: orchSession.settings.orchestration };
}

function gitRepo() {
  const repo = tmpDir('vistaclair-tools-repo-');
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' }).toString().trim();
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  return { repo, g };
}

const TWO = {
  'tools/check.sh': '#!/usr/bin/env bash\n# Runs the gate and prints pass or fail\necho ok\n',
  'tools/sub/report.mjs': '#!/usr/bin/env node\n// Summarises a log file\n',
  'tools/nodesc.py': 'print(1)\n',
  'tools/.hidden.sh': '# hidden\n',
  'tools/notes.md': '# not a tool\n',
  'tools/sub/deep/too.sh': '# two folders down\n',
};

test('toolsBlock: run line and description per tool; dotfiles, other extensions and deeper folders are ignored', () => {
  const d = tmpDir();
  for (const [f, c] of Object.entries(TWO)) put(d, f, c);
  assert.strictEqual(toolsBlock(d), [
    'Helper tools (tools/ of your working directory; use one before typing its steps):',
    'bash tools/check.sh — Runs the gate and prints pass or fail',
    'python3 tools/nodesc.py',
    'node tools/sub/report.mjs — Summarises a log file',
  ].join('\n'));
});

test('toolsBlock: no tools/ folder, an empty one or no tool in it: empty', () => {
  const d = tmpDir();
  assert.strictEqual(toolsBlock(d), '');
  fs.mkdirSync(path.join(d, 'tools'));
  put(d, 'tools/README.md', 'x');
  assert.strictEqual(toolsBlock(d), '');
  assert.strictEqual(toolsBlock(null), '');
});

test('toolsBlock: at most 40 tools and 3,000 characters; the rest is one line "N more: ls tools/"', () => {
  const a = tmpDir();
  for (let i = 0; i < 55; i++) put(a, `tools/t${String(i).padStart(2, '0')}.sh`, '# x\n');
  const la = toolsBlock(a).split('\n');
  assert.strictEqual(la.length, 1 + MAX_TOOLS + 1);
  assert.strictEqual(la[1], 'bash tools/t00.sh — x');
  assert.strictEqual(la.at(-1), '15 more: ls tools/');

  const b = tmpDir();
  for (let i = 0; i < 30; i++) put(b, `tools/t${String(i).padStart(2, '0')}.sh`, `# ${'d'.repeat(300)}\n`);
  const blk = toolsBlock(b);
  assert.ok(blk.length <= MAX_CHARS, `${blk.length} characters`);
  const lb = blk.split('\n');
  assert.match(lb.at(-1), /^\d+ more: ls tools\/$/);
  assert.strictEqual(lb.length - 2 + Number(lb.at(-1).split(' ')[0]), 30, 'every tool is shown or counted');
});

test('the start prompt of the orchestrator and of a worker lists the tools; without tools/ it is the card alone', async () => {
  const { repo, g } = gitRepo();
  fs.writeFileSync(path.join(repo, 'f.txt'), 'x');
  g('add', '-A'); g('commit', '-qm', 'init');
  const bare = await openOrchestrator(repo);
  const bareCard = bare.orchSession.settings.appendSystemPrompt;
  assert.ok(!bareCard.includes('Helper tools (tools/ of'), 'no folder: no block');
  const w0 = bare.orch.launchWorker(bare.orchSession.instanceId, { title: 'a', task: 'x' });
  const bareWorker = bare.mgr.sessions.get(w0.tabId).settings.appendSystemPrompt;
  assert.ok(!bareWorker.includes('Helper tools (tools/ of'));
  assert.ok(bareWorker.endsWith('a broken tool is fixed, not bypassed.'), 'the card ends with its own last line');

  // two tools in the main checkout (the run's root), one more only in the worktree (tracked)
  for (const f of ['tools/check.sh', 'tools/sub/report.mjs']) put(repo, f, TWO[f]);
  g('add', '-A'); g('commit', '-qm', 'tools');
  const ctx = await openOrchestrator(repo);
  const card = ctx.orchSession.settings.appendSystemPrompt;
  assert.ok(card.endsWith(['', 'Helper tools (tools/ of your working directory; use one before typing its steps):',
    'bash tools/check.sh — Runs the gate and prints pass or fail', 'node tools/sub/report.mjs — Summarises a log file'].join('\n')), 'the orchestrator: the block after the card');
  const norm = (x) => x.replace(/[0-9a-f]{6}/g, 'ID').replace(/vistaclair-orch-home-\w+/g, 'HOME');
  assert.strictEqual(norm(card.slice(0, card.indexOf('\n\nHelper tools (tools/ of'))), norm(bareCard), 'the card itself is unchanged by the block');
  const w = ctx.orch.launchWorker(ctx.orchSession.instanceId, { title: 'a', task: 'x' });
  assert.ok(w.branch, 'a worktree');
  put(w.cwd, 'tools/own.sh', '# Only in the worktree\n');          // not committed anywhere: the worker's folder, not the root's
  put(repo, 'tools/rootonly.sh', '# Only in the root\n');
  const w2 = ctx.orch.launchWorker(ctx.orchSession.instanceId, { title: 'b', task: 'y' });
  const wp = ctx.mgr.sessions.get(w.tabId).settings.appendSystemPrompt;
  assert.ok(wp.includes('bash tools/check.sh — Runs the gate and prints pass or fail'), 'the worker: tools of its worktree');
  assert.ok(!wp.includes('rootonly'));
  // a fresh restart builds the settings again: its worktree's tools now
  const wp2 = ctx.mgr.sessions.get(w2.tabId).settings.appendSystemPrompt;
  assert.ok(!wp2.includes('rootonly'), 'the worktree is a checkout of the commit: the untracked root file is not in it');
  assert.ok(!wp2.includes('own.sh'), 'another worker\'s worktree is not read');
});

test('the card lines: worker rule 13 (at most 5 lines), the orchestrator\'s batching, haiku-for-tools and idle lines', () => {
  const run = { runId: 'abc123', orchestrator: 'orch-abc123', root: '/r', isolation: 'worktree' };
  const wc = workerCard(run, { name: 'orch-abc123-w1-x', cwd: '/r/w1', branch: 'orch/abc123/w1', base: 'main' });
  const tail = wc.split('\n').slice(wc.split('\n').findIndex(l => l.startsWith('13. ')));
  assert.ok(tail.length <= 5, 'at most 5 lines');
  assert.ok(tail.every(l => l.length < 220));
  assert.match(tail.join('\n'), /Use a listed tool before typing its steps/);
  assert.match(tail.join('\n'), /a procedure you run twice becomes one; report new tools/);
  assert.match(tail.join('\n'), /at most ~20 lines \(pass or fail\), writes full output to a file it names, exits non-zero on failure/);
  assert.match(tail.join('\n'), /Secrets come from the environment, never typed in a command; a broken tool is fixed, not bypassed/);
  assert.match(wc, /batch independent tool calls in one turn/, 'the worker card already had the batching line');
  const oc = orchestratorCard(run);
  assert.match(oc, /Commands that do not depend on each other go in one message \(several tool calls at once\), reads and searches above all\./);
  assert.match(oc, /A step that only runs listed helper tools goes to a haiku worker \(isolation none\)/);
  assert.match(oc, /A worker idle for over an hour re-writes its whole context on its next turn: above about 100k tokens of context/);
  assert.match(oc, /resume_worker "fresh"/);
  assert.ok(!orchestratorCard(run).includes('Helper tools (tools/ of'));
  assert.ok(orchestratorCard(run, { tools: 'Helper tools (x):\nbash tools/a.sh' }).endsWith('\n\nHelper tools (x):\nbash tools/a.sh'));
});

test('list_workers: an idle worker\'s line shows how long it has been idle and its context; a busy one shows none', async () => {
  const ctx = await openOrchestrator(tmpDir(), { engine: 'sdk' });
  const { orch, mgr, orchSession, stamp } = ctx;
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const s = mgr.sessions.get(w.tabId);
  const runFile = path.join(stamp.runDir, 'run.json');
  const old = new Date(Date.now() - 2 * 3600000);
  const edit = (fn) => { const r = JSON.parse(fs.readFileSync(runFile, 'utf8')); fn(r); fs.writeFileSync(runFile, JSON.stringify(r)); };
  edit(r => { r.workers[0].launchedAt = old.toISOString(); r.workers[0].contextPeak = 180000; });
  const sd = orch.getRun(stamp.runId).workers[0].sessionDir;
  for (const f of ['TODO.md', 'NOTES.md', 'transcript.jsonl']) { const p = path.join(sd, f); if (fs.existsSync(p)) fs.utimesSync(p, old, old); }
  const line = () => orch.listWorkers(orchSession.instanceId).workers[0];
  assert.match(line(), /^\S+ \| idle 2 h, 180k \|/);
  s.context = { tokens: 95000 };
  assert.match(line(), /\| idle 2 h, 95k \|/, 'the live context wins over the peak');
  s.busy = true;
  assert.match(line(), /^\S+ \| busy \|/, 'a busy worker: no idle text');
  s.busy = false; s.running = false;
  assert.match(line(), /^\S+ \| (stopped|exited), idle 2 h, 180k \|/, 'a stopped worker: idle and the peak');
  edit(r => { delete r.workers[0].contextPeak; });
  assert.match(line(), /^\S+ \| (stopped|exited), idle 2 h \|/, 'no context known: the idle time alone');
});
