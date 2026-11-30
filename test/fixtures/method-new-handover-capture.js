'use strict';
// Captures the texts of one orchestration run, for test/method-new-handover.test.js: what the
// session method's handover points (B10-B15 of src/session-methods.js) produce in a fixed scenario
// — the seed, the refresh text and its re-ask, the fresh prompt, the warm-up, the recap, the
// events text, the relay and final texts, the worker pause text and the restart pause text, and
// the launch settings. Timestamps, ids and temp paths are replaced by placeholders, so the same
// scenario run on the same code gives the same object.
//
//   capture(repoDir, { method })   method 'current' (default) or 'new'
//
// test/fixtures/method-new-handover-current.json was produced once by running this with
// method 'current' against the tree before the handover points existed (git archive of the commit
// before M5, node_modules linked): the current method's texts must stay byte for byte.
// Nothing here spawns `claude`: a fake session manager stands in for the PTYs.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what = '') {
  for (let i = 0; i < 600; i++) { const v = fn(); if (v) return v; await wait(10); }
  throw new Error(`timeout: ${what}`);
}

function fakeMgr() {
  const sessions = new Map(); const launches = []; const writes = []; const submits = []; const emitted = [];
  let history = []; const closed = []; let seq = 0;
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
    setAuth(auth) { this.settings.auth = auth; return { auth, applied: 'now' }; },
  });
  const mgr = {
    sessions, launches, writes, closed, submits, emitted,
    get history() { return history; },
    nextTabId: () => `tab-t-${++seq}`,
    get: (tabId) => sessions.get(tabId) || null,
    getOrCreate(tabId) { if (!sessions.has(tabId)) sessions.set(tabId, mk(tabId)); return sessions.get(tabId); },
    getByInstanceId(id) { for (const s of sessions.values()) if (s.instanceId === id) return s; return null; },
    spawn(tabId, cwd, cols, rows, { resumeSessionId } = {}) {
      const s = mgr.getOrCreate(tabId); s.running = true; s.cwd = cwd; s.sessId = resumeSessionId || crypto.randomUUID();
      mgr.saveToHistory({ sessId: s.sessId, cwd, title: s.title, settings: s.getSettings() });
    },
    launchSession(tabId, opts) {
      const s = mgr.getOrCreate(tabId);
      if (opts.title !== undefined) s.title = opts.title;
      s.updateSettings(opts.settings || {});
      if (opts.hidden != null) s.hidden = opts.hidden;
      if (s.settings.engine === 'sdk') { s.kind = 'sdk'; s.emitEvent = (ev) => emitted.push({ tabId, ev }); }
      mgr.spawn(tabId, opts.cwd, opts.cols, opts.rows);
      launches.push({ tabId, opts });
      if (opts.prompt && opts.autoSubmit) writes.push({ tabId, data: opts.prompt });
      return s;
    },
    saveToHistory(e) {
      const prev = history.find((h) => h.id === e.sessId);
      history = history.filter((h) => h.id !== e.sessId);
      const f = e.flags || {};
      history.unshift({ id: e.sessId, cwd: e.cwd, title: e.title, settings: e.settings || {}, startedAt: prev?.startedAt || Date.now(), ...(f.paused ? { paused: true } : {}), ...(f.interrupted ? { interrupted: true } : {}) });
    },
    listSaved: () => history, findSaved: (id) => history.find((h) => h.id === id) || null,
    forgetSaved(id) { history = history.filter((h) => h.id !== id); },
    patchSavedSettings(id, fn) { const h = history.find((x) => x.id === id); if (h) h.settings = fn(h.settings || {}); return !!h; },
    noteSettingsChanged() {}, deleteSavedSession(id) { history = history.filter((h) => h.id !== id); },
    lost: new Set(), transcriptExists: (cwd, id) => !mgr.lost.has(id),
    closeReasons: [],
    closeQuiet(tabId, reason) { const s = sessions.get(tabId); sessions.delete(tabId); if (s) { s.running = false; closed.push(tabId); mgr.closeReasons.push(reason); } },
    broadcastTabs() {}, noteSessionState() {},
  };
  return mgr;
}

function bus() {
  const listeners = []; const sent = [];
  return { sent, broadcast(m) { sent.push(m); for (const f of listeners) f(m); }, onBroadcast(f) { listeners.push(f); } };
}
const idleStatus = (b, s) => b.broadcast({ type: 'sdk:event', sessId: s.sessId, ev: { platform: { kind: 'status', state: 'idle' } } });

const TODO = (rows) => `# TODO\n\n| id | description | depends on | status |\n|----|-------------|------------|--------|\n${rows.map((r) => `| ${r.join(' | ')} |`).join('\n')}\n`;

async function run(REPO, { method = 'current' } = {}) {
  const isNew = method === 'new';
  const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'm5snap-'));
  let tmpSeq = 0;
  const tmpDir = (p = 'd') => { const d = path.join(BASE, `${p}${++tmpSeq}`); fs.mkdirSync(d, { recursive: true }); return fs.realpathSync(d); };
  const out = {};
  const runIds = [];

  function setup(extra = {}) {
    const mgr = fakeMgr();
    const b = bus();
    const { createOrchestration } = require(path.join(REPO, 'src/orchestration'));
    const { createSessionControl } = require(path.join(REPO, 'src/session-control'));
    const control = createSessionControl({ mgr, broadcaster: b, finalizeDelayMs: 5, interruptSettleMs: 5 });
    const orch = createOrchestration({
      mgr, pendingQuestions: new Map(), coreRoot: REPO, dataHome: tmpDir('home'), broadcaster: b, control,
      credentials: () => ({ apiKey: true, subscription: false }), models: () => [],
      pushDebounceMs: 600000, relayFallbackMs: 40, quietValveMs: 600000, ...extra,
    });
    return { mgr, orch, control, b };
  }
  const hook = (orch, session, input) => orch.handleHook(session.instanceId, input);
  const typedInto = (mgr, tabId) => mgr.writes.filter((x) => x.tabId === tabId).map((x) => x.data);
  const board = (orch, session, args) => orch.methodTool(session.instanceId, { name: 'board', args });
  // A resume note: NOTES.md's `## Resume` (current), or the board's note (new): the caller's own row for a worker.
  function writeResume(orch, session, text) {
    if (isNew) { board(orch, session, { action: 'note', text }); return; }
    const file = path.join(session.settings.sessionDir, 'NOTES.md');
    fs.writeFileSync(file, `# Notes\n\n## Resume\n\n${text}\n`);
    const later = new Date(Date.now() + 1000);
    fs.utimesSync(file, later, later);
  }
  const launchArgs = (title, task, extra = {}) => (isNew
    ? { title, task, domain: 'core', check: 'it works', ...extra }
    : { title, task, ...extra });

  async function openOrch(ctx, { engine = 'cli', cwd = tmpDir('proj') } = {}) {
    const r = await ctx.orch.openCli({ cwd, mode: 'orchestrator', engine, isolation: 'none', ...(isNew ? { method: 'new' } : {}) });
    const orchSession = ctx.mgr.sessions.get(r.tabId);
    const stamp = orchSession.settings.orchestration;
    runIds.push(stamp.runId);
    if (isNew) board(ctx.orch, orchSession, { action: 'domain', domain: 'core', area: 'The core', files: ['src/core.js'] });
    return { r, orchSession, stamp, run: () => ctx.orch.getRun(stamp.runId) };
  }

  // ---------- S1: refresh scenario ----------
  {
    const ctx = setup();
    const { mgr, orch } = ctx;
    const o = await openOrch(ctx);
    const { orchSession, run } = o;
    const s1 = (k, v) => { out[`S1.${k}`] = v; };
    s1('orchestratorLaunch', { settings: mgr.launches[0].opts.settings, prompt: mgr.launches[0].opts.prompt ?? null, cwd: mgr.launches[0].opts.cwd });
    hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit', prompt: 'Build the importer and keep the owner posted' });
    hook(orch, orchSession, { hook_event_name: 'Stop' });
    const wa = orch.launchWorker(orchSession.instanceId, launchArgs('alpha', 'Build alpha: parse the files.'));
    orch.launchWorker(orchSession.instanceId, launchArgs('beta', 'Build beta: write the docs.'));
    s1('workerLaunch', mgr.launches.slice(1).map((l) => ({ settings: l.opts.settings, prompt: l.opts.prompt ?? null, cwd: l.opts.cwd, autoSubmit: l.opts.autoSubmit })));
    const sa = mgr.sessions.get(wa.tabId);
    const dir = orchSession.settings.sessionDir;
    if (!isNew) {
      fs.writeFileSync(path.join(dir, 'TODO.md'), TODO([['t1', 'Parse files', '', 'doing'], ['t2', 'Write docs', 't1', 'todo'], ['t3', 'Old', '', 'done']]));
      fs.writeFileSync(path.join(run().workers[0].sessionDir, 'TODO.md'), TODO([['a1', 'Open parser', '', 'doing'], ['a2', 'Tests', 'a1', 'todo']]));
    }
    writeResume(orch, sa, 'alpha: parser half done, next: tests');
    orch.report(sa.instanceId, { status: 'update', summary: 'parser half done', open: 'which format for dates?', ownerItems: [{ what: 'Pick the date format', why: 'parser needs it', kind: 'decision', options: ['iso', 'us'], recommended: 'iso' }] });
    s1('eventsPlain', hook(orch, orchSession, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {} }));
    s1('recapOrch', hook(orch, orchSession, { hook_event_name: 'SessionStart', source: 'resume' }));
    s1('recapWorker', hook(orch, sa, { hook_event_name: 'SessionStart', source: 'resume' }));
    if (!isNew) writeResume(orch, orchSession, 'Resume: only the date question, no worker named');
    else writeResume(orch, orchSession, 'Promised the owner a summary at the end.');
    s1('seedPaused', (orch.writeSeed(run(), { reason: 'paused' }), fs.readFileSync(path.join(dir, 'RESTART.md'), 'utf8')));
    s1('seedRefreshObj', (orch.writeSeed(run(), { reason: 'paused', refresh: { n: 2, at: new Date(Date.now() - 5000).toISOString(), cursor: 0, reason: 'auto', pct: 83, afterCompaction: true } }), fs.readFileSync(path.join(dir, 'RESTART.md'), 'utf8')));
    s1('seedRefreshObjTimedOut', (orch.writeSeed(run(), { reason: 'paused', refresh: { n: 1, at: new Date(Date.now() + 60000).toISOString(), cursor: 0, reason: 'owner', timedOut: true } }), fs.readFileSync(path.join(dir, 'RESTART.md'), 'utf8')));
    if (isNew) board(orch, orchSession, { action: 'note', text: '' });   // the refresh starts without a note: the re-ask
    const mark = mgr.writes.length;
    orch.refreshOrchestrator(run().runId);
    s1('refreshTyped', mgr.writes.slice(mark).filter((w) => w.tabId === orchSession.tabId).map((w) => w.data));
    orch.report(sa.instanceId, { status: 'update', summary: 'tests started' });
    if (!isNew) writeResume(orch, orchSession, 'Resume: only the date question o1, no worker named');
    s1('refreshReask', hook(orch, orchSession, { hook_event_name: 'Stop' }));
    writeResume(orch, orchSession, isNew ? 'Promised the owner a summary at the end; owner item o1.' : `Resume: ${run().workers.map((w) => w.name).join(' and ')} named; owner item o1.`);
    hook(orch, orchSession, { hook_event_name: 'Stop' });
    const fresh = await waitFor(() => [...mgr.sessions.values()].find((s) => s.settings.orchestration?.role === 'orchestrator' && s !== orchSession && s.running), 'fresh orchestrator');
    s1('freshAfterRefresh', { prompt: typedInto(mgr, fresh.tabId), settings: fresh.settings });
    s1('freshSeed', fs.readFileSync(path.join(dir, 'RESTART.md'), 'utf8'));
    s1('eventsHandover', hook(orch, fresh, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {} }));
    s1('recapOrchFresh', hook(orch, fresh, { hook_event_name: 'SessionStart', source: 'resume' }));
  }

  // ---------- S2: pause / resume ----------
  {
    const ctx = setup();
    const { mgr, orch } = ctx;
    const o = await openOrch(ctx);
    const { orchSession, run } = o;
    const s2 = (k, v) => { out[`S2.${k}`] = v; };
    hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit', prompt: 'Build the exporter' });
    hook(orch, orchSession, { hook_event_name: 'Stop' });
    const w1 = orch.launchWorker(orchSession.instanceId, launchArgs('one', 'brief one'));
    const w2 = orch.launchWorker(orchSession.instanceId, launchArgs('two', 'brief two'));
    const runId = run().runId;
    const s1 = mgr.sessions.get(w1.tabId); const s2s = mgr.sessions.get(w2.tabId);
    const mark = mgr.writes.length;
    orch.pauseRun(runId);
    s2('pauseOrchTyped', mgr.writes.slice(mark).filter((w) => w.tabId === orchSession.tabId).map((w) => w.data));
    s2('pauseWorkerTypedAtOnce', mgr.writes.slice(mark).filter((w) => w.tabId === s1.tabId).map((w) => w.data));
    s2('pauseWorkerHook', hook(orch, s1, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {} }));
    await waitFor(() => mgr.writes.slice(mark).some((w) => w.tabId === s2s.tabId), 'relay fallback');
    await wait(100);
    s2('pauseWorkerTypedFallback', mgr.writes.slice(mark).filter((w) => w.tabId === s2s.tabId).map((w) => w.data));
    s2('pauseWorkerStopNoNote', hook(orch, s1, { hook_event_name: 'Stop' }));
    for (const s of [s1, s2s]) { writeResume(orch, s, 'note'); hook(orch, s, { hook_event_name: 'Stop' }); }
    await waitFor(() => run().workers.every((w) => w.paused), 'workers paused');
    await waitFor(() => /Every worker of run/.test(typedInto(mgr, orchSession.tabId).join('\n')), 'final typed');
    s2('finalTyped', typedInto(mgr, orchSession.tabId).slice(-2));
    writeResume(orch, orchSession, 'run note');
    s2('finalStopHook', hook(orch, orchSession, { hook_event_name: 'Stop' }));
    await waitFor(() => run().paused, 'run paused');
    const r = orch.resumeRun(runId);
    s2('warmup', typedInto(mgr, r.tabId));
    const oSess = mgr.sessions.get(r.tabId);
    orch.pauseRun(runId);
    s2('pauseNoWorkersTyped', typedInto(mgr, r.tabId).slice(-2));
    writeResume(orch, oSess, 'second pause note');
    hook(orch, oSess, { hook_event_name: 'Stop' });
    await waitFor(() => run().paused && !mgr.sessions.has(r.tabId), 'run paused again');
    const rf = orch.resumeRun(runId, { fresh: true });
    s2('freshAfterPause', typedInto(mgr, rf.tabId));
    s2('freshAfterPauseSeed', fs.readFileSync(path.join(orchSession.settings.sessionDir, 'RESTART.md'), 'utf8'));
    s2('freshAfterPauseSettings', mgr.sessions.get(rf.tabId).settings);
  }

  // ---------- S3: worker restart ----------
  {
    const ctx = setup({ sessionPrefs: { get: (key) => (key === 'workerRestartAt' ? 0.8 : undefined) } });
    const { mgr, orch, b } = ctx;
    const o = await openOrch(ctx);
    const { orchSession, run } = o;
    const w = orch.launchWorker(orchSession.instanceId, launchArgs('long', 'a long brief'));
    const ws = mgr.sessions.get(w.tabId);
    ws.context = { tokens: 170000, window: 1000000, compactAt: 200000 };
    const mark = mgr.writes.length;
    idleStatus(b, ws);
    out['S3.restartTyped'] = mgr.writes.slice(mark).filter((x) => x.tabId === ws.tabId).map((x) => x.data);
    writeResume(orch, ws, 'restart note');
    const prevLaunches = mgr.launches.length;
    hook(orch, ws, { hook_event_name: 'Stop' });
    await waitFor(() => mgr.launches.length > prevLaunches, 'worker restarted');
    out['S3.restartedWorkerLaunch'] = mgr.launches.slice(prevLaunches).map((l) => ({ settings: l.opts.settings, prompt: l.opts.prompt }));
    const w2 = orch.launchWorker(orchSession.instanceId, launchArgs('long2', 'second long'));
    const ws2 = mgr.sessions.get(w2.tabId);
    ws2.context = { tokens: 170000, window: 1000000, compactAt: 200000 };
    idleStatus(b, ws2);
    orch.pauseRun(run().runId);
    out['S3.restartThenPause'] = { workerPauseHook: hook(orch, ws2, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {} }), typed: typedInto(mgr, ws2.tabId) };
    out['S3.pauseOrchEntry'] = typedInto(mgr, orchSession.tabId).slice(-2);
  }

  // ---------- S4: the launch settings of an Agent SDK run ----------
  {
    const ctx = setup();
    const { mgr, orch } = ctx;
    const o = await openOrch(ctx, { engine: 'sdk' });
    out['S4.sdkOrchestratorLaunch'] = { settings: mgr.launches[0].opts.settings };
    orch.launchWorker(o.orchSession.instanceId, launchArgs('sdkw', 'sdk brief', { model: 'haiku' }));
    out['S4.sdkWorkerLaunch'] = mgr.launches.slice(1).map((l) => ({ settings: l.opts.settings, prompt: l.opts.prompt }));
    out['S4.run'] = { method: o.run().method ?? null, base: o.run().base };
  }

  function normalise(text) {
    let t = text;
    runIds.forEach((id, i) => { t = t.split(id).join(`<RUN${i + 1}>`); });
    t = t.split(BASE).join('<TMP>');
    t = t.split(REPO).join('<REPO>');
    t = t.replace(/\b(orch-)([0-9a-f]{6})\b/g, '$1<RUN>');
    t = t.replace(/\b(orch\/)([0-9a-f]{6})\//g, '$1<RUN>/');
    t = t.replace(/\\"runId\\":\\"[0-9a-f]{6}\\"/g, '\\"runId\\":\\"<RUN>\\"');
    t = t.replace(/"runId":"[0-9a-f]{6}"/g, '"runId":"<RUN>"');
    t = t.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<TS>');
    t = t.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<UUID>');
    t = t.replace(/tmp\.[A-Za-z0-9]+/g, 'tmp.X');
    t = t.replace(/m5snap-[A-Za-z0-9]+/g, 'm5snap-X');
    return t;
  }
  try {
    return JSON.parse(normalise(JSON.stringify(out)));
  } finally {
    fs.rmSync(BASE, { recursive: true, force: true });
  }
}

// The run's debounce and valve (600000 ms, so that they never fire in the scenario) must not keep the process alive.
async function capture(repo, opts) {
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn, ms, ...a) => { const t = realSetTimeout(fn, ms, ...a); if (ms >= 600000) t.unref?.(); return t; };
  try {
    return await run(repo, opts);
  } finally {
    global.setTimeout = realSetTimeout;
  }
}

module.exports = { capture, fakeMgr, bus, idleStatus };
