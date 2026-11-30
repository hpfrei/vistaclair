// A worker whose context reaches the method's `workerRestartAt` is restarted
// instead of compacting (src/orchestration.js maybeWorkerRestart): it writes its
// resume note (the pause machinery, meta.restart), and at the finalize a fresh
// session of the same worker starts in its own slot. A fake session manager
// stands in for the PTYs and the real session control drives the pause.
//
//   node --test test/orchestration-worker-restart.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { waitFor } = require('./wait-for');

const CORE = path.join(__dirname, '..');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function tmpDir(prefix = 'vistaclair-wrestart-') {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

// The session manager of test/orchestration.test.js, cut down to what a run needs.
function fakeMgr() {
  const sessions = new Map();
  const submits = [];
  const writes = [];
  const launches = [];
  const closeReasons = [];
  let history = [];
  let seq = 0;
  const mk = (tabId) => ({
    tabId, instanceId: `cli-${tabId}`, running: false, busy: false, sessId: null, cwd: null, title: null, settings: {},
    getSettings() { return { ...this.settings }; },
    updateSettings(s) { Object.assign(this.settings, s); },
    writeWhenReady(data) { writes.push({ tabId, data }); },
    write(data) { writes.push({ tabId, data }); },
    submit(data, opts) { submits.push({ tabId, data, opts }); writes.push({ tabId, data }); writes.push({ tabId, data: '\r' }); },
    seedCost(usd) { this.seeded = usd; },
    notePaused() { this.exitNote = 'paused'; },
    noteRetired() { this.exitNote = 'replaced'; },
  });
  const mgr = {
    sessions, submits, writes, launches, closeReasons,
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
    spawn(tabId, cwd) {
      const s = mgr.getOrCreate(tabId);
      s.running = true;
      s.cwd = cwd;
      s.sessId = crypto.randomUUID();
      mgr.saveToHistory({ sessId: s.sessId, cwd, title: s.title, settings: s.getSettings() });
    },
    launchSession(tabId, opts) {
      const s = mgr.getOrCreate(tabId);
      if (opts.title !== undefined) s.title = opts.title;
      s.updateSettings(opts.settings || {});
      mgr.spawn(tabId, opts.cwd);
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
    patchSavedSettings() { return false; },
    noteSettingsChanged() {},
    deleteSavedSession(id) { history = history.filter(h => h.id !== id); },
    transcriptExists: () => true,
    closeQuiet(tabId, reason) { const s = sessions.get(tabId); sessions.delete(tabId); if (s) { s.running = false; closeReasons.push(reason); } },
    broadcastTabs() {},
    noteSessionState() {},
  };
  return mgr;
}

// A broadcaster whose listeners hear every broadcast (the server's onBroadcast).
function bus() {
  const listeners = [];
  const sent = [];
  return { sent, broadcast(m) { sent.push(m); for (const f of listeners) f(m); }, onBroadcast(f) { listeners.push(f); } };
}
const idleStatus = (b, s) => b.broadcast({ type: 'sdk:event', sessId: s.sessId, ev: { platform: { kind: 'status', state: 'idle' } } });

// `at`: the method's workerRestartAt, a number or a () => number read at every ask.
async function openRun(t, { at = 0.8, setup = {}, cwd = tmpDir(), isolation = 'none' } = {}) {
  const mgr = fakeMgr();
  const b = bus();
  const pendingQuestions = new Map();
  const { createOrchestration } = require('../src/orchestration');
  const { createSessionControl } = require('../src/session-control');
  const control = createSessionControl({ mgr, broadcaster: b, finalizeDelayMs: 5, interruptSettleMs: 5 });
  const orch = createOrchestration({
    mgr, pendingQuestions, coreRoot: CORE, dataHome: tmpDir('vistaclair-wrestart-home-'),
    broadcaster: b, control,
    credentials: () => ({ apiKey: true, subscription: false }),
    models: () => [],
    pushDebounceMs: 20, relayFallbackMs: 40, quietValveMs: 60000,
    sessionPrefs: { get: (key) => (key === 'workerRestartAt' ? (typeof at === 'function' ? at() : at) : undefined) },
    ...setup,
  });
  const r = await orch.openCli({ cwd, mode: 'orchestrator', engine: 'cli', isolation });
  const orchSession = mgr.sessions.get(r.tabId);
  const stamp = orchSession.settings.orchestration;
  return { mgr, b, orch, control, pendingQuestions, orchSession, stamp, run: () => orch.getRun(stamp.runId) };
}

const hook = (orch, session, input) => orch.handleHook(session.instanceId, input);
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const typedInto = (mgr, tabId) => mgr.writes.filter(x => x.tabId === tabId).map(x => x.data).join('\n');
const ctxOf = (r) => JSON.parse(r.stdout || '{}').hookSpecificOutput?.additionalContext || '';

// The pause takes a note as fresh when its mtime is not older than the pause: stamped a second ahead.
function writeResume(session, text = 'next: step 2') {
  const file = path.join(session.settings.sessionDir, 'NOTES.md');
  fs.writeFileSync(file, `# Notes\n\n## Resume\n\n${text}\n`);
  const later = new Date(Date.now() + 1000);
  fs.utimesSync(file, later, later);
}

// A launched worker with a context at `ratio` of its compaction threshold.
function launch(ctx, title = 'a', ratio = 0.5) {
  const w = ctx.orch.launchWorker(ctx.orchSession.instanceId, { title, task: `brief ${title}` });
  const session = ctx.mgr.sessions.get(w.tabId);
  setContext(session, ratio);
  return { w, session };
}
const setContext = (session, ratio) => { session.context = { tokens: Math.round(ratio * 200000), window: 1000000, compactAt: 200000 }; };

// The live session of a worker other than `old`, once there is one.
const freshOf = (mgr, name, old) => [...mgr.sessions.values()].find(s => s.settings.name === name && s !== old && s.running);
const workerOf = (ctx, name) => ctx.run().workers.find(w => w.name === name);
const isRestarting = (ctx, session) => !!ctx.control.pauseEntry(session)?.meta?.restart;

// The old session writes its note and ends its turn: the fresh one starts.
async function finishRestart(ctx, name, old, note = 'next: step 2') {
  writeResume(old, note);
  hook(ctx.orch, old, { hook_event_name: 'Stop' });
  return waitFor(() => freshOf(ctx.mgr, name, old), { what: `the fresh session of ${name}` });
}

test('a worker over the setting is asked for its note, then started fresh in the same place; the owner and the orchestrator hear nothing', async (t) => {
  const repo = tmpDir('vistaclair-wrestart-repo-');
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' });
  g('init', '-q'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  const ctx = await openRun(t, { cwd: repo, isolation: 'worktree' });
  const { orchSession, mgr, b, run } = ctx;
  const { w, session } = launch(ctx, 'a', 0.5);
  const seqBefore = run().events.at(-1)?.seq ?? 0;
  assert.match(w.branch, /^orch\/[0-9a-f]{6}\/w1$/);
  const before = { name: session.settings.name, sessionDir: session.settings.sessionDir, cwd: session.cwd, workerId: session.settings.orchestration.workerId };
  const orchSubmits = mgr.submits.filter(x => x.tabId === orchSession.tabId).length;
  const orchTyped = typedInto(mgr, orchSession.tabId);

  idleStatus(b, session);
  assert.ok(!isRestarting(ctx, session), '50%: nothing');
  assert.ok(!session.pausing);

  setContext(session, 0.85);
  idleStatus(b, session);
  assert.ok(isRestarting(ctx, session), '85%: restarting');
  assert.match(typedInto(mgr, session.tabId), /\[vistaclair pause\][\s\S]*report status "paused"[\s\S]*\[vistaclair restart\] Your context is at 85 % of its limit/);
  assert.strictEqual(workerOf(ctx, w.worker).paused, undefined, 'not marked paused meanwhile');
  assert.strictEqual(workerOf(ctx, w.worker).contextPeak, 170000, 'the context peak is kept');

  const fresh = await finishRestart(ctx, w.worker, session);
  assert.notStrictEqual(fresh.tabId, session.tabId);
  assert.deepStrictEqual(
    { name: fresh.settings.name, sessionDir: fresh.settings.sessionDir, cwd: fresh.cwd, workerId: fresh.settings.orchestration.workerId },
    before, 'same address, folder, worktree and worker');
  assert.strictEqual(fresh.settings.orchestration.role, 'worker');
  assert.match(typedInto(mgr, fresh.tabId), /brief a[\s\S]*fresh restart[\s\S]*## Resume/);
  assert.strictEqual(session.exitNote, 'replaced', 'a handover, not a pause');
  assert.strictEqual(mgr.closeReasons.at(-1), 'refresh');

  const rw = workerOf(ctx, w.worker);
  assert.strictEqual(rw.restarts, 1);
  assert.strictEqual(rw.lastRestart.n, 1);
  assert.strictEqual(rw.lastRestart.pct, 85);
  assert.ok(!rw.paused);
  assert.ok(!run().paused);
  assert.strictEqual(rw.branch, w.branch);
  assert.strictEqual(rw.worktree.path, w.cwd);
  assert.ok(!b.sent.some(m => m.type === 'cli:paused'), 'no "Session paused" toast');
  assert.ok(!mgr.history.some(h => h.paused), 'no paused entry saved');
  assert.deepStrictEqual(mgr.history.filter(h => h.settings.orchestration?.workerId === rw.id).map(h => h.id), [fresh.sessId], 'one saved entry of the worker: the fresh one');

  // The orchestrator was told nothing: one quiet event, no typed text.
  const events = run().events.filter(e => e.kind === 'restart');
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].quiet, true);
  assert.strictEqual(events[0].worker, w.worker);
  assert.match(events[0].text, /restarted fresh at 85 % of its context \(restart #1\)/);
  assert.deepStrictEqual(run().events.filter(e => e.seq > seqBefore && !e.quiet), [], 'no event that wakes the orchestrator');
  assert.ok(!run().events.some(e => e.kind === 'report' || e.kind === 'exited'), 'no report or exit event');
  await wait(60);
  assert.strictEqual(mgr.submits.filter(x => x.tabId === orchSession.tabId).length, orchSubmits);
  assert.strictEqual(typedInto(mgr, orchSession.tabId), orchTyped, 'the orchestrator got no typed notice');
});

test('the resume note of a restart is not a report: no wake event, lastReport kept', async (t) => {
  const ctx = await openRun(t);
  const { orch, run } = ctx;
  const { w, session } = launch(ctx, 'a', 0.5);
  orch.report(session.instanceId, { status: 'update', summary: 'halfway' });
  const events = run().events.length;
  setContext(session, 0.9);
  idleStatus(ctx.b, session);
  assert.ok(isRestarting(ctx, session));

  const r = orch.report(session.instanceId, { status: 'paused', summary: 'note written', ownerItems: [{ what: 'press the big button', why: 'only the owner can' }] });
  assert.match(r.restart, /noted/);
  assert.strictEqual(workerOf(ctx, w.worker).lastReport.status, 'update', 'lastReport is kept');
  assert.strictEqual(run().events.length, events, 'no event');
  assert.strictEqual(run().ownerItems.length, 1, 'owner items are still taken');
  // Another status behaves as always.
  orch.report(session.instanceId, { status: 'update', summary: 'more' });
  assert.strictEqual(workerOf(ctx, w.worker).lastReport.summary, 'more');
});

test('under the threshold, or the setting off: nothing, even at 99%', async (t) => {
  let at = 0.8;
  const ctx = await openRun(t, { at: () => at });
  const { b } = ctx;
  const { session } = launch(ctx, 'a', 0.79);
  idleStatus(b, session);
  assert.ok(!isRestarting(ctx, session), 'under the threshold');

  at = 0;
  setContext(session, 0.99);
  idleStatus(b, session);
  hook(ctx.orch, session, { hook_event_name: 'UserPromptSubmit' });
  session.busy = true;
  hook(ctx.orch, session, { hook_event_name: 'PostToolUse', tool_name: 'Read' });
  assert.ok(!isRestarting(ctx, session), 'setting 0: off');
  assert.ok(!ctx.control.isPausing(session));

  at = 0.8;
  session.busy = false;
  idleStatus(b, session);
  assert.ok(isRestarting(ctx, session), 'on again: it starts');
});

test('busy: a tool boundary restarts at max(setting, 90%) and the hook carries the instruction; a subagent\'s call does not', async (t) => {
  const ctx = await openRun(t);
  const { orch, mgr } = ctx;
  const { session } = launch(ctx, 'a', 0.85);
  hook(orch, session, { hook_event_name: 'UserPromptSubmit' });
  session.busy = true;
  idleStatus(ctx.b, session);
  assert.ok(!isRestarting(ctx, session), 'busy: the idle trigger waits');
  hook(orch, session, { hook_event_name: 'PostToolUse', tool_name: 'Read' });
  assert.ok(!isRestarting(ctx, session), '85% in a turn: it goes on');
  setContext(session, 0.95);
  hook(orch, session, { hook_event_name: 'PostToolUse', tool_name: 'Read', agent_id: 'sub1' });
  assert.ok(!isRestarting(ctx, session), 'a subagent\'s call is no boundary');
  const r = hook(orch, session, { hook_event_name: 'PostToolUse', tool_name: 'Read' });
  assert.ok(isRestarting(ctx, session));
  assert.match(ctxOf(r), /\[vistaclair restart\] Your context is at 95 % of its limit/);
  assert.doesNotMatch(typedInto(mgr, session.tabId), /vistaclair restart/, 'busy: never typed');
});

test('after a final report: nothing, unless a later turn has begun', async (t) => {
  const ctx = await openRun(t);
  const { orch } = ctx;
  const { session } = launch(ctx, 'a', 0.95);
  orch.report(session.instanceId, { status: 'done', summary: 'finished', verified: 'ran it' });
  idleStatus(ctx.b, session);
  assert.ok(!isRestarting(ctx, session), 'done, idle: nothing');
  // Still the turn of the report: its tool boundaries start nothing either.
  session.busy = true;
  session.busySince = Date.now() - 60000;
  hook(orch, session, { hook_event_name: 'PostToolUse', tool_name: 'Read' });
  assert.ok(!isRestarting(ctx, session), 'done, same turn: nothing');
  // A follow-up turn began after the report.
  session.busySince = Date.now() + 5;
  hook(orch, session, { hook_event_name: 'PostToolUse', tool_name: 'Read' });
  assert.ok(isRestarting(ctx, session), 'a turn after the report: it is working again');
});

test('a form of the worker waiting for the owner: nothing', async (t) => {
  const ctx = await openRun(t);
  const { session } = launch(ctx, 'a', 0.9);
  ctx.pendingQuestions.set('q1', { instanceId: session.instanceId, resolve() {} });
  idleStatus(ctx.b, session);
  assert.ok(!isRestarting(ctx, session));
  ctx.pendingQuestions.clear();
  idleStatus(ctx.b, session);
  assert.ok(isRestarting(ctx, session));
});

test('timeout: no note within refreshTimeoutMs, the old session is interrupted and the worker starts fresh', async (t) => {
  const ctx = await openRun(t, { setup: { refreshTimeoutMs: 30 } });
  const { mgr, run } = ctx;
  const { w, session } = launch(ctx, 'a', 0.9);
  idleStatus(ctx.b, session);
  assert.ok(isRestarting(ctx, session));
  const fresh = await waitFor(() => freshOf(mgr, w.worker, session), { what: 'the fresh session after the timeout' });
  assert.ok(mgr.writes.some(x => x.tabId === session.tabId && x.data === '\x1b'), 'the old session was interrupted');
  assert.ok(!mgr.history.some(h => h.paused || h.interrupted), 'no paused or interrupted entry stays');
  assert.strictEqual(workerOf(ctx, w.worker).restarts, 1);
  assert.ok(!workerOf(ctx, w.worker).paused);
  assert.strictEqual(fresh.settings.name, w.worker);
  assert.ok(run().events.some(e => e.kind === 'restart' && e.quiet));
});

test('slot: the restarted worker holds it, a queued launch stays queued', async (t) => {
  const ctx = await openRun(t);
  const { orch, orchSession, mgr, run } = ctx;
  orch.setRunMaxWorkers(run().runId, 2);
  const a = launch(ctx, 'a', 0.5);
  launch(ctx, 'b', 0.5);
  orch.launchWorker(orchSession.instanceId, { title: 'queued-one', task: 'x' });
  assert.deepStrictEqual(run().queue.map(e => e.title), ['queued-one']);
  const launches = mgr.launches.length;

  setContext(a.session, 0.9);
  idleStatus(ctx.b, a.session);
  assert.deepStrictEqual(run().queue.map(e => e.title), ['queued-one'], 'during: still queued');
  const fresh = await finishRestart(ctx, a.w.worker, a.session);
  assert.strictEqual(mgr.launches.length, launches + 1, 'only the restart started a session');
  assert.deepStrictEqual(run().queue.map(e => e.title), ['queued-one'], 'after: still queued');
  assert.strictEqual(orch.describeRun(run()).workers.filter(w => w.running).length, 2);
  assert.ok(fresh.running);
});

test('a message to a restarting worker waits for the fresh session: not submitted to the old one, taken at its start', async (t) => {
  const ctx = await openRun(t);
  const { orch, orchSession, mgr, run } = ctx;
  const { w, session } = launch(ctx, 'a', 0.9);
  idleStatus(ctx.b, session);
  assert.ok(isRestarting(ctx, session));
  const submits = mgr.submits.length;

  const sent = orch.sendMessage(orchSession.instanceId, { to: w.worker, message: 'ALSO DO THE EXPORTER' });
  assert.strictEqual(sent.delivery, 'queued');
  assert.strictEqual(mgr.submits.length, submits, 'nothing submitted into the old session');
  // The old session's tool boundary does not take the inbox either.
  session.busy = true;
  assert.doesNotMatch(ctxOf(hook(orch, session, { hook_event_name: 'PostToolUse', tool_name: 'Read' })), /EXPORTER/);
  session.busy = false;

  const fresh = await finishRestart(ctx, w.worker, session);
  assert.match(typedInto(mgr, fresh.tabId), /ALSO DO THE EXPORTER/, 'its follow-up is in the fresh brief');
  assert.match(ctxOf(hook(orch, fresh, { hook_event_name: 'SessionStart', source: 'startup' })), /ALSO DO THE EXPORTER/, 'and the inbox comes with its start');
  assert.strictEqual(run().workers[0].restarts, 1);
});

test('the orchestrator still refreshes as before, with the worker setting on', async (t) => {
  const ctx = await openRun(t, { at: 0.8 });
  const { orchSession, run } = ctx;
  orchSession.context = { tokens: 165000, window: 1000000, compactAt: 200000 };
  idleStatus(ctx.b, orchSession);
  assert.strictEqual(run().refreshing.reason, 'auto');
  assert.ok(!ctx.control.pauseEntry(orchSession).meta.restart);
  // A worker restart goes on independently of the orchestrator's refresh.
  const { w, session } = launch(ctx, 'a', 0.9);
  idleStatus(ctx.b, session);
  assert.ok(isRestarting(ctx, session));
  const fresh = await finishRestart(ctx, w.worker, session);
  assert.ok(fresh.running);
  assert.strictEqual(run().refreshing.reason, 'auto', 'the refresh is untouched');
  assert.strictEqual(run().workers[0].restarts, 1);
});

test('a run pause during a restart makes it a normal pause: the worker is paused, no fresh session, no restart counted', async (t) => {
  const ctx = await openRun(t);
  const { orch, mgr, run, b } = ctx;
  const { w, session } = launch(ctx, 'a', 0.9);
  idleStatus(b, session);
  assert.ok(isRestarting(ctx, session));

  orch.pauseRun(run().runId);
  assert.ok(!isRestarting(ctx, session), 'the entry is a plain pause now');
  writeResume(session);
  hook(orch, session, { hook_event_name: 'Stop' });
  await waitFor(() => workerOf(ctx, w.worker).paused, { what: 'the worker paused' });
  assert.strictEqual(workerOf(ctx, w.worker).restarts, undefined);
  assert.ok(mgr.findSaved(session.sessId).paused, 'saved as paused');
  assert.ok(b.sent.some(m => m.type === 'cli:paused'), 'a normal pause');
  assert.strictEqual(freshOf(mgr, w.worker, session), undefined, 'no fresh session');
  // The orchestrator writes its note last; then the run is paused.
  writeResume(ctx.orchSession, 'run note');
  hook(orch, ctx.orchSession, { hook_event_name: 'Stop' });
  await waitFor(() => run().paused, { what: 'the run paused' });
  assert.ok(run().paused);
  await wait(50);
  assert.strictEqual(freshOf(mgr, w.worker, session), undefined);
});

test('a restart that fails to start leaves the worker paused with a waking event', async (t) => {
  const ctx = await openRun(t);
  const { mgr, run } = ctx;
  const { w, session } = launch(ctx, 'a', 0.9);
  idleStatus(ctx.b, session);
  const launchSession = mgr.launchSession;
  mgr.launchSession = () => { throw new Error('no pty left'); };
  writeResume(session);
  hook(ctx.orch, session, { hook_event_name: 'Stop' });
  await waitFor(() => workerOf(ctx, w.worker).paused, { what: 'the worker paused after the failure' });
  mgr.launchSession = launchSession;
  const ev = run().events.find(e => e.kind === 'restart');
  assert.match(ev.text, /restart failed: no pty left.*resume_worker \(mode fresh\)/);
  assert.ok(!ev.quiet, 'it wakes the orchestrator');
});

test('the session baseline counts one restart', async (t) => {
  const ctx = await openRun(t);
  const { run, stamp } = ctx;
  const { w, session } = launch(ctx, 'a', 0.9);
  idleStatus(ctx.b, session);
  await finishRestart(ctx, w.worker, session);
  assert.strictEqual(workerOf(ctx, w.worker).restarts, 1);
  const { measureRun } = require('../bin/session-baseline.js');
  assert.strictEqual(measureRun(stamp.runDir).workerRestarts, 1);
  assert.strictEqual(run().events.filter(e => e.kind === 'worker-restart').length, 0);
});

// --- Gemini (agy) workers: no context count before the first usage, so turns count ---

const FAKE_AGY = path.join(tmpDir('vistaclair-wrestart-bin-'), 'agy');
fs.writeFileSync(FAKE_AGY, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
process.env.VISTACLAIR_AGY_BIN = FAKE_AGY;

// A run whose prefs allow Gemini workers; `at` is workerRestartAt, `turnsAt` agyWorkerRestartTurns.
async function openAgyRun(t, { at = 0.8, turnsAt = 3, limit = 123456 } = {}) {
  const repo = tmpDir('vistaclair-wrestart-agyrepo-');
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' });
  g('init', '-q'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  const vals = { workerRestartAt: at, geminiWorkers: true, agyWorkerContext: limit, agyWorkerRestartTurns: turnsAt };
  return openRun(t, { cwd: repo, isolation: 'worktree', setup: { sessionPrefs: { get: (key) => vals[key] } } });
}
function launchAgy(ctx, title = 'g') {
  const w = ctx.orch.launchWorker(ctx.orchSession.instanceId, { title, task: `brief ${title}`, engine: 'agy' });
  const session = ctx.mgr.sessions.get(w.tabId);
  session.engine = 'agy';
  session.context = { tokens: null, window: 123456, compactAt: 123456 };
  return { w, session };
}
const stop = (ctx, session) => hook(ctx.orch, session, { hook_event_name: 'Stop' });

test('agy worker: workerSettings carries agyContextLimit from the global setting', async (t) => {
  const ctx = await openAgyRun(t, { limit: 123456 });
  const { session } = launchAgy(ctx);
  assert.strictEqual(session.settings.engine, 'agy');
  assert.strictEqual(session.settings.agyContextLimit, 123456);
  // A claude worker carries none.
  const { session: c } = launch(ctx, 'c', 0.1);
  assert.ok(!('agyContextLimit' in c.settings));
});

test('agy worker without a context count: restarted at the N-th turn, with the turns in the text and the event', async (t) => {
  const ctx = await openAgyRun(t, { turnsAt: 3 });
  const { mgr, b, run } = ctx;
  const { w, session } = launchAgy(ctx);
  for (let i = 1; i <= 2; i++) {
    stop(ctx, session);
    idleStatus(b, session);
    assert.strictEqual(workerOf(ctx, w.worker).turns, i);
    assert.ok(!isRestarting(ctx, session), `after ${i} turns: nothing`);
  }
  stop(ctx, session);
  assert.strictEqual(workerOf(ctx, w.worker).turns, 3);
  idleStatus(b, session);
  assert.ok(isRestarting(ctx, session), 'the 3rd turn: restarting');
  assert.match(typedInto(mgr, session.tabId), /\[vistaclair restart\] You have run 3 turns without a context count: when you have written the note and reported, the server starts a fresh session of you/);

  const fresh = await finishRestart(ctx, w.worker, session);
  assert.notStrictEqual(fresh.tabId, session.tabId);
  const rw = workerOf(ctx, w.worker);
  assert.strictEqual(rw.restarts, 1);
  assert.strictEqual(rw.turns, 0);
  assert.strictEqual(rw.lastRestart.turns, 3);
  assert.ok(!('pct' in rw.lastRestart));
  const events = run().events.filter(e => e.kind === 'restart');
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].quiet, true);
  assert.match(events[0].text, /restarted fresh after 3 turns \(restart #1\)/);
});

test('agy worker: a context count wins over turns; with it under the threshold the turns do not restart', async (t) => {
  const ctx = await openAgyRun(t, { turnsAt: 2 });
  const { b } = ctx;
  const { w, session } = launchAgy(ctx);
  session.context.tokens = 1000;
  for (let i = 0; i < 4; i++) stop(ctx, session);
  idleStatus(b, session);
  assert.strictEqual(workerOf(ctx, w.worker).turns, 4);
  assert.ok(!isRestarting(ctx, session), 'counted context under the threshold: no turns restart');
});

test('agy worker: workerRestartAt 0 switches the turns restart off too', async (t) => {
  const ctx = await openAgyRun(t, { at: 0, turnsAt: 2 });
  const { w, session } = launchAgy(ctx);
  for (let i = 0; i < 5; i++) { stop(ctx, session); idleStatus(ctx.b, session); }
  assert.strictEqual(workerOf(ctx, w.worker).turns, 5);
  assert.ok(!isRestarting(ctx, session));
  assert.ok(!ctx.control.isPausing(session));
});

test('a claude worker\'s Stop does not count turns', async (t) => {
  const ctx = await openRun(t);
  const { w, session } = launch(ctx, 'a', 0.1);
  for (let i = 0; i < 3; i++) stop(ctx, session);
  assert.strictEqual(workerOf(ctx, w.worker).turns, undefined);
});
