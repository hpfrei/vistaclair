// Conformance of the session methods (docs/session-methods.md): the plumbing of an orchestration
// run, the same scenarios once per REGISTERED method. The list comes from a throwaway world's
// `orch.methodNames()`, never from this file: with VISTACLAIR_METHODS=new only `new` runs, and
// when src/method-new/ is deleted only `current` does. What legitimately differs between the
// methods lives in DRIVERS (one object per method, each the way the method's own card says); the
// assertions are the same for every method. A registered method without a driver fails the suite.
//
// The planted throw proves the suite can fail: a point of one method (a member of its object) is
// replaced by a function that throws, in a fresh copy of src/orchestration.js, and the launch
// scenario must reject. CONFORMANCE_PLANT=<method>:<member> plants it in EVERY world of the run.
//
//   node --test test/session-methods-conformance.test.js
//   CONFORMANCE_PLANT=new:workerPrompt node --test test/session-methods-conformance.test.js   # must fail
//
// A fake session manager stands in for the PTYs and the real session control drives the pauses:
// nothing here spawns `claude`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// Before anything reads them: a throwaway data home and $HOME.
const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vc-conformance-')));
process.env.VISTACLAIR_HOME = HOME;
process.env.HOME = HOME;

const test = require('node:test');
const assert = require('node:assert');
const { waitFor } = require('./wait-for');
const { fakeMgr, bus, idleStatus } = require('./session-methods-fakes');

const CORE = path.join(__dirname, '..');
const PLANT_ENV = process.env.CONFORMANCE_PLANT || '';

// The run's push debounce and quiet valve (600000 ms, so that they never fire in a test) must not keep the process alive.
const realSetTimeout = global.setTimeout;
global.setTimeout = (fn, ms, ...a) => { const t = realSetTimeout(fn, ms, ...a); if (ms >= 600000) t.unref?.(); return t; };

const dirs = [HOME];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function tmpDir(prefix = 'vc-conformance-d-') {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

const hook = (orch, session, input) => orch.handleHook(session.instanceId, input);
const ctxOf = (r) => JSON.parse((r && r.stdout) || '{}').hookSpecificOutput?.additionalContext || '';
const typedInto = (mgr, tabId) => mgr.writes.filter((x) => x.tabId === tabId).map((x) => x.data).join('\n');
const read = (file) => fs.readFileSync(file, 'utf8');
const postTool = (orch, session) => hook(orch, session, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {} });

// --- the planted throw -------------------------------------------------------------------------

// Runs build(createOrchestration) with `plant` ('<method>:<member>') in place: createMethods of
// src/session-methods.js is wrapped so that the method's `register` swaps that member for a function
// that throws, and src/orchestration.js (which destructures createMethods when it is required) is
// required afresh. The export and the require cache are restored in finally. Test-only; no seam.
function withPlant(plant, build) {
  if (!plant) return build(require('../src/orchestration').createOrchestration);
  const [plantMethod, member] = plant.split(':');
  const sm = require('../src/session-methods');
  const orchPath = require.resolve('../src/orchestration');
  const realCreate = sm.createMethods;
  const cached = require.cache[orchPath];
  sm.createMethods = (opts) => {
    const real = realCreate(opts);
    const register = (given) => {
      if (given && given.name === plantMethod) {
        if (typeof given[member] !== 'function') throw new Error(`plant ${plant}: ${member} is not a function member of ${plantMethod}`);
        given = { ...given, [member]: () => { throw new Error(`PLANTED: ${plantMethod}.${member} threw`); } };
      }
      return real.register(given);
    };
    // The real loadOwn registers through its own closure: do the same load here, through the wrapper.
    const loadOwn = (api) => {
      const dir = path.join(CORE, 'src', 'method-new');
      let mod;
      try { mod = require(dir); } catch (e) {
        if (e && e.code === 'MODULE_NOT_FOUND' && !fs.existsSync(dir)) return null;
        throw e;
      }
      const method = typeof mod === 'function' ? mod(api) : mod;
      return register(method) ? real.of(method.name) : null;
    };
    return { ...real, register, loadOwn };
  };
  delete require.cache[orchPath];
  try {
    return build(require('../src/orchestration').createOrchestration);
  } finally {
    sm.createMethods = realCreate;
    delete require.cache[orchPath];
    if (cached) require.cache[orchPath] = cached;
  }
}

// --- a world: the real orchestration and session control over a fake manager -----------------------

function world(extra = {}, plant = PLANT_ENV) {
  const mgr = fakeMgr();
  const b = bus();
  const { createSessionControl } = require('../src/session-control');
  const control = createSessionControl({ mgr, broadcaster: b, finalizeDelayMs: 5, interruptSettleMs: 5 });
  const orch = withPlant(plant, (createOrchestration) => createOrchestration({
    mgr, pendingQuestions: new Map(), coreRoot: CORE, dataHome: tmpDir('vc-conformance-home-'), broadcaster: b, control,
    credentials: () => ({ apiKey: true, subscription: false }), models: () => [],
    pushDebounceMs: 600000, relayFallbackMs: 40, quietValveMs: 600000, ...extra,
  }));
  return { mgr, b, control, orch };
}

// The registered methods, from a throwaway world (never planted): the default first.
const METHODS = world({}, '').orch.methodNames();

// --- the drivers: what legitimately differs between the methods ---------------------------------

const NOTES_RESUME = (session, text) => {
  const file = path.join(session.settings.sessionDir, 'NOTES.md');
  fs.writeFileSync(file, `# Notes\n\n## Resume\n\n${text}\n`);
  const later = new Date(Date.now() + 1000);
  fs.utimesSync(file, later, later);
};

const DRIVERS = {
  // A worker has its folder with TODO.md and NOTES.md; a resume note is a fresh `## Resume` in NOTES.md.
  current: {
    prepare() {},
    launchArgs: (args) => args,
    closeForDone() {},
    doneFields: { verified: 'ran the check: ok' },
    // The orchestrator's note names each worker of the run (its refresh and pause check it).
    writeNote(c, session, text) {
      const names = session === c.session ? ` Workers: ${c.run().workers.map((x) => x.name).join(', ')}.` : '';
      NOTES_RESUME(session, `${text}${names}`);
    },
    readState: (c) => read(path.join(c.session.settings.sessionDir, 'TODO.md')),
  },
  // A worker is launched on a row of a domain; a done needs its row closed; a note is written with the board tool.
  new: {
    prepare(c) {
      const r = c.orch.methodTool(c.iid, { name: 'board', args: { action: 'domain', domain: 'core', area: 'The core', files: ['src/core.js'] } });
      assert.strictEqual(r.ok, true, JSON.stringify(r));
    },
    launchArgs: (args) => ({ domain: 'core', check: 'it works', ...args }),
    closeForDone(c, w, ws) {
      const row = c.run().workers.find((x) => x.name === w.worker)?.method?.row;
      assert.ok(row, 'the worker has a row');
      const r = c.orch.methodTool(ws.instanceId, { name: 'board', args: { action: 'close_row', key: row } });
      assert.strictEqual(r.ok, true, JSON.stringify(r));
    },
    doneFields: { verified: 'ran the check: ok' },
    writeNote(c, session, text) {
      const r = c.orch.methodTool(session.instanceId, { name: 'board', args: { action: 'note', text } });
      assert.strictEqual(r.ok, true, JSON.stringify(r));
    },
    readState: (c) => read(path.join(c.cwd, '.cli_sessions', 'BOARD.md')),
  },
};

// --- a run of one method ---------------------------------------------------------------------

// A run of `m` in `cwd`, its orchestrator session open, the driver's preparation done.
async function open(m, { cwd = tmpDir('vc-conformance-proj-'), isolation = 'none', extra = {}, plant = PLANT_ENV } = {}) {
  const d = DRIVERS[m];
  const w = world(extra, plant);
  const { mgr, orch } = w;
  const r = await orch.openCli({ cwd, mode: 'orchestrator', engine: 'cli', isolation, method: m });
  const session = mgr.sessions.get(r.tabId);
  const runId = session.settings.orchestration.runId;
  const c = {
    ...w, m, d, cwd, session, iid: session.instanceId, runId, tabId: r.tabId,
    run: () => orch.getRun(runId),
    runJson: () => JSON.parse(read(path.join(session.settings.orchestration.runDir, 'run.json'))),
    typed: (tabId = r.tabId) => typedInto(mgr, tabId),
    sessionOf: (worker) => [...mgr.sessions.values()].find((s) => s.settings.orchestration?.workerId === worker.id && s.running),
    // The orchestrator has had its first turn and is idle.
    idle() {
      hook(orch, session, { hook_event_name: 'UserPromptSubmit', prompt: 'Build the importer and keep the owner posted' });
      hook(orch, session, { hook_event_name: 'Stop' });
    },
    // A worker: its launch answer and its session.
    launch(title = 'alpha', task = `Build ${title}: parse the files.`, more = {}) {
      const w2 = orch.launchWorker(c.iid, d.launchArgs({ title, task, ...more }));
      if (w2.queued) return w2;
      return { ...w2, task, session: mgr.sessions.get(w2.tabId) };
    },
    // The worker closes what its method asks and reports done.
    done(w, summary = 'did it', extra2 = {}) {
      d.closeForDone(c, w, w.session);
      return orch.report(w.session.instanceId, { status: 'done', summary, ...d.doneFields, ...extra2 });
    },
    // After its done report a worker is closed: by the method (`new` launches with closeWhenDone) or by close_worker.
    closeDone(w) {
      const rw = () => c.run().workers.find((x) => x.name === w.worker);
      if (!rw().closed) assert.strictEqual(orch.closeWorker(c.iid, { worker: w.worker }).closed, true);
      assert.ok(rw().closed, 'the worker is marked closed');
      assert.ok(!mgr.sessions.has(w.tabId), 'the worker session is gone');
    },
    freshOrchestrator: () => [...mgr.sessions.values()].find((s) => s.settings.orchestration?.role === 'orchestrator' && s !== session && s.running),
  };
  d.prepare(c);
  return c;
}

// A message typed into `session` at once, or taken from its inbox at its next hook.
function received(c, session, delivery, text) {
  if (delivery === 'submitted') return typedInto(c.mgr, session.tabId).includes(text);
  assert.strictEqual(delivery, 'queued', `delivery: ${delivery}`);
  return ctxOf(postTool(c.orch, session)).includes(text);
}

// A git repo on main with one commit.
function gitRepo() {
  const repo = tmpDir('vc-conformance-repo-');
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' }).toString().trim();
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'f.txt'), 'one\n');
  g('add', '.'); g('commit', '-qm', 'init');
  return { repo, g };
}

// --- the scenarios: the same for every method ---------------------------------------------------

const SCENARIOS = [];
const scenario = (name, fn) => SCENARIOS.push([name, fn]);

scenario('1 open a run', async (m) => {
  const c = await open(m);
  assert.ok(fs.existsSync(path.join(c.session.settings.orchestration.runDir, 'run.json')), 'run.json exists');
  assert.strictEqual(c.runJson().runId, c.runId);
  const stamp = c.session.settings.orchestration;
  assert.strictEqual(stamp.runId, c.runId);
  assert.strictEqual(stamp.role, 'orchestrator');
  const run = c.orch.getRun(c.runId);
  assert.ok(run, 'getRun knows the run');
  assert.strictEqual(run.method ?? c.orch.methodNames()[0], m, 'the run records its method (absent = the default)');
  assert.ok(c.orch.methodNames().includes(m));
});

scenario('2 launch a worker', launchScenario);
async function launchScenario(m, opts) {
  const c = await open(m, opts);
  c.idle();
  const w = c.launch('alpha', 'Build alpha: parse the CSV files.');
  assert.ok(w.worker && w.tabId, JSON.stringify(w));
  assert.strictEqual(w.session.settings.orchestration.role, 'worker');
  assert.strictEqual(w.session.settings.orchestration.runId, c.runId);
  assert.ok(c.run().workers.some((x) => x.name === w.worker), 'the run lists the worker');
  const first = c.mgr.launches.find((l) => l.tabId === w.tabId);
  assert.ok(first, 'the worker session was launched');
  assert.ok(`${first.opts.prompt || ''}\n${typedInto(c.mgr, w.tabId)}`.includes('Build alpha: parse the CSV files.'), 'its first message holds the task text');
}

scenario('3 hook delivery', async (m) => {
  const c = await open(m);
  c.idle();
  const w = c.launch();
  c.orch.report(w.session.instanceId, { status: 'update', summary: 'parser MARKER-3 half done' });
  const ctx = ctxOf(postTool(c.orch, c.session));
  assert.ok(ctx.includes('MARKER-3'), `the report reached the orchestrator's next PostToolUse hook: ${ctx}`);
  assert.ok(ctx.includes(w.worker), 'the worker is named');
  assert.strictEqual(ctxOf(postTool(c.orch, c.session)).includes('MARKER-3'), false, 'delivered once');
});

scenario('4 a message between sessions', async (m) => {
  const c = await open(m);
  c.idle();
  const w = c.launch();
  const down = c.orch.sendMessage(c.iid, { to: w.worker, message: 'DOWN-4 use the new schema' });
  assert.strictEqual(down.ok, true);
  assert.ok(received(c, w.session, down.delivery, 'DOWN-4 use the new schema'), 'orchestrator -> worker');
  const up = c.orch.sendMessage(w.session.instanceId, { to: 'orchestrator', message: 'UP-4 which schema?' });
  assert.strictEqual(up.ok, true);
  assert.ok(received(c, c.session, up.delivery, 'UP-4 which schema?'), 'worker -> orchestrator');
  const out = c.orch.sendToSession(w.worker, 'OUTSIDE-4 job finished', { from: 'apps' });
  assert.strictEqual(out.delivered, true);
  assert.ok(received(c, w.session, out.how, 'OUTSIDE-4 job finished'), 'a message from outside the run');
});

scenario('5 report done and landing in a worktree', async (m) => {
  const { repo, g } = gitRepo();
  const c = await open(m, { cwd: repo, isolation: 'worktree' });
  assert.strictEqual(c.run().isolation, 'worktree');
  c.idle();
  const w = c.launch('alpha', 'Add a.txt.');
  assert.ok(w.branch && w.cwd && w.cwd !== repo, 'the worker has its own worktree');
  assert.ok(fs.existsSync(w.cwd));
  fs.writeFileSync(path.join(w.cwd, 'a.txt'), 'a\n');
  execFileSync('git', ['-C', w.cwd, 'add', '-A']);
  execFileSync('git', ['-C', w.cwd, 'commit', '-qm', 'add a']);
  const before = g('rev-parse', 'main');
  const r = c.done(w, 'added a.txt', { filesChanged: ['a.txt'] });
  assert.strictEqual(r.ok, true);
  await c.orch.landingOf(w.worker);
  assert.ok(fs.existsSync(path.join(repo, 'a.txt')), 'the file landed on the repo\'s branch');
  assert.notStrictEqual(g('rev-parse', 'main'), before, 'main moved');
  const rec = c.run().landings?.[0];
  assert.ok(rec, 'the run records the landing');
  assert.strictEqual(rec.worker, w.worker);
  assert.strictEqual(rec.preLandSha, before);
  assert.strictEqual(rec.mergeSha, g('rev-parse', 'main'));
  assert.ok(!c.run().workers[0].landing, 'nothing in flight');
});

scenario('6 the queue', async (m) => {
  const c = await open(m);
  c.idle();
  c.orch.setRunMaxWorkers(c.runId, 1);
  assert.strictEqual(c.run().maxWorkers, 1);
  const a = c.launch('alpha');
  assert.ok(!a.queued, 'the first launch starts');
  const b = c.launch('beta');
  assert.strictEqual(b.queued, true, 'the second launch is queued');
  assert.strictEqual(c.run().queue.length, 1);
  assert.strictEqual(c.run().workers.length, 1);
  assert.strictEqual(c.mgr.launches.filter((l) => l.opts.settings?.orchestration?.role === 'worker').length, 1, 'only one worker started');

  c.done(a);
  c.closeDone(a);
  await waitFor(() => c.run().workers.length === 2, { what: 'the queued launch starts in the freed slot' });
  assert.deepStrictEqual(c.run().queue || [], []);
  const second = c.run().workers[1];
  assert.ok(c.sessionOf(second), 'its session runs');
  assert.match(second.title, /beta/);
});

scenario('7 pause and resume', async (m) => {
  const c = await open(m);
  c.idle();
  const w = c.launch();
  c.orch.pauseRun(c.runId);
  await waitFor(() => c.control.isPausing(w.session), { what: 'the worker is pausing' });
  c.d.writeNote(c, w.session, 'Done: a. Open: b. Next: c.');
  hook(c.orch, w.session, { hook_event_name: 'Stop' });
  await waitFor(() => c.run().workers.every((x) => x.paused), { what: 'the worker is paused' });
  await waitFor(() => /Every worker of run/.test(c.typed()), { what: 'the orchestrator is told every worker paused' });
  c.d.writeNote(c, c.session, 'Run note: the owner expects a summary.');
  hook(c.orch, c.session, { hook_event_name: 'Stop' });
  await waitFor(() => c.run().paused && !c.mgr.sessions.has(c.tabId), { what: 'the run is paused' });
  assert.ok(c.run().workers[0].paused, 'the worker is paused');
  assert.strictEqual(c.mgr.sessions.size, 0, 'no session of the run is live');

  const back = c.orch.resumeRun(c.runId);
  const o2 = c.mgr.sessions.get(back.tabId);
  assert.ok(o2 && o2.running, 'the orchestrator is back');
  assert.strictEqual(o2.settings.orchestration.role, 'orchestrator');
  assert.strictEqual(o2.settings.orchestration.runId, c.runId);
  const r = c.orch.resumeWorker(o2.instanceId, { worker: w.worker, mode: 'continue', message: 'go on' });
  const ws2 = c.mgr.sessions.get(r.tabId);
  assert.ok(ws2 && ws2.running, 'the worker is resumed');
  assert.strictEqual(ws2.settings.orchestration.workerId, w.session.settings.orchestration.workerId);
  assert.ok(!c.run().workers[0].paused);
  assert.ok(!c.run().paused);
});

scenario('8 refresh', async (m) => {
  const c = await open(m);
  c.idle();
  c.launch();
  assert.strictEqual(c.orch.refreshOrchestrator(c.runId).refreshing, true);
  c.d.writeNote(c, c.session, 'Promised the owner a summary at the end.');
  hook(c.orch, c.session, { hook_event_name: 'Stop' });
  const fresh = await waitFor(() => c.freshOrchestrator(), { what: 'the fresh orchestrator' });
  assert.ok(!c.mgr.sessions.has(c.tabId), 'the old orchestrator is closed');
  assert.strictEqual(fresh.settings.orchestration.role, 'orchestrator');
  assert.strictEqual(fresh.settings.orchestration.runId, c.runId);
  const seed = path.join(c.session.settings.sessionDir, 'RESTART.md');
  assert.ok(fs.existsSync(seed) && read(seed).trim().length > 0, 'RESTART.md is written in the session folder');
  assert.ok(c.typed(fresh.tabId).includes(seed), 'the fresh orchestrator is pointed at it');
});

scenario('9 worker restart', async (m) => {
  const c = await open(m, { extra: { sessionPrefs: { get: (key) => (key === 'workerRestartAt' ? 0.8 : undefined) } } });
  c.idle();
  const w = c.launch();
  const ws = w.session;
  ws.context = { tokens: 170000, window: 1000000, compactAt: 200000 };
  idleStatus(c.b, ws);
  assert.ok(c.control.isPausing(ws), 'the restart began');
  c.d.writeNote(c, ws, 'Done: a. Open: b. Next: c.');
  hook(c.orch, ws, { hook_event_name: 'Stop' });
  const fresh = await waitFor(() => [...c.mgr.sessions.values()].find((s) => s.settings.name === w.worker && s !== ws && s.running), { what: 'the fresh session of the worker' });
  assert.notStrictEqual(fresh.tabId, ws.tabId);
  assert.strictEqual(fresh.settings.orchestration.workerId, ws.settings.orchestration.workerId, 'the same worker');
  assert.strictEqual(fresh.settings.orchestration.role, 'worker');
  const rw = c.run().workers[0];
  assert.strictEqual(rw.restarts, 1);
  assert.ok(!rw.paused, 'not shown as paused');
  assert.ok(!c.run().paused);
  assert.ok(!c.mgr.history.some((h) => h.paused), 'no paused entry saved');
});

scenario('10 owner items', async (m) => {
  const c = await open(m);
  c.idle();
  const w = c.launch();
  const r = c.orch.report(w.session.instanceId, { status: 'update', summary: 'halfway', ownerItems: [{ what: 'Press the OWNER-10 button', why: 'only the owner can', kind: 'action' }] });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.ownerItems.added, 1);
  const listed = c.orch.ownerList(c.runId);
  assert.strictEqual(listed.length, 1);
  const item = listed[0].items.find((i) => /OWNER-10/.test(i.what));
  assert.ok(item, `the item is listed: ${JSON.stringify(listed)}`);
  assert.strictEqual(item.state, 'open');
  const res = c.orch.ownerResolve({ runId: c.runId, id: item.id, action: 'done' });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(c.run().ownerItems.find((i) => i.id === item.id).state, 'done');
  assert.ok(!c.orch.ownerList(c.runId)[0].items.some((i) => i.id === item.id && i.state === 'open'), 'no longer open');
});

scenario('11 close', async (m) => {
  const c = await open(m);
  c.idle();
  // Closed by close_worker: launched without closeWhenDone, the same for every method.
  const w = c.launch('alpha', 'Build alpha.', { closeWhenDone: false });
  c.done(w, 'finished');
  assert.ok(!c.run().workers[0].closed, 'not closed by itself');
  const closed = c.orch.closeWorker(c.iid, { worker: w.worker });
  assert.strictEqual(closed.closed, true);
  assert.strictEqual(closed.lastReport, 'done');
  assert.ok(!c.mgr.sessions.has(w.tabId), 'the worker session is gone');
  assert.ok(c.run().workers[0].closed, 'the worker is marked closed');
  // Closed the way the method does it by default.
  const w2 = c.launch('beta', 'Build beta.');
  c.done(w2, 'finished too');
  c.closeDone(w2);
  assert.ok(!c.run().closed, 'the run is still open');
  const end = c.orch.endRun(c.iid);
  assert.strictEqual(end.closed, true);
  assert.deepStrictEqual(end.kept, []);
  assert.strictEqual(c.run().closed, true, 'the run is marked ended');
  assert.ok(c.run().workers.every((x) => !c.sessionOf(x)), 'no worker session runs');
});

scenario('12 the run answer', async (m) => {
  const c = await open(m);
  c.idle();
  const w = c.launch();
  const answer = c.orch.runAnswer(c.run());
  assert.strictEqual(answer.runId, c.runId);
  assert.strictEqual(answer.workers.length, 1);
  assert.strictEqual(answer.workers[0].name, w.worker);
  assert.ok(Array.isArray(answer.events));
  assert.strictEqual(typeof answer.todoText, 'string');
  assert.ok(answer.todoText.length > 0);
  assert.strictEqual(answer.todoText, c.d.readState(c), 'the answer carries the state the method keeps');
  const listed = c.orch.listWorkers(c.iid);
  assert.strictEqual(listed.runId, c.runId);
  assert.strictEqual(listed.workers.length, 1);
  assert.ok(String(listed.workers[0]).includes(w.worker) || JSON.stringify(listed.workers[0]).includes(w.worker));
  const full = c.orch.listWorkers(c.iid, { detail: 'all' });
  assert.strictEqual(full.detail.length, 1);
  assert.strictEqual(full.detail[0].name, w.worker);
  assert.strictEqual(c.orch.describeRunById(c.runId).runId, c.runId);
  assert.strictEqual(c.orch.listRuns().length, 1);
});

// --- one test per scenario and registered method -------------------------------------------------

assert.ok(METHODS.length >= 1, 'at least one session method is registered');

for (const m of METHODS) {
  if (!DRIVERS[m]) {
    test(`${m}: no conformance driver for method ${m}`, () => {
      assert.fail(`no conformance driver for method ${m}: add DRIVERS.${m} to test/session-methods-conformance.test.js`);
    });
    continue;
  }
  for (const [name, fn] of SCENARIOS) test(`${m}: ${name}`, () => fn(m));
}

// --- the planted throw: the suite fails when a point of a method throws ----------------------------

for (const m of METHODS) {
  if (!DRIVERS[m]) continue;
  for (const member of ['workerPrompt', 'workerCard']) {
    test(`${m}: a planted throw in ${member} makes the launch scenario fail`, async () => {
      await assert.rejects(() => launchScenario(m, { plant: `${m}:${member}` }), new RegExp(`PLANTED: ${m}\\.${member} threw`));
      // The same body without the plant passes: the failure is the plant's.
      await launchScenario(m, { plant: '' });
    });
  }
}
