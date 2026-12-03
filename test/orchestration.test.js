// Orchestrator CLI sessions (src/orchestration.js): the Simple/Orchestrator ask
// behind openCli, run setup, worker launch guards, the hook decisions (caps,
// guards, report enforcement, event delivery) and worktree cleanup. A fake
// session manager stands in for the PTYs — nothing here spawns `claude`.
//
//   node --test test/

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const { waitFor } = require('./wait-for');

const CORE = path.join(__dirname, '..');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function tmpDir(prefix = 'vistaclair-orch-') {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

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

function answer(pendingQuestions, value) {
  const [entry] = pendingQuestions.values();
  assert.ok(entry, 'a question is pending');
  entry.resolve(value === null
    ? [{ id: '_cancelled', question: '', answer: 'cancelled' }]
    : [{ id: 'mode', question: 'x', answer: value }]);
}

async function openOrchestrator(t, { setup: extra, ...opts } = {}) {
  const ctx = setup(extra);
  const cwd = opts.cwd || tmpDir();
  const r = await ctx.orch.openCli({ cwd, mode: 'orchestrator', engine: 'cli', ...opts });
  const orchSession = ctx.mgr.sessions.get(r.tabId);
  const stamp = orchSession.settings.orchestration;
  return { ...ctx, cwd, r, orchSession, stamp, run: () => ctx.orch.getRun(stamp.runId) };
}

const hook = (orch, session, input) => orch.handleHook(session.instanceId, input);
const wait = (ms) => new Promise(r => setTimeout(r, ms));

test('openCli without a mode: a terminal asks, and the answer decides the launch', async () => {
  const { mgr, orch, pendingQuestions, broadcasts } = setup();
  const cwd = tmpDir();

  const simple = orch.openCli({ cwd, engine: 'cli' });
  const ask = broadcasts.find(m => m.type === 'ask:question');
  assert.ok(ask, 'the ask is broadcast');
  // The dashboard builds the form from formData.questions (askFormBuildHTML).
  // The engine is never a question.
  assert.deepStrictEqual(ask.forms[0].formData.questions.map(q => q.options.map(o => o.label)), [['Simple CLI', 'Orchestrator CLI']]);
  // The form defaults to an orchestrator.
  assert.deepStrictEqual(ask.forms[0].formData.questions.map(q => q.defaultValue), ['Orchestrator CLI']);
  assert.strictEqual(ask.forms[0].formData.newCli.given.engine, 'cli', 'the dialog is told the engine, not asked it');
  assert.strictEqual(ask.forms[0].formData.description, undefined, 'a terminal has no billing');
  assert.deepStrictEqual([...pendingQuestions.values()][0].message, ask, 'the entry keeps its broadcast for replay on reconnect');
  answer(pendingQuestions, 'Simple CLI');
  const s = await simple;
  assert.strictEqual(s.mode, 'simple');
  assert.strictEqual(s.engine, 'cli');
  assert.strictEqual(mgr.sessions.get(s.tabId).settings.orchestration, undefined);
  assert.strictEqual(pendingQuestions.size, 0, 'the answered question is gone');

  const cancelled = orch.openCli({ cwd, engine: 'cli' });
  answer(pendingQuestions, null);
  assert.deepStrictEqual(await cancelled, { cancelled: true });
  assert.strictEqual(mgr.launches.length, 1, 'cancel launches nothing');

  const o = orch.openCli({ cwd, engine: 'cli' });
  const dup = await orch.openCli({ cwd, engine: 'cli' });
  assert.strictEqual(dup.duplicate, true, 'a second open of the same target joins the pending ask');
  answer(pendingQuestions, 'Orchestrator CLI');
  const res = await o;
  assert.strictEqual(res.mode, 'orchestrator');
  const st = mgr.sessions.get(res.tabId).settings;
  assert.strictEqual(st.orchestration.role, 'orchestrator');
  assert.match(st.name, /^orch-[0-9a-f]{6}$/);
  assert.match(st.appendSystemPrompt, /You are the ORCHESTRATOR/);
  // Its TODO lives in its session folder, not in the run directory.
  assert.ok(st.appendSystemPrompt.includes(`TODO.md, NOTES.md and ARCHIVE.md in ${st.sessionDir}`));
  assert.strictEqual(path.basename(st.sessionDir), st.name);
  // A worker's report is trusted: the card never asks for re-verification.
  assert.match(st.appendSystemPrompt, /Done is trusted\./);
  assert.ok(!/have a worker \(or a separate reviewer worker\) run the tests/.test(st.appendSystemPrompt));
});

test('openCli with a mode and an engine never asks', async () => {
  const { orch, pendingQuestions, broadcasts } = setup();
  const r = await orch.openCli({ cwd: tmpDir(), mode: 'simple', engine: 'cli' });
  assert.strictEqual(r.mode, 'simple');
  assert.strictEqual(r.engine, 'cli');
  assert.strictEqual(pendingQuestions.size, 0);
  assert.ok(!broadcasts.some(m => m.type === 'ask:question'));
});

test('openCli: an Agent SDK session is an orchestrator, never asked Simple, a resume included; an explicit simple is kept', async () => {
  let creds = { apiKey: true, subscription: false };
  const { mgr, orch, pendingQuestions, broadcasts } = setup({ credentials: () => creds });
  const cwd = tmpDir();
  const reply = (answers) => [...pendingQuestions.values()][0].resolve(Object.entries(answers).map(([id, answer]) => ({ id, question: 'x', answer })));
  const asks = () => broadcasts.filter(m => m.type === 'ask:question');

  // SDK (the default, or named) and no mode: an orchestrator, nothing asked.
  for (const opts of [{}, { engine: 'sdk' }, { settings: { engine: 'sdk' } }]) {
    const r = await orch.openCli({ cwd, ...opts });
    assert.deepStrictEqual({ mode: r.mode, engine: r.engine, auth: r.auth }, { mode: 'orchestrator', engine: 'sdk', auth: 'apikey' });
    assert.strictEqual(mgr.sessions.get(r.tabId).settings.orchestration.role, 'orchestrator');
  }
  assert.strictEqual(asks().length, 0);

  // An explicit simple is honoured (Pro's tools edit, APP.md recreate).
  const rs = await orch.openCli({ cwd, mode: 'simple', engine: 'sdk' });
  assert.strictEqual(rs.mode, 'simple');
  assert.strictEqual(mgr.sessions.get(rs.tabId).settings.orchestration, undefined);

  // A terminal still asks Simple / Orchestrator.
  const t = orch.openCli({ cwd, engine: 'cli' });
  assert.deepStrictEqual(asks().at(-1).forms[0].formData.questions.map(q => q.id), ['mode']);
  reply({ mode: 'Simple CLI' });
  assert.strictEqual((await t).mode, 'simple');

  // Both credentials: billing alone; the dialog is told the mode, so it offers no Simple.
  creds = { apiKey: true, subscription: true };
  const b = orch.openCli({ cwd });
  const fd = asks().at(-1).forms[0].formData;
  assert.deepStrictEqual(fd.questions.map(q => q.id), ['auth']);
  assert.ok(!JSON.stringify(fd.questions).includes('Simple CLI'));
  assert.strictEqual(fd.newCli.given.mode, 'orchestrator');
  reply({ auth: 'API key' });
  const rb = await b;
  assert.deepStrictEqual({ mode: rb.mode, auth: rb.auth }, { mode: 'orchestrator', auth: 'apikey' });

  // A resume (Pro's app Change on an app with content) is an orchestrator too,
  // unasked: the role starts a fresh transcript, so the resume is dropped. An
  // explicit simple keeps it.
  creds = { apiKey: true, subscription: false };
  const before = asks().length;
  for (const spawnOpts of [{ resume: true }, { resumeSessionId: crypto.randomUUID() }]) {
    const rr = await orch.openCli({ cwd, engine: 'sdk', spawnOpts });
    assert.strictEqual(rr.mode, 'orchestrator');
    assert.strictEqual(mgr.sessions.get(rr.tabId).settings.orchestration.role, 'orchestrator');
    assert.deepStrictEqual(mgr.launches.at(-1).opts.spawnOpts, {}, 'the resume is dropped');
    const rk = await orch.openCli({ cwd, engine: 'sdk', mode: 'simple', spawnOpts });
    assert.strictEqual(mgr.sessions.get(rk.tabId).settings.orchestration, undefined);
    assert.deepStrictEqual(mgr.launches.at(-1).opts.spawnOpts, spawnOpts, 'an explicit simple keeps the resume');
  }
  assert.strictEqual(asks().length, before, 'nothing asked');
});

test('openCli never asks the engine: the Agent SDK panel, a terminal by the fallbackEngine pref, or the caller\'s', async () => {
  const dataHome = tmpDir('vistaclair-orch-home-');
  const { mgr, orch, pendingQuestions, broadcasts } = setup({ dataHome });
  const cwd = tmpDir();
  const reply = (answers) => [...pendingQuestions.values()][0].resolve(Object.entries(answers).map(([id, answer]) => ({ id, question: 'x', answer })));
  const lastAsk = () => broadcasts.filter(m => m.type === 'ask:question').at(-1);

  // The mode given, one credential: nothing to ask; the SDK panel on it.
  const ra = await orch.openCli({ cwd, mode: 'simple' });
  assert.deepStrictEqual({ mode: ra.mode, engine: ra.engine, auth: ra.auth }, { mode: 'simple', engine: 'sdk', auth: 'apikey' });
  assert.strictEqual(mgr.sessions.get(ra.tabId).settings.engine, 'sdk');
  assert.ok(!broadcasts.some(m => m.type === 'ask:question'));

  const rb = await orch.openCli({ cwd });
  assert.ok(!broadcasts.some(m => m.type === 'ask:question'), 'a new SDK session is an orchestrator, unasked');
  assert.deepStrictEqual({ mode: rb.mode, engine: rb.engine }, { mode: 'orchestrator', engine: 'sdk' });
  assert.strictEqual(orch.getRun(mgr.sessions.get(rb.tabId).settings.orchestration.runId).engine, 'sdk');

  // The fallback pref (app-prefs fallbackEngine) makes new sessions terminals.
  const caps = require('../src/capabilities');
  assert.strictEqual(caps.getFallbackEnginePref(dataHome), 'sdk', 'unset is the SDK');
  assert.strictEqual(caps.setFallbackEnginePref(dataHome, 'terminal'), true);
  assert.strictEqual(caps.setFallbackEnginePref(dataHome, 'pty'), false);
  const rc = await orch.openCli({ cwd, mode: 'simple' });
  assert.deepStrictEqual({ engine: rc.engine, auth: rc.auth }, { engine: 'cli', auth: null });
  assert.strictEqual(mgr.sessions.get(rc.tabId).settings.engine, 'cli');
  const d = orch.openCli({ cwd });
  assert.strictEqual(lastAsk().forms[0].formData.newCli.given.engine, 'cli');
  reply({ mode: 'Orchestrator CLI', engine: 'Agent SDK panel' });
  const rd = await d;
  assert.strictEqual(rd.engine, 'cli', 'an engine answer is ignored');
  assert.strictEqual(orch.getRun(mgr.sessions.get(rd.tabId).settings.orchestration.runId).engine, 'cli');

  // A caller (Pro, a resume) may still name either engine, whatever the pref.
  assert.strictEqual((await orch.openCli({ cwd, mode: 'simple', settings: { engine: 'sdk' } })).engine, 'sdk');
  caps.setFallbackEnginePref(dataHome, 'sdk');
  assert.deepStrictEqual(caps.readAppPrefs(dataHome), {}, 'back to the default leaves no key behind');
  assert.strictEqual((await orch.openCli({ cwd, mode: 'simple', engine: 'cli' })).engine, 'cli');
  assert.strictEqual((await orch.openCli({ cwd, mode: 'simple' })).engine, 'sdk');
});

test('openCli: an SDK session\'s billing is asked only when both credentials exist; a run\'s workers inherit it', async () => {
  let creds = { apiKey: true, subscription: true };
  const { mgr, orch, pendingQuestions, broadcasts } = setup({ credentials: () => creds });
  const cwd = tmpDir();
  const reply = (answers) => [...pendingQuestions.values()][0].resolve(Object.entries(answers).map(([id, answer]) => ({ id, question: 'x', answer })));
  const lastAsk = () => broadcasts.filter(m => m.type === 'ask:question').at(-1);

  // A new SDK session: an orchestrator, its billing asked alone.
  const a = orch.openCli({ cwd });
  const qs = lastAsk().forms[0].formData.questions;
  assert.deepStrictEqual(qs.map(q => q.id), ['auth']);
  assert.strictEqual(qs[0].showIf, undefined);
  assert.deepStrictEqual(qs[0].options.map(o => o.label), ['API key', 'Claude subscription']);
  assert.strictEqual(qs[0].defaultValue, 'Claude subscription');
  reply({ auth: 'Claude subscription' });
  const ra = await a;
  assert.deepStrictEqual({ engine: ra.engine, auth: ra.auth }, { engine: 'sdk', auth: 'subscription' });
  const orchSession = mgr.sessions.get(ra.tabId);
  assert.strictEqual(orchSession.settings.auth, 'subscription');
  assert.strictEqual(orch.getRun(orchSession.settings.orchestration.runId).auth, 'subscription');
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  assert.strictEqual(mgr.sessions.get(w.tabId).settings.auth, 'subscription', 'a worker inherits the run\'s billing');

  // A CLI terminal carries no billing, and is not asked it.
  const b = orch.openCli({ cwd, engine: 'cli' });
  assert.deepStrictEqual(lastAsk().forms[0].formData.questions.map(q => q.id), ['mode']);
  reply({ mode: 'Simple CLI', auth: 'Claude subscription' });
  const rb = await b;
  assert.strictEqual(rb.auth, null);
  assert.strictEqual(mgr.sessions.get(rb.tabId).settings.auth, undefined);

  // Mode and SDK engine given: a form with billing alone; an unanswered one is the subscription.
  const c = orch.openCli({ cwd, mode: 'simple', engine: 'sdk' });
  assert.deepStrictEqual(lastAsk().forms[0].formData.questions.map(q => q.id), ['auth']);
  assert.strictEqual(lastAsk().forms[0].formData.questions[0].showIf, undefined);
  assert.strictEqual(lastAsk().forms[0].formData.questions[0].defaultValue, 'Claude subscription');
  reply({});
  assert.strictEqual((await c).auth, 'subscription');
  const c2 = orch.openCli({ cwd, mode: 'simple', engine: 'sdk' });
  reply({ auth: 'API key' });
  assert.strictEqual((await c2).auth, 'apikey');

  // Billing given, or a CLI terminal: never asked.
  const asks = broadcasts.filter(m => m.type === 'ask:question').length;
  assert.strictEqual((await orch.openCli({ cwd, mode: 'simple', engine: 'sdk', auth: 'subscription' })).auth, 'subscription');
  assert.strictEqual((await orch.openCli({ cwd, mode: 'simple', engine: 'cli' })).auth, null);
  assert.strictEqual(broadcasts.filter(m => m.type === 'ask:question').length, asks);

  // Only the subscription: nothing left to ask; the session is pinned to it.
  creds = { apiKey: false, subscription: true };
  const asked = broadcasts.filter(m => m.type === 'ask:question').length;
  const rd = await orch.openCli({ cwd, engine: 'sdk' });
  assert.strictEqual(broadcasts.filter(m => m.type === 'ask:question').length, asked, 'nothing left to ask');
  assert.strictEqual(mgr.sessions.get(rd.tabId).settings.auth, 'subscription');
});

test('the New CLI dialog: its payload, the orchestrator model and a run-wide model routing', async () => {
  const catalog = [
    { name: 'gpt-x', label: 'GPT X', providerKey: 'openai', apiKey: 'sk-secret', contextWindow: 400000, inputCostPerMTok: 1, outputCostPerMTok: 4, usable: true },
    { name: 'old', label: 'Old', providerKey: 'openai', apiKey: 'sk-secret', usable: true, lifecycle: 'retired' },
    { name: 'nokey', label: 'No key', providerKey: 'google', usable: false, unusableReason: 'no-credential' },
  ];
  // Both credentials: a new SDK session's dialog asks the billing.
  const { mgr, orch, pendingQuestions, broadcasts } = setup({ models: () => catalog, credentials: () => ({ apiKey: true, subscription: true }) });
  const cwd = tmpDir();
  const reply = (answers) => [...pendingQuestions.values()][0].resolve(Object.entries(answers).map(([id, answer]) => ({ id, question: 'x', answer })));
  const lastAsk = () => broadcasts.filter(m => m.type === 'ask:question').at(-1);

  const a = orch.openCli({ cwd });
  const fd = lastAsk().forms[0].formData;
  assert.strictEqual(fd.kind, 'new-cli', 'the dashboard draws its own dialog');
  assert.deepStrictEqual(fd.newCli.orchestratorModels.map(m => m.value), ['opus[1m]', 'fable[1m]']);
  assert.strictEqual(fd.newCli.orchestratorModel, 'opus[1m]');
  assert.strictEqual(fd.newCli.maxWorkers, 5);
  assert.deepStrictEqual(fd.newCli.remapTargets.map(m => m.name), ['gpt-x'], 'only usable, unretired targets');
  assert.ok(!JSON.stringify(lastAsk()).includes('sk-secret'), 'no key reaches the dashboard');
  assert.deepStrictEqual(fd.questions.map(q => q.id), ['auth'], 'the generic fallback asks the billing alone');
  assert.strictEqual(fd.newCli.given.mode, 'orchestrator', 'the dialog draws no Session type');
  reply({
    auth: 'Claude subscription', model: 'fable[1m]',
    modelMap: { sonnet: 'gpt-x', haiku: 'nokey', opus: '', bogus: 'gpt-x' },
  });
  const ra = await a;
  assert.strictEqual(ra.model, 'fable[1m]');
  assert.deepStrictEqual(ra.modelMap, { fable: null, opus: null, sonnet: 'gpt-x', haiku: null }, 'unknown families and unusable targets are dropped');
  const orchSession = mgr.sessions.get(ra.tabId);
  assert.strictEqual(orchSession.settings.model, 'fable[1m]');
  assert.deepStrictEqual(orchSession.settings.modelMap, ra.modelMap);
  const run = orch.getRun(orchSession.settings.orchestration.runId);
  assert.strictEqual(run.orchestratorModel, 'fable[1m]', 'a refresh or a fresh start keeps the model');
  const w = mgr.sessions.get(orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' }).tabId);
  assert.deepStrictEqual(w.settings.modelMap, ra.modelMap, 'the routing covers the run\'s workers');
  assert.strictEqual(w.settings.model, undefined, 'a worker never inherits the orchestrator\'s model');

  // A simple CLI takes the routing, never a model; a model not offered, or
  // nothing routed, leaves both unset.
  const b = orch.openCli({ cwd, mode: 'simple' });
  reply({ model: 'fable[1m]', modelMap: JSON.stringify({ opus: 'gpt-x' }) });
  const rb = await b;
  assert.strictEqual(rb.model, undefined);
  assert.strictEqual(mgr.sessions.get(rb.tabId).settings.model, undefined);
  assert.strictEqual(mgr.sessions.get(rb.tabId).settings.modelMap.opus, 'gpt-x');
  const c = orch.openCli({ cwd });
  reply({ model: 'sonnet', modelMap: { opus: '' } });
  const rc = await c;
  const sc = mgr.sessions.get(rc.tabId).settings;
  assert.strictEqual(sc.model, undefined);
  assert.strictEqual(sc.modelMap, undefined);
  assert.strictEqual(orch.getRun(sc.orchestration.runId).orchestratorModel, null);
});

test('a run-wide model map: every live member, a closed member\'s saved entry, and the workers launched later', async (t) => {
  const catalog = [
    { name: 'gpt-x', label: 'GPT X', providerKey: 'openai', usable: true },
    { name: 'old', label: 'Old', providerKey: 'openai', usable: true, lifecycle: 'retired' },
  ];
  const { mgr, orch } = setup({ models: () => catalog });
  const r = await orch.openCli({ cwd: tmpDir(), mode: 'orchestrator', engine: 'sdk', isolation: 'none' });
  const orchSession = mgr.sessions.get(r.tabId);
  const { runId } = orchSession.settings.orchestration;
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const w2 = orch.launchWorker(orchSession.instanceId, { title: 'b', task: 'y' });
  const w2Id = mgr.sessions.get(w2.tabId).sessId;
  mgr.closeQuiet(w2.tabId, 'closed');

  const out = orch.setRunModelMap(runId, { opus: 'gpt-x', sonnet: 'old', haiku: '', bogus: 'gpt-x' });
  const want = { fable: null, opus: 'gpt-x', sonnet: null, haiku: null };
  assert.deepStrictEqual(out, { runId, modelMap: want, sessions: 2 }, 'retired targets and unknown families are dropped');
  assert.deepStrictEqual(orchSession.settings.modelMap, want);
  assert.deepStrictEqual(mgr.sessions.get(w1.tabId).settings.modelMap, want);
  assert.deepStrictEqual(mgr.settingsNoted.sort(), [r.tabId, w1.tabId].sort(), 'the manifest, saved entry and tabs follow');
  assert.deepStrictEqual(mgr.findSaved(w2Id).settings.modelMap, want, 'a closed member resumes with it');
  assert.deepStrictEqual(orch.getRun(runId).base.stamps.modelMap, want);

  const w3 = orch.launchWorker(orchSession.instanceId, { title: 'c', task: 'z' });
  assert.deepStrictEqual(mgr.sessions.get(w3.tabId).settings.modelMap, want, 'a worker launched later inherits it');

  // An empty map routes nothing, run-wide.
  const cleared = orch.setRunModelMap(runId, {});
  assert.deepStrictEqual(cleared.modelMap, { fable: null, opus: null, sonnet: null, haiku: null });
  assert.deepStrictEqual(mgr.sessions.get(w3.tabId).settings.modelMap, cleared.modelMap);
  assert.throws(() => orch.setRunModelMap(runId, null), /modelMap must be an object/);
  assert.throws(() => orch.setRunModelMap('nope', {}), /run not found/);
});

test('a run-wide billing switch: every live member, a stopped member\'s saved entry, and the workers launched later', async () => {
  const { mgr, orch } = setup({ credentials: () => ({ apiKey: true, subscription: true }) });
  const r = await orch.openCli({ cwd: tmpDir(), mode: 'orchestrator', engine: 'sdk', auth: 'subscription', isolation: 'none' });
  const orchSession = mgr.sessions.get(r.tabId);
  const { runId } = orchSession.settings.orchestration;
  assert.strictEqual(orchSession.settings.auth, 'subscription');
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const w2 = orch.launchWorker(orchSession.instanceId, { title: 'b', task: 'y' });
  const w2Id = mgr.sessions.get(w2.tabId).sessId;
  mgr.closeQuiet(w2.tabId, 'closed');
  mgr.sessions.get(w1.tabId).busy = true;

  const out = await orch.setRunAuth(runId, 'apikey', { continueTurn: true });
  assert.deepStrictEqual(out, { runId, auth: 'apikey', switched: [orchSession.settings.name, mgr.sessions.get(w1.tabId).settings.name], failed: [], sessions: 2, applied: { now: 1, pending: 1 } }, 'the idle one now, the busy one after its turn');
  assert.deepStrictEqual(orchSession.authCalls, [['apikey', { continueTurn: true }]]);
  assert.deepStrictEqual(mgr.sessions.get(w1.tabId).authCalls, [['apikey', { continueTurn: true }]]);
  assert.strictEqual(mgr.findSaved(w2Id).settings.auth, 'apikey', 'a stopped member resumes on it');
  assert.strictEqual(orch.getRun(runId).auth, 'apikey');
  const w3 = orch.launchWorker(orchSession.instanceId, { title: 'c', task: 'z' });
  assert.strictEqual(mgr.sessions.get(w3.tabId).settings.auth, 'apikey', 'a worker launched later inherits it');

  // And back, for the run's base too.
  await orch.setRunAuth(runId, 'subscription');
  assert.strictEqual(orch.getRun(runId).auth, 'subscription');
  assert.strictEqual(mgr.sessions.get(w3.tabId).settings.auth, 'subscription');
  await assert.rejects(orch.setRunAuth(runId, 'credits'), /auth must be/);
  await assert.rejects(orch.setRunAuth('nope', 'apikey'), /run not found/);

  // A credential that is not there is refused, and nothing changes.
  const k = setup({ credentials: () => ({ apiKey: false, subscription: true }) });
  const rk = await k.orch.openCli({ cwd: tmpDir(), mode: 'orchestrator', engine: 'sdk', auth: 'subscription', isolation: 'none' });
  const kRun = k.mgr.sessions.get(rk.tabId).settings.orchestration.runId;
  await assert.rejects(k.orch.setRunAuth(kRun, 'apikey'), /No Anthropic API key is stored/);
  assert.strictEqual(k.orch.getRun(kRun).auth, 'subscription');
  // A terminal run has no billing switch.
  const c = await k.orch.openCli({ cwd: tmpDir(), mode: 'orchestrator', engine: 'cli', isolation: 'none' });
  await assert.rejects(k.orch.setRunAuth(k.mgr.sessions.get(c.tabId).settings.orchestration.runId, 'subscription'), /only an Agent SDK run/);
});

test('an orchestrator run keeps the caller prompt, stamps and hooks, and adds its own', async (t) => {
  const cwd = tmpDir();
  const baseFile = path.join(cwd, 'hooks.json');
  fs.writeFileSync(baseFile, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Read|Bash', hooks: [{ type: 'command', command: 'ledger' }] }] } }));
  const { orchSession, stamp, mgr, orch } = await openOrchestrator(t, {
    cwd, runsDir: path.join(cwd, '.vistaclair', 'orchestrator'), isolation: 'none',
    settings: { appendSystemPrompt: 'BASE PROMPT', settingsFile: baseFile, changeApp: 'demo' },
  });
  const st = orchSession.settings;
  assert.ok(st.appendSystemPrompt.startsWith('BASE PROMPT'));
  assert.strictEqual(st.changeApp, 'demo');
  assert.ok(stamp.runDir.startsWith(path.join(cwd, '.vistaclair', 'orchestrator')));
  assert.ok(fs.existsSync(path.join(st.sessionDir, 'TODO.md')));
  assert.ok(fs.existsSync(path.join(st.sessionDir, 'NOTES.md')));

  const settings = JSON.parse(fs.readFileSync(st.settingsFile, 'utf8'));
  assert.strictEqual(settings.crossSessionInbound, 'accept');
  assert.strictEqual(settings.hooks.PreToolUse[0].hooks[0].command, 'ledger', 'the base hook is kept, first');
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SubagentStart', 'SubagentStop']) {
    assert.ok(settings.hooks[ev].some(h => h.hooks[0].command.includes('orchestration-hook.js')), ev);
  }

  // Workers inherit the base prompt and stamps (Pro's changeApp), not the role.
  const w = orch.launchWorker(orchSession.instanceId, { title: 'Fix login', task: 'do it' });
  const ws = mgr.sessions.get(w.tabId).settings;
  assert.strictEqual(ws.changeApp, 'demo');
  assert.ok(ws.appendSystemPrompt.startsWith('BASE PROMPT'));
  assert.match(ws.appendSystemPrompt, /You are a WORKER CLI launched by the orchestrator `orch-/);
  assert.ok(!/You are the ORCHESTRATOR/.test(ws.appendSystemPrompt));
  // The card overrides the base prompt's user-facing and project-wide steps.
  assert.match(ws.appendSystemPrompt, /tell the session to ask the user, ask `orch-[0-9a-f]{6}` instead/);
  assert.match(st.appendSystemPrompt, /that is workers' work: put it in a brief/);
  assert.strictEqual(ws.orchestration.role, 'worker');
  assert.match(ws.name, new RegExp(`^${st.name}-w1-fix-login$`));
  assert.deepStrictEqual(Object.keys(ws.agents), ['runner', 'explorer', 'coder', 'architect']);
  assert.strictEqual(ws.agents.coder.model, 'sonnet');
  assert.strictEqual(ws.agents.explorer.model, 'sonnet');
  assert.strictEqual(mgr.launches.at(-1).opts.autoSubmit, true);
  assert.strictEqual(mgr.launches.at(-1).opts.prompt, 'do it');

  // launch_cli `model`: the worker runs on it (kept for a fresh relaunch); anything else is refused.
  const h = orch.launchWorker(orchSession.instanceId, { title: 'Docs', task: 'x', model: 'haiku' });
  assert.strictEqual(mgr.sessions.get(h.tabId).settings.model, 'haiku');
  assert.strictEqual(orch.listWorkers(orchSession.instanceId, { detail: 'all' }).detail.find(x => x.name === h.worker).model, 'haiku');
  assert.throws(() => orch.launchWorker(orchSession.instanceId, { title: 'bad', task: 'x', model: 'gpt' }), /not a worker model. Valid: Claude: fable, opus, sonnet, haiku/);
});

test('launch_cli guards: orchestrator only, at most 5 running, cwd inside the root', async (t) => {
  const { orch, orchSession, mgr, cwd } = await openOrchestrator(t, { isolation: 'none' });
  const ids = [1, 2, 3, 4, 5].map(i => orch.launchWorker(orchSession.instanceId, { title: `t${i}`, task: 'x' }));
  const q = orch.launchWorker(orchSession.instanceId, { title: 't6', task: 'x' });
  assert.deepStrictEqual([q.queued, q.id, q.position, q.waitingFor], [true, 'q1', 1, ['a free slot']], 'a full run queues the launch');
  mgr.sessions.get(ids[0].tabId).running = false;
  const t7 = orch.launchWorker(orchSession.instanceId, { title: 't7', task: 'x' });
  assert.strictEqual(t7.queued, true, 'a ready queued launch goes first');
  assert.strictEqual(mgr.launches.at(-1).opts.title, 't6 (w6)', 'an exited worker frees its slot: the oldest queued launch takes it');

  assert.throws(() => orch.launchWorker(mgr.sessions.get(ids[1].tabId).instanceId, { title: 'w', task: 'x' }), /only an orchestrator/);
  mgr.sessions.get(ids[1].tabId).running = false;
  assert.throws(() => orch.launchWorker(orchSession.instanceId, { title: 'out', task: 'x', cwd: path.dirname(cwd) }), /inside the run root/);
});

// The MCP tools' routes, called as lib/orchestrator-mcp.js does: { error } or the result.
const viaRouter = (orch, route, body) => new Promise((resolve) => {
  const layer = orch.router().stack.find(l => l.route?.path === route);
  layer.route.stack[0].handle({ body }, { json: resolve });
});

test('launch_cli strict: an unknown parameter is refused with the parameter list; other tools refuse unknown keys too', async (t) => {
  const { orch, orchSession, run } = await openOrchestrator(t, { isolation: 'none' });
  const iid = orchSession.instanceId;
  const bad = await viaRouter(orch, '/launch', { instanceId: iid, name: 'train', task: 'x', model: 'opus', isolation: 'none' });
  assert.match(bad.error, /^unknown parameter "name" — launch_cli takes: title \(short name, required\), task \(full brief, required\), model \(fable \| opus \| sonnet \| haiku \| neon \| argon \| hydrogen \| flash .+\), engine \(.+\), isolation \(worktree \| none\), area \(.+\), after \(.+\), cwd \(.+\), tools \(.+\), host \(.+\), app \(.+\)$/);
  const two = await viaRouter(orch, '/launch', { instanceId: iid, title: 't', prompt: 'x', subagent_type: 'coder' });
  assert.match(two.error, /^unknown parameters "prompt", "subagent_type" — launch_cli takes: title/);
  assert.strictEqual(run().workers.length, 0, 'nothing launched');
  const ok = await viaRouter(orch, '/launch', { instanceId: iid, title: 'good', task: 'x', area: ['src/**'] });
  assert.ok(ok.worker && !ok.error, 'the instanceId and the real parameters pass');

  assert.match((await viaRouter(orch, '/close-worker', { instanceId: iid, name: ok.worker })).error, /^unknown parameter "name" — close_worker takes: worker \(address or id, required\)$/);
  assert.match((await viaRouter(orch, '/cancel-launch', { instanceId: iid, queue: 'q1' })).error, /cancel_launch takes: id /);
  assert.match((await viaRouter(orch, '/resume-worker', { instanceId: iid, worker: 'w1', mode: 'fresh', prompt: 'go' })).error, /unknown parameter "prompt" — resume_worker takes: worker .*mode .*message .*tools/);
  assert.match((await viaRouter(orch, '/stop-worker', { instanceId: iid, worker: 'w1', why: 'x' })).error, /stop_worker takes: worker .*reason/);
  assert.match((await viaRouter(orch, '/undo-landing', { instanceId: iid, sha: 'abc' })).error, /undo_landing takes: landing .*worker/);
  assert.match((await viaRouter(orch, '/end', { instanceId: iid, force: true })).error, /^unknown parameter "force" — end_run takes no parameters$/);
  assert.match((await viaRouter(orch, '/workers', { instanceId: iid, all: true })).error, /^unknown parameter "all" — list_workers takes: detail /);
  assert.match((await viaRouter(orch, '/send-message', { instanceId: iid, to: 'x', text: 'hi' })).error, /SendMessage takes: to .*message/);
  assert.match((await viaRouter(orch, '/owner-items', { instanceId: iid, what: 'x' })).error, /owner_items takes: action/);
  assert.match((await viaRouter(orch, '/report', { instanceId: iid, status: 'done', summary: 's', files: [] })).error, /report takes: status .*summary .*filesChanged/);
  assert.ok(Array.isArray((await viaRouter(orch, '/workers', { instanceId: iid })).workers), 'no extra key: answered');
});

test('list_workers accepts its documented `detail` through the router: addresses, ids, "open" and "all"', async (t) => {
  const { orch, orchSession } = await openOrchestrator(t, { isolation: 'none' });
  const iid = orchSession.instanceId;
  const a = await viaRouter(orch, '/launch', { instanceId: iid, title: 'one', task: 'x' });
  assert.ok(a.worker && !a.error, 'launched');
  const byAddr = await viaRouter(orch, '/workers', { instanceId: iid, detail: [a.worker] });
  assert.ok(!byAddr.error, byAddr.error);
  assert.deepStrictEqual(byAddr.detail.map(w => w.name), [a.worker]);
  assert.ok(!('workers' in byAddr), 'the entries replace the short lines');
  const byId = await viaRouter(orch, '/workers', { instanceId: iid, detail: ['w1'] });
  assert.ok(!byId.error, byId.error);
  assert.deepStrictEqual(byId.detail.map(w => w.id), ['w1']);
  for (const k of ['cwd', 'brief', 'todo', 'notes', 'cost', 'lastReport', 'state']) assert.ok(k in byId.detail[0], `full entry has ${k}`);
  for (const word of ['open', 'all']) {
    const r = await viaRouter(orch, '/workers', { instanceId: iid, detail: word });
    assert.ok(!r.error, r.error);
    assert.strictEqual(r.detail.length, 1, word);
  }
  const missing = await viaRouter(orch, '/workers', { instanceId: iid, detail: ['w1', 'w99'] });
  assert.deepStrictEqual(missing.notFound, ['w99']);
});

test('every property of every tool schema in lib/orchestrator-mcp.js is accepted by checkParams', () => {
  const { TOOL_PARAMS, checkParams } = require('../src/orchestration');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'orchestrator-mcp.js'), 'utf8');
  const from = src.indexOf('const ORCHESTRATOR_TOOLS = [');
  const to = src.indexOf('const roleTools');
  assert.ok(from > 0 && to > from, 'tool arrays found');
  const tools = require('vm').runInNewContext(`${src.slice(from, to)}; [...ORCHESTRATOR_TOOLS, ...WORKER_TOOLS, ...MESSAGING_TOOLS]`);
  assert.ok(tools.length >= 12);
  for (const t of tools) {
    assert.ok(TOOL_PARAMS[t.name], `${t.name} has TOOL_PARAMS`);
    for (const prop of Object.keys(t.inputSchema.properties || {})) {
      assert.doesNotThrow(() => checkParams(t.name, { instanceId: 'x', [prop]: 'v' }), `${t.name}.${prop}`);
    }
  }
  assert.throws(() => checkParams('list_workers', { bogus: 1 }), /unknown parameter "bogus"/);
});

test('launch_cli strict: title required and non-blank, task non-blank, queued launches checked at call time', async (t) => {
  const { orch, orchSession, run } = await openOrchestrator(t, { isolation: 'none' });
  const launch = (a) => orch.launchWorker(orchSession.instanceId, a);
  assert.throws(() => launch({ task: 'x' }), /^Error: title is required/);
  assert.throws(() => launch({ title: '   ', task: 'x' }), /^Error: title is required/);
  assert.throws(() => launch({ title: 't', task: ' \n ' }), /^Error: task is required: the complete brief, non-empty/);
  assert.throws(() => launch({ title: 't' }), /^Error: task is required/);
  fill(orch, orchSession);
  assert.throws(() => launch({ title: '', task: 'x' }), /title is required/, 'a full run: refused, not queued');
  assert.throws(() => launch({ title: 't', task: '' }), /task is required/);
  assert.match((await viaRouter(orch, '/launch', { instanceId: orchSession.instanceId, name: 't', task: 'x' })).error, /unknown parameter "name"/);
  assert.deepStrictEqual(run().queue || [], [], 'nothing queued');
  const q = launch({ title: 'w9-later', task: 'x' });
  assert.strictEqual(q.queued, true);
  assert.strictEqual(run().queue[0].title, 'later', 'the queue entry keeps the stripped title');
});

test('launch_cli title: a leading worker id is stripped, so the address does not double it', async (t) => {
  const { orch, orchSession, run } = await openOrchestrator(t, { isolation: 'none' });
  const launch = (title) => orch.launchWorker(orchSession.instanceId, { title, task: 'x', area: ['a'] });
  const o = run().orchestrator;
  assert.strictEqual(launch('w1-train11').worker, `${o}-w1-train11`, 'its own id');
  assert.strictEqual(launch('W58 - Train 12').worker, `${o}-w2-train-12`, 'any w<digits> prefix, any case');
  assert.strictEqual(run().workers[1].title, 'Train 12');
  assert.strictEqual(launch('w3').worker, `${o}-w3-w3`, 'no prefix without a separator: kept');
  assert.strictEqual(launch('wiki-pages').worker, `${o}-w4-wiki-pages`, 'not an id: kept');
});

test('launch_cli area: a local launch without area warns in its note, also queued; with area, no warning', async (t) => {
  const { orch, orchSession, mgr } = await openOrchestrator(t, { isolation: 'none' });
  const launch = (a) => orch.launchWorker(orchSession.instanceId, { task: 'x', ...a });
  const a = launch({ title: 'a' });
  assert.ok(mgr.sessions.get(a.tabId).running, 'launched all the same');
  assert.match(a.note, /^no area given, so its overlaps with other workers cannot be detected: pass area/);
  assert.strictEqual(launch({ title: 'b', area: ['src/**'] }).note, undefined);
  fill(orch, orchSession, 3);
  const q = launch({ title: 'q' });
  assert.strictEqual(q.queued, true);
  assert.match(q.note, /^queued: .* Also: no area given, so its overlaps with other workers cannot be detected/);
  assert.doesNotMatch(launch({ title: 'r', area: ['docs'] }).note, /no area given/);
});

test('subagent cap, Workflow ban and the orchestrator edit guard', async (t) => {
  const { orch, orchSession, stamp } = await openOrchestrator(t, { isolation: 'none' });
  const pre = (tool, tool_input = {}) => hook(orch, orchSession, { hook_event_name: 'PreToolUse', tool_name: tool, tool_input, cwd: '/' });

  for (let i = 0; i < 3; i++) assert.deepStrictEqual(pre('Agent'), {});
  assert.strictEqual(pre('Agent').exitCode, 2, 'the 4th running subagent is denied');
  hook(orch, orchSession, { hook_event_name: 'SubagentStop', agent_id: 'a1' });
  assert.deepStrictEqual(pre('Agent'), {}, 'a finished subagent frees its slot');
  hook(orch, orchSession, { hook_event_name: 'SessionStart', source: 'resume' });
  assert.deepStrictEqual(pre('Agent'), {}, 'a resume resets the counter');

  assert.strictEqual(pre('Workflow').exitCode, 2);
  assert.strictEqual(pre('Write', { file_path: '/etc/project/file.js' }).exitCode, 2);
  assert.deepStrictEqual(pre('Edit', { file_path: path.join(stamp.runDir, 'TODO.md') }), {});
});

test('a worker must report before it stops; an unreported stop becomes an idle event', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const wSession = mgr.sessions.get(w.tabId);
  const stop = (extra = {}) => hook(orch, wSession, { hook_event_name: 'Stop', last_assistant_message: 'I am finished', ...extra });

  hook(orch, wSession, { hook_event_name: 'UserPromptSubmit' });
  assert.strictEqual(stop({ background_tasks: [{ id: 'x' }] }).stdout, undefined, 'background work running: not idle');
  const nudge = JSON.parse(stop().stdout);
  assert.strictEqual(nudge.decision, 'block');
  assert.match(nudge.reason, /report to the orchestrator/);
  assert.deepStrictEqual(stop({ stop_hook_active: true }), {});
  assert.strictEqual(run().events.at(-1).kind, 'idle');

  // A message to a sibling worker is not a report; one to the orchestrator is.
  hook(orch, wSession, { hook_event_name: 'UserPromptSubmit' });
  hook(orch, wSession, { hook_event_name: 'PostToolUse', tool_name: 'SendMessage', tool_input: { to: `${orchSession.settings.name}-w2-other` } });
  assert.strictEqual(JSON.parse(stop().stdout).decision, 'block');
  hook(orch, wSession, { hook_event_name: 'UserPromptSubmit' });
  hook(orch, wSession, { hook_event_name: 'PostToolUse', tool_name: 'SendMessage', tool_input: { to: orchSession.settings.name } });
  assert.deepStrictEqual(stop(), {});
});

test('only a done, failed, blocked or paused report (or a message to the orchestrator) ends a worker turn', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const ws = mgr.sessions.get(w.tabId);
  const orchName = orchSession.settings.name;
  const stop = (extra = {}) => hook(orch, ws, { hook_event_name: 'Stop', last_assistant_message: 'waiting for w2', ...extra });
  // A report through the MCP server: the call, then its PostToolUse.
  const reportTool = (status, summary) => {
    orch.report(ws.instanceId, { status, summary });
    hook(orch, ws, { hook_event_name: 'PostToolUse', tool_name: 'mcp__orchestrator__report', tool_input: { status, summary } });
  };
  const idles = () => run().events.filter(e => e.kind === 'idle');

  // (a) "started", then Stop: nudged, then an idle event naming the last report.
  hook(orch, ws, { hook_event_name: 'UserPromptSubmit' });
  reportTool('started', 'on it, waiting for the schema from w2');
  const nudge = blockOf(stop());
  assert.match(nudge, /report to the orchestrator/);
  assert.match(nudge, /status exactly "done"/);
  assert.match(nudge, /"update", "started" and progress reports are not final/);
  // A non-final last report is not accepted: it is nudged again (also on the
  // hook's own re-fire), at most 3 nudges in all, then an idle event.
  assert.match(blockOf(stop({ stop_hook_active: true })), /Your last report had status "started", which is NOT a final report/);
  assert.ok(blockOf(stop({ stop_hook_active: true })));
  assert.deepStrictEqual(stop({ stop_hook_active: true }), {});
  assert.strictEqual(idles().length, 1);
  assert.strictEqual(idles()[0].text, `${w.worker} went idle; last report: started (on it, waiting for the schema from w2). Its last message: waiting for w2`);
  assert.strictEqual(idles()[0].quiet, undefined, 'the idle event wakes the orchestrator');

  // A second Stop without stop_hook_active in the same turn: already nudged, an idle event.
  hook(orch, ws, { hook_event_name: 'UserPromptSubmit' });
  reportTool('started', 'again');
  assert.ok(blockOf(stop()));
  assert.ok(blockOf(stop()));
  assert.ok(blockOf(stop()));
  assert.deepStrictEqual(stop(), {});
  assert.strictEqual(idles().length, 2);

  // (b) "blocked", then Stop: no nudge, no idle event.
  hook(orch, ws, { hook_event_name: 'UserPromptSubmit' });
  reportTool('started', 'on it');
  reportTool('blocked', 'waiting for w2 to send the schema');
  assert.deepStrictEqual(stop(), {});
  assert.strictEqual(idles().length, 2);

  // (c) A message to the orchestrator, then Stop: no nudge.
  hook(orch, ws, { hook_event_name: 'UserPromptSubmit' });
  hook(orch, ws, { hook_event_name: 'PostToolUse', tool_name: 'mcp__orchestrator__SendMessage', tool_input: { to: orchName } });
  assert.deepStrictEqual(stop(), {});

  // (d) Only a message to a peer worker, then Stop: nudged.
  hook(orch, ws, { hook_event_name: 'UserPromptSubmit' });
  hook(orch, ws, { hook_event_name: 'PostToolUse', tool_name: 'mcp__orchestrator__SendMessage', tool_input: { to: `${orchName}-w2-other` } });
  assert.ok(blockOf(stop()));
  assert.strictEqual(idles().length, 2);

  // The worker card says so.
  const card = ws.settings.appendSystemPrompt;
  assert.ok(card.includes('A turn ends only after one of these reports in that turn, or a message to the orchestrator; never end a turn waiting on someone. Their message starts your next turn.'));
  assert.ok(!card.includes('Never end a turn without reporting.'));
  const oCard = orchSession.settings.appendSystemPrompt;
  assert.match(oCard, /Prefer ordering with `after`\. Peer messages only for an agreement between two workers running at the same time/);
  assert.match(oCard, /Never message a worker just to ask how it is going/);
});

test('events reach a busy orchestrator through its hooks and wake an idle one', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const wSession = mgr.sessions.get(w.tabId);

  // Busy: the report is attached to its next tool result, then not again.
  hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit' });
  orch.report(wSession.instanceId, { status: 'done', summary: 'login fixed', filesChanged: ['a.js'] });
  const post = JSON.parse(hook(orch, orchSession, { hook_event_name: 'PostToolUse', tool_name: 'Read' }).stdout);
  assert.match(post.hookSpecificOutput.additionalContext, /reported done: login fixed/);
  assert.deepStrictEqual(hook(orch, orchSession, { hook_event_name: 'PostToolUse', tool_name: 'Read' }), {});
  assert.deepStrictEqual(hook(orch, orchSession, { hook_event_name: 'Stop' }), {}, 'nothing pending: it may go idle');
  assert.strictEqual(run().busy, false);

  // Idle: an exit is typed into its tab as a one-line notice, once.
  orch.onSessionExit(w.tabId, wSession);
  await waitFor(() => mgr.writes.filter(x => x.tabId === orchSession.tabId).length >= 2, { what: 'the exit notice typed into the orchestrator' });
  const typed = mgr.writes.filter(x => x.tabId === orchSession.tabId);
  assert.strictEqual(typed.length, 2);
  assert.match(typed[0].data, /\[orchestration\] 1 worker event/);
  assert.strictEqual(typed[1].data, '\r');
  const ups = JSON.parse(hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit' }).stdout);
  assert.match(ups.hookSpecificOutput.additionalContext, /\[exited\]/);

  // An event during a turn that would end: Stop blocks with it.
  orch.report(wSession.instanceId, { status: 'failed', summary: 'tests red' });
  const stop = JSON.parse(hook(orch, orchSession, { hook_event_name: 'Stop' }).stdout);
  assert.strictEqual(stop.decision, 'block');
  assert.match(stop.reason, /tests red/);
});

test('compaction and resume re-inject the role and the TODO', async (t) => {
  const { orch, orchSession, mgr } = await openOrchestrator(t, { isolation: 'none' });
  fs.appendFileSync(path.join(orchSession.settings.sessionDir, 'TODO.md'), '| 1 | w1 | running | — | wait |\n');
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'THE ORIGINAL BRIEF' });

  assert.deepStrictEqual(hook(orch, orchSession, { hook_event_name: 'SessionStart', source: 'startup' }), {});
  const o = JSON.parse(hook(orch, orchSession, { hook_event_name: 'SessionStart', source: 'compact' }).stdout);
  assert.strictEqual(o.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(o.hookSpecificOutput.additionalContext, /You are the ORCHESTRATOR/);
  assert.match(o.hookSpecificOutput.additionalContext, /\| 1 \| w1 \| running/);
  assert.ok(o.hookSpecificOutput.additionalContext.length < 10000);

  const wc = JSON.parse(hook(orch, mgr.sessions.get(w.tabId), { hook_event_name: 'SessionStart', source: 'compact' }).stdout);
  assert.match(wc.hookSpecificOutput.additionalContext, /THE ORIGINAL BRIEF/);
  assert.match(wc.hookSpecificOutput.additionalContext, new RegExp(`launched by \`${orchSession.settings.name}\``));
});

test('worktree isolation: a branch per worker, end_run removes merged ones', async (t) => {
  const repo = tmpDir('vistaclair-orch-repo-');
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' });
  g('init', '-q'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');

  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { cwd: repo });
  assert.strictEqual(run().isolation, 'worktree', 'a git root defaults to worktrees');
  assert.ok(fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8').includes('/.orchestrator/'));
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  assert.match(w.branch, /^orch\/[0-9a-f]{6}\/w1$/);
  assert.ok(fs.existsSync(w.cwd));
  assert.match(mgr.sessions.get(w.tabId).settings.appendSystemPrompt, /git worktree/);

  assert.deepStrictEqual(orch.endRun(orchSession.instanceId).kept.map(k => k.reason), ['still running']);
  mgr.sessions.get(w.tabId).running = false;
  const res = orch.endRun(orchSession.instanceId);
  assert.deepStrictEqual(res.removed, [w.worker]);
  assert.strictEqual(res.closed, true);
  assert.ok(!fs.existsSync(w.cwd));
});

// --- Pause, resume, refresh, close and delete (with the real session control) ---

// The pause takes a note as fresh when its mtime is not older than the moment
// the pause (or the last instruction) began, a Date.now(). A file's mtime comes
// from the kernel's coarse clock, which can lag Date.now() by a tick, so a note
// written right after it can read as older. The note is stamped a second ahead
// instead: written after the instruction, and visibly so.
const writeResume = (session, text = 'next: step 2') => {
  const file = path.join(session.settings.sessionDir, 'NOTES.md');
  fs.writeFileSync(file, `# Notes\n\n## Resume\n\n${text}\n`);
  const later = new Date(Date.now() + 1000);
  fs.utimesSync(file, later, later);
};
const typedInto = (mgr, tabId) => mgr.writes.filter(x => x.tabId === tabId).map(x => x.data).join('\n');
const ctxOf = (r) => JSON.parse(r.stdout || '{}').hookSpecificOutput?.additionalContext || '';
const blockOf = (r) => { const o = JSON.parse(r.stdout || '{}'); return o.decision === 'block' ? o.reason : null; };

test('pausing a run: the orchestrator relays, workers write notes and close, the orchestrator closes last', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'brief A' });
  const w2 = orch.launchWorker(orchSession.instanceId, { title: 'b', task: 'brief B' });
  const s1 = mgr.sessions.get(w1.tabId);
  const s2 = mgr.sessions.get(w2.tabId);
  assert.ok(fs.existsSync(path.join(w1.folder, 'TODO.md')), 'a worker gets its own folder');

  const res = orch.pauseRun(run().runId);
  assert.deepStrictEqual(res.workers, [w1.worker, w2.worker]);
  assert.match(typedInto(mgr, orchSession.tabId), /send each running worker .*SendMessage/s, 'the idle orchestrator is told to relay');
  assert.ok(!/\[vistaclair pause\]/.test(typedInto(mgr, s1.tabId)), 'workers wait for the relay');
  assert.match(ctxOf(hook(orch, s1, { hook_event_name: 'PostToolUse', tool_name: 'Read' })), /orchestrator .* is sending you what to finish/);
  assert.match(ctxOf(hook(orch, s1, { hook_event_name: 'PostToolUse', tool_name: 'Read', agent_id: 'sub1' })), /pausing the session that launched you/, 'a subagent hears it too');
  assert.strictEqual(hook(orch, orchSession, { hook_event_name: 'PreToolUse', tool_name: 'mcp__orchestrator__launch_cli' }).exitCode, 2);
  assert.strictEqual(hook(orch, s1, { hook_event_name: 'PreToolUse', tool_name: 'Agent' }).exitCode, 2);

  // The orchestrator relays to w1 only; w2 hears it from the server.
  hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit', prompt: '[vistaclair pause] …' });
  hook(orch, orchSession, { hook_event_name: 'PostToolUse', tool_name: 'SendMessage', tool_input: { to: w1.worker } });
  await waitFor(() => /\[vistaclair pause\]/.test(typedInto(mgr, s2.tabId)), { what: 'the fallback reaching the unrelayed worker' });
  assert.ok(!/\[vistaclair pause\]/.test(typedInto(mgr, s1.tabId)), 'a relayed worker gets no fallback');
  assert.match(typedInto(mgr, s2.tabId), /\[vistaclair pause\].*report status "paused"/s, 'the fallback reaches an unrelayed worker');

  // The orchestrator idles while its workers pause.
  assert.deepStrictEqual(hook(orch, orchSession, { hook_event_name: 'Stop' }), {});
  await wait(20);   // nothing is expected to happen: let a (wrong) close show
  assert.ok(mgr.sessions.has(orchSession.tabId), 'held open while workers pause');

  // A worker stops: no note → asked once; with a note → closed and marked paused.
  hook(orch, s1, { hook_event_name: 'UserPromptSubmit' });
  assert.match(blockOf(hook(orch, s1, { hook_event_name: 'Stop' })), /## Resume/);
  writeResume(s1);
  hook(orch, s1, { hook_event_name: 'Stop', stop_hook_active: true });
  await waitFor(() => !mgr.sessions.has(s1.tabId) && run().workers[0].paused, { what: 'w1 closed and marked paused' });
  assert.ok(!mgr.sessions.has(s1.tabId));
  assert.ok(run().workers[0].paused);
  assert.ok(mgr.findSaved(s1.sessId).paused);
  assert.deepStrictEqual(mgr.closeReasons, ['pause'], 'closed for a pause (a tool pack\'s release reason)');
  assert.ok(run().pausing, 'still pausing: w2 runs');

  hook(orch, s2, { hook_event_name: 'UserPromptSubmit' });
  writeResume(s2);
  hook(orch, s2, { hook_event_name: 'Stop' });
  await waitFor(() => /Every worker of run .* is paused/.test(typedInto(mgr, orchSession.tabId)), { what: 'the orchestrator woken' });
  assert.match(typedInto(mgr, orchSession.tabId), /Every worker of run .* is paused/, 'the last worker wakes the orchestrator');

  // Its note predates that message: asked again, then closed.
  writeResume(orchSession, 'stale');
  fs.utimesSync(path.join(orchSession.settings.sessionDir, 'NOTES.md'), new Date(0), new Date(0));
  hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit', prompt: '[vistaclair pause]' });
  assert.ok(blockOf(hook(orch, orchSession, { hook_event_name: 'Stop' })));
  writeResume(orchSession, 'run note');
  hook(orch, orchSession, { hook_event_name: 'Stop', stop_hook_active: true });
  await waitFor(() => !mgr.sessions.has(orchSession.tabId) && run().pausing === null && run().paused, { what: 'the orchestrator closed and the run paused' });
  assert.ok(!mgr.sessions.has(orchSession.tabId));
  assert.strictEqual(run().pausing, null);
  assert.deepStrictEqual(run().paused.workers, [w1.worker, w2.worker]);
});

test('resuming a run: the orchestrator warms up its paused workers with resume_worker', async (t) => {
  const { orch, orchSession, mgr, run, control } = await openOrchestrator(t, { isolation: 'none' });
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'brief A' });
  const w2 = orch.launchWorker(orchSession.instanceId, { title: 'b', task: 'brief B' });
  const runId = run().runId;
  orch.pauseRun(runId);
  for (const w of [w1, w2]) {
    const s = mgr.sessions.get(w.tabId);
    writeResume(s);
    hook(orch, s, { hook_event_name: 'Stop' });
  }
  await waitFor(() => run().workers.every(w => w.paused), { what: 'both workers paused' });
  writeResume(orchSession);
  hook(orch, orchSession, { hook_event_name: 'Stop' });
  await waitFor(() => run().paused, { what: 'the run paused' });
  assert.ok(run().paused);
  const oldW2 = mgr.history.find(h => h.settings.orchestration?.workerId === 'w2').id;

  const r = orch.resumeRun(runId);
  const o2 = mgr.sessions.get(r.tabId);
  assert.strictEqual(o2.sessId, orchSession.sessId, 'continue: its own transcript');
  assert.match(typedInto(mgr, r.tabId), /\[vistaclair resume\].*resume_worker/s);
  assert.throws(() => orch.resumeRun(runId), /already running/);
  assert.throws(() => orch.launchWorker(o2.instanceId, { title: 'c', task: 'x' }), /paused workers must be resumed/);

  const c = orch.resumeWorker(o2.instanceId, { worker: w1.worker, mode: 'continue', message: 'finish the parser' });
  const c1 = mgr.sessions.get(c.tabId);
  assert.strictEqual(c1.sessId, mgr.history.find(h => h.settings.orchestration?.workerId === 'w1').id);
  assert.match(typedInto(mgr, c.tabId), /\[vistaclair resume\][\s\S]*finish the parser/);
  assert.throws(() => orch.resumeWorker(o2.instanceId, { worker: w1.worker, mode: 'continue' }), /already running/);

  const f = orch.resumeWorker(o2.instanceId, { worker: 'w2', mode: 'fresh' });
  assert.strictEqual(mgr.sessions.get(f.tabId).settings.name, w2.worker, 'fresh keeps the address');
  assert.strictEqual(mgr.sessions.get(f.tabId).settings.sessionDir, w2.folder, 'and the folder');
  assert.match(typedInto(mgr, f.tabId), /brief B[\s\S]*fresh restart/);
  assert.strictEqual(mgr.findSaved(oldW2), null, 'the superseded session leaves the resume list');
  assert.ok(!run().workers.some(w => w.paused));
  assert.strictEqual(run().paused, null);
  assert.throws(() => orch.resumeWorker(mgr.sessions.get(c.tabId).instanceId, { worker: 'w2' }), /only an orchestrator/);
  assert.ok(control.liveOf(c1));
});

test('listRuns: a live run and a paused one, each once; describeRun by id, null for an unknown run', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'brief A' });
  const runId = run().runId;
  let [r] = orch.listRuns();
  assert.strictEqual(orch.listRuns().length, 1, 'one entry per run, not per member');
  assert.deepStrictEqual(Object.keys(r), ['runId', 'name', 'title', 'cwd', 'engine', 'state', 'busy', 'paused', 'pausing', 'orchestratorTabId', 'orchestratorSessId', 'workerCount', 'updatedAt']);
  assert.strictEqual(r.runId, runId);
  assert.strictEqual(r.name, `orch-${runId}`);
  assert.strictEqual(r.engine, 'cli');
  assert.strictEqual(r.state, 'idle');
  assert.strictEqual(r.busy, false);
  assert.strictEqual(r.paused, false);
  assert.strictEqual(r.orchestratorTabId, orchSession.tabId);
  assert.strictEqual(r.orchestratorSessId, orchSession.sessId);
  assert.strictEqual(r.cwd, orchSession.cwd);
  assert.strictEqual(r.workerCount, 1);
  assert.ok(!Number.isNaN(Date.parse(r.updatedAt)));
  assert.deepStrictEqual(orch.describeRunById(runId), orch.describeRun(run()));
  assert.strictEqual(orch.describeRunById('nope'), null);
  assert.strictEqual(orch.describeRunById(undefined), null);

  orch.pauseRun(runId);
  assert.strictEqual(orch.listRuns()[0].pausing, true);
  const s1 = mgr.sessions.get(w1.tabId);
  writeResume(s1);
  hook(orch, s1, { hook_event_name: 'Stop' });
  await waitFor(() => run().workers[0].paused, { what: 'w1 paused' });
  writeResume(orchSession);
  hook(orch, orchSession, { hook_event_name: 'Stop' });
  await waitFor(() => run().paused && mgr.sessions.size === 0, { what: 'the run paused, nothing live' });
  assert.strictEqual(mgr.sessions.size, 0, 'nothing of the run is live');
  [r] = orch.listRuns();
  assert.strictEqual(r.runId, runId, 'a paused run is known by its saved sessions');
  assert.strictEqual(r.state, 'paused');
  assert.strictEqual(r.paused, true);
  assert.strictEqual(r.pausing, false);
  assert.strictEqual(r.orchestratorTabId, null);
  assert.strictEqual(r.orchestratorSessId, orchSession.sessId);
  assert.strictEqual(orch.describeRunById(runId).paused.workers[0], w1.worker);
});

test('a lost transcript: resuming the run and its worker falls back to fresh sessions from the notes', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit', prompt: 'Build the importer' });
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'brief A' });
  hook(orch, orchSession, { hook_event_name: 'Stop' });
  const runId = run().runId;
  orch.pauseRun(runId);
  const s1 = mgr.sessions.get(w1.tabId);
  writeResume(s1, 'parser half done');
  hook(orch, s1, { hook_event_name: 'Stop' });
  await waitFor(() => run().workers[0].paused, { what: 'the worker is paused' });
  writeResume(orchSession, 'w1 paused mid-parser');
  hook(orch, orchSession, { hook_event_name: 'Stop' });
  await waitFor(() => run().paused, { what: 'the run is paused' });
  mgr.lost.add(orchSession.sessId);
  mgr.lost.add(s1.sessId);

  // The run: a continue becomes a fresh orchestrator, seeded, same address.
  const r = orch.resumeRun(runId);
  assert.strictEqual(r.fresh, true);
  assert.strictEqual(r.fellBack, true);
  const o2 = mgr.sessions.get(r.tabId);
  assert.notStrictEqual(o2.sessId, orchSession.sessId);
  assert.strictEqual(o2.settings.name, orchSession.settings.name);
  const seed = fs.readFileSync(path.join(orchSession.settings.sessionDir, 'RESTART.md'), 'utf8');
  for (const x of ['could not be restored', 'Build the importer', 'w1 paused mid-parser', 'brief A', 'parser half done']) assert.ok(seed.includes(x), x);
  assert.match(typedInto(mgr, r.tabId), /resume_worker/);
  assert.strictEqual(mgr.findSaved(orchSession.sessId), null);

  // The worker: resume_worker "continue" becomes fresh, with its brief.
  const c = orch.resumeWorker(o2.instanceId, { worker: w1.worker, mode: 'continue', message: 'finish the parser' });
  assert.strictEqual(c.mode, 'fresh');
  assert.strictEqual(c.fellBack, true);
  const c1 = mgr.sessions.get(c.tabId);
  assert.notStrictEqual(c1.sessId, s1.sessId);
  assert.strictEqual(c1.settings.name, w1.worker);
  assert.strictEqual(c1.settings.sessionDir, w1.folder);
  assert.match(typedInto(mgr, c.tabId), /brief A[\s\S]*could not be restored[\s\S]*finish the parser/);
  assert.strictEqual(mgr.findSaved(s1.sessId), null);
  assert.ok(!run().workers[0].paused);
});

test('a "+" menu worker row resumes like resume_worker continue, falling back to its brief', async (t) => {
  const { orch, orchSession, mgr } = await openOrchestrator(t, { isolation: 'none' });
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'brief A' });
  const s1 = mgr.sessions.get(w1.tabId);
  s1.running = false;
  mgr.sessions.delete(w1.tabId);
  const kept = orch.resumeSavedWorker(s1.sessId);
  assert.strictEqual(kept.mode, 'continue');
  assert.strictEqual(mgr.sessions.get(kept.tabId).sessId, s1.sessId);
  mgr.sessions.get(kept.tabId).running = false;
  mgr.lost.add(s1.sessId);
  const fresh = orch.resumeSavedWorker(s1.sessId);
  assert.strictEqual(fresh.fellBack, true);
  assert.match(typedInto(mgr, fresh.tabId), /brief A/);
  assert.throws(() => orch.resumeSavedWorker(orchSession.sessId), /not a worker/);
});

test('refreshing the orchestrator (the owner\'s ↻ Fresh, auto-refresh off): notes, then a fresh session seeded from the run', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit', prompt: 'Build the importer' });
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'brief A' });
  orch.report(mgr.sessions.get(w1.tabId).instanceId, { status: 'started', summary: 'on it' });
  assert.strictEqual(orch.describeRun(run()).autoRefresh, true, 'on by default');
  assert.deepStrictEqual(orch.setRunAutoRefresh(run().runId, false), { runId: run().runId, autoRefresh: false, changed: true });
  for (let i = 0; i < 3; i++) hook(orch, orchSession, { hook_event_name: 'SessionStart', source: 'compact' });
  assert.strictEqual(orch.describeRun(run()).refreshSuggested, true);
  assert.strictEqual(run().refreshing, undefined, 'off: a compaction refreshes nothing');
  hook(orch, orchSession, { hook_event_name: 'Stop' });

  assert.deepStrictEqual(orch.refreshOrchestrator(run().runId), { refreshing: true, reason: 'owner', n: 1 });
  assert.throws(() => orch.refreshOrchestrator(run().runId), /already being refreshed/);
  assert.match(typedInto(mgr, orchSession.tabId), /The owner is refreshing you/);
  writeResume(orchSession, 'w1 is parsing');
  hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit', prompt: '[vistaclair pause]' });
  hook(orch, orchSession, { hook_event_name: 'Stop' });
  const freshOne = () => [...mgr.sessions.values()].find(s => s.settings.orchestration?.role === 'orchestrator' && s !== orchSession);
  await waitFor(() => freshOne() && typedInto(mgr, freshOne().tabId).includes('RESTART.md'), { what: 'the fresh orchestrator seeded' });

  const fresh = [...mgr.sessions.values()].find(s => s.settings.orchestration?.role === 'orchestrator');
  assert.ok(fresh && fresh !== orchSession);
  assert.notStrictEqual(fresh.sessId, orchSession.sessId);
  assert.strictEqual(fresh.settings.name, orchSession.settings.name);
  const seed = fs.readFileSync(path.join(orchSession.settings.sessionDir, 'RESTART.md'), 'utf8');
  for (const s of ['Build the importer', 'w1 is parsing', 'brief A', 'on it']) assert.ok(seed.includes(s), s);
  assert.match(typedInto(mgr, fresh.tabId), /RESTART\.md/);
  assert.strictEqual(mgr.findSaved(orchSession.sessId), null, 'the drifted session leaves the resume list');
  assert.strictEqual(run().compactions, 0);
  assert.ok(mgr.sessions.has(w1.tabId), 'workers keep running');
  assert.strictEqual(run().refreshing, null);
  assert.strictEqual(run().refreshes, 1);
  assert.strictEqual(run().events.at(-1).text, 'refreshed by owner (#1)');
});

test('close guards: a worker closes when complete or forced, an orchestrator not while workers run', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const s1 = mgr.sessions.get(w1.tabId);
  const refused = orch.closeCheck(w1.tabId);
  assert.strictEqual(refused.ok, false);
  assert.strictEqual(refused.canForce, true);
  s1.busy = true;
  assert.deepStrictEqual(orch.closeCheck(orchSession.tabId).ok, false, 'a busy worker holds the orchestrator');
  s1.busy = false;
  orch.report(s1.instanceId, { status: 'done', summary: 'ok' });
  assert.strictEqual(orch.closeCheck(w1.tabId).ok, true, 'done and idle');
  orch.report(s1.instanceId, { status: 'blocked', summary: 'hm' });
  assert.strictEqual(orch.closeCheck(w1.tabId, { force: true }).abandoned, true);
  assert.ok(run().workers[0].abandoned);
  s1.running = false;
  assert.strictEqual(orch.closeCheck(orchSession.tabId).ok, true);
  assert.deepStrictEqual(orch.closeCheck('tab-unknown'), { ok: true });
});

test('close_worker: an idle worker closes whatever its last report (update, started, none); a busy one is refused', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const w2 = orch.launchWorker(orchSession.instanceId, { title: 'b', task: 'y' });
  const s1 = mgr.sessions.get(w1.tabId);
  const s2 = mgr.sessions.get(w2.tabId);
  const close = (worker) => orch.closeWorker(orchSession.instanceId, { worker });
  orch.report(s1.instanceId, { status: 'update', summary: 'Status: done' });
  s1.busy = true;
  assert.throws(() => close('w1'), /is busy/, 'busy: still refused');
  assert.ok(!run().workers[0].closed);
  s1.busy = false;
  const r = close('w1');
  assert.strictEqual(r.closed, true);
  assert.strictEqual(r.lastReport, 'update');
  assert.match(r.note, /last report was update, not done or failed/);
  assert.ok(run().workers[0].closed);
  // No report at all.
  assert.strictEqual(close('w2').closed, true);
  assert.ok(s2 && run().workers[1].closed);
});

test('the report reply and the Stop nudge say that update is not a final report', async (t) => {
  const { orch, orchSession, mgr } = await openOrchestrator(t, { isolation: 'none' });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const ws = mgr.sessions.get(w.tabId);
  assert.match(orch.report(ws.instanceId, { status: 'update', summary: 'Status: done' }).warning, /NOT a final report.*status exactly "done"/);
  assert.strictEqual(orch.report(ws.instanceId, { status: 'done', summary: 'ok' }).warning, undefined);
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'orchestrator-mcp.js'), 'utf8');
  assert.match(src, /status exactly \\"done\\"/);
  assert.match(src, /there is no \\"update\\" status/);
});

test('close and remove of the orchestrator tab: idle workers are closed with it, a busy one refuses', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const w2 = orch.launchWorker(orchSession.instanceId, { title: 'b', task: 'y' });
  const s1 = mgr.sessions.get(w1.tabId);
  const s2 = mgr.sessions.get(w2.tabId);
  orch.report(s1.instanceId, { status: 'update', summary: 'Status: done' });
  s1.busy = false;
  s2.busy = true;
  const refused = orch.closeCheck(orchSession.tabId);
  assert.strictEqual(refused.ok, false);
  assert.strictEqual(refused.canForce, false);
  assert.match(refused.reason, new RegExp(`still working \\(${w2.worker}`));
  assert.ok(!refused.reason.includes(w1.worker), 'the idle one is not named');
  assert.ok(!run().workers[0].closed, 'nothing closed while refused');
  s2.busy = false;
  assert.deepStrictEqual(orch.closeCheck(orchSession.tabId), { ok: true });
  assert.ok(run().workers.every(w => w.closed), 'idle workers closed with the tab, resumable');
});

test('close guards: a finished, idle worker with an empty TODO no longer holds the orchestrator', async (t) => {
  const { orch, orchSession, mgr } = await openOrchestrator(t, { isolation: 'none' });
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const s1 = mgr.sessions.get(w1.tabId);
  const todo = (...rows) => fs.writeFileSync(path.join(w1.folder, 'TODO.md'),
    ['| id | description | depends on | status |', '|---|---|---|---|', ...rows.map((r, i) => `| ${i + 1} | step | — | ${r} |`)].join('\n') + '\n');
  const closable = () => orch.closeCheck(orchSession.tabId);

  todo('done', 'dropped');
  orch.report(s1.instanceId, { status: 'started', summary: 'on it' });
  s1.busy = true;
  assert.strictEqual(closable().ok, false, 'started and busy');
  s1.busy = false;

  orch.report(s1.instanceId, { status: 'done', summary: 'ok' });
  assert.strictEqual(closable().ok, true, 'done, idle, TODO all done');

  s1.busy = true;
  const busy = closable();
  assert.strictEqual(busy.ok, false, 'busy');
  assert.match(busy.reason, /\(.*\)/);
  s1.busy = false;

  // Open TODO rows no longer hold it once the worker is idle: it is closed with the tab.
  todo('done', 'doing');
  assert.strictEqual(closable().ok, true, 'idle with a row still doing');

});

test('close_worker: refuses a busy worker, closes a done idle one and frees its slot', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none', engine: 'sdk' });
  const ws = [1, 2, 3, 4, 5].map(i => orch.launchWorker(orchSession.instanceId, { title: `t${i}`, task: `brief ${i}` }));
  const s1 = mgr.sessions.get(ws[0].tabId);
  s1.context = { tokens: 50000, window: 200000, compactAt: 160000, windowEstimated: false };
  const close = (worker) => orch.closeWorker(orchSession.instanceId, { worker });

  orch.report(s1.instanceId, { status: 'started', summary: 'on it' });
  orch.report(s1.instanceId, { status: 'done', summary: 'parser done' });
  s1.busy = true;
  assert.throws(() => close('w1'), /is busy/);
  s1.busy = false;
  assert.throws(() => close('w9'), /no worker w9/);
  assert.throws(() => orch.closeWorker(s1.instanceId, { worker: 'w1' }), /only an orchestrator/);

  // Full: the error names the finished worker and the two ways out.
  let d = orch.describeRun(run());
  assert.strictEqual(d.workers[0].available, true);
  assert.strictEqual(d.workers[1].available, false);
  assert.deepStrictEqual(d.workers[0].context, { tokens: 50000, window: 200000, compactAt: 160000, percent: 25 });
  assert.strictEqual(d.workers[1].context, null, 'nothing counted yet');
  assert.strictEqual(d.workers[0].brief, 'brief 1');
  // A shared-directory worker is never closed for a queued launch.
  const q = orch.launchWorker(orchSession.instanceId, { title: 't6', task: 'x' });
  assert.strictEqual(q.queued, true);
  assert.match(q.note, new RegExp(`available to close: ${ws[0].worker} \\(last report: done\\)`));
  assert.deepStrictEqual(orch.listWorkers(orchSession.instanceId).queue.map(e => [e.id, e.position, e.waitingFor]), [['q1', 1, ['a free slot']]]);

  // An open TODO row does not hold it; the result says so.
  fs.writeFileSync(path.join(ws[0].folder, 'TODO.md'), '| id | description | depends on | status |\n|---|---|---|---|\n| 1 | step | — | todo |\n');
  const r = close(ws[0].worker);
  assert.strictEqual(r.closed, true);
  assert.match(r.note, /1 open TODO row/);
  assert.ok(mgr.closed.includes(ws[0].tabId), 'closed quietly');
  assert.ok(mgr.findSaved(s1.sessId), 'its saved entry survives');
  const w1 = run().workers[0];
  assert.strictEqual(w1.closed, true);
  assert.ok(w1.closedAt);
  assert.ok(!run().events.some(e => e.kind === 'exited'), 'no exit event for its own close');
  assert.throws(() => close('w1'), /not running \(already closed\)/);

  // Still listed: describeRun in full (the GUI's contract), list_workers compact.
  d = orch.describeRun(run());
  const dw = d.workers[0];
  assert.deepStrictEqual({ state: dw.state, closed: dw.closed, closedAt: dw.closedAt, sessId: dw.sessId, available: dw.available },
    { state: 'closed', closed: true, closedAt: w1.closedAt, sessId: s1.sessId, available: false });
  const lw = orch.listWorkers(orchSession.instanceId, { detail: 'all' }).detail;
  assert.strictEqual(lw.length, 6, 'the queued launch started in the freed slot');
  assert.deepStrictEqual(lw[0].lastReport, { status: 'done', summary: 'parser done' });
  assert.strictEqual(lw[0].state, 'closed');
  assert.strictEqual(lw[0].progress, undefined, 'a compact entry');
  assert.ok(lw[1].progress !== undefined, 'a running worker keeps its full entry');
  assert.strictEqual(orch.listAgents(orchSession.instanceId).agents[1].state, 'closed');

  // The slot is free again: the queued launch takes it.
  assert.strictEqual(run().queue.length, 0);
  assert.strictEqual(run().workers.at(-1).title, 't6');

  // A pausing run closes nothing.
  orch.report(mgr.sessions.get(ws[1].tabId).instanceId, { status: 'done', summary: 'ok' });
  orch.pauseRun(run().runId);
  assert.throws(() => close('w2'), /being paused/);
});

test('resume_worker brings a closed worker back and clears closed', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'brief A' });
  const s1 = mgr.sessions.get(w.tabId);
  orch.report(s1.instanceId, { status: 'failed', summary: 'tests red' });
  orch.closeWorker(orchSession.instanceId, { worker: 'w1' });
  assert.throws(() => orch.sendMessage(orchSession.instanceId, { to: 'w1', message: 'x' }), /not running.*resume_worker/);

  const c = orch.resumeWorker(orchSession.instanceId, { worker: 'w1', mode: 'continue', message: 'fix the red tests' });
  assert.strictEqual(c.mode, 'continue');
  assert.strictEqual(mgr.sessions.get(c.tabId).sessId, s1.sessId, 'its own transcript');
  assert.strictEqual(run().workers[0].closed, undefined);
  assert.strictEqual(run().workers[0].closedAt, undefined);
  assert.strictEqual(orch.describeRun(run()).workers[0].closed, false);
  assert.deepStrictEqual(run().workers[0].followUps.map(f => f.text), ['fix the red tests']);
});

test('an orchestrator SendMessage to a worker is kept as a follow-up: in its recap, a fresh restart and the seed', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'THE ORIGINAL BRIEF' });
  const s1 = mgr.sessions.get(w.tabId);
  orch.sendMessage(orchSession.instanceId, { to: w.worker, message: 'now also do the exporter' });
  orch.sendMessage(s1.instanceId, { to: 'orchestrator', message: 'a question' });
  const ups = run().workers[0].followUps;
  assert.deepStrictEqual(ups.map(f => f.text), ['now also do the exporter'], 'only the orchestrator\'s messages');
  assert.ok(ups[0].at);
  for (let i = 0; i < 12; i++) orch.sendMessage(orchSession.instanceId, { to: 'w1', message: `extra ${i}` });
  assert.strictEqual(run().workers[0].followUps.length, 10, 'the last 10');
  assert.strictEqual(run().workers[0].followUps[0].text, 'extra 2');

  const ctx = JSON.parse(hook(orch, s1, { hook_event_name: 'SessionStart', source: 'compact' }).stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /THE ORIGINAL BRIEF[\s\S]*Follow-ups since your brief, oldest first[\s\S]*extra 2[\s\S]*extra 11/);
  assert.ok(ctx.length <= 9001);

  // A long brief and long follow-ups still fit, the newest follow-up kept.
  const r = run();
  r.workers[0].task = 'B'.repeat(20000);
  r.workers[0].followUps = Array.from({ length: 10 }, (_, i) => ({ at: 'x', text: `${i}`.repeat(1999) + 'END' }));
  fs.writeFileSync(path.join(r.runDir, 'run.json'), JSON.stringify(r));
  const big = JSON.parse(hook(orch, s1, { hook_event_name: 'SessionStart', source: 'compact' }).stdout).hookSpecificOutput.additionalContext;
  assert.ok(big.length <= 9001);
  assert.match(big, /9{1999}END/);
  assert.match(big, /older follow-up\(s\) left out/);
  r.workers[0].task = 'THE ORIGINAL BRIEF';
  r.workers[0].followUps = [{ at: 'x', text: 'do the exporter' }];
  fs.writeFileSync(path.join(r.runDir, 'run.json'), JSON.stringify(r));

  // A fresh restart is told its brief, then the follow-ups.
  orch.report(s1.instanceId, { status: 'done', summary: 'ok' });
  orch.closeWorker(orchSession.instanceId, { worker: 'w1' });
  const f = orch.resumeWorker(orchSession.instanceId, { worker: 'w1', mode: 'fresh' });
  assert.match(typedInto(mgr, f.tabId), /THE ORIGINAL BRIEF[\s\S]*Follow-ups since your brief[\s\S]*do the exporter[\s\S]*fresh restart/);

  // The seed of a fresh orchestrator lists them under the brief.
  orch.refreshOrchestrator(run().runId);
  writeResume(orchSession, 'w1 closed');
  hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit', prompt: '[vistaclair pause]' });
  hook(orch, orchSession, { hook_event_name: 'Stop' });
  await waitFor(() => fs.existsSync(path.join(orchSession.settings.sessionDir, 'RESTART.md')), { what: 'RESTART.md written' });
  const seed = fs.readFileSync(path.join(orchSession.settings.sessionDir, 'RESTART.md'), 'utf8');
  assert.match(seed, /THE ORIGINAL BRIEF[\s\S]*Follow-ups since its brief[\s\S]*do the exporter/);
});

// --- end_run keeps workers resumable; a worker's worktree comes back ---

function gitRepo() {
  const repo = tmpDir('vistaclair-orch-repo-');
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' }).toString();
  g('init', '-q'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  return { repo, g };
}
const commitIn = (dir, file) => {
  fs.writeFileSync(path.join(dir, file), file);
  execFileSync('git', ['-C', dir, 'add', '.']);
  execFileSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', file]);
};

test('resume after end_run: the worktree comes back at the same path, its branch from HEAD, and the worker continues', async (t) => {
  const { repo, g } = gitRepo();
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { cwd: repo });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'brief A' });
  const s1 = mgr.sessions.get(w.tabId);
  commitIn(w.cwd, 'a.txt');
  g('merge', '-q', '--ff-only', w.branch);
  commitIn(repo, 'b.txt');
  orch.report(s1.instanceId, { status: 'done', summary: 'ok' });
  s1.running = false;

  const res = orch.endRun(orchSession.instanceId);
  assert.deepStrictEqual(res.removed, [w.worker]);
  assert.strictEqual(res.closed, true);
  assert.ok(!fs.existsSync(w.cwd));
  assert.strictEqual(g('branch', '--list', w.branch).trim(), '', 'the merged branch is deleted');
  assert.strictEqual(run().workers.length, 1, 'its record is kept');
  assert.ok(fs.existsSync(path.join(w.folder, 'TODO.md')), 'its folder is kept');
  assert.ok(mgr.findSaved(s1.sessId), 'its saved session is kept');

  const c = orch.resumeWorker(orchSession.instanceId, { worker: 'w1', mode: 'continue', message: 'one more thing' });
  assert.strictEqual(c.mode, 'continue');
  assert.ok(!c.fellBack);
  const s2 = mgr.sessions.get(c.tabId);
  assert.strictEqual(s2.sessId, s1.sessId, 'its own transcript');
  assert.strictEqual(s2.cwd, w.cwd, 'in the same directory');
  assert.ok(fs.existsSync(path.join(w.cwd, 'b.txt')), 'a new branch from HEAD');
  assert.strictEqual(g('rev-parse', w.branch).trim(), g('rev-parse', 'HEAD').trim());
  const rw = run().workers[0];
  assert.deepStrictEqual(rw.worktree, { path: w.cwd, repo }, 'recorded again');
  assert.strictEqual(rw.closed, undefined);
  assert.strictEqual(run().closed, false, 'the run is reopened');
});

test('resume with its branch still there: the worktree is recreated on it', async (t) => {
  const { repo, g } = gitRepo();
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { cwd: repo });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'brief A' });
  commitIn(w.cwd, 'c.txt');
  mgr.sessions.get(w.tabId).running = false;
  g('worktree', 'remove', '--force', w.cwd);
  assert.ok(g('branch', '--list', w.branch).trim());

  const f = orch.resumeWorker(orchSession.instanceId, { worker: 'w1', mode: 'fresh' });
  assert.strictEqual(f.mode, 'fresh');
  assert.strictEqual(mgr.sessions.get(f.tabId).cwd, w.cwd);
  assert.ok(fs.existsSync(path.join(w.cwd, 'c.txt')), 'its own branch, with its commit');
  assert.strictEqual(run().workers[0].worktree.path, w.cwd);
});

test('launch_cli after end_run reopens the run', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  mgr.sessions.get(w.tabId).running = false;
  assert.strictEqual(orch.endRun(orchSession.instanceId).closed, true);
  assert.strictEqual(orch.describeRun(run()).closed, true);
  const w2 = orch.launchWorker(orchSession.instanceId, { title: 'b', task: 'more' });
  assert.ok(mgr.sessions.get(w2.tabId).running);
  assert.strictEqual(run().closed, false);
});

test('a resume whose worktree cannot be recreated throws and leaves the worker as it was', async (t) => {
  const { repo, g } = gitRepo();
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { cwd: repo });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'brief A' });
  const s1 = mgr.sessions.get(w.tabId);
  orch.report(s1.instanceId, { status: 'done', summary: 'ok' });
  assert.strictEqual(orch.closeWorker(orchSession.instanceId, { worker: 'w1' }).worktree, 'removed', 'nothing to land, clean: it goes at close');
  g('checkout', '-q', '-b', w.branch);    // checked out elsewhere: git refuses a second worktree on it
  const before = run().workers[0];
  assert.strictEqual(before.closed, true);
  const launches = mgr.launches.length;

  for (const mode of ['continue', 'fresh']) {
    assert.throws(() => orch.resumeWorker(orchSession.instanceId, { worker: 'w1', mode }), /worktree .* is gone and could not be recreated/);
  }
  assert.throws(() => orch.resumeSavedWorker(s1.sessId), /could not be recreated/);
  assert.deepStrictEqual(run().workers[0], before, 'closed, closedAt and exitedAt unchanged');
  assert.strictEqual(mgr.launches.length, launches);
  assert.ok(!fs.existsSync(w.cwd));
});

test('deleting a single worker removes its worktree, keeps an unmerged branch, refuses a dirty one unless forced', async (t) => {
  const { repo, g } = gitRepo();
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { cwd: repo });
  const [w1, w2, w3] = ['a', 'b', 'c'].map(title => orch.launchWorker(orchSession.instanceId, { title, task: 'x' }));
  commitIn(w1.cwd, 'unmerged.txt');
  fs.writeFileSync(path.join(w3.cwd, 'wip.txt'), 'x');
  const entry = (w) => { const s = mgr.sessions.get(w.tabId); s.running = false; return mgr.findSaved(s.sessId); };

  const r1 = orch.noteMemberDeleted(entry(w1));
  assert.deepStrictEqual(r1.keptBranches, [w1.branch]);
  assert.ok(!fs.existsSync(w1.cwd));
  assert.ok(g('branch', '--list', w1.branch).trim(), 'the unmerged branch is kept');
  const r2 = orch.noteMemberDeleted(entry(w2));
  assert.deepStrictEqual(r2.keptBranches, []);
  assert.ok(!fs.existsSync(w2.cwd));
  assert.strictEqual(g('branch', '--list', w2.branch).trim(), '', 'a merged branch is deleted');

  const e3 = entry(w3);
  assert.deepStrictEqual(orch.memberDirty(e3), [{ worker: w3.worker, path: w3.cwd }]);
  const refused = orch.noteMemberDeleted(e3);
  assert.strictEqual(refused.refused, true);
  assert.strictEqual(refused.dirty[0].worker, w3.worker);
  assert.ok(fs.existsSync(path.join(w3.cwd, 'wip.txt')));
  assert.ok(!run().workers[2].deleted, 'nothing changed');
  orch.noteMemberDeleted(e3, { force: true });
  assert.ok(!fs.existsSync(w3.cwd));

  const ws = run().workers;
  assert.deepStrictEqual(ws.map(w => [!!w.deleted, w.worktree]), [[true, null], [true, null], [true, null]]);
});

test('deleting a run: refused over uncommitted worktree changes, keeps unmerged branches', async (t) => {
  const repo = tmpDir('vistaclair-orch-repo-');
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' }).toString();
  g('init', '-q'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { cwd: repo });
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const runId = run().runId;
  const runDir = run().runDir;

  fs.writeFileSync(path.join(w1.cwd, 'wip.txt'), 'x');
  const refused = orch.deleteRun(runId);
  assert.strictEqual(refused.refused, true);
  assert.deepStrictEqual(refused.busy, []);
  assert.strictEqual(refused.dirty[0].worker, w1.worker);
  assert.strictEqual(mgr.sessions.size, 2, 'a refusal closes nothing');
  execFileSync('git', ['-C', w1.cwd, 'add', '.']);
  execFileSync('git', ['-C', w1.cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'wip']);

  const res = orch.deleteRun(runId);
  assert.deepStrictEqual(res.keptBranches, [w1.branch]);
  assert.ok(g('branch', '--list', w1.branch).trim(), 'the unmerged branch is kept');
  assert.ok(!fs.existsSync(w1.cwd));
  assert.ok(!fs.existsSync(runDir));
  assert.ok(!fs.existsSync(w1.folder));
  assert.ok(!fs.existsSync(orchSession.settings.sessionDir));
  assert.strictEqual(mgr.history.length, 0, 'every member leaves the resume list');
});

test('deleting a run closes its idle open members; a busy one refuses it unless forced', async (t) => {
  const { repo } = gitRepo();
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { cwd: repo });
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const runId = run().runId;
  const runDir = run().runDir;
  const ws = mgr.sessions.get(w1.tabId);
  let interrupts = 0;
  ws.interrupt = () => { interrupts++; };

  ws.busy = true;
  const refused = orch.deleteRun(runId);
  assert.strictEqual(refused.refused, true);
  assert.deepStrictEqual(refused.busy, [{ worker: w1.worker, title: ws.title, tabId: w1.tabId }]);
  assert.deepStrictEqual(refused.dirty, []);
  assert.strictEqual(mgr.sessions.size, 2, 'nothing closed');
  assert.ok(fs.existsSync(runDir) && fs.existsSync(w1.cwd), 'nothing deleted');
  assert.strictEqual(interrupts, 0);

  const res = orch.deleteRun(runId, { force: true });
  assert.strictEqual(interrupts, 1, 'the busy member is interrupted');
  assert.deepStrictEqual(res.busy.map(b => b.worker), [w1.worker]);
  assert.strictEqual(mgr.sessions.size, 0, 'every member tab is closed');
  assert.deepStrictEqual(mgr.closeReasons, ['delete_run', 'delete_run']);
  assert.ok(!fs.existsSync(runDir));
  assert.ok(!fs.existsSync(w1.cwd));
  assert.strictEqual(mgr.history.length, 0);
});

test('deleting a run with idle open members closes them without asking', async (t) => {
  const { repo } = gitRepo();
  const { orch, orchSession, mgr, run, broadcasts } = await openOrchestrator(t, { cwd: repo });
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const runId = run().runId;
  const runDir = run().runDir;
  assert.ok([...mgr.sessions.values()].every(s => s.running && !s.busy), 'open and idle');

  const res = orch.deleteRun(runId);
  assert.ok(!res.refused);
  assert.deepStrictEqual(mgr.closed.sort(), [orchSession.tabId, w1.tabId].sort());
  assert.strictEqual(mgr.sessions.size, 0);
  assert.ok(!fs.existsSync(runDir));
  assert.ok(!fs.existsSync(w1.folder));
  assert.strictEqual(mgr.history.length, 0, 'every member leaves the resume list');
  assert.ok(broadcasts.some(m => m.type === 'orchestration:run' && m.runId === runId && m.deleted));
});

test('deleting a run: a busy member and a dirty worktree give one combined refusal', async (t) => {
  const { repo } = gitRepo();
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { cwd: repo });
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const w2 = orch.launchWorker(orchSession.instanceId, { title: 'b', task: 'x' });
  mgr.sessions.get(w1.tabId).busy = true;
  fs.writeFileSync(path.join(w2.cwd, 'wip.txt'), 'x');

  const refused = orch.deleteRun(run().runId);
  assert.strictEqual(refused.refused, true);
  assert.deepStrictEqual(refused.busy.map(b => b.worker), [w1.worker]);
  assert.deepStrictEqual(refused.dirty, [{ worker: w2.worker, path: w2.cwd }]);
  assert.strictEqual(mgr.sessions.size, 3, 'nothing closed');
  assert.ok(fs.existsSync(path.join(w2.cwd, 'wip.txt')));
});

test('buildCliArgs passes the session name and subagent definitions', () => {
  const { buildCliArgs } = require('../src/utils');
  const args = buildCliArgs({ name: 'orch-abc123', agents: { coder: { model: 'opus' } }, maxBudgetUsd: 5 });
  assert.deepStrictEqual(args.slice(0, 4), ['--name', 'orch-abc123', '--agents', '{"coder":{"model":"opus"}}']);
  assert.ok(args.includes('--max-budget-usd'));
});

test('buildCliArgs denies an orchestration role its tools; a session without a role gets no --disallowedTools', () => {
  const { buildCliArgs, disallowedToolsFor } = require('../src/utils');
  const denied = (role) => {
    const args = buildCliArgs({ name: 'x', ...(role ? { orchestration: { role } } : {}) });
    const i = args.indexOf('--disallowedTools');
    return i < 0 ? null : args[i + 1].split(',');
  };
  assert.strictEqual(denied(null), null);
  assert.deepStrictEqual(buildCliArgs({ name: 'x' }), ['--name', 'x'], 'unchanged without a role');
  assert.deepStrictEqual(denied('orchestrator'), ['Workflow', 'EnterPlanMode', 'ExitPlanMode', 'Monitor', 'ReportFindings']);
  assert.deepStrictEqual(denied('worker'), ['Workflow', 'EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion', 'mcp__integrated__vista-AskUserQuestion', 'ScheduleWakeup', 'ReportFindings']);
  // Composable: an engine's own list first, no duplicates.
  assert.deepStrictEqual(disallowedToolsFor({ orchestration: { role: 'worker' } }, ['SendMessage', 'Workflow']).slice(0, 3), ['SendMessage', 'Workflow', 'EnterPlanMode']);
  assert.deepStrictEqual(disallowedToolsFor({}, ['SendMessage']), ['SendMessage']);
});

test('worker settings: no claude.ai connectors (not for the orchestrator, not with connectors:true); the lean prompt only for lean workers; no skills unless skills:true', async (t) => {
  const cwd = tmpDir();
  const { orchSession, mgr, orch, stamp } = await openOrchestrator(t, {
    cwd, isolation: 'none',
    settings: { appendSystemPrompt: 'FULL PROMPT', workerAppendSystemPrompt: 'LEAN PROMPT', changeApp: 'demo' },
  });
  const read = (tab) => JSON.parse(fs.readFileSync(mgr.sessions.get(tab).settings.settingsFile, 'utf8'));
  const launch = (extra) => orch.launchWorker(orchSession.instanceId, { title: 'w', task: 'x', ...extra });

  // The orchestrator: full prompt, no lean key anywhere, connectors untouched.
  assert.strictEqual(read(orchSession.tabId || [...mgr.sessions.keys()][0]).disableClaudeAiConnectors, undefined);
  assert.ok(orchSession.settings.appendSystemPrompt.startsWith('FULL PROMPT\n\n'));
  assert.ok(!orchSession.settings.appendSystemPrompt.includes('LEAN PROMPT'));
  assert.strictEqual(orchSession.settings.workerAppendSystemPrompt, undefined, 'the orchestrator launch drops the key');

  const lean = launch({});
  const ls = mgr.sessions.get(lean.tabId).settings;
  assert.ok(ls.appendSystemPrompt.startsWith('LEAN PROMPT\n\n'), 'default profile is lean');
  assert.ok(!ls.appendSystemPrompt.includes('FULL PROMPT'));
  assert.match(ls.appendSystemPrompt, /You are a WORKER CLI/);
  assert.strictEqual(ls.workerAppendSystemPrompt, undefined, 'not a stamp');
  assert.strictEqual(ls.changeApp, 'demo', 'other stamps still inherited');
  assert.strictEqual(read(lean.tabId).disableClaudeAiConnectors, true);

  const full = launch({ profile: 'full' });
  const fs_ = mgr.sessions.get(full.tabId).settings;
  assert.ok(fs_.appendSystemPrompt.startsWith('FULL PROMPT\n\n'));
  assert.ok(!fs_.appendSystemPrompt.includes('LEAN PROMPT'));
  assert.strictEqual(read(full.tabId).disableClaudeAiConnectors, true, 'profile does not change connectors');

  const conn = launch({ connectors: true });
  assert.strictEqual(read(conn.tabId).disableClaudeAiConnectors, undefined, 'connectors:true keeps them');
  assert.ok(mgr.sessions.get(conn.tabId).settings.appendSystemPrompt.startsWith('LEAN PROMPT'));

  // Skills and slash commands: off for workers (not the orchestrator), on with skills:true.
  assert.strictEqual(orchSession.settings.disableSlashCommands, undefined, 'the orchestrator keeps its skills');
  assert.strictEqual(ls.disableSlashCommands, true);
  assert.strictEqual(fs_.disableSlashCommands, true);
  const sk = launch({ skills: true });
  assert.strictEqual(mgr.sessions.get(sk.tabId).settings.disableSlashCommands, undefined, 'skills:true keeps them');
  assert.strictEqual(orch.getRun(stamp.runId).workers.find(x => x.name === sk.worker).skills, true);
  assert.throws(() => launch({ skills: 'yes' }), /skills must be true or false/);
  assert.throws(() => launch({ profile: 'huge' }), /profile must be "lean" or "full"/);
  assert.throws(() => launch({ connectors: 'yes' }), /connectors must be true or false/);
  assert.throws(() => orch.launchWorker(orchSession.instanceId, { title: 'r', task: 'x', host: 'nohost', profile: 'full' }), /./);
  // Recorded on the worker, so a fresh restart keeps them.
  const recs = orch.getRun(stamp.runId).workers;
  assert.strictEqual(recs.find(x => x.name === lean.worker).profile, undefined);
  assert.strictEqual(recs.find(x => x.name === full.worker).profile, 'full');
  assert.strictEqual(recs.find(x => x.name === conn.worker).connectors, true);
});

test('worker settings without a lean prompt: today\'s behaviour (the full prompt), connectors still off', async (t) => {
  const { orchSession, mgr, orch } = await openOrchestrator(t, { cwd: tmpDir(), isolation: 'none', settings: { appendSystemPrompt: 'FULL PROMPT' } });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'w', task: 'x' });
  assert.ok(mgr.sessions.get(w.tabId).settings.appendSystemPrompt.startsWith('FULL PROMPT\n\n'));
  assert.strictEqual(mgr.sessions.get(w.tabId).settings.disableSlashCommands, true);
  const w2 = orch.launchWorker(orchSession.instanceId, { title: 'w2', task: 'x', profile: 'full' });
  assert.ok(mgr.sessions.get(w2.tabId).settings.appendSystemPrompt.startsWith('FULL PROMPT\n\n'));
});

test('a simple session never carries workerAppendSystemPrompt', async () => {
  const { mgr, orch } = setup();
  const r = await orch.openCli({ cwd: tmpDir(), mode: 'simple', engine: 'cli', settings: { appendSystemPrompt: 'P', workerAppendSystemPrompt: 'LEAN' } });
  const st = mgr.sessions.get(r.tabId).settings;
  assert.strictEqual(st.workerAppendSystemPrompt, undefined);
  assert.strictEqual(st.appendSystemPrompt, 'P');
});

test('the worker subagents: fixed models, a read-only explorer, no "started" report in the worker card', () => {
  const { WORKER_AGENTS, workerCard } = require('../src/orchestration');
  assert.deepStrictEqual(Object.keys(WORKER_AGENTS), ['runner', 'explorer', 'coder', 'architect']);
  assert.deepStrictEqual(Object.fromEntries(Object.entries(WORKER_AGENTS).map(([k, v]) => [k, v.model])), { runner: 'haiku', explorer: 'sonnet', coder: 'sonnet', architect: 'opus' });
  assert.deepStrictEqual(WORKER_AGENTS.runner.tools, ['Bash', 'Read', 'WebFetch', 'WebSearch']);
  assert.match(WORKER_AGENTS.coder.prompt, /at most 2 attempts[^]*failure packet[^]*git diff/);
  assert.match(WORKER_AGENTS.architect.prompt, /failure packet[^]*reset them with git/);
  for (const a of Object.values(WORKER_AGENTS)) assert.ok(a.prompt.includes(require('../src/session-folders').CONTROL_TRUST), 'carries the pause channel');
  const card = workerCard({ runId: 'abc123', orchestrator: 'orch-abc123' }, { name: 'orch-abc123-w1', cwd: '/tmp/w' });
  assert.ok(!/status "started"/.test(card));
  assert.match(card, /No "started" or progress reports/);
  for (const a of ['runner', 'explorer', 'coder', 'architect']) assert.ok(card.includes('`' + a + '`'), a);
});

test('the worker card: report is the last action, verified is the command and its result, the long-wait rule is for Claude workers only', () => {
  const { workerCard } = require('../src/orchestration');
  const run = { runId: 'abc123', orchestrator: 'orch-abc123' };
  const claude = workerCard(run, { name: 'orch-abc123-w1', cwd: '/tmp/w' });
  const agy = workerCard(run, { name: 'orch-abc123-w2', cwd: '/tmp/w', engine: 'agy' });
  for (const card of [claude, agy]) {
    assert.match(card, /The report is the LAST action of the turn: work, check, commit, then report\./);
    assert.match(card, /verified \(the command you ran and its result in one line, or "none: <why>"\)/);
  }
  assert.match(claude, /A wait over ~50 min: run it in the background so its exit wakes you[^\n]*wake at least that often/);
  assert.ok(!/50 min/.test(agy), 'an agy worker runs one process per turn');
});

test('the explorer subagent names only tools Claude Code offers', () => {
  const { WORKER_AGENTS } = require('../src/orchestration');
  assert.deepStrictEqual(WORKER_AGENTS.explorer.tools, ['Read', 'Bash', 'WebFetch', 'WebSearch']);
});

test('the orchestrator card: act first on reversible steps, ask once, cheap workers for mechanical jobs, stop_worker', () => {
  const { orchestratorCard } = require('../src/orchestration');
  const card = orchestratorCard({ runId: 'abc123', orchestrator: 'orch-abc123', runDir: '/tmp/run', isolation: 'none' });
  assert.match(card, /clear recommendation and the step can be undone[^\n]*do it and report afterwards\. This includes plans: launch, then show the plan\./);
  assert.match(card, /Ask the owner only about irreversible steps, spend over about \$10[^\n]*one AskUserQuestion form/);
  assert.match(card, /haiku for mechanical jobs \(installs, device commands, file moves, searches; isolation none\), sonnet for most work/);
  assert.match(card, /`stop_worker` ends its turn and leaves it idle; then SendMessage it or close_worker it/);
});

test('the orchestrator card (worktree and shared-directory) lists launch_cli\'s parameters and says to load its schema after a compaction', () => {
  const { orchestratorCard } = require('../src/orchestration');
  for (const isolation of ['worktree', 'none']) {
    const card = orchestratorCard({ runId: 'abc123', orchestrator: 'orch-abc123', runDir: '/tmp/run', isolation });
    assert.match(card, /It takes title \(short name, no wN- prefix; required\), task \(the full brief; required\), area \(files\/dirs\/globs it will change; give it in every run, also isolation none\), model, isolation, after, cwd, tools \(and host\/app for remote workers\) — not the Agent tool's name\/prompt\/description\./, isolation);
    assert.match(card, /After a refresh or compaction, load launch_cli's schema \(ToolSearch "select:mcp__orchestrator__launch_cli"\) before the first launch\./, isolation);
  }
});

test('the cards: a requirement change updates TODO.md and NOTES.md first, then reaches the workers', () => {
  const { orchestratorCard, workerCard } = require('../src/orchestration');
  const run = { runId: 'abc123', orchestrator: 'orch-abc123', runDir: '/tmp/run', isolation: 'none' };
  const card = orchestratorCard(run);
  assert.match(card, /\n5\. When the owner changes a requirement: update NOTES\.md and TODO\.md first\. Tell a running or idle worker by SendMessage, naming what the change replaces\. A queued one: cancel_launch and launch again with the corrected brief\./);
  const nums = card.match(/^\d+(?=\. )/gm).map(Number);
  assert.deepStrictEqual(nums, Array.from({ length: nums.length }, (_, i) => i + 1), 'rules numbered without gaps');
  assert.deepStrictEqual(card.match(/^[A-H]\. .+$/gm), ['A. Ground rules', 'B. Memory', 'C. Deciding', 'D. Shaping the work', 'E. Workers talking to each other', 'F. Reports', 'G. Worker lifecycle', 'H. The owner']);
  assert.ok(!/\bhost\b.*pending-approval/.test(card), 'no remote rule without hosts');
  assert.match(orchestratorCard(run, { hosts: [{ name: 'hz', available: true }] }), /Remote workers: launch_cli `host` runs a worker on another machine: `hz`/);
  const wCard = workerCard(run, { name: 'orch-abc123-w1', cwd: '/tmp/w' });
  assert.match(wCard, /\n7\. Messages from `orch-abc123`, or typed by the owner straight into this session, are new instructions: first bring TODO\.md and NOTES\.md in line with them \(rewrite the affected rows, replace the decisions they override\), then act\. Pass an owner instruction the orchestrator did not send on to it/);
  assert.match(wCard, /In a live test, work with the owner directly and send the orchestrator one summary at the end, including every decision or requirement change the owner made/);
  assert.match(wCard, /Your TODO\.md rows are your steps/);
  assert.ok(!wCard.includes('are follow-up instructions'));
});

test('an owner message typed into a worker is kept as a follow-up from the owner; the server\'s own texts are not', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'THE ORIGINAL BRIEF' });
  const s1 = mgr.sessions.get(w.tabId);
  const prompt = (p) => hook(orch, s1, { hook_event_name: 'UserPromptSubmit', prompt: p });
  // The brief and the server's or a member's texts: not follow-ups.
  prompt('THE ORIGINAL BRIEF');
  prompt('THE ORIGINAL BRIEF\n\n[vistaclair resume] You are worker w1 and this is a fresh restart');
  prompt('[vistaclair pause] Write your notes');
  prompt('[vistaclair resume] This session was paused');
  prompt('[vistaclair landing] the check failed');
  prompt('[orchestration] 2 worker event(s) pending');
  prompt('[message from orch] hello');
  prompt('   ');
  // The CLI's own injections (a finished subagent/background task, /clear and local-command output): not the owner's.
  prompt('<task-notification>\n<task-id>abc</task-id>\n<status>completed</status>\n<summary>Agent finished</summary>\n</task-notification>');
  prompt('<local-command-caveat>Caveat: the messages below were generated by the user while running local commands.</local-command-caveat>');
  prompt('<command-name>/clear</command-name>\n<command-message>clear</command-message>');
  prompt('<system-reminder>something</system-reminder>');
  assert.deepStrictEqual(run().workers[0].followUps || [], []);
  // The orchestrator's message, then the owner's correction.
  orch.sendMessage(orchSession.instanceId, { to: w.worker, message: 'map it to the right stick' });
  prompt('  use the left stick, not the right one ');
  const ups = run().workers[0].followUps;
  assert.deepStrictEqual(ups.map(f => [f.text, f.from]), [['map it to the right stick', undefined], ['use the left stick, not the right one', 'owner']]);
  assert.ok(ups[1].at);

  // A fresh restart is told both, labelled.
  orch.report(s1.instanceId, { status: 'done', summary: 'ok' });
  hook(orch, s1, { hook_event_name: 'Stop' });
  orch.closeWorker(orchSession.instanceId, { worker: 'w1' });
  const f = orch.resumeWorker(orchSession.instanceId, { worker: 'w1', mode: 'fresh' });
  const typed = typedInto(mgr, f.tabId);
  assert.match(typed, /THE ORIGINAL BRIEF[\s\S]*Follow-ups since your brief, oldest first:\n- [^\n]*, from the orchestrator: map it to the right stick\n- [^\n]*, from the owner: use the left stick, not the right one[\s\S]*fresh restart/);
  // Its own restart prompt is not taken for an owner message.
  hook(orch, mgr.sessions.get(f.tabId), { hook_event_name: 'UserPromptSubmit', prompt: typed });
  assert.strictEqual(run().workers[0].followUps.length, 2);
});

test('stop_worker: orchestrator only, refuses an idle worker, interrupts a busy one without a nudge or idle event', async (t) => {
  for (const engine of ['cli', 'sdk']) {
    const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none', engine });
    const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
    const ws = mgr.sessions.get(w.tabId);
    let interrupts = 0;
    if (engine === 'sdk') ws.interrupt = () => { interrupts++; };
    const stopW = (worker, extra = {}) => orch.stopWorker(orchSession.instanceId, { worker, ...extra });

    assert.throws(() => orch.stopWorker(ws.instanceId, { worker: 'w1' }), /only an orchestrator/);
    assert.throws(() => stopW('w9'), /no worker w9/);
    hook(orch, ws, { hook_event_name: 'UserPromptSubmit' });
    orch.report(ws.instanceId, { status: 'started', summary: 'on it' });
    ws.busy = false;
    assert.throws(() => stopW('w1'), /is idle: nothing to stop/);

    ws.busy = true;
    hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit' });   // takes the 'started' report
    const before = run().delivered;
    assert.strictEqual(before, run().events.at(-1).seq);
    const r = stopW('w1', { reason: 'wrong file' });
    assert.strictEqual(r.stopped, true, engine);
    if (engine === 'sdk') assert.strictEqual(interrupts, 1, 'the SDK session\'s interrupt');
    else assert.strictEqual(mgr.writes.at(-1).data, '\x1b', 'Esc into the terminal');
    const ev = run().events.at(-1);
    assert.deepStrictEqual([ev.kind, ev.text], ['stopped', `${w.worker} was stopped by the orchestrator: wrong file`]);
    assert.strictEqual(run().delivered, before + 1, 'recorded, not delivered back to the orchestrator');
    assert.strictEqual(run().workers[0].turnStopped.reason, 'wrong file');

    // The interrupted turn's Stop: neither nudged nor an idle event.
    ws.busy = false;
    assert.deepStrictEqual(hook(orch, ws, { hook_event_name: 'Stop', last_assistant_message: 'half done' }), {});
    assert.ok(!run().events.some(e => e.kind === 'idle'));
    assert.strictEqual(orch.describeRun(run()).workers[0].available, true, 'a stopped idle worker may be closed');
    // The next turn is enforced again.
    hook(orch, ws, { hook_event_name: 'UserPromptSubmit' });
    assert.strictEqual(blockOf(hook(orch, ws, { hook_event_name: 'Stop' })) !== null, true);

    // Closable without a done/failed report while it stays stopped.
    assert.strictEqual(orch.closeWorker(orchSession.instanceId, { worker: 'w1' }).closed, true);
    assert.strictEqual(run().workers[0].turnStopped, undefined);
    assert.throws(() => stopW('w1'), /not running \(closed\)/);
  }
});

test('stop_worker: new instructions or a report clear the stop', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none', engine: 'sdk' });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const ws = mgr.sessions.get(w.tabId);
  ws.interrupt = () => {};
  ws.busy = true;
  orch.stopWorker(orchSession.instanceId, { worker: 'w1' });
  ws.busy = false;
  orch.sendMessage(orchSession.instanceId, { to: 'w1', message: 'do Y instead' });
  assert.strictEqual(run().workers[0].turnStopped, undefined);
  ws.busy = true;
  orch.stopWorker(orchSession.instanceId, { worker: 'w1' });
  orch.report(ws.instanceId, { status: 'started', summary: 'again' });
  assert.strictEqual(run().workers[0].turnStopped, undefined);
});

test('the orchestrator MCP server is attached only to stamped sessions, by role', () => {
  const CliSession = require('../src/cli-session');
  const fn = (role) => CliSession.prototype._orchestratorMcpServer.call({
    settings: role ? { orchestration: { role } } : {}, instanceId: 'cli-x', _dashboardPort: 1, _authToken: 't',
  });
  assert.deepStrictEqual(fn(null), {});
  assert.strictEqual(fn('orchestrator').orchestrator.env.VISTACLAIR_ORCH_ROLE, 'orchestrator');
  assert.strictEqual(fn('worker').orchestrator.env.VISTACLAIR_ORCH_ROLE, 'worker');
});

test('the hook script fails open when the dashboard is unreachable', () => {
  const r = spawnSync('node', [path.join(CORE, 'lib', 'orchestration-hook.js')], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Agent' }),
    env: { ...process.env, VISTACLAIR_DASHBOARD_PORT: '1', VISTACLAIR_AUTH_TOKEN: 't', VISTACLAIR_INSTANCE_ID: 'cli-x' },
    timeout: 8000,
  });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout.toString(), '');
});

// --- Agent SDK runs: engine, messaging ---

const msgEvents = (mgr, tabId) => mgr.emitted.filter(e => e.tabId === tabId && e.ev.platform?.kind === 'message').map(e => e.ev.platform);

test('an SDK run: workers inherit the engine and are hidden; describeRun names sessId, engine, state and cost', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none', engine: 'sdk' });
  assert.strictEqual(run().engine, 'sdk');
  assert.strictEqual(orchSession.settings.engine, 'sdk');
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const wSession = mgr.sessions.get(w.tabId);
  assert.strictEqual(wSession.settings.engine, 'sdk');
  assert.strictEqual(mgr.launches.at(-1).opts.hidden, true, 'an SDK worker is an area of the panel, not a tab');
  wSession.costUsd = 0.12;
  wSession.state = 'busy';
  orchSession.costUsd = 0.5;

  let d = orch.describeRun(run());
  assert.strictEqual(d.engine, 'sdk');
  assert.strictEqual(d.orchestratorSessId, orchSession.sessId);
  assert.strictEqual(d.orchestratorCost, 0.5);
  const dw = d.workers[0];
  assert.deepStrictEqual({ name: dw.name, sessId: dw.sessId, engine: dw.engine, state: dw.state, cost: dw.cost },
    { name: w.worker, sessId: wSession.sessId, engine: 'sdk', state: 'busy', cost: 0.12 });

  // Exited: the cost is kept in run.json, the sessId comes from history.
  wSession.running = false;
  orch.onSessionExit(w.tabId, wSession);
  mgr.sessions.delete(w.tabId);
  d = orch.describeRun(run());
  assert.deepStrictEqual({ sessId: d.workers[0].sessId, state: d.workers[0].state, cost: d.workers[0].cost },
    { sessId: wSession.sessId, state: 'exited', cost: 0.12 });

  // A CLI run stays CLI.
  const cli = await openOrchestrator(t, { isolation: 'none' });
  const cw = cli.orch.launchWorker(cli.orchSession.instanceId, { title: 'b', task: 'y' });
  assert.strictEqual(cli.mgr.sessions.get(cw.tabId).settings.engine, 'cli');
  assert.strictEqual(cli.mgr.launches.at(-1).opts.hidden, undefined);
});

test('a member model switch: run.json follows, fresh restarts use it; a resumed member keeps its cost', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none', engine: 'sdk' });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'brief A', model: 'sonnet' });
  const wSession = mgr.sessions.get(w.tabId);
  wSession.settings.model = 'haiku';            // what SdkSession.setModel did
  assert.strictEqual(orch.memberModelChanged(wSession, 'haiku'), true);
  assert.strictEqual(run().workers[0].model, 'haiku');
  assert.strictEqual(orch.describeRun(run()).workers[0].model, 'haiku');
  assert.match(mgr.sessions.get(w.tabId).settings.appendSystemPrompt, /Your TODO\.md rows are your steps \(short descriptions, detail in NOTES\.md\)/);
  assert.strictEqual(orch.memberModelChanged(orchSession, 'claude-opus-4-5[1m]'), true);
  assert.strictEqual(run().orchestratorModel, 'claude-opus-4-5[1m]');
  assert.strictEqual(orch.memberModelChanged({ getSettings: () => ({}) }, 'opus'), false, 'not a member');

  // It exits with a cost; a continue resume is raised to it, and describeRun
  // never shows the resumed session's live 0 over the recorded cost.
  wSession.costUsd = 0.12;
  wSession.running = false;
  orch.onSessionExit(w.tabId, wSession);
  mgr.sessions.delete(w.tabId);
  const c = orch.resumeWorker(orchSession.instanceId, { worker: 'w1', mode: 'continue' });
  const c1 = mgr.sessions.get(c.tabId);
  assert.strictEqual(c1.seeded, 0.12);
  c1.costUsd = 0;
  assert.strictEqual(orch.describeRun(run()).workers[0].cost, 0.12);
  c1.costUsd = 0.3;
  assert.strictEqual(orch.describeRun(run()).workers[0].cost, 0.3);

  // A fresh restart is launched with the switched model.
  c1.running = false;
  mgr.sessions.delete(c.tabId);
  const f = orch.resumeWorker(orchSession.instanceId, { worker: 'w1', mode: 'fresh' });
  assert.strictEqual(f.mode, 'fresh');
  assert.strictEqual(mgr.sessions.get(f.tabId).settings.model, 'haiku');

  // A fresh orchestrator with no saved entry to take settings from uses it too.
  orchSession.running = false;
  orch.onSessionExit(orchSession.tabId, orchSession);
  mgr.sessions.delete(orchSession.tabId);
  mgr.forgetSaved(orchSession.sessId);
  const r = orch.resumeRun(run().runId);
  assert.strictEqual(r.fresh, true);
  assert.strictEqual(mgr.sessions.get(r.tabId).settings.model, 'claude-opus-4-5[1m]');
});

test('SendMessage to an SDK member: a next-priority turn, idle or busy, and a message card in both areas', async (t) => {
  const { orch, orchSession, mgr } = await openOrchestrator(t, { isolation: 'none', engine: 'sdk' });
  const orchName = orchSession.settings.name;
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const wSession = mgr.sessions.get(w.tabId);

  // Worker -> idle orchestrator.
  const r1 = orch.sendMessage(wSession.instanceId, { to: orchName, message: 'need a decision' });
  assert.deepStrictEqual(r1, { ok: true, to: orchName, delivery: 'submitted' });
  const sub = mgr.submits.filter(x => x.tabId === orchSession.tabId).at(-1);
  assert.strictEqual(sub.data, `[message from ${w.worker}] need a decision`);
  assert.deepStrictEqual(sub.opts, { priority: 'next', from: w.worker });
  const card = { kind: 'message', from: w.worker, to: orchName, text: 'need a decision' };
  assert.deepStrictEqual(msgEvents(mgr, orchSession.tabId), [card]);
  assert.deepStrictEqual(msgEvents(mgr, w.tabId), [card]);

  // Orchestrator -> busy worker, by its id: still submitted, with priority next.
  wSession.busy = true;
  const r2 = orch.sendMessage(orchSession.instanceId, { to: 'w1', message: 'also fix b' });
  assert.strictEqual(r2.delivery, 'submitted');
  assert.strictEqual(r2.to, w.worker);
  assert.deepStrictEqual(mgr.submits.filter(x => x.tabId === w.tabId).at(-1).opts, { priority: 'next', from: orchName });
  // The PostToolUse watcher sees the MCP tool by its suffix: a worker that
  // messaged its orchestrator has reported.
  hook(orch, wSession, { hook_event_name: 'UserPromptSubmit' });
  hook(orch, wSession, { hook_event_name: 'PostToolUse', tool_name: 'mcp__orchestrator__SendMessage', tool_input: { to: orchName } });
  assert.deepStrictEqual(hook(orch, wSession, { hook_event_name: 'Stop' }), {});

  // Refusals.
  assert.throws(() => orch.sendMessage(wSession.instanceId, { to: 'nobody', message: 'x' }), /no member nobody[\s\S]*Members: orch-/);
  assert.throws(() => orch.sendMessage(wSession.instanceId, { to: w.worker, message: 'x' }), /your own address/);
  assert.throws(() => orch.sendMessage(wSession.instanceId, { to: orchName, message: ' ' }), /message is required/);
  wSession.running = false;
  assert.throws(() => orch.sendMessage(orchSession.instanceId, { to: w.worker, message: 'x' }), /not running.*resume_worker/);

  // ListAgents: both members, with state.
  const list = orch.listAgents(orchSession.instanceId);
  assert.strictEqual(list.you, orchName);
  assert.deepStrictEqual(list.agents.map(a => [a.name, a.role]), [[orchName, 'orchestrator'], [w.worker, 'worker']]);
  assert.strictEqual(list.agents[1].state, 'stopped');
});

test('SendMessage to a CLI member: typed when idle, through its next hook when busy', async (t) => {
  const { orch, orchSession, mgr, broadcasts } = await openOrchestrator(t, { isolation: 'none' });
  const orchName = orchSession.settings.name;
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const wSession = mgr.sessions.get(w.tabId);

  assert.strictEqual(orch.sendMessage(orchSession.instanceId, { to: w.worker, message: 'one' }).delivery, 'submitted');
  assert.deepStrictEqual(mgr.submits.filter(x => x.tabId === w.tabId).at(-1).opts, { from: orchName });
  // No panel: the message is still broadcast for both session ids.
  const sent = broadcasts.filter(b => b.type === 'sdk:event' && b.ev.platform?.kind === 'message');
  assert.deepStrictEqual(sent.map(b => b.sessId).sort(), [orchSession.sessId, wSession.sessId].sort());

  wSession.busy = true;
  const before = mgr.submits.length;
  assert.strictEqual(orch.sendMessage(orchSession.instanceId, { to: w.worker, message: 'two' }).delivery, 'queued');
  assert.strictEqual(mgr.submits.length, before, 'nothing typed into a busy terminal');
  const post = JSON.parse(hook(orch, wSession, { hook_event_name: 'PostToolUse', tool_name: 'Read' }).stdout);
  assert.strictEqual(post.hookSpecificOutput.additionalContext, `[message from ${orchName}] two`);
  assert.deepStrictEqual(hook(orch, wSession, { hook_event_name: 'PostToolUse', tool_name: 'Read' }), {}, 'delivered once');

  // Still queued when the turn ends: the Stop continues it with the message.
  orch.sendMessage(orchSession.instanceId, { to: w.worker, message: 'three' });
  const stop = JSON.parse(hook(orch, wSession, { hook_event_name: 'Stop' }).stdout);
  assert.strictEqual(stop.decision, 'block');
  assert.match(stop.reason, /three/);

  // To a busy CLI orchestrator: merged with its worker events.
  hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit' });
  orchSession.busy = true;
  orch.sendMessage(wSession.instanceId, { to: 'orchestrator', message: 'question' });
  orch.report(wSession.instanceId, { status: 'blocked', summary: 'stuck' });
  const ctx = JSON.parse(hook(orch, orchSession, { hook_event_name: 'PostToolUse', tool_name: 'Read' }).stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /\[message from [^\]]+\] question[\s\S]*reported blocked: stuck/);
});

test('the orchestrator MCP server offers SendMessage / ListAgents to SDK sessions only', () => {
  const CliSession = require('../src/cli-session');
  const env = (engine) => CliSession.buildMcpServers({ settings: { engine, orchestration: { role: 'worker' } }, instanceId: 'cli-x' }).orchestrator.env;
  assert.strictEqual(env('sdk').VISTACLAIR_ORCH_ENGINE, 'sdk');
  assert.strictEqual(env(undefined).VISTACLAIR_ORCH_ENGINE, 'cli');
  const src = fs.readFileSync(path.join(CORE, 'lib', 'orchestrator-mcp.js'), 'utf8');
  assert.match(src, /name: "SendMessage",\s*path: "send-message"/);
  assert.match(src, /name: "ListAgents",\s*path: "list-agents"/);
  assert.match(src, /name: "close_worker",\s*path: "close-worker"/);
  assert.match(src, /name: "stop_worker",\s*path: "stop-worker"/);
  const { DEFAULT_MAX_WORKERS } = require('../src/orchestration');
  assert.doesNotMatch(src, /At most 3|3-worker|MAX_WORKERS/);
  assert.strictEqual(src.split(`the run's worker limit`).length - 1, 3);
  assert.match(src, new RegExp(`default ${DEFAULT_MAX_WORKERS}, set by the owner`));
});

// --- Tool grants (src/tool-packs.js consumes / validate) ---

const toolPacks = require('../src/tool-packs');
function clearPacks() { for (const p of toolPacks.listToolPacks()) toolPacks.unregisterToolPack(p.id); }

test('tool grants without a consuming pack: no tools parameter, a tools value is refused, nothing changes', async (t) => {
  clearPacks();
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  assert.deepStrictEqual(orch.toolParams(), { params: {} });
  toolPacks.registerToolPack({ id: 'plain-pack', build: () => ({}) });
  assert.deepStrictEqual(orch.toolParams(), { params: {} }, 'a pack that consumes nothing');
  assert.throws(() => orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x', tools: ['a__b'] }), /no tool pack of this worker handles tools/);
  assert.throws(() => orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x', tools: [] }), /no tool pack/);
  assert.strictEqual(run().workers.length, 0);
  assert.strictEqual(run().workerSeq, 0);
  assert.strictEqual(mgr.launches.length, 1, 'only the orchestrator');
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  assert.ok(!('grants' in mgr.sessions.get(w.tabId).settings));
  assert.ok(!('grants' in run().workers[0]));
  assert.ok(!('grants' in orch.describeRun(run()).workers[0]));
  assert.throws(() => orch.resumeWorker(orchSession.instanceId, { worker: 'w1', mode: 'continue', tools: [] }), /already running/);
  clearPacks();
});

test('tool grants: launch_cli tools persist on the worker, resume keeps, replaces or clears them', async (t) => {
  clearPacks();
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  // A worker-only pack: the parameter shows as soon as any pack consumes tools.
  toolPacks.registerToolPack({ id: 'apps', roles: ['worker'], default: true, consumes: ['tools'], build: () => ({}) });
  const params = orch.toolParams().params;
  assert.deepStrictEqual(Object.keys(params), ['launch_cli', 'resume_worker']);
  assert.strictEqual(params.launch_cli.tools.type, 'array');
  assert.deepStrictEqual(params.resume_worker.tools.items, { type: 'string' });
  assert.match(params.resume_worker.tools.description, /empty array clears/);

  assert.throws(() => orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x', tools: 'a__b' }), /tools must be an array/);
  assert.throws(() => orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x', tools: ['a__b', ''] }), /tools must be an array/);
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x', tools: ['crm__find', 'crm__add', 'crm__find'] });
  const grants = { tools: ['crm__find', 'crm__add'] };
  const s1 = mgr.sessions.get(w.tabId);
  assert.deepStrictEqual(s1.settings.grants, grants, 'on the session settings');
  assert.deepStrictEqual(run().workers[0].grants, grants, 'on the run record');
  assert.deepStrictEqual(mgr.findSaved(s1.sessId).settings.grants, grants, 'in its saved entry');
  assert.deepStrictEqual(orch.listWorkers(orchSession.instanceId, { detail: 'all' }).detail[0].grants, grants);

  const close = () => {
    const live = [...mgr.sessions.values()].find(x => x.settings.orchestration?.workerId === 'w1');
    orch.report(live.instanceId, { status: 'done', summary: 'ok' });
    orch.closeWorker(orchSession.instanceId, { worker: 'w1' });
    return live;
  };
  close();
  assert.strictEqual(mgr.closeReasons.at(-1), 'close_worker');
  assert.deepStrictEqual(orch.listWorkers(orchSession.instanceId, { detail: 'all' }).detail[0].grants, grants, 'a compact entry shows them too');

  // Continue without tools: kept.
  let r = orch.resumeWorker(orchSession.instanceId, { worker: 'w1', mode: 'continue' });
  assert.strictEqual(mgr.sessions.get(r.tabId).sessId, s1.sessId);
  assert.deepStrictEqual(mgr.sessions.get(r.tabId).settings.grants, grants);
  close();
  // Continue with tools: replaced, on the resumed session and the record.
  r = orch.resumeWorker(orchSession.instanceId, { worker: 'w1', mode: 'continue', tools: ['crm__export'] });
  assert.deepStrictEqual(mgr.sessions.get(r.tabId).settings.grants, { tools: ['crm__export'] });
  assert.deepStrictEqual(run().workers[0].grants, { tools: ['crm__export'] });
  close();
  // Fresh with an empty array: cleared everywhere.
  r = orch.resumeWorker(orchSession.instanceId, { worker: 'w1', mode: 'fresh', tools: [] });
  assert.strictEqual(r.mode, 'fresh');
  assert.ok(!('grants' in mgr.sessions.get(r.tabId).settings));
  assert.ok(!('grants' in run().workers[0]));
  assert.ok(!('grants' in orch.listWorkers(orchSession.instanceId, { detail: 'all' }).detail[0]));
  close();
  // Continue after a clear: the saved session had none, none come back.
  r = orch.resumeWorker(orchSession.instanceId, { worker: 'w1', mode: 'continue', tools: ['crm__find'] });
  assert.deepStrictEqual(mgr.sessions.get(r.tabId).settings.grants, { tools: ['crm__find'] });
  close();
  r = orch.resumeWorker(orchSession.instanceId, { worker: 'w1', mode: 'continue', tools: [] });
  assert.ok(!('grants' in mgr.sessions.get(r.tabId).settings), 'cleared on a continue too');
  clearPacks();
});

test('tool grants: a pack\'s validate refuses a launch or a resume with its message, launching nothing', async (t) => {
  clearPacks();
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const asked = [];
  toolPacks.registerToolPack({
    id: 'apps', roles: ['worker'], default: true, consumes: ['tools'], build: () => ({}),
    validate: ({ settings, role }) => {
      asked.push({ role, grants: settings.grants || null, worker: settings.orchestration.workerId });
      const bad = (settings.grants?.tools || []).filter(n => !n.startsWith('crm__'));
      if (bad.length) throw new Error(`unknown tool ${bad.join(', ')}`);
    },
  });
  assert.throws(() => orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x', tools: ['crm__find', 'evil__rm'] }), /^Error: unknown tool evil__rm$/);
  assert.strictEqual(run().workers.length, 0, 'no worker recorded');
  assert.strictEqual(mgr.launches.length, 1, 'nothing launched');
  assert.deepStrictEqual(asked, [{ role: 'worker', grants: { tools: ['crm__find', 'evil__rm'] }, worker: 'w1' }]);

  // validate runs without tools too (every worker launch).
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x', tools: ['crm__find'] });
  assert.strictEqual(asked.length, 2);
  const s1 = mgr.sessions.get(w.tabId);
  orch.report(s1.instanceId, { status: 'done', summary: 'ok' });
  orch.closeWorker(orchSession.instanceId, { worker: 'w1' });
  const launches = mgr.launches.length;
  assert.throws(() => orch.resumeWorker(orchSession.instanceId, { worker: 'w1', mode: 'fresh', tools: ['evil__rm'] }), /unknown tool evil__rm/);
  assert.strictEqual(mgr.launches.length, launches);
  assert.strictEqual(run().workers[0].closed, true, 'still closed');
  assert.deepStrictEqual(run().workers[0].grants, { tools: ['crm__find'] }, 'grants unchanged');
  // The "+" menu resume is checked too.
  toolPacks.registerToolPack({ id: 'gate', roles: ['worker'], default: true, build: () => ({}), validate: () => { throw new Error('apps are offline'); } });
  assert.throws(() => orch.resumeSavedWorker(s1.sessId), /apps are offline/);
  clearPacks();
});

test('sendToSession: an add-on message reaches a run session by its address, like SendMessage', async (t) => {
  const { orch, orchSession, mgr, r } = await openOrchestrator(t, { isolation: 'none' });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const ws = mgr.sessions.get(w.tabId);
  const before = mgr.submits.length;
  assert.deepStrictEqual(orch.sendToSession(w.worker, 'job 7 finished', { from: 'apps' }), { delivered: true, how: 'submitted' });
  assert.deepStrictEqual(mgr.submits.slice(before), [{ tabId: w.tabId, data: '[message from apps] job 7 finished', opts: { from: 'apps' } }]);
  // A busy terminal reads it at its next hook.
  ws.busy = true;
  assert.deepStrictEqual(orch.sendToSession(w.worker, 'job 8 finished', { from: 'apps' }), { delivered: true, how: 'queued' });
  const out = hook(orch, ws, { hook_event_name: 'PostToolUse', tool_name: 'Read' });
  assert.match(out.stdout, /\[message from apps\] job 8 finished/);
  // The orchestrator by its address.
  assert.strictEqual(orch.sendToSession(orchSession.settings.name, 'hello', { from: 'apps' }).delivered, true);
  assert.deepStrictEqual(orch.sendToSession('orch-nope-w9', 'x', { from: 'apps' }), { delivered: false, how: 'no session with that address' });
  assert.throws(() => orch.sendToSession(w.worker, '  ', { from: 'apps' }), /text is required/);
  assert.ok(r.tabId);
});

// The real MCP server against a fake dashboard: launch_cli / resume_worker
// list `tools` only when the dashboard's tool-params names it. Needs the MCP
// SDK under mcp-servers/integrated (installed with the app).
const MCP_SDK = path.join(CORE, 'mcp-servers', 'integrated', 'node_modules', '@modelcontextprotocol', 'sdk');
test('the orchestrator MCP lists the tools parameter only when the dashboard offers it', { skip: !fs.existsSync(MCP_SDK) && 'MCP SDK not installed' }, async () => {
  const http = require('http');
  const { spawn } = require('child_process');
  let params = {};
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(req.url === '/api/orchestration/tool-params' ? { params } : { error: 'unexpected' }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const list = (port) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(CORE, 'lib', 'orchestrator-mcp.js')], {
      env: { ...process.env, VISTACLAIR_DASHBOARD_PORT: String(port), VISTACLAIR_ORCH_ROLE: 'orchestrator', VISTACLAIR_INSTANCE_ID: 'cli-x' },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    let out = '';
    const timer = setTimeout(() => { p.kill(); reject(new Error('no tools/list answer')); }, 10000);
    p.stdout.on('data', (d) => {
      out += d;
      for (const line of out.split('\n')) {
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 2) { clearTimeout(timer); p.kill(); resolve(m.result.tools); }
      }
    });
    const send = (m) => p.stdin.write(JSON.stringify(m) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  });
  try {
    const port = server.address().port;
    const plain = await list(port);
    const props = (tools, name) => Object.keys(tools.find(t => t.name === name).inputSchema.properties);
    assert.deepStrictEqual(props(plain, 'launch_cli'), ['title', 'task', 'cwd', 'isolation', 'area', 'model', 'engine', 'after', 'closeWhenDone', 'profile', 'connectors', 'skills']);
    assert.deepStrictEqual(props(plain, 'resume_worker'), ['worker', 'mode', 'message']);
    // No dashboard at all: the same schemas.
    const closed = http.createServer();
    await new Promise(r => closed.listen(0, '127.0.0.1', r));
    const deadPort = closed.address().port;
    await new Promise(r => closed.close(r));
    assert.deepStrictEqual(await list(deadPort), plain);

    clearPacks();
    toolPacks.registerToolPack({ id: 'apps', roles: ['worker'], default: true, consumes: ['tools'], build: () => ({}) });
    params = setup().orch.toolParams().params;
    clearPacks();
    const granted = await list(port);
    assert.deepStrictEqual(props(granted, 'launch_cli'), ['title', 'task', 'cwd', 'isolation', 'area', 'model', 'engine', 'after', 'closeWhenDone', 'profile', 'connectors', 'skills', 'tools']);
    assert.deepStrictEqual(props(granted, 'resume_worker'), ['worker', 'mode', 'message', 'tools']);
    assert.deepStrictEqual(granted.find(t => t.name === 'launch_cli').inputSchema.required, ['title', 'task']);
    assert.deepStrictEqual(granted.filter(t => !['launch_cli', 'resume_worker'].includes(t.name)), plain.filter(t => !['launch_cli', 'resume_worker'].includes(t.name)));
  } finally {
    server.close();
  }
});

// --- Landing by code (src/worktree-landing.js), in throwaway repos ---

// A repo on `main` with a declared dependency link (.data, gitignored, its
// content in the main checkout) and an optional check.
function landingRepo({ check = null } = {}) {
  const repo = tmpDir('vistaclair-land-repo-');
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' }).toString().trim();
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.data/\n');
  fs.writeFileSync(path.join(repo, 'f.txt'), 'one\ntwo\nthree\n');
  fs.writeFileSync(path.join(repo, '.vistaclair-worktree.json'), JSON.stringify({ links: ['.data', 'missing'], ...(check ? { check } : {}) }));
  g('add', '.'); g('commit', '-qm', 'init');
  fs.mkdirSync(path.join(repo, '.data'));
  fs.writeFileSync(path.join(repo, '.data', 'db.txt'), 'keep me');
  return { repo, g };
}
const commitAll = (dir, files, msg = 'work') => {
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), c);
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, 'commit', '-qm', msg]);
};
async function landingRun(t, opts = {}) {
  const { repo, g } = landingRepo(opts);
  const ctx = await openOrchestrator(t, { cwd: repo, setup: opts.setup });
  const launch = (title = 'a') => {
    const w = ctx.orch.launchWorker(ctx.orchSession.instanceId, { title, task: 'x' });
    return { ...w, session: ctx.mgr.sessions.get(w.tabId) };
  };
  const done = async (w, summary = 'did it') => {
    const r = ctx.orch.report(w.session.instanceId, { status: 'done', summary });
    await ctx.orch.landingOf(w.worker);
    return r;
  };
  const events = (kind) => ctx.run().events.filter(e => e.kind === kind).map(e => e.text);
  const toWorker = (w) => ctx.mgr.submits.filter(x => x.tabId === w.tabId).map(x => x.data).join('\n');
  return { ...ctx, repo, g, launch, done, events, toWorker };
}

test('landing: links made and recorded at launch; a done report rebases, checks and merges --no-ff; repeated done lands what is new', async (t) => {
  const { orch, repo, g, launch, done, events, run } = await landingRun(t, { check: 'test -f a.txt && echo checked > .data-check-ran' });
  const w = launch();
  const link = path.join(w.cwd, '.data');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.strictEqual(fs.readlinkSync(link), path.join(repo, '.data'));
  assert.deepStrictEqual(run().workers[0].worktree.links, [{ path: link, target: path.join(repo, '.data') }], 'only what exists is linked');
  assert.strictEqual(run().workers[0].base, 'main');

  commitAll(w.cwd, { 'a.txt': 'a' });
  commitAll(repo, { 'b.txt': 'b' }, 'owner moved main');
  fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'owner wip');     // a dirty file the landing does not touch
  const before = g('rev-parse', 'main');
  const r = await done(w, 'added a\nmore lines');
  assert.match(r.landing, /being landed/);

  const merge = g('rev-parse', 'main');
  assert.strictEqual(g('rev-parse', 'main^1'), before, 'merged onto the base as it was');
  assert.strictEqual(g('rev-parse', 'main^2'), g('rev-parse', w.branch), 'its branch, rebased');
  assert.strictEqual(g('log', '-1', '--format=%s', 'main'), `Merge ${w.branch}: added a`);
  assert.ok(fs.existsSync(path.join(repo, 'a.txt')), 'the main checkout has it');
  assert.ok(fs.existsSync(path.join(w.cwd, '.data-check-ran')), 'the check ran in the worktree');
  assert.strictEqual(fs.readFileSync(path.join(repo, 'unrelated.txt'), 'utf8'), 'owner wip');
  const rec = run().landings[0];
  assert.deepStrictEqual([rec.worker, rec.preLandSha, rec.mergeSha, rec.base], [w.worker, before, merge, 'main']);
  assert.ok(rec.at);
  assert.deepStrictEqual(events('landed'), [`${w.worker} reported done: added a\nmore lines — landed ${merge} (${w.branch} merged into main)`]);
  assert.deepStrictEqual(events('report'), [], 'the report and its landing are one event');
  assert.ok(!run().workers[0].landing, 'nothing in flight');

  fs.rmSync(path.join(w.cwd, '.data-check-ran'));
  assert.strictEqual((await done(w)).landing, undefined, 'nothing new: no landing');
  assert.strictEqual(run().landings.length, 1);
  commitAll(w.cwd, { 'a2.txt': 'a2' });
  await done(w, 'second');
  assert.strictEqual(run().landings.length, 2);
  assert.strictEqual(g('rev-list', '--count', `${merge}..main`), '2', 'the new commit and its merge');
  assert.strictEqual(g('ls-tree', '--name-only', 'main', '.data'), '', 'the link was never committed');
});

test('landing: the worker\'s landing says its step in run.json while the check runs, and nothing after it settles', async (t) => {
  const ctx = await landingRun(t, { check: 'sleep 1' });
  const { launch, run, orch } = ctx;
  const w = launch();
  commitAll(w.cwd, { 'a.txt': 'a\n' });
  ctx.orch.report(w.session.instanceId, { status: 'done', summary: 'did it' });
  let seen = null;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && seen !== 'check') {
    seen = run().workers[0].landing?.step || null;
    if (seen !== 'check') await new Promise(r => setTimeout(r, 20));
  }
  assert.strictEqual(seen, 'check');
  assert.ok(run().workers[0].landing.stepAt, 'since when');
  await orch.landingOf(w.worker);
  assert.ok(!run().workers[0].landing, 'nothing in flight');
  assert.strictEqual(run().workers[0].landingResult.outcome, 'landed');
});

test('landing: a conflict is aborted, the base untouched, the same worker told; a gone worker sends the orchestrator a merge session', async (t) => {
  const { repo, g, launch, done, events, toWorker } = await landingRun(t);
  const w = launch();
  commitAll(w.cwd, { 'f.txt': 'one\nTWO-worker\nthree\n' });
  commitAll(repo, { 'f.txt': 'one\nTWO-owner\nthree\n' });
  const base = g('rev-parse', 'main');
  const head = g('rev-parse', w.branch);
  await done(w);
  assert.strictEqual(g('rev-parse', 'main'), base, 'base untouched');
  assert.strictEqual(g('rev-parse', w.branch), head, 'the rebase was aborted');
  assert.strictEqual(execFileSync('git', ['-C', w.cwd, 'status', '--porcelain']).toString(), '');
  assert.match(toWorker(w), /\[vistaclair landing\] Your branch was not landed: it conflicts with main in f\.txt/);
  assert.match(events('not landed')[0], /conflicts with main in f\.txt; main untouched\. Sent back to/);

  w.session.running = false;
  await done(w);
  assert.match(events('not landed')[1], /is not running: resume_worker it with this, or launch a worker to merge .* into its own branch/);
});

test('landing: a failing check goes back to the worker with its output; nothing merged', async (t) => {
  const { g, launch, done, events, toWorker } = await landingRun(t, { check: 'echo boom-output; exit 3' });
  const w = launch();
  commitAll(w.cwd, { 'a.txt': 'a' });
  const base = g('rev-parse', 'main');
  await done(w);
  assert.strictEqual(g('rev-parse', 'main'), base);
  assert.match(toWorker(w), /the repo's check failed[\s\S]*boom-output/);
  assert.match(events('not landed')[0], /the check failed .*boom-output/);
});

test('landing: an unreadable manifest on the base refuses it, with the file and the JSON error; the check is not skipped', async (t) => {
  const { repo, g, launch, done, events, toWorker } = await landingRun(t, { check: 'true' });
  fs.writeFileSync(path.join(repo, '.vistaclair-worktree.json'), '{ "check": ');
  g('add', '.'); g('commit', '-qm', 'break the manifest');
  const w = launch();
  commitAll(w.cwd, { 'a.txt': 'a' });
  const base = g('rev-parse', 'main');
  await done(w);
  assert.strictEqual(g('rev-parse', 'main'), base, 'nothing merged');
  assert.match(events('not landed')[0], /its manifest .*\.vistaclair-worktree\.json is unreadable \(not valid JSON: .*\).*Nothing changed/);
  assert.ok(!/not landed/.test(toWorker(w)), 'not the worker\'s to fix');
});

test('landing: real uncommitted changes stop it in the report\'s answer; the links do not count', async (t) => {
  const { repo, g, launch, done, events, run } = await landingRun(t);
  const w = launch();
  commitAll(w.cwd, { 'a.txt': 'a' });
  fs.writeFileSync(path.join(w.cwd, 'f.txt'), 'edited');
  fs.mkdirSync(path.join(w.cwd, 'newdir'));
  fs.writeFileSync(path.join(w.cwd, 'newdir', 'x'), 'x');
  const base = g('rev-parse', 'main');
  const r = await done(w);
  assert.match(r.landing, /uncommitted changes \(M f\.txt, \?\? newdir\/\)\. Commit them/);
  assert.strictEqual(g('rev-parse', 'main'), base);
  assert.match(events('not landed')[0], /uncommitted changes in its worktree/);
  assert.ok(!/\.data/.test(r.landing), 'the link is not a change');

  // Without its info/exclude line git lists the link; the check still skips it.
  const exclude = path.join(repo, '.git', 'info', 'exclude');
  fs.writeFileSync(exclude, fs.readFileSync(exclude, 'utf8').replace('/.data\n', ''));
  assert.match(execFileSync('git', ['-C', w.cwd, 'status', '--porcelain']).toString(), /\?\? \.data\n/);
  const { changes } = require('../src/worktree-landing');
  assert.deepStrictEqual(changes(w.cwd, run().workers[0].worktree.links).map(c => c.path), ['f.txt', 'newdir/']);
});

test('landing: the owner\'s uncommitted changes to a landed file block it, changing nothing', async (t) => {
  const { repo, g, launch, done, events } = await landingRun(t);
  const w = launch();
  commitAll(w.cwd, { 'f.txt': 'worker\n' });
  fs.writeFileSync(path.join(repo, 'f.txt'), 'owner wip\n');
  const base = g('rev-parse', 'main');
  await done(w);
  assert.strictEqual(g('rev-parse', 'main'), base);
  assert.strictEqual(fs.readFileSync(path.join(repo, 'f.txt'), 'utf8'), 'owner wip\n');
  assert.match(events('not landed')[0], /the owner has uncommitted changes in .* to files this landing changes \(f\.txt\)\. Nothing changed/);
});

test('landing: the base recorded at launch is respected when the main checkout moved to another branch', async (t) => {
  const { orch, orchSession, repo, g, launch, done, run } = await landingRun(t);
  const w = launch();
  g('checkout', '-q', '-b', 'other');
  commitAll(w.cwd, { 'a.txt': 'a' });
  const other = g('rev-parse', 'other');
  await done(w);
  assert.strictEqual(g('rev-parse', 'other'), other, 'the checked-out branch is untouched');
  assert.ok(!fs.existsSync(path.join(repo, 'a.txt')), 'so is the owner\'s working tree');
  assert.strictEqual(g('rev-parse', 'main^2'), g('rev-parse', w.branch), 'main got the merge');
  assert.strictEqual(run().landings[0].mergeSha, g('rev-parse', 'main'));
  const undo = await orch.undoLanding(orchSession.instanceId, { worker: 'w1' });
  assert.strictEqual(g('rev-parse', 'main'), undo.revertSha, 'reverted on main, not checked out anywhere');
  assert.strictEqual(g('rev-parse', 'other'), other);
  assert.strictEqual(g('worktree', 'list').split('\n').filter(l => /vistaclair-undo-/.test(l)).length, 0, 'its scratch worktree is gone');
  w.session.running = false;
  assert.deepStrictEqual(orch.endRun(orchSession.instanceId).removed, [w.worker]);
  assert.strictEqual(g('branch', '--list', w.branch), '', 'merged into main: deleted though HEAD is other');
});

test('teardown: a running worker keeps it; at close the worktree and its links go, the link target stays', async (t) => {
  const { orch, orchSession, repo, g, launch, done } = await landingRun(t);
  const w = launch();
  commitAll(w.cwd, { 'a.txt': 'a' });
  await done(w);
  const res = orch.endRun(orchSession.instanceId);
  assert.deepStrictEqual(res.kept, [{ worker: w.worker, reason: 'still running' }]);
  assert.strictEqual(res.closed, false);
  assert.ok(fs.existsSync(w.cwd));

  assert.strictEqual(orch.closeWorker(orchSession.instanceId, { worker: 'w1' }).worktree, 'removed');
  assert.ok(!fs.existsSync(w.cwd));
  assert.strictEqual(g('branch', '--list', w.branch), '');
  assert.strictEqual(fs.readFileSync(path.join(repo, '.data', 'db.txt'), 'utf8'), 'keep me', 'the link target is intact');
  assert.deepStrictEqual(orch.endRun(orchSession.instanceId), { removed: [], kept: [], closed: true });
});

test('teardown: an untracked file or directory keeps the worktree, at exit and end_run', async (t) => {
  const { orch, orchSession, mgr, launch, done, run } = await landingRun(t);
  const w = launch();
  commitAll(w.cwd, { 'a.txt': 'a' });
  await done(w);
  fs.mkdirSync(path.join(w.cwd, 'junk', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(w.cwd, 'junk', 'deep', 'x'), 'x');
  fs.writeFileSync(path.join(w.cwd, 'stray.txt'), 'x');
  mgr.sessions.delete(w.tabId);
  w.session.running = false;
  orch.onSessionExit(w.tabId, w.session);
  assert.deepStrictEqual(run().workers[0].worktreeKept.files, ['?? junk/', '?? stray.txt'], 'a directory is one entry');
  const res = orch.endRun(orchSession.instanceId);
  assert.deepStrictEqual(res.kept, [{ worker: w.worker, reason: 'uncommitted changes', files: ['?? junk/', '?? stray.txt'] }]);
  assert.ok(fs.existsSync(path.join(w.cwd, 'junk', 'deep', 'x')));
  assert.ok(fs.lstatSync(path.join(w.cwd, '.data')).isSymbolicLink(), 'the link is still there');
  fs.rmSync(path.join(w.cwd, 'junk'), { recursive: true });
  fs.rmSync(path.join(w.cwd, 'stray.txt'));
  assert.deepStrictEqual(orch.endRun(orchSession.instanceId).removed, [w.worker]);
});

test('undo_landing: a revert commit on the base, refused over the owner\'s changes to its files', async (t) => {
  const { orch, orchSession, repo, g, launch, done, run } = await landingRun(t);
  const w = launch();
  commitAll(w.cwd, { 'f.txt': 'worker\n', 'a.txt': 'a' });
  await done(w);
  const merge = run().landings[0].mergeSha;
  fs.writeFileSync(path.join(repo, 'a.txt'), 'owner edit');
  await assert.rejects(orch.undoLanding(orchSession.instanceId, { worker: 'w1' }), /uncommitted changes .* \(a\.txt\); nothing changed/);
  assert.strictEqual(g('rev-parse', 'main'), merge);
  g('checkout', '--', 'a.txt');

  const r = await orch.undoLanding(orchSession.instanceId, { landing: merge.slice(0, 10) });
  assert.strictEqual(r.undone, merge);
  assert.strictEqual(g('rev-parse', 'main'), r.revertSha);
  assert.strictEqual(g('rev-parse', 'main^'), merge, 'a new commit on top');
  assert.ok(!fs.existsSync(path.join(repo, 'a.txt')));
  assert.strictEqual(fs.readFileSync(path.join(repo, 'f.txt'), 'utf8'), 'one\ntwo\nthree\n');
  assert.strictEqual(run().landings[0].undone.revertSha, r.revertSha);
  await assert.rejects(orch.undoLanding(orchSession.instanceId, { landing: merge }), /already undone/);
});

test('landing: one cut off by a restart has its rebase aborted and is reported not landed', async (t) => {
  const { orch, repo, g, launch, events, run } = await landingRun(t);
  const w = launch();
  commitAll(w.cwd, { 'f.txt': 'worker\n' });
  commitAll(repo, { 'f.txt': 'owner\n' });
  assert.throws(() => execFileSync('git', ['-C', w.cwd, 'rebase', 'main'], { stdio: 'pipe' }));
  const file = path.join(run().runDir, 'run.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.workers[0].landing = { at: new Date().toISOString(), branch: w.branch, base: 'main' };
  fs.writeFileSync(file, JSON.stringify(saved));

  assert.ok(!orch.getRun(run().runId).workers[0].landing);
  assert.strictEqual(execFileSync('git', ['-C', w.cwd, 'status', '--porcelain']).toString(), '', 'the rebase is aborted');
  assert.strictEqual(g('rev-parse', `${w.branch}^`), g('rev-parse', 'main^'), 'the branch as it was');
  assert.match(events('not landed')[0], /cut off by a restart \(rebase aborted\); main is as before/);
});

test('landing state: recorded on the worker in run.json and shown by describeRun / list_workers — landing, landed, not landed; no message to the worker on success', async (t) => {
  const { orch, orchSession, repo, g, launch, toWorker, run } = await landingRun(t);
  const view = (w) => orch.describeRun(run()).workers.find(x => x.name === w.worker).landing;
  const listed = (w) => orch.listWorkers(orchSession.instanceId, { detail: 'all' }).detail.find(x => x.name === w.worker).landing;
  const a = launch('a');
  assert.strictEqual(view(a), null, 'nothing reported yet');

  // In progress: recorded the moment the report answers, before the job runs.
  commitAll(a.cwd, { 'a.txt': 'a' });
  const r = orch.report(a.session.instanceId, { status: 'done', summary: 'added a' });
  assert.match(r.landing, /being landed/);
  const reportAt = run().workers[0].lastReport.at;
  assert.deepStrictEqual([run().workers[0].landingResult.outcome, run().workers[0].landingResult.report], ['landing', reportAt]);
  assert.deepStrictEqual([view(a).state, view(a).base, view(a).sha], ['landing', 'main', null]);

  // Landed: the merge sha and base on the record and in both views.
  await orch.landingOf(a.worker);
  const merge = g('rev-parse', 'main');
  const rec = run().workers[0].landingResult;
  assert.deepStrictEqual([rec.outcome, rec.sha, rec.base, rec.report], ['landed', merge, 'main', reportAt]);
  assert.deepStrictEqual(view(a), { state: 'landed', base: 'main', sha: merge, reason: null, at: rec.at, current: true, undone: null });
  assert.deepStrictEqual(listed(a), view(a), 'list_workers shows it too');
  assert.doesNotMatch(toWorker(a), /landing|landed/i, 'a success sends the worker nothing');

  // Undone: the view names the revert.
  const u = await orch.undoLanding(orchSession.instanceId, { landing: merge });
  assert.strictEqual(view(a).undone, u.revertSha);

  // Not landed: a conflict, with its reason; the worker is told as before.
  const b = launch('b');
  commitAll(b.cwd, { 'f.txt': 'worker\n' });
  commitAll(repo, { 'f.txt': 'owner\n' });
  orch.report(b.session.instanceId, { status: 'done', summary: 'mine' });
  await orch.landingOf(b.worker);
  const vb = view(b);
  assert.deepStrictEqual([vb.state, vb.sha, vb.current], ['not-landed', null, true]);
  assert.match(vb.reason, /conflicts with main in f\.txt/);
  assert.match(toWorker(b), /\[vistaclair landing\] Your branch was not landed/);

  // A later report: the landing stays shown, no longer current.
  orch.report(b.session.instanceId, { status: 'update', summary: 'rebasing' });
  assert.strictEqual(view(b).current, false);
});

test('landing state: a landing queued when the server stopped (never started) is reported not landed on the next load', async (t) => {
  const { orch, launch, events, run } = await landingRun(t);
  const w = launch();
  const file = path.join(run().runDir, 'run.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const at = new Date().toISOString();
  saved.workers[0].lastReport = { status: 'done', summary: 'did it', filesChanged: [], verified: '', open: '', at };
  saved.workers[0].landingResult = { outcome: 'landing', report: at, at, base: 'main' };
  fs.writeFileSync(file, JSON.stringify(saved));

  const fresh = orch.getRun(run().runId);
  assert.strictEqual(fresh.workers[0].landingResult.outcome, 'not landed');
  assert.match(events('not landed')[0], new RegExp(`^${w.worker} reported done: did it — not landed: the landing was cut off by a restart before it started`));
  const v = orch.describeRun(run()).workers[0].landing;
  assert.deepStrictEqual([v.state, v.current], ['not-landed', true]);
  assert.match(v.reason, /before it started/);
});

// --- Worker areas and overlap warnings ---

test('launch_cli area: an overlap with a running worker in the same repo is named in the result; none, no mention', async (t) => {
  const { orch, orchSession, mgr, run } = await landingRun(t);
  const launch = (title, area) => orch.launchWorker(orchSession.instanceId, { title, task: 'x', area });
  const a = launch('a', ['src/**', 'README.md']);
  assert.deepStrictEqual(run().workers[0].area, ['src/**', 'README.md'], 'recorded');
  assert.strictEqual(a.overlaps, undefined);
  const b = launch('b', ['./src/lib/x.js', 'docs/']);
  assert.deepStrictEqual(b.overlaps, [{ worker: a.worker, paths: ['src/lib/x.js ~ src/**'] }]);
  assert.match(b.note, /overlaps running workers' areas .* It was launched: serialize them, or expect a conflict/);
  assert.ok(mgr.sessions.get(b.tabId).running, 'launched all the same');
  const c = launch('c', ['docs/guide.md', 'tests/*.js']);
  assert.deepStrictEqual(c.overlaps.map(o => [o.worker, o.paths]), [[b.worker, ['docs/guide.md ~ docs']]]);
  const d = launch('d', ['lib', '*.txt']);
  assert.strictEqual(d.overlaps, undefined);
  assert.strictEqual(d.note, undefined);
  mgr.sessions.get(a.tabId).running = false;
  assert.strictEqual(launch('e', ['src/main.js']).overlaps, undefined, 'a worker no longer running does not count');
  assert.throws(() => launch('f', ['../elsewhere']), /relative to the repo root/);
});

test('overlap check: a file changed in two live worktrees is one event, not repeated; isolation none and single workers ignored', async (t) => {
  const { orch, orchSession, mgr, repo, events, toWorker, run } = await landingRun(t);
  const launch = (title, isolation) => orch.launchWorker(orchSession.instanceId, { title, task: 'x', ...(isolation ? { isolation } : {}) });
  const a = launch('a');
  const n = launch('n', 'none');
  commitAll(a.cwd, { 'shared.txt': 'a', 'only-a.txt': 'a' });
  fs.writeFileSync(path.join(repo, 'shared.txt'), 'n');   // the isolation-none worker, in the main checkout
  orch.checkOverlaps();
  assert.deepStrictEqual(events('overlap'), [], 'one live worktree worker: nothing to compare');

  const b = launch('b');
  fs.writeFileSync(path.join(b.cwd, 'shared.txt'), 'b');   // uncommitted counts too
  fs.writeFileSync(path.join(b.cwd, 'f.txt'), 'b');
  orch.checkOverlaps();
  assert.deepStrictEqual(events('overlap'), [`files changed in more than one worktree: shared.txt (${a.worker}, ${b.worker}). The workers involved are told. Serialize them, or expect a conflict when the later one lands`]);
  // The workers involved are told directly, each naming the other.
  assert.match(toWorker(a), new RegExp(`\\[vistaclair overlap\\] Files you change are also changed in another worker's worktree \\(with ${b.worker}: shared\\.txt\\)\\. Keep your change to those files minimal, and expect to rebase onto main`));
  assert.match(toWorker(b), new RegExp(`with ${a.worker}: shared\\.txt`));
  assert.ok(!/overlap/.test(toWorker(n)), 'not the isolation-none worker');
  // The orchestrator's event is quiet: recorded, not typed into its idle tab.
  assert.strictEqual(run().events.at(-1).quiet, true);
  await wait(60);
  assert.ok(!typedInto(mgr, orchSession.tabId).includes('[orchestration]'), 'no wake for an overlap');
  orch.checkOverlaps();
  assert.strictEqual(events('overlap').length, 1, 'the same file and pair is not told again');
  assert.strictEqual(toWorker(a).match(/\[vistaclair overlap\]/g).length, 1);

  commitAll(a.cwd, { 'f.txt': 'a' });
  orch.checkOverlaps();
  assert.match(events('overlap')[1], new RegExp(`^files changed in more than one worktree: f\\.txt \\(${a.worker}, ${b.worker}\\)`));
  assert.ok(!events('overlap').some(e => e.includes(n.worker) || e.includes('.data') || e.includes('only-a')));
});

// --- copy entries and the gap sentence reach workers ---

test('worker worktree: copy entries made and recorded, the gap sentence in its card; teardown removes the copy, resume brings it back', async (t) => {
  const repo = tmpDir('vistaclair-copy-repo-');
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' }).toString().trim();
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.data/\n.settings.json\n.venv/\ndist/\n');
  fs.writeFileSync(path.join(repo, '.vistaclair-worktree.json'), JSON.stringify({ links: ['.data'], copy: ['.settings.json'] }));
  g('add', '.'); g('commit', '-qm', 'init');
  fs.mkdirSync(path.join(repo, '.data')); fs.writeFileSync(path.join(repo, '.data', 'db'), 'db');
  fs.writeFileSync(path.join(repo, '.settings.json'), 'secret');
  for (const d of ['.venv', 'dist']) { fs.mkdirSync(path.join(repo, d)); fs.writeFileSync(path.join(repo, d, 'x'), 'x'); }

  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { cwd: repo });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const copy = path.join(w.cwd, '.settings.json');
  assert.ok(!fs.lstatSync(copy).isSymbolicLink() && fs.readFileSync(copy, 'utf8') === 'secret', 'a real copy');
  assert.ok(fs.lstatSync(path.join(w.cwd, '.data')).isSymbolicLink());
  const rec = run().workers[0].worktree;
  assert.deepStrictEqual(rec.links.map(l => [path.relative(w.cwd, l.path), !!l.copy]), [['.data', false], ['.settings.json', true]]);
  assert.deepStrictEqual(rec.gap, { paths: ['.venv'], more: 0 }, 'dist is noise, the others are linked or copied');
  const prompt = mgr.sessions.get(w.tabId).settings.appendSystemPrompt;
  assert.match(prompt, /Not available here \(gitignored in the main checkout\): \.venv; they can be added to "links" or "copy" in \.vistaclair-worktree\.json \(tell your orchestrator\/owner\)\./);
  assert.strictEqual(g('-C', w.cwd, 'status', '--porcelain'), '', 'neither is a change');

  fs.writeFileSync(copy, 'worker edit');
  assert.strictEqual(fs.readFileSync(path.join(repo, '.settings.json'), 'utf8'), 'secret', 'private');
  g('merge', '-q', '--ff-only', w.branch);        // nothing to land: merged as it is
  mgr.sessions.get(w.tabId).running = false;
  const res = orch.endRun(orchSession.instanceId);
  assert.deepStrictEqual(res.removed, [w.worker]);
  assert.ok(!fs.existsSync(w.cwd), 'worktree and copy gone');
  assert.strictEqual(fs.readFileSync(path.join(repo, '.settings.json'), 'utf8'), 'secret');

  orch.resumeWorker(orchSession.instanceId, { worker: 'w1', mode: 'fresh' });
  assert.strictEqual(fs.readFileSync(path.join(w.cwd, '.settings.json'), 'utf8'), 'secret', 'a fresh copy after the resume');
  const back = run().workers[0].worktree;
  assert.ok(back.links.some(l => l.copy), 'recorded again');
  assert.deepStrictEqual(back.gap, { paths: ['.venv'], more: 0 });
});

// --- Event delivery: one event per landing, quiet events, restarts ---

test('events: a done worktree worker is one event with its landing — landed (naming a running worker on the same files), not landed, stopped at once', async (t) => {
  const { orch, orchSession, mgr, g, launch, events, toWorker, run } = await landingRun(t);
  const a = launch('a');
  const b = launch('b');
  commitAll(b.cwd, { 'a.txt': 'b version' });
  commitAll(a.cwd, { 'a.txt': 'a' });
  const before = g('rev-parse', 'main');
  const r = orch.report(a.session.instanceId, { status: 'done', summary: 'added a', filesChanged: ['a.txt'], verified: 'npm test' });
  assert.match(r.landing, /being landed/, 'the worker-facing answer is unchanged');
  await orch.landingOf(a.worker);
  const merge = g('rev-parse', 'main');
  assert.notStrictEqual(merge, before);
  assert.deepStrictEqual(run().events.filter(e => e.worker === a.worker).map(e => e.kind), ['landed'], 'no separate report event');
  assert.strictEqual(events('landed')[0], `${a.worker} reported done: added a — landed ${merge} (${a.branch} merged into main); running workers changing the same files: ${b.worker} (a.txt) — they meet these changes when they land — files: a.txt — verified: npm test`);
  await waitFor(() => mgr.submits.some(x => x.tabId === orchSession.tabId), { what: 'the wake' });
  await wait(60);   // "exactly one": let a (wrong) second wake show
  assert.strictEqual(mgr.submits.filter(x => x.tabId === orchSession.tabId).length, 1, 'one wake for the report and its landing');

  // In the background: a conflict.
  orch.report(b.session.instanceId, { status: 'done', summary: 'mine', open: 'docs' });
  await orch.landingOf(b.worker);
  assert.strictEqual(events('not landed')[0], `${b.worker} reported done: mine — not landed: its branch conflicts with main in a.txt; main untouched. Sent back to ${b.worker}. — open: docs`);
  assert.match(toWorker(b), /\[vistaclair landing\] Your branch was not landed: it conflicts/);

  // Stopped at once (precheck): the same one event, the answer to the worker unchanged.
  fs.writeFileSync(path.join(b.cwd, 'junk.txt'), 'x');
  const r2 = orch.report(b.session.instanceId, { status: 'done', summary: 'again' });
  assert.match(r2.landing, /uncommitted changes \(\?\? junk\.txt\)\. Commit them/);
  assert.strictEqual(events('not landed')[1], `${b.worker} reported done: again — not landed: uncommitted changes in its worktree (?? junk.txt). ${b.worker} is told in its report's answer.`);
  assert.deepStrictEqual(events('report'), []);
});

test('stop guard: work left after a done report is blocked once, then one event; none when nothing is left or a landing is in flight', async (t) => {
  const { orch, mgr, orchSession, launch, done, run, events } = await landingRun(t);
  const stopOf = (w) => hook(orch, w.session, { hook_event_name: 'Stop', last_assistant_message: 'done' });
  const turn = (w) => hook(orch, w.session, { hook_event_name: 'UserPromptSubmit' });

  // Uncommitted file after a done report that landed nothing.
  const a = launch('a');
  turn(a);
  await done(a);
  assert.strictEqual(run().workers[0].landingResult.outcome, 'nothing');
  assert.deepStrictEqual(stopOf(a), {}, 'nothing left: the turn ends');
  assert.deepStrictEqual(events('unlanded'), []);
  fs.writeFileSync(path.join(a.cwd, 'late.txt'), 'x');
  const reason = blockOf(stopOf(a));
  assert.match(reason, /reported done, but work exists that the report did not land: uncommitted changes \(\?\? late\.txt\)\. Commit it and report done again/);
  assert.deepStrictEqual(stopOf(a), {}, 'not blocked twice');
  assert.deepStrictEqual(stopOf(a), {}, 'and told once');
  assert.deepStrictEqual(events('unlanded'), [`${a.worker} reported done, then left work that is not landed: uncommitted changes (?? late.txt)`]);
  turn(a);   // the next turn is guarded again
  assert.ok(blockOf(stopOf(a)));

  // A commit after a done report.
  const b = launch('b');
  turn(b);
  await done(b);
  commitAll(b.cwd, { 'b.txt': 'b' });
  assert.match(blockOf(stopOf(b)), new RegExp(`commits on ${b.branch}\\. Commit it`));
  assert.deepStrictEqual(stopOf(b), {});
  assert.deepStrictEqual(events('unlanded'), [events('unlanded')[0], `${b.worker} reported done, then left work that is not landed: commits on ${b.branch}`]);
  assert.strictEqual(events('unlanded').length, 2);

  // The worker commits and reports done again: it lands, nothing is left.
  const c = launch('c');
  turn(c);
  await done(c);
  commitAll(c.cwd, { 'c.txt': 'c' });
  assert.ok(blockOf(stopOf(c)));
  await done(c, 'again');
  assert.strictEqual(run().workers.find(x => x.name === c.worker).landingResult.outcome, 'landed');
  assert.deepStrictEqual(stopOf(c), {});
  assert.strictEqual(events('unlanded').length, 2);

  // A landing in flight: no block, no event.
  const d = launch('d');
  turn(d);
  commitAll(d.cwd, { 'd.txt': 'd' });
  orch.report(d.session.instanceId, { status: 'done', summary: 'x' });
  assert.deepStrictEqual(stopOf(d), {}, 'landing in flight');
  await orch.landingOf(d.worker);
  assert.deepStrictEqual(stopOf(d), {});
  assert.strictEqual(events('unlanded').length, 2);

  // A landing that came back not landed was already told: no second message.
  const e = launch('e');
  turn(e);
  fs.writeFileSync(path.join(e.cwd, 'junk.txt'), 'x');
  orch.report(e.session.instanceId, { status: 'done', summary: 'x' });
  assert.strictEqual(run().workers.find(x => x.name === e.worker).landingResult.outcome, 'not landed');
  assert.deepStrictEqual(stopOf(e), {});
  assert.strictEqual(events('unlanded').length, 2);

  // A failed report is not a done report.
  const f = launch('f');
  turn(f);
  orch.report(f.session.instanceId, { status: 'failed', summary: 'x' });
  fs.writeFileSync(path.join(f.cwd, 'late.txt'), 'x');
  assert.deepStrictEqual(stopOf(f), {});
  assert.strictEqual(events('unlanded').length, 2);
});

test('stop guard: an agy worker is nudged in its own turns (AGY_NUDGES), then one event', async (t) => {
  const { orch, launch, done, events } = await landingRun(t);
  const a = launch('a');
  a.session.engine = 'agy';
  const stopOf = () => hook(orch, a.session, { hook_event_name: 'Stop' });
  hook(orch, a.session, { hook_event_name: 'UserPromptSubmit' });
  await done(a);
  fs.writeFileSync(path.join(a.cwd, 'late.txt'), 'x');
  assert.match(blockOf(stopOf()), /did not land: uncommitted changes/);
  assert.deepStrictEqual(stopOf(), {}, 'one guard nudge, then the event');
  assert.strictEqual(events('unlanded').length, 1);
});

test('events: a started report is quiet — no wake for an idle orchestrator, delivered with the next wake, after it, and not keeping a turn alive', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const wSession = mgr.sessions.get(w.tabId);
  const orchSubmits = () => mgr.submits.filter(x => x.tabId === orchSession.tabId);

  orch.report(wSession.instanceId, { status: 'started', summary: 'on it' });
  assert.strictEqual(run().events.at(-1).quiet, true);
  assert.ok(run().quietValve?.due, 'the safety valve is armed in run.json');
  await wait(60);
  assert.strictEqual(orchSubmits().length, 0, 'an idle orchestrator is not woken');
  assert.strictEqual(orch.describeRun(run()).pendingEvents, 1, 'shown as pending on the board');

  orch.report(wSession.instanceId, { status: 'failed', summary: 'tests red' });
  await waitFor(() => orchSubmits().length >= 1, { what: 'the wake' });
  assert.strictEqual(orchSubmits().length, 1);
  assert.match(orchSubmits()[0].data, /2 worker event\(s\) pending/);
  const ctx = ctxOf(hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit' }));
  assert.match(ctx, /reported failed: tests red\n- \[report\] .*reported started: on it/, 'wake items first');
  assert.ok(!run().quietValve, 'delivered: the valve is cleared');

  // Busy: a quiet event alone does not block its Stop; its next hook delivers it.
  orch.report(wSession.instanceId, { status: 'update', summary: 'half way' });
  assert.deepStrictEqual(hook(orch, orchSession, { hook_event_name: 'Stop' }), {});
  assert.strictEqual(run().busy, false);
  assert.strictEqual(orch.describeRun(run()).pendingEvents, 1, 'still pending');
  assert.match(ctxOf(hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit', prompt: 'hello' })), /reported update: half way/, 'taken with the user\'s prompt');
  assert.strictEqual(orch.describeRun(run()).pendingEvents, 0);
});

test('events: the safety valve pushes quiet events once after its time, and is re-armed from run.json after a restart', async (t) => {
  const { orch, orchSession, mgr, run, stamp } = await openOrchestrator(t, { isolation: 'none', setup: { quietValveMs: 80 } });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const wSession = mgr.sessions.get(w.tabId);
  const notices = () => mgr.submits.filter(x => x.tabId === orchSession.tabId && /\[orchestration\]/.test(x.data));

  orch.report(wSession.instanceId, { status: 'started', summary: 'on it' });
  await wait(40);   // nothing is expected to happen before the valve's time
  assert.strictEqual(notices().length, 0);
  await waitFor(() => notices().length >= 1, { what: 'the valve push' });
  assert.strictEqual(notices().length, 1, 'pushed once');
  assert.match(notices()[0].data, /1 worker event\(s\) pending/);
  assert.strictEqual(run().quietValve.fired, true);
  assert.match(ctxOf(hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit' })), /reported started: on it/);
  assert.ok(!run().quietValve);
  hook(orch, orchSession, { hook_event_name: 'Stop' });

  // A restart: the timer is gone, run.json keeps the due time; loading the run arms it again.
  const { orch: orch2 } = setup({ mgr, quietValveMs: 600000 });
  orch2.report(wSession.instanceId, { status: 'started', summary: 'again' });
  const file = path.join(stamp.runDir, 'run.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(saved.quietValve && !saved.quietValve.fired);
  saved.quietValve.due = new Date(Date.now() + 50).toISOString();
  fs.writeFileSync(file, JSON.stringify(saved));
  const { orch: orch3 } = setup({ mgr, quietValveMs: 600000 });
  orch3.getRun(stamp.runId);
  await waitFor(() => notices().length >= 2, { what: 'the re-armed valve push' });
  assert.strictEqual(notices().length, 2, 'the restarted server pushed it');
});

test('events: the context limit never cuts a wake item — quiet ones are capped first, wake items that do not fit wait for the next delivery', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const wSession = mgr.sessions.get(w.tabId);
  hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit' });   // busy: nothing is pushed

  for (let i = 1; i <= 30; i++) orch.report(wSession.instanceId, { status: 'update', summary: `step ${i}` });
  const files = Array.from({ length: 40 }, (_, i) => `src/some/long/path/file-${String(i).padStart(2, '0')}.js`);
  for (let i = 1; i <= 4; i++) orch.report(wSession.instanceId, { status: 'blocked', summary: `${i}:${'x'.repeat(700)}`, filesChanged: files, verified: 'v'.repeat(300), open: 'o'.repeat(300) });
  const wake = run().events.filter(e => !e.quiet);
  assert.strictEqual(wake.length, 4);
  assert.ok(wake.every(e => e.text.length > 2000));

  const first = ctxOf(hook(orch, orchSession, { hook_event_name: 'PostToolUse', tool_name: 'Read' }));
  assert.ok(first.length <= 9000);
  assert.ok(wake.slice(0, 3).every(e => first.includes(e.text)), 'three wake items, each whole');
  assert.ok(!first.includes(wake[3].text.slice(0, 40)), 'the fourth waits');
  assert.match(first, /^\[orchestration\] 33 worker event\(s\)/);
  const quietLines = first.split('\n').filter(l => /reported update: step/.test(l));
  assert.ok(quietLines.length <= 15 && quietLines.length > 0);
  assert.ok(quietLines.at(-1).includes('step 30'), 'the newest quiet ones');
  assert.match(first, new RegExp(`\\+${30 - quietLines.length} more on the run board`));

  const second = ctxOf(hook(orch, orchSession, { hook_event_name: 'PostToolUse', tool_name: 'Read' }));
  assert.ok(second.includes(wake[3].text), 'the next delivery brings it, whole');
  assert.strictEqual(orch.describeRun(run()).pendingEvents, 0);
});

test('recovery: a landing cut off after its merge commit is recorded as landed, one event', async (t) => {
  const { orch, g, launch, events, run } = await landingRun(t);
  const w = launch();
  commitAll(w.cwd, { 'a.txt': 'a' });
  const before = g('rev-parse', 'main');
  // The merge made, the result never saved: the restart's run.json still has the landing in flight.
  g('merge', '--no-ff', '-q', '-m', `Merge ${w.branch}: did it`, w.branch);
  const merge = g('rev-parse', 'main');
  const file = path.join(run().runDir, 'run.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.workers[0].lastReport = { status: 'done', summary: 'did it', filesChanged: [], verified: '', open: '', at: new Date().toISOString() };
  saved.workers[0].landing = { at: new Date().toISOString(), branch: w.branch, base: 'main', report: [`${w.worker} reported done: did it`, 'files: a.txt'], summary: 'did it' };
  fs.writeFileSync(file, JSON.stringify(saved));

  const fresh = orch.getRun(run().runId);
  assert.ok(!fresh.workers[0].landing);
  assert.strictEqual(g('rev-parse', 'main'), merge, 'nothing undone');
  assert.deepStrictEqual(events('not landed'), []);
  assert.deepStrictEqual(events('landed'), [`${w.worker} reported done: did it — landed ${merge} (${w.branch} merged into main; its landing was cut off by a restart after the merge) — files: a.txt`]);
  const rec = run().landings[0];
  assert.deepStrictEqual([rec.worker, rec.preLandSha, rec.mergeSha, rec.base, rec.summary], [w.worker, before, merge, 'main', 'did it']);
});

test('inbox: messages queued for a busy member survive a restart, in order, delivered once', async (t) => {
  const { orch, orchSession, mgr, stamp } = await openOrchestrator(t, { isolation: 'none' });
  const orchName = orchSession.settings.name;
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x' });
  const wSession = mgr.sessions.get(w.tabId);
  wSession.busy = true;
  assert.strictEqual(orch.sendMessage(orchSession.instanceId, { to: w.worker, message: 'one' }).delivery, 'queued');
  orch.sendMessage(orchSession.instanceId, { to: w.worker, message: 'two' });
  const inboxFile = path.join(stamp.runDir, 'inbox.json');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(inboxFile, 'utf8')), { [w.worker]: [`[message from ${orchName}] one`, `[message from ${orchName}] two`] });

  // A new instance (the restarted server), the restored worker resumes.
  const { orch: orch2 } = setup({ mgr });
  const ctx = ctxOf(hook(orch2, wSession, { hook_event_name: 'SessionStart', source: 'resume' }));
  assert.match(ctx, /Context restored\. You are WORKER/);
  assert.ok(ctx.endsWith(`[message from ${orchName}] one\n\n[message from ${orchName}] two`), 'both, in order, after the recap');
  assert.ok(!fs.existsSync(inboxFile), 'removed once delivered');
  assert.deepStrictEqual(hook(orch2, wSession, { hook_event_name: 'PostToolUse', tool_name: 'Read' }), {}, 'delivered once');
});

// --- The owner's checklist (run.ownerItems) ---

async function ownerSetup(t) {
  const ctx = await openOrchestrator(t, { isolation: 'none' });
  const w = ctx.orch.launchWorker(ctx.orchSession.instanceId, { title: 'a', task: 'x' });
  const wSession = ctx.mgr.sessions.get(w.tabId);
  const rep = (items, status = 'update') => ctx.orch.report(wSession.instanceId, { status, summary: 's', ownerItems: items });
  const tool = (args) => ctx.orch.ownerItems(ctx.orchSession.instanceId, args);
  return { ...ctx, w, wSession, rep, tool, items: () => ctx.run().ownerItems };
}

test('report ownerItems: stored with id, proposer and state; deduped by key, by normalised what; a resolved one reopens only with a new why', async (t) => {
  const { rep, run, items, tool } = await ownerSetup(t);
  const r = rep([
    { what: 'Stop→Start the server', why: 'new routes', key: 'restart' },
    { what: 'Choose the port', kind: 'decision', options: ['3457', '3458', ''], recommended: '3458' },
    { why: 'no what' },
    'junk',
  ]);
  assert.deepStrictEqual(r.ownerItems, { added: 2, updated: 0, ignored: 2 });
  assert.strictEqual(items().length, 2);
  const [a, b] = items();
  assert.deepStrictEqual([a.id, a.kind, a.state, a.worker, a.key], ['o1', 'action', 'open', run().workers[0].name, 'restart']);
  assert.deepStrictEqual([b.kind, b.options, b.recommended], ['decision', ['3457', '3458'], '3458']);
  assert.match(run().events.at(-1).text, /for the owner: Stop→Start the server; Choose the port/);

  // Same key (different wording) and same normalised what: updated, not duplicated.
  assert.deepStrictEqual(rep([{ what: 'Restart the server!', why: 'routes and cards', key: 'RESTART' }]).ownerItems, { added: 0, updated: 1, ignored: 0 });
  assert.deepStrictEqual(rep([{ what: '  choose   the PORT. ', kind: 'decision', options: ['1'] }]).ownerItems, { added: 0, updated: 1, ignored: 0 });
  assert.strictEqual(items().length, 2);
  assert.strictEqual(items()[0].why, 'routes and cards');
  assert.deepStrictEqual(items()[1].options, ['1']);

  // Resolved: the same why stays resolved, a different why opens a new item.
  tool({ action: 'resolve', id: 'o1' });
  assert.deepStrictEqual(rep([{ what: 'x', key: 'restart', why: 'routes and cards' }]).ownerItems, { added: 0, updated: 0, ignored: 1 });
  assert.deepStrictEqual(rep([{ what: 'Stop→Start the server', key: 'restart', why: 'after the second landing' }]).ownerItems, { added: 1, updated: 0, ignored: 0 });
  assert.deepStrictEqual(items().map(i => [i.id, i.state]), [['o1', 'done'], ['o2', 'open'], ['o3', 'open']]);
});

test('owner_items: list, add, resolve, drop and reorder; blocking items first by default', async (t) => {
  const { rep, tool, items, orch, wSession, orchSession } = await ownerSetup(t);
  await wait(2);
  rep([{ what: 'first', key: 'a' }, { what: 'second', key: 'b' }]);
  assert.deepStrictEqual(tool({ action: 'list' }).ownerItems.map(i => i.what), ['first', 'second']);
  // Reported while blocked: it blocks the worker, so it goes first.
  orch.report(wSession.instanceId, { status: 'blocked', summary: 's', ownerItems: [{ what: 'third', key: 'c' }] });
  assert.deepStrictEqual(tool({}).ownerItems.map(i => [i.what, !!i.blocking]), [['third', true], ['first', false], ['second', false]]);

  const added = tool({ action: 'add', items: [{ what: 'fourth', kind: 'decision', options: ['x', 'y'] }, { what: 'first' }] });
  assert.deepStrictEqual([added.added, added.updated], [1, 1]);
  assert.strictEqual(items().find(i => i.what === 'fourth').worker, orchSession.settings.name, 'proposed by the orchestrator');
  assert.throws(() => tool({ action: 'add' }), /needs `items`/);

  assert.deepStrictEqual(tool({ action: 'reorder', order: ['o2', 'o4'] }).order, ['o2', 'o4', 'o3', 'o1'], 'the rest keep their default order');
  assert.strictEqual(tool({ action: 'drop', id: 'o2' }).dropped[0].state, 'dropped');
  assert.throws(() => tool({ action: 'drop', id: 'o2' }), /already dropped/);
  assert.throws(() => tool({ action: 'resolve', id: 'o4' }), /needs an answer/);
  assert.strictEqual(tool({ action: 'resolve', id: 'o4', answer: 'x' }).resolved[0].answer, 'x');
  assert.throws(() => tool({ action: 'resolve', id: 'nope' }), /no owner item/);
  assert.throws(() => tool({ action: 'bogus' }), /action must be/);
  // A worker cannot use the tool.
  assert.throws(() => orch.ownerItems(wSession.instanceId, {}), /only an orchestrator/);
});

test('the owner resolving an item: a wake event for the orchestrator and a message to a running proposer', async (t) => {
  const { rep, run, mgr, orch, w, wSession, stamp } = await ownerSetup(t);
  rep([{ what: 'Rebuild the client', key: 'rb' }, { what: 'Pick', kind: 'decision', options: ['a', 'b'] }, { what: 'Old one' }]);
  const before = mgr.submits.filter(s => s.tabId === w.tabId).length;

  orch.ownerResolve({ runId: stamp.runId, id: 'o1', action: 'done' });
  let ev = run().events.at(-1);
  assert.strictEqual(ev.kind, 'owner');
  assert.strictEqual(ev.text, 'owner did: Rebuild the client');
  assert.ok(!ev.quiet, 'a wake event');
  assert.ok(run().delivered < ev.seq, 'waits for delivery');
  const sent = mgr.submits.filter(s => s.tabId === w.tabId);
  assert.strictEqual(sent.length, before + 1);
  assert.match(sent.at(-1).data, /^\[message from the owner\] did: Rebuild the client$/);

  assert.throws(() => orch.ownerResolve({ runId: stamp.runId, id: 'o2', action: 'done' }), /needs an answer/);
  orch.ownerResolve({ runId: stamp.runId, id: 'o2', action: 'done', answer: 'b' });
  assert.strictEqual(run().events.at(-1).text, 'owner decided: Pick — b');
  assert.match(mgr.submits.filter(s => s.tabId === w.tabId).at(-1).data, /decided: Pick — b/);
  orch.ownerResolve({ runId: stamp.runId, id: 'o3', action: 'drop' });
  assert.strictEqual(run().events.at(-1).text, 'owner dropped: Old one');
  assert.deepStrictEqual(run().ownerItems.map(i => [i.state, i.resolvedBy, !!i.resolvedAt]), [['done', 'owner', true], ['done', 'owner', true], ['dropped', 'owner', true]]);

  // A proposer that is not running is not messaged.
  rep([{ what: 'Later', key: 'l' }]);
  wSession.running = false;
  const n = mgr.submits.length;
  orch.ownerResolve({ runId: stamp.runId, id: 'o4', action: 'done' });
  assert.strictEqual(mgr.submits.length, n);
  assert.strictEqual(run().events.at(-1).text, 'owner did: Later');
  assert.throws(() => orch.ownerResolve({ runId: 'nope', id: 'o1', action: 'done' }), /run not found/);
  assert.throws(() => orch.ownerResolve({ runId: stamp.runId, id: 'o1', action: 'zap' }), /done or drop/);
});

test('the owner deleting items: gone from run.ownerItems, unknown ids skipped, no event and no message', async (t) => {
  const { rep, run, mgr, orch, stamp } = await ownerSetup(t);
  rep([{ what: 'One', key: 'one' }, { what: 'Two', key: 'two' }, { what: 'Three', key: 'three' }, { what: 'Four', key: 'four' }]);
  orch.ownerResolve({ runId: stamp.runId, id: 'o4', action: 'drop' });
  const events = run().events.length;
  const submits = mgr.submits.length;
  const delivered = run().delivered;

  const r = orch.ownerDelete({ runId: stamp.runId, ids: ['o1', 'o3', 'o4', 'nope'] });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.deleted, 3, 'open and resolved alike; the unknown id skipped');
  assert.deepStrictEqual(r.ownerItems.map(i => i.id), ['o2']);
  assert.deepStrictEqual(run().ownerItems.map(i => i.id), ['o2'], 'saved');
  assert.strictEqual(run().events.length, events, 'no event');
  assert.strictEqual(run().delivered, delivered);
  assert.strictEqual(mgr.submits.length, submits, 'no message to anyone');
  assert.deepStrictEqual(orch.ownerList(stamp.runId)[0].items.map(i => i.id), ['o2']);

  assert.strictEqual(orch.ownerDelete({ runId: stamp.runId, ids: ['o1', 'gone'] }).deleted, 0);
  // A new item does not reuse a deleted id.
  rep([{ what: 'Five', key: 'five' }]);
  assert.deepStrictEqual(run().ownerItems.map(i => i.id), ['o2', 'o5']);
  assert.throws(() => orch.ownerDelete({ runId: 'nope', ids: ['o2'] }), /run not found/);
  assert.throws(() => orch.ownerDelete({ runId: stamp.runId, ids: 'o2' }), /ids must be an array/);
});

test('owner items survive a reload of run.json and are in describeRun; ownerList spans runs', async (t) => {
  const { rep, run, mgr, orch, stamp, tool } = await ownerSetup(t);
  rep([{ what: 'One', key: 'one' }, { what: 'Two', key: 'two' }]);
  tool({ action: 'resolve', id: 'o2', answer: 'ok' });
  tool({ action: 'reorder', order: ['o1'] });
  const file = JSON.parse(fs.readFileSync(path.join(run().runDir, 'run.json'), 'utf8'));
  assert.deepStrictEqual(file.ownerItems.map(i => [i.id, i.state]), [['o1', 'open'], ['o2', 'done']]);
  assert.strictEqual(file.ownerSeq, 2);

  // A second instance on the same sessions, as after a restart.
  const { orch: again } = setup({ mgr });
  const d = again.describeRun(again.getRun(stamp.runId));
  assert.deepStrictEqual(d.ownerItems.map(i => [i.id, i.state, i.answer]), [['o1', 'open', undefined], ['o2', 'done', 'ok']]);
  rep([{ what: 'Three' }]);
  assert.strictEqual(again.getRun(stamp.runId).ownerItems.at(-1).id, 'o3', 'ids go on counting');

  const list = orch.ownerList();
  assert.deepStrictEqual(list.map(r => [r.runId, r.items.map(i => i.what)]), [[stamp.runId, ['One', 'Three']]]);
  assert.deepStrictEqual(orch.ownerList(stamp.runId)[0].items.map(i => i.state), ['open', 'open', 'done']);
});

test('the owner routes sit behind the dashboard\'s owner gate like their neighbours', async (t) => {
  const express = require('express');
  const http = require('http');
  const { createAuth } = require('../src/auth');
  const { orch, stamp } = await (async () => { const c = await ownerSetup(t); c.rep([{ what: 'Gate' }]); return c; })();
  const TOKEN = 'secret-token';
  const auth = createAuth({ authToken: TOKEN, login: { getSession: () => null } });
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => (auth.isOwnerRequest(req) ? next() : res.status(401).json({ error: 'Unauthorized' })));
  app.use('/api/orchestration', orch.router());
  const server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { server.closeAllConnections?.(); server.close(r); }));
  const call = (method, p, { auth: a, body } = {}) => new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: { ...(a ? { authorization: `Bearer ${TOKEN}` } : {}), ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) } }, (res) => {
      let data = '';
      res.on('data', d => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(data || '{}') }));
    });
    req.on('error', reject);
    req.end(payload);
  });
  const resolveBody = { runId: stamp.runId, id: 'o1', action: 'done' };
  for (const [m, p, body] of [['GET', '/api/orchestration/owner-items'], ['GET', '/api/orchestration/run?runId=x'], ['POST', '/api/orchestration/owner-resolve', resolveBody], ['POST', '/api/orchestration/owner-items', {}]]) {
    assert.strictEqual((await call(m, p, { body })).status, 401, `${m} ${p}`);
  }
  const list = await call('GET', '/api/orchestration/owner-items', { auth: true });
  assert.strictEqual(list.status, 200);
  assert.strictEqual(list.json.runs[0].items[0].what, 'Gate');
  assert.strictEqual((await call('POST', '/api/orchestration/owner-resolve', { auth: true, body: resolveBody })).json.ownerItems[0].state, 'done');
  assert.match((await call('POST', '/api/orchestration/owner-resolve', { auth: true, body: resolveBody })).json.error, /already done/);
});

test('the cards name the owner checklist; the MCP server lists owner_items and report\'s ownerItems', () => {
  const { orchestratorCard, workerCard } = require('../src/orchestration');
  const run = { runId: 'abc123', orchestrator: 'orch-abc123', runDir: '/tmp/run', isolation: 'none' };
  assert.match(orchestratorCard(run), /`owner_items` \(list, add, resolve, drop, reorder\)/);
  assert.match(workerCard(run, { name: 'orch-abc123-w1', cwd: '/tmp' }), /report's `ownerItems`.*never only in prose/);
  const src = fs.readFileSync(path.join(CORE, 'lib', 'orchestrator-mcp.js'), 'utf8');
  assert.match(src, /name: "owner_items"/);
  assert.match(src, /ownerItems: \{\s*type: "array"/);
});

// --- Launch queue (launch_cli on a full run, `after`) ---

// A worker session ends as core reports it: gone from the tabs, the exit listener called.
function exitWorker(mgr, orch, tabId) {
  const s = mgr.sessions.get(tabId);
  s.running = false;
  mgr.sessions.delete(tabId);
  orch.onSessionExit(tabId, s);
}
const fill = (orch, orchSession, n = 5) => Array.from({ length: n }, (_, i) => orch.launchWorker(orchSession.instanceId, { title: `t${i + 1}`, task: `brief ${i + 1}` }));
const queueEvents = (run) => run.events.filter(e => e.kind === 'queue');

test('launch queue: a full run queues the launch, a freed slot starts it with a quiet event; list_workers shows it', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const ws = fill(orch, orchSession);
  const q = orch.launchWorker(orchSession.instanceId, { title: 'six', task: 'brief six', model: 'haiku', area: ['src'] });
  assert.deepStrictEqual([q.queued, q.id, q.position, q.waitingFor], [true, 'q1', 1, ['a free slot']]);
  const q2 = orch.launchWorker(orchSession.instanceId, { title: 'seven', task: 'brief seven' });
  assert.strictEqual(q2.position, 2);
  assert.strictEqual(mgr.launches.length, 6, 'nothing spawned (the orchestrator and 5 workers)');
  const listed = orch.listWorkers(orchSession.instanceId, { detail: 'open' }).queue;
  assert.deepStrictEqual(listed.map(e => [e.id, e.position, e.title, e.waitingFor]), [['q1', 1, 'six', ['a free slot']], ['q2', 2, 'seven', ['a free slot']]]);
  assert.deepStrictEqual([listed[0].brief, listed[0].model, listed[0].area], ['brief six', 'haiku', ['src']]);
  assert.deepStrictEqual(orch.describeRun(run()).queue.map(e => e.id), ['q1', 'q2'], 'the run board too');
  assert.strictEqual(run().queue[0].cwd, run().root, 'kept in run.json, cwd resolved');

  exitWorker(mgr, orch, ws[0].tabId);
  const started = run().workers.at(-1);
  assert.deepStrictEqual([started.title, started.task, started.model, started.area], ['six', 'brief six', 'haiku', ['src']], 'oldest first, as it was asked');
  assert.deepStrictEqual(run().queue.map(e => e.id), ['q2']);
  const ev = queueEvents(run());
  assert.strictEqual(ev.length, 1);
  assert.strictEqual(ev[0].quiet, true, 'a start does not wake the orchestrator');
  assert.match(ev[0].text, new RegExp(`queued launch q1 \\(six\\) started as ${started.name}`));
});

test('launch queue: `after` waits for a landing or nothing to land — not for a bare done report of a worktree worker', async (t) => {
  const { orch, orchSession, launch, run, events } = await landingRun(t);
  const a = launch('a');
  const q = orch.launchWorker(orchSession.instanceId, { title: 'b', task: 'after a', after: [a.worker] });
  assert.deepStrictEqual([q.queued, q.waitingFor], [true, [`${a.worker} to land`]], 'free slots, but its dependency is not finished');
  commitAll(a.cwd, { 'a.txt': 'a' });
  orch.report(a.session.instanceId, { status: 'done', summary: 'added a' });
  assert.strictEqual(run().queue.length, 1, 'a done report whose landing is in flight is not enough');
  await orch.landingOf(a.worker);
  assert.strictEqual(events('landed').length, 1);
  assert.strictEqual(run().queue.length, 0, 'landed: it starts');
  const b = run().workers.find(w => w.title === 'b');
  assert.match(b.task, new RegExp(`^after a\\n\\n\\[vistaclair queue\\] Landed since this launch was queued: ${a.worker} \\(`), 'its brief names the landings since it was queued');

  // Nothing new to land counts too.
  const c = launch('c');
  orch.launchWorker(orchSession.instanceId, { title: 'd', task: 'after c', after: ['w3'] });
  orch.report(c.session.instanceId, { status: 'started', summary: 'on it' });
  assert.strictEqual(run().queue.length, 1);
  orch.report(c.session.instanceId, { status: 'done', summary: 'nothing to change' });
  assert.strictEqual(run().queue.length, 0, 'nothing to land: it starts');
  assert.ok(run().workers.some(w => w.title === 'd'));

  // A not-landed dependency: one wake event, the launch keeps waiting.
  const e = launch('e');
  orch.launchWorker(orchSession.instanceId, { title: 'f', task: 'after e', after: [e.worker] });
  fs.writeFileSync(path.join(e.cwd, 'f.txt'), 'uncommitted\n');
  orch.report(e.session.instanceId, { status: 'done', summary: 'forgot to commit' });
  const warned = queueEvents(run()).filter(x => !x.quiet);
  assert.strictEqual(warned.length, 1);
  assert.match(warned[0].text, new RegExp(`queued launch q3 \\(f\\) waits on ${e.worker} which came back not landed \\(uncommitted changes .*\\): cancel_launch it or let it wait`));
  assert.deepStrictEqual(run().queue.map(x => x.id), ['q3']);
});

test('launch queue: `after` a shared-directory worker waits for its done report; a failure is one wake event and the entry stays', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const [x, y] = fill(orch, orchSession, 2);
  const sx = mgr.sessions.get(x.tabId);
  const sy = mgr.sessions.get(y.tabId);
  const q = orch.launchWorker(orchSession.instanceId, { title: 'after-x', task: 'z', after: [`${x.worker} [ref]`] });
  assert.deepStrictEqual(q.waitingFor, [`${x.worker} to report done`]);
  orch.report(sx.instanceId, { status: 'failed', summary: 'tests red' });
  const wake = () => queueEvents(run()).filter(e => !e.quiet);
  assert.strictEqual(wake().length, 1);
  assert.match(wake()[0].text, new RegExp(`queued launch q1 \\(after-x\\) waits on ${x.worker} which reported failed \\(tests red\\): cancel_launch it or let it wait`));
  orch.report(sy.instanceId, { status: 'started', summary: 'other work' });
  orch.closeWorker(orchSession.instanceId, { worker: x.worker });
  assert.strictEqual(wake().length, 1, 'once: another pump or its close says nothing new');
  assert.deepStrictEqual(run().queue.map(e => e.id), ['q1'], 'not dropped');

  // Brought back and done: it starts.
  orch.resumeWorker(orchSession.instanceId, { worker: x.worker, mode: 'fresh' });
  const sx2 = [...mgr.sessions.values()].find(s => s.settings.name === x.worker);
  orch.report(sx2.instanceId, { status: 'done', summary: 'fixed' });
  assert.strictEqual(run().queue.length, 0);
  assert.ok(run().workers.some(w => w.title === 'after-x'));
});

test('launch queue: `after` names workers of this run only', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const r2 = await orch.openCli({ cwd: tmpDir(), mode: 'orchestrator', engine: 'cli', isolation: 'none' });
  const other = orch.launchWorker(mgr.sessions.get(r2.tabId).instanceId, { title: 'other', task: 'x' });
  const launches = mgr.launches.length;
  assert.throws(() => orch.launchWorker(orchSession.instanceId, { title: 'b', task: 'x', after: ['w9'] }), /after: no worker w9 in this run/);
  assert.throws(() => orch.launchWorker(orchSession.instanceId, { title: 'b', task: 'x', after: [other.worker] }), /after: .* is a worker of run [0-9a-f]{6}, not of this run/);
  assert.throws(() => orch.launchWorker(orchSession.instanceId, { title: 'b', task: 'x', after: [''] }), /after must be a list/);
  assert.strictEqual(mgr.launches.length, launches, 'nothing launched');
  assert.strictEqual((run().queue || []).length, 0, 'nothing queued');
});

test('launch queue: auto-close takes only an idle, done, landed, clean worker, the oldest finished first', async (t) => {
  const { orch, orchSession, launch, done, run } = await landingRun(t);
  const [w1, w2, w3, w4, w5] = ['a', 'b', 'c', 'd', 'e'].map(n => launch(n));
  commitAll(w1.cwd, { 'a.txt': 'a' }); await done(w1);
  w1.session.busy = true;                                              // busy
  commitAll(w2.cwd, { 'b.txt': 'b' }); await done(w2);
  fs.writeFileSync(path.join(w2.cwd, 'junk.txt'), 'x');                // dirty worktree
  orch.report(w3.session.instanceId, { status: 'failed', summary: 'no' }); // not done
  commitAll(w4.cwd, { 'd.txt': 'd' }); await done(w4);                 // landed, idle, clean
  await done(w5);                                                      // nothing to land, idle, clean: later
  assert.strictEqual(run().landings.length, 3);

  const r6 = orch.launchWorker(orchSession.instanceId, { title: 'f', task: 'x' });
  assert.ok(r6.worker && !r6.queued, 'started at once');
  assert.strictEqual(r6.autoClosed, w4.worker, 'the oldest finished candidate');
  const fw4 = run().workers.find(w => w.name === w4.worker);
  assert.deepStrictEqual([fw4.closed, fw4.autoClosed.for], [true, 'q1']);
  assert.strictEqual(fw4.worktree, null, 'merged and clean: its worktree went');
  const r7 = orch.launchWorker(orchSession.instanceId, { title: 'g', task: 'x' });
  assert.strictEqual(r7.autoClosed, w5.worker);
  const r8 = orch.launchWorker(orchSession.instanceId, { title: 'h', task: 'x' });
  assert.strictEqual(r8.queued, true, 'busy, dirty, failed and unreported workers are never closed');
  assert.deepStrictEqual(run().workers.filter(w => w.closed).map(w => w.name), [w4.worker, w5.worker]);
});

test('launch queue: nothing starts while the run pauses', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const ws = fill(orch, orchSession);
  orch.launchWorker(orchSession.instanceId, { title: 'six', task: 'x' });
  orch.pauseRun(run().runId);
  assert.throws(() => orch.launchWorker(orchSession.instanceId, { title: 'seven', task: 'x' }), /being paused/);
  const launches = mgr.launches.length;
  exitWorker(mgr, orch, ws[0].tabId);
  assert.strictEqual(mgr.launches.length, launches, 'a freed slot starts nothing while pausing');
  assert.deepStrictEqual(orch.describeRun(run()).queue.map(e => e.waitingFor), [['the run to be resumed']]);
});

test('launch queue: never started twice across a reload; after a restart, workers not back yet hold their slots', async (t) => {
  const { orch, orchSession, mgr, run, stamp } = await openOrchestrator(t, { isolation: 'none' });
  const ws = fill(orch, orchSession);
  orch.launchWorker(orchSession.instanceId, { title: 'queued-one', task: 'x' });
  // The spawn sees run.json without the entry: persisted before spawning.
  const seen = [];
  const launchSession = mgr.launchSession;
  mgr.launchSession = (tabId, opts) => {
    if (/^queued-one/.test(opts.title)) seen.push(JSON.parse(fs.readFileSync(path.join(stamp.runDir, 'run.json'), 'utf8')).queue.length);
    return launchSession(tabId, opts);
  };

  // A restart: every worker exits at the shutdown, a new instance on the same sessions.
  mgr._shuttingDown = true;
  for (const w of ws) exitWorker(mgr, orch, w.tabId);
  mgr._shuttingDown = false;
  assert.strictEqual(run().queue.length, 1, 'a shutdown starts nothing');
  const { orch: orch2 } = setup({ mgr });
  // One worker comes back; the four others still hold their slots.
  orch2.resumeWorker(orchSession.instanceId, { worker: ws[0].worker, mode: 'fresh' });
  assert.strictEqual(run().queue.length, 1, 'not started: the other workers are not back');
  assert.match(orch2.describeRun(run()).queue[0].waitingFor[0], new RegExp(`a free slot \\(not back since the restart: ${ws[1].worker}`));
  // One of them comes back and finishes for good.
  orch2.resumeWorker(orchSession.instanceId, { worker: ws[1].worker, mode: 'fresh' });
  const s2 = [...mgr.sessions.values()].find(s => s.settings.name === ws[1].worker);
  exitWorker(mgr, orch2, s2.tabId);
  assert.strictEqual(run().queue.length, 0, 'its slot freed: the entry starts');
  assert.deepStrictEqual(seen, [0]);
  // The old instance, run.json reloaded: nothing left to start.
  const s1 = [...mgr.sessions.values()].find(s => s.settings.name === ws[0].worker);
  exitWorker(mgr, orch, s1.tabId);
  assert.strictEqual(run().workers.filter(w => w.title === 'queued-one').length, 1, 'started once');
  assert.deepStrictEqual(seen, [0]);
});

test('launch queue: cancel_launch drops one entry; end_run drops the rest and says so', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const ws = fill(orch, orchSession);
  orch.launchWorker(orchSession.instanceId, { title: 'six', task: 'x' });
  orch.launchWorker(orchSession.instanceId, { title: 'seven', task: 'x' });
  assert.throws(() => orch.cancelLaunch(mgr.sessions.get(ws[0].tabId).instanceId, { id: 'q1' }), /only an orchestrator/);
  assert.throws(() => orch.cancelLaunch(orchSession.instanceId, { id: 'q9' }), /no queued launch q9 in this run; queued: q1, q2/);
  assert.deepStrictEqual(orch.cancelLaunch(orchSession.instanceId, { id: 'q1' }), { cancelled: 'q1', title: 'six', queued: 1 });
  assert.deepStrictEqual(run().queue.map(e => e.id), ['q2']);
  const res = orch.endRun(orchSession.instanceId);
  assert.deepStrictEqual(res.queueDropped, [{ id: 'q2', title: 'seven' }]);
  assert.match(res.queueNote, /1 queued launch\(es\) dropped \(q2\)/);
  assert.deepStrictEqual(run().queue, []);
  exitWorker(mgr, orch, ws[0].tabId);
  assert.ok(!run().workers.some(w => w.title === 'seven'), 'a dropped entry never starts');
});

test('launch queue: the orchestrator card and the MCP server name the queue', () => {
  const { orchestratorCard } = require('../src/orchestration');
  const card = orchestratorCard({ runId: 'abc123', orchestrator: 'orch-abc123', runDir: '/tmp/run', isolation: 'none' });
  assert.match(card, /Extra launches queue and start when a slot frees; `after` \(workers or queue ids\) orders them/);
  assert.match(card, /finished, landed, clean idle worker may be closed to make room/);
  const src = fs.readFileSync(path.join(CORE, 'lib', 'orchestrator-mcp.js'), 'utf8');
  assert.match(src, /name: "cancel_launch",\s*path: "cancel-launch"/);
});

// --- The run's worker limit (run.maxWorkers, setRunMaxWorkers) ---

test('worker limit: default 5, clamped to 1-10, kept in run.json and shown by describeRun / list_workers', async (t) => {
  const { clampMaxWorkers, maxWorkersOf, DEFAULT_MAX_WORKERS, MAX_WORKERS } = require('../src/orchestration');
  assert.strictEqual(DEFAULT_MAX_WORKERS, 5);
  assert.strictEqual(MAX_WORKERS, 5, 'the old export stays');
  assert.strictEqual(maxWorkersOf({}), 5, 'a run without the field');
  assert.deepStrictEqual([0, -3, 1, 2.4, 7, 10, 11, 99, '3', 'x', null, NaN, Infinity].map(clampMaxWorkers), [1, 1, 1, 2, 7, 10, 10, 10, 3, 5, 5, 5, 5]);
  assert.strictEqual(maxWorkersOf({ maxWorkers: 42 }), 10, 'a hand-edited run.json is clamped too');

  const { orch, orchSession, run, stamp } = await openOrchestrator(t, { isolation: 'none' });
  assert.strictEqual(orch.describeRun(run()).maxWorkers, 5);
  assert.strictEqual(orch.listWorkers(orchSession.instanceId).maxWorkers, 5, 'the orchestrator sees it in list_workers');
  assert.deepStrictEqual(orch.setRunMaxWorkers(stamp.runId, 0), { runId: stamp.runId, maxWorkers: 1, changed: true, started: [] });
  assert.strictEqual(orch.setRunMaxWorkers(stamp.runId, 50).maxWorkers, 10);
  assert.strictEqual(orch.setRunMaxWorkers(stamp.runId, '4').maxWorkers, 4);
  assert.strictEqual(orch.setRunMaxWorkers(stamp.runId, 4).changed, false);
  assert.throws(() => orch.setRunMaxWorkers(stamp.runId, 'many'), /maxWorkers must be a number from 1 to 10/);
  assert.throws(() => orch.setRunMaxWorkers(stamp.runId, null), /maxWorkers must be a number/);
  assert.throws(() => orch.setRunMaxWorkers('nope', 3), /run not found/);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(stamp.runDir, 'run.json'), 'utf8')).maxWorkers, 4, 'persisted: a pause, resume or restart keeps it');
  assert.strictEqual(orch.describeRun(run()).maxWorkers, 4);
});

test('worker limit: enforced at the set value; a change is one event for the orchestrator; the brief uses it', async (t) => {
  const { orchestratorCard } = require('../src/orchestration');
  const { orch, orchSession, mgr, run, stamp } = await openOrchestrator(t, { isolation: 'none' });
  assert.match(orchestratorCard(run()), /At most 5 workers run at once \(the owner may change it/);
  orch.setRunMaxWorkers(stamp.runId, 2);
  assert.match(orchestratorCard(run()), /At most 2 workers run at once \(the owner may change it; an "\[orchestration\]" event says so\)/);
  const ev = run().events.filter(e => e.kind === 'owner');
  assert.strictEqual(ev.length, 1);
  assert.strictEqual(ev[0].text, 'The owner set the worker limit to 2 (was 5).');
  assert.ok(!ev[0].quiet, 'it wakes the orchestrator');
  await waitFor(() => mgr.submits.some(s => s.tabId === orchSession.tabId && /\[orchestration\] 1 worker event\(s\) pending/.test(s.data)));

  const ws = fill(orch, orchSession, 2);
  assert.ok(ws.every(w => !w.queued), 'two start');
  const q = orch.launchWorker(orchSession.instanceId, { title: 'three', task: 'brief three' });
  assert.deepStrictEqual([q.queued, q.waitingFor], [true, ['a free slot']], 'a third waits at a limit of 2');
  assert.strictEqual(run().workers.length, 2);
});

test('worker limit: raising it starts queued launches at once; lowering it stops no running worker', async (t) => {
  const { orch, orchSession, mgr, run, stamp } = await openOrchestrator(t, { isolation: 'none' });
  orch.setRunMaxWorkers(stamp.runId, 2);
  const ws = fill(orch, orchSession, 2);
  const queued = [3, 4, 5].map(i => orch.launchWorker(orchSession.instanceId, { title: `t${i}`, task: `brief ${i}` }));
  assert.ok(queued.every(q => q.queued));

  const up = orch.setRunMaxWorkers(stamp.runId, 4);
  assert.strictEqual(up.started.length, 2, 'two slots freed by the raise: two queued launches start');
  assert.deepStrictEqual(run().workers.map(w => w.title), ['t1', 't2', 't3', 't4']);
  assert.deepStrictEqual(run().queue.map(e => e.title), ['t5']);
  assert.ok(run().workers.every(w => mgr.sessions.get(orch.describeRun(run()).workers.find(d => d.id === w.id).tabId)?.running));

  const down = orch.setRunMaxWorkers(stamp.runId, 1);
  assert.deepStrictEqual([down.maxWorkers, down.started], [1, []]);
  const d = orch.describeRun(run());
  assert.strictEqual(d.workers.filter(w => w.running).length, 4, 'all four keep running');
  assert.strictEqual(mgr.closed.length, 0, 'nothing closed');
  assert.deepStrictEqual(d.queue.map(e => e.waitingFor), [['a free slot']]);

  // One exits: 3 still run, above the limit of 1, so the queued launch waits.
  exitWorker(mgr, orch, ws[0].tabId);
  assert.deepStrictEqual(run().queue.map(e => e.title), ['t5']);
  assert.throws(() => orch.resumeWorker(orchSession.instanceId, { worker: run().workers[0].name }), /3 workers are running and the run's worker limit is 1/);
  assert.strictEqual(run().workers.length, 4);
});

// --- The orchestrator's automatic refresh (instead of a compaction) ---

// A broadcaster whose listeners hear every broadcast (the server's onBroadcast).
function bus() {
  const listeners = [];
  const sent = [];
  return { sent, broadcast(m) { sent.push(m); for (const f of listeners) f(m); }, onBroadcast(f) { listeners.push(f); } };
}
const idleStatus = (b, s) => b.broadcast({ type: 'sdk:event', sessId: s.sessId, ev: { platform: { kind: 'status', state: 'idle' } } });
const freshOrch = (mgr, old) => [...mgr.sessions.values()].find(s => s.settings.orchestration?.role === 'orchestrator' && s !== old && s.running);
const seedOf = (s) => fs.readFileSync(path.join(s.settings.sessionDir, 'RESTART.md'), 'utf8');
// The old session writes its note and ends its turn: the swap.
async function finishRefresh(orch, mgr, old, note = 'all named') {
  writeResume(old, note);
  hook(orch, old, { hook_event_name: 'Stop' });
  await waitFor(() => freshOrch(mgr, old), { what: 'the fresh orchestrator' });
  return freshOrch(mgr, old);
}

test('auto-refresh: an idle SDK orchestrator past 80% of its compaction threshold is refreshed, never while its form waits', async (t) => {
  const b = bus();
  const { orch, orchSession, mgr, run, pendingQuestions } = await openOrchestrator(t, { isolation: 'none', engine: 'sdk', setup: { broadcaster: b } });
  orchSession.context = { tokens: 150000, window: 1000000, compactAt: 200000 };
  idleStatus(b, orchSession);
  assert.strictEqual(run().refreshing, undefined, '75%: nothing');

  orchSession.context.tokens = 165000;
  orchSession.busy = true;
  idleStatus(b, orchSession);
  assert.strictEqual(run().refreshing, undefined, 'busy: the idle threshold waits for the turn\'s end');
  orchSession.busy = false;

  // A form of the orchestrator waits for the owner: no refresh until answered.
  const asked = orch.askUser({ instanceId: orchSession.instanceId, questions: [{ id: 'db', question: 'Which database?' }] });
  idleStatus(b, orchSession);
  assert.strictEqual(run().refreshing, undefined, 'a form is pending');
  [...pendingQuestions.values()][0].resolve([{ id: 'db', question: 'Which database?', answer: 'Postgres' }]);
  await asked;

  idleStatus(b, orchSession);
  const r = run().refreshing;
  assert.deepStrictEqual({ reason: r.reason, pct: r.pct, n: r.n, cursor: r.cursor }, { reason: 'auto', pct: 83, n: 1, cursor: run().delivered });
  assert.match(typedInto(mgr, orchSession.tabId), /Your context is at 83% of its compaction threshold[\s\S]*### Workers[\s\S]*### Promises to the owner[\s\S]*### Open owner questions[\s\S]*Reply PAUSED/);
  assert.deepStrictEqual(orch.describeRun(run()).refreshing, { at: r.at, reason: 'auto', n: 1, pct: 83 });

  const fresh = await finishRefresh(orch, mgr, orchSession);
  assert.strictEqual(fresh.settings.name, orchSession.settings.name);
  assert.strictEqual(run().refreshes, 1);
  assert.strictEqual(run().events.at(-1).text, 'auto-refreshed at 83% (#1)');
  assert.match(seedOf(fresh), /Q: Which database\?\nA: Postgres/);
});

test('auto-refresh, busy: at 90% the next tool call carries the instruction; below it nothing', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none', engine: 'sdk' });
  hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit', prompt: 'go' });
  orchSession.busy = true;
  orchSession.context = { tokens: 170000, window: 1000000, compactAt: 200000 };
  let r = hook(orch, orchSession, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {} });
  assert.doesNotMatch(ctxOf(r), /refreshing/, '85% during a turn: it goes on');
  assert.strictEqual(run().refreshing, undefined);
  // A subagent's tool call is not the orchestrator's boundary.
  orchSession.context.tokens = 182000;
  hook(orch, orchSession, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {}, agent_id: 'a1' });
  assert.strictEqual(run().refreshing, undefined);
  r = hook(orch, orchSession, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {} });
  assert.match(ctxOf(r), /Your context is at 91% of its compaction threshold/);
  assert.strictEqual(run().refreshing.reason, 'auto');
  assert.doesNotMatch(typedInto(mgr, orchSession.tabId), /Your context is at/, 'busy: never typed');
  orchSession.busy = false;
  const fresh = await finishRefresh(orch, mgr, orchSession);
  assert.ok(fresh);
  assert.strictEqual(run().events.at(-1).text, 'auto-refreshed at 91% (#1)');
});

// The levels come from the setting orchRefreshAt (read at each check): idle at it, during a turn at it plus 10
// points, at most 95; a missing or out-of-range value reads as 80.
const levelPrefs = (box) => ({ get: (key) => (key === 'orchRefreshAt' ? box.at : undefined) });

test('auto-refresh levels: idle fires at the configured level and not below, and a change reaches the running orchestrator', async (t) => {
  const box = { at: 60 };
  const b = bus();
  const { orchSession, run } = await openOrchestrator(t, { isolation: 'none', engine: 'sdk', setup: { broadcaster: b, sessionPrefs: levelPrefs(box) } });
  orchSession.context = { tokens: 119000, window: 1000000, compactAt: 200000 };
  idleStatus(b, orchSession);
  assert.strictEqual(run().refreshing, undefined, '59.5% with the level at 60: nothing');
  box.at = 50;   // lowered while it runs
  idleStatus(b, orchSession);
  assert.strictEqual(run().refreshing.reason, 'auto', 'the lowered level applies at the next check, no restart');
  assert.strictEqual(run().refreshing.pct, 60);
});

test('auto-refresh levels: idle does not fire at the default 80 below it, and fires at 80', async (t) => {
  const box = { at: undefined };
  const b = bus();
  const { orchSession, run } = await openOrchestrator(t, { isolation: 'none', engine: 'sdk', setup: { broadcaster: b, sessionPrefs: levelPrefs(box) } });
  orchSession.context = { tokens: 159000, window: 1000000, compactAt: 200000 };
  idleStatus(b, orchSession);
  assert.strictEqual(run().refreshing, undefined, '79.5%: nothing');
  orchSession.context.tokens = 160000;
  idleStatus(b, orchSession);
  assert.strictEqual(run().refreshing.pct, 80);
});

test('auto-refresh levels: busy fires at idle + 10 points (at most 95), not below', async (t) => {
  const box = { at: 60 };
  const { orch, orchSession, run } = await openOrchestrator(t, { isolation: 'none', engine: 'sdk', setup: { sessionPrefs: levelPrefs(box) } });
  hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit', prompt: 'go' });
  orchSession.busy = true;
  const tool = { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {} };
  orchSession.context = { tokens: 139000, window: 1000000, compactAt: 200000 };
  hook(orch, orchSession, tool);
  assert.strictEqual(run().refreshing, undefined, '69.5% with the level at 60 (busy 70): the turn goes on');
  assert.strictEqual(orch.describeRun(run()).refreshAtPct, 60);
  assert.strictEqual(orch.describeRun(run()).refreshBusyAtPct, 70);
  orchSession.context.tokens = 140000;
  hook(orch, orchSession, tool);
  assert.strictEqual(run().refreshing.pct, 70);
});

test('auto-refresh levels: the busy level is capped at 95 and out-of-range settings read as 80', async (t) => {
  const box = { at: 90 };
  const { orch, orchSession, run } = await openOrchestrator(t, { isolation: 'none', engine: 'sdk', setup: { sessionPrefs: levelPrefs(box) } });
  assert.strictEqual(orch.describeRun(run()).refreshBusyAtPct, 95, '90 + 10 is capped at 95: a gap to the compaction is kept');
  hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit', prompt: 'go' });
  orchSession.busy = true;
  const tool = { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {} };
  orchSession.context = { tokens: 188000, window: 1000000, compactAt: 200000 };
  hook(orch, orchSession, tool);
  assert.strictEqual(run().refreshing, undefined, '94%: nothing');
  orchSession.context.tokens = 190000;
  hook(orch, orchSession, tool);
  assert.strictEqual(run().refreshing.pct, 95);
  for (const bad of [100, 99, 49, '70', 70.5, null]) {
    box.at = bad;
    assert.strictEqual(orch.describeRun(run()).refreshAtPct, 80, `${String(bad)} reads as 80`);
    assert.strictEqual(orch.describeRun(run()).refreshBusyAtPct, 90);
  }
});

test('the compaction backstop: a compacted orchestrator is refreshed at once; the seed says the notes came after it', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });   // CLI: no context figures
  hook(orch, orchSession, { hook_event_name: 'SessionStart', source: 'compact' });
  assert.strictEqual(run().refreshing.reason, 'compaction');
  assert.strictEqual(run().refreshing.afterCompaction, true);
  assert.match(typedInto(mgr, orchSession.tabId), /You have just compacted: Vistaclair is refreshing you/);
  // A second compaction while it writes its notes starts nothing new.
  hook(orch, orchSession, { hook_event_name: 'SessionStart', source: 'compact' });
  assert.strictEqual(run().refreshing.n, 1);
  const fresh = await finishRefresh(orch, mgr, orchSession);
  assert.match(seedOf(fresh), /Your predecessor wrote its notes after a compaction/);
  assert.match(typedInto(mgr, fresh.tabId), /after refresh #1 \(you compacted\)[\s\S]*list_workers[\s\S]*records and events win[\s\S]*Taken over after refresh #1/);
  assert.strictEqual(run().events.at(-1).text, 'refreshed after compaction (#1)');
  assert.strictEqual(run().compactions, 0);
});

test('refresh delivery: a report and a SendMessage arriving before the swap reach the fresh orchestrator, never the old one', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none', engine: 'sdk' });
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'brief A' });
  const s1 = mgr.sessions.get(w1.tabId);
  orch.report(s1.instanceId, { status: 'started', summary: 'on it' });
  hook(orch, orchSession, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {} });   // takes it
  const cursor = run().delivered;
  orch.refreshOrchestrator(run().runId);
  assert.strictEqual(run().refreshing.cursor, cursor);

  orch.report(s1.instanceId, { status: 'blocked', summary: 'NEED THE SCHEMA', open: 'which schema version?' });
  const sent = orch.sendMessage(s1.instanceId, { to: 'orchestrator', message: 'PING FROM W1' });
  assert.strictEqual(sent.delivery, 'queued', 'held for the fresh orchestrator');
  assert.ok(!mgr.submits.some(x => x.tabId === orchSession.tabId && /PING FROM W1/.test(x.data)), 'nothing submitted into the old session');
  await wait(60);   // the push debounce: nothing typed into the old one either
  assert.ok(!mgr.submits.some(x => x.tabId === orchSession.tabId && /worker event/.test(x.data)));
  for (const ev of ['PostToolUse', 'UserPromptSubmit']) {
    const c = ctxOf(hook(orch, orchSession, { hook_event_name: ev, tool_name: 'Read', tool_input: {}, prompt: 'x' }));
    assert.doesNotMatch(c, /NEED THE SCHEMA|PING FROM W1/, ev);
  }
  assert.strictEqual(run().delivered, cursor, 'nothing taken after the cursor');

  const fresh = await finishRefresh(orch, mgr, orchSession, 'w1: needs the schema');
  const seed = seedOf(fresh);
  assert.match(seed, /Not delivered to your predecessor[\s\S]*NEED THE SCHEMA/);
  assert.match(seed, /Messages waiting for you[\s\S]*PING FROM W1/);
  assert.match(seed, /Open items from worker reports since the run started[\s\S]*which schema version\?/);
  assert.match(seed, /`orch-[^`]*w1[^`]*` \(w1\) — [a-z]+ — BLOCKED, waiting on you/);
  // Its first prompt's hook brings both, labelled.
  const first = ctxOf(hook(orch, fresh, { hook_event_name: 'UserPromptSubmit', prompt: typedInto(mgr, fresh.tabId) }));
  assert.match(first, /PING FROM W1/);
  assert.match(first, /since your predecessor's notes — some may already be in them[\s\S]*NEED THE SCHEMA/);
  assert.strictEqual(run().handover, undefined);
  // After the swap a message goes straight in again.
  assert.strictEqual(orch.sendMessage(s1.instanceId, { to: 'orchestrator', message: 'again' }).delivery, 'submitted');
});

test('refresh timeout: no PAUSED in time, the swap goes on from the server\'s records; the seed says the note is missing', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none', setup: { refreshTimeoutMs: 30 } });
  orch.refreshOrchestrator(run().runId);
  await waitFor(() => freshOrch(mgr, orchSession), { what: 'the swap after the timeout' });
  const fresh = freshOrch(mgr, orchSession);
  assert.match(seedOf(fresh), /The resume note is missing or partial/);
  assert.strictEqual(run().refreshing, null);
  assert.match(run().events.at(-1).text, /refreshed by owner \(#1\) — the old session did not reply PAUSED in time/);
  assert.strictEqual(mgr.findSaved(orchSession.sessId), null);
});

// Every list the dashboard draws a session card from, for one sessId: the
// saved sessions (Sessions tab, "+" menu), the open tabs, a cli:paused (its
// toast and refetch), the run's members (ListAgents, run board, SDK panel).
function standaloneTraces(ctx, sessId) {
  const { mgr, orch, broadcasts, run } = ctx;
  const out = [];
  const saved = mgr.findSaved(sessId);
  if (saved) out.push(`saved entry${saved.paused ? ' (paused)' : ''}${saved.interrupted ? ' (interrupted)' : ''}`);
  if ([...mgr.sessions.values()].some(s => s.sessId === sessId)) out.push('open tab');
  if (broadcasts.some(b => b.type === 'cli:paused' && b.sessId === sessId)) out.push('cli:paused');
  const d = orch.describeRun(run());
  if (d.orchestratorSessId === sessId) out.push('the run\'s orchestrator');
  if (d.workers.some(w => w.sessId === sessId)) out.push('a run member');
  return out;
}

async function assertHandover(ctx, old, fresh, reason) {
  const { mgr, orch, run } = ctx;
  assert.deepStrictEqual(standaloneTraces(ctx, old.sessId), [], 'the retired session is no standalone card anywhere');
  assert.strictEqual(old.exitNote, 'replaced', 'retired, not paused');
  assert.strictEqual(mgr.closeReasons.at(-1), 'refresh');
  const d = orch.describeRun(run());
  assert.strictEqual(d.orchestratorSessId, fresh.sessId);
  assert.deepStrictEqual(d.retiredOrchestrators, [old.sessId], 'part of the orchestrator\'s history');
  assert.deepStrictEqual(run().retiredOrchestrators.map(r => [r.sessId, r.replacedBy, r.n, r.reason]), [[old.sessId, fresh.sessId, 1, reason]]);
  assert.strictEqual(run().lastRefresh.from, old.sessId);
  assert.strictEqual(run().lastRefresh.to, fresh.sessId);
  const agents = orch.listAgents(fresh.instanceId).agents;
  assert.strictEqual(agents.filter(a => a.role === 'orchestrator').length, 1, 'one orchestrator on the run');
  // The predecessor's transcript stays readable for the seed (its last replies).
  assert.ok(fs.existsSync(path.join(fresh.settings.sessionDir, 'RESTART.md')));
}

test('refresh handover (PAUSED): the old session is never a standalone paused/resumable entry, in any list', async (t) => {
  const ctx = await openOrchestrator(t, { isolation: 'none' });
  const { orch, orchSession, mgr, run } = ctx;
  orch.refreshOrchestrator(run().runId);
  writeResume(orchSession, 'all named');
  // Watch every moment of finalize → swap: no paused entry is ever saved.
  const save = mgr.saveToHistory;
  const flagged = [];
  mgr.saveToHistory = (e) => { if (e.sessId === orchSession.sessId && (e.flags?.paused || e.flags?.interrupted)) flagged.push(e.flags); return save(e); };
  hook(orch, orchSession, { hook_event_name: 'Stop' });
  await waitFor(() => freshOrch(mgr, orchSession), { what: 'the swap' });
  mgr.saveToHistory = save;
  assert.deepStrictEqual(flagged, [], 'no paused or interrupted entry saved for a handover');
  await assertHandover(ctx, orchSession, freshOrch(mgr, orchSession), 'owner');
});

test('refresh handover (timeout → interrupt): the old session is never a standalone paused/resumable entry, in any list', async (t) => {
  const ctx = await openOrchestrator(t, { isolation: 'none', setup: { refreshTimeoutMs: 30 } });
  const { orch, orchSession, mgr, run } = ctx;
  orch.refreshOrchestrator(run().runId);
  await waitFor(() => freshOrch(mgr, orchSession), { what: 'the swap after the timeout' });
  assert.ok(mgr.writes.some(w => w.tabId === orchSession.tabId && w.data === '\x1b'), 'interrupted');
  await assertHandover(ctx, orchSession, freshOrch(mgr, orchSession), 'owner');
});

test('refresh handover (timeout, the old session already gone): swapped from its saved entry, which leaves', async (t) => {
  const ctx = await openOrchestrator(t, { isolation: 'none', setup: { refreshTimeoutMs: 30 } });
  const { orch, orchSession, mgr, run } = ctx;
  orch.refreshOrchestrator(run().runId);
  orchSession.running = false;   // exited on its own, still in the tab map
  await waitFor(() => freshOrch(mgr, orchSession), { what: 'the swap after the timeout' });
  await assertHandover(ctx, orchSession, freshOrch(mgr, orchSession), 'owner');
});

test('leftovers at load: a saved paused orchestrator a refresh replaced is dropped; the run\'s own paused one stays', async (t) => {
  const ctx = await openOrchestrator(t, { isolation: 'none' });
  const { orch, orchSession, mgr, run } = ctx;
  await finishRefresh(orch, mgr, (orch.refreshOrchestrator(run().runId), orchSession));
  const fresh = freshOrch(mgr, orchSession);
  // What an earlier version left: the retired session saved as paused.
  const ghost = { sessId: orchSession.sessId, cwd: orchSession.cwd, title: orchSession.title, settings: orchSession.getSettings(), flags: { paused: true } };
  mgr.saveToHistory(ghost);
  // The run is then paused: the fresh orchestrator is saved paused too (newest).
  fresh.running = false;
  mgr.saveToHistory({ sessId: fresh.sessId, cwd: fresh.cwd, title: fresh.title, settings: fresh.getSettings(), flags: { paused: true } });
  mgr.sessions.delete(fresh.tabId);
  setup({ mgr });   // a server start
  assert.strictEqual(mgr.findSaved(orchSession.sessId), null, 'recorded as retired: dropped');
  assert.ok(mgr.findSaved(fresh.sessId)?.paused, 'the run\'s paused orchestrator stays resumable');

  // A run refreshed before the record existed: the paused orchestrator entry
  // behind the newest one goes.
  const r = run();
  delete r.retiredOrchestrators;
  fs.writeFileSync(path.join(r.runDir, 'run.json'), JSON.stringify(r));
  mgr.saveToHistory(ghost);
  mgr.saveToHistory({ sessId: fresh.sessId, cwd: fresh.cwd, title: fresh.title, settings: fresh.getSettings(), flags: { paused: true } });
  assert.strictEqual(setup({ mgr }).orch.dropRetiredEntries(), 0, 'already done at load');
  assert.strictEqual(mgr.findSaved(orchSession.sessId), null);
  assert.ok(mgr.findSaved(fresh.sessId)?.paused);
});

test('refresh failure: the new session does not start — old transcript resumable, nothing delivered, an owner item', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'brief A' });
  const cursor = run().delivered;
  orch.refreshOrchestrator(run().runId);
  orch.report(mgr.sessions.get(w1.tabId).instanceId, { status: 'done', summary: 'MISSED REPORT' });
  const launch = mgr.launchSession;
  mgr.launchSession = () => { throw new Error('spawn failed'); };
  writeResume(orchSession, 'w1 working');
  hook(orch, orchSession, { hook_event_name: 'Stop' });
  await waitFor(() => run().refreshing === null, { what: 'the refresh given up' });
  mgr.launchSession = launch;
  assert.ok(mgr.findSaved(orchSession.sessId), 'the old conversation stays resumable');
  assert.strictEqual(run().delivered, cursor);
  assert.ok(run().events.some(e => e.seq > cursor && /MISSED REPORT/.test(e.text)), 'still pending');
  const item = run().ownerItems.find(i => i.state === 'open');
  assert.match(item.what, /fresh orchestrator of refresh #1 did not start/);
  assert.match(item.why, /spawn failed/);
  assert.match(run().events.at(-1).text, /refresh #1 failed: spawn failed/);
  // The "+" menu's Resume continues the old one, which then gets what it missed.
  const r = orch.resumeRun(run().runId);
  assert.strictEqual(r.fresh, false);
  const back = mgr.sessions.get(r.tabId);
  assert.strictEqual(back.sessId, orchSession.sessId);
  assert.match(ctxOf(hook(orch, back, { hook_event_name: 'SessionStart', source: 'resume' })), /MISSED REPORT/);
});

test('owner messages: typed prompts (an "[Image: …]" one too), form answers and owner-item answers are logged; notices are not; the seed has them all', async (t) => {
  const { orch, orchSession, mgr, run, pendingQuestions } = await openOrchestrator(t, { isolation: 'none' });
  const p = (prompt) => hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit', prompt });
  p(`OLD ${'x'.repeat(50000)} END-OF-OLD`);
  p('Build the importer');
  p('[Image: source: /tmp/shot.png] the wall looks wrong here');
  p('[vistaclair pause] The owner is pausing this run.');
  p('[vistaclair resume] Run resumed.');
  p('[orchestration] 2 worker event(s) pending');
  p('[message from orch-x-w1] done');
  p('<task-notification><task-id>t1</task-id></task-notification>');
  const asked = orch.askUser({ instanceId: orchSession.instanceId, questions: [{ id: 'q', question: 'Ship it?' }] });
  const [entry] = pendingQuestions.values();
  assert.strictEqual(entry.instanceId, orchSession.instanceId);
  entry.resolve([{ id: 'q', question: 'Ship it?', answer: 'Yes, Friday' }]);
  await asked;
  orch.ownerItems(orchSession.instanceId, { action: 'add', items: [{ what: 'Pick the port', kind: 'decision', options: ['3457', '3458'] }] });
  orch.ownerResolve({ runId: run().runId, id: 'o1', action: 'done', answer: '3458' });

  const log = fs.readFileSync(path.join(run().runDir, 'owner-messages.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepStrictEqual(log.map(m => m.kind), ['prompt', 'prompt', 'prompt', 'form', 'owner-item']);
  assert.ok(log.every(m => m.at));
  assert.strictEqual(log[2].text, '[Image: source: /tmp/shot.png] the wall looks wrong here');
  assert.strictEqual(log[3].text, 'Q: Ship it?\nA: Yes, Friday');
  assert.strictEqual(log[4].text, 'o1 decided: Pick the port — 3458');
  assert.match(run().request, /^OLD x/, 'run.request is still the first prompt');

  hook(orch, orchSession, { hook_event_name: 'Stop' });   // its turn ends
  orch.refreshOrchestrator(run().runId);
  const fresh = await finishRefresh(orch, mgr, orchSession);
  const seed = seedOf(fresh);
  const sidecar = fs.readFileSync(path.join(fresh.settings.sessionDir, 'RESTART-owner.md'), 'utf8');
  for (const s of ['Build the importer', '[Image: source: /tmp/shot.png] the wall looks wrong here', 'A: Yes, Friday', 'o1 decided: Pick the port — 3458']) assert.ok(sidecar.includes(s), `${s} (sidecar)`);
  assert.doesNotMatch(seed, /owner-messages[\s\S]*Run resumed\./);
  // The owner's unanswered words are never cut for the size cap: the 50k one is whole in RESTART.md, and the seed says where the sidecar is.
  assert.match(seed, /OLD x{50000} END-OF-OLD/);
  assert.match(seed, /RESTART-owner\.md — the original request in full, every owner message verbatim/);
  assert.match(sidecar, /OLD x{50000} END-OF-OLD/);
  assert.match(seed, /Resolved since the run started:\n- o1 done by owner/);
});

test('refresh: a resume note that leaves out a running worker or an open owner item is asked for once more, then the swap goes on', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'brief A' });
  const w2 = orch.launchWorker(orchSession.instanceId, { title: 'b', task: 'brief B' });
  orch.ownerItems(orchSession.instanceId, { action: 'add', items: [{ what: 'Approve the deploy', key: 'deploy' }] });
  orch.refreshOrchestrator(run().runId);
  writeResume(orchSession, `### Workers\n- ${w1.worker}: parsing`);
  const ask = blockOf(hook(orch, orchSession, { hook_event_name: 'Stop' }));
  assert.match(ask, /does not name the workers `[^`]*w2[^`]*`; and the open owner items o1 \(Approve the deploy\)/);
  assert.doesNotMatch(ask, new RegExp(w1.worker));
  assert.ok(!freshOrch(mgr, orchSession), 'no swap yet');
  // Still incomplete: it goes on regardless.
  const fresh = await finishRefresh(orch, mgr, orchSession, `### Workers\n- ${w1.worker}: parsing`);
  assert.ok(fresh);
  assert.match(seedOf(fresh), new RegExp(`### \`${w2.worker}\` \\(w2\\)`));
});

// --- A late answer to an expired form of a run member (src/ask-lifecycle.js) ---

// The lifecycle on this run's fakes, wired like server.js: a quiet close
// (pause, refresh) reaches it after the kill and before the swap.
function lateAsks(ctx) {
  const { createAskLifecycle } = require('../src/ask-lifecycle');
  const lc = createAskLifecycle({ pendingQuestions: ctx.pendingQuestions, broadcaster: { broadcast: () => {} }, mgr: ctx.mgr, orchestration: ctx.orch, dataHome: tmpDir('vistaclair-late-'), closeGraceMs: 0, sweepMs: 0 });
  const closeQuiet = ctx.mgr.closeQuiet;
  ctx.mgr.closeQuiet = (tabId, reason) => { const s = ctx.mgr.sessions.get(tabId); closeQuiet(tabId, reason); if (s) lc.onSessionEnd(tabId, s, reason); };
  const ask = (session, question = 'Which database?') => {
    let askId;
    ctx.orch.askUser({ instanceId: session.instanceId, tabId: session.tabId, questions: [{ id: 'q', question, options: [{ label: 'Postgres' }, { label: 'SQLite' }] }], onPending: (id) => { askId = id; } }).catch(() => {});
    lc.track(askId, { instanceId: session.instanceId, tabId: session.tabId });
    return askId;
  };
  return { lc, ask };
}
const LATE_ANSWER = [{ id: 'q', question: 'Which database?', answer: 'SQLite' }];
const ownerLog = (run) => fs.readFileSync(path.join(run.runDir, 'owner-messages.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));

test('late answer: the orchestrator replaced by a refresh — expired as such; sent to the NEW orchestrator, logged late once, carried by the next refresh', async (t) => {
  const ctx = await openOrchestrator(t, { isolation: 'none' });
  const { orch, orchSession, mgr, run } = ctx;
  const { lc, ask } = lateAsks(ctx);
  const askId = ask(orchSession);
  orch.refreshOrchestrator(run().runId);
  const fresh = await finishRefresh(orch, mgr, orchSession);
  assert.strictEqual(lc.expiredInfo(askId).reason, 'session replaced by a refresh');

  const r = lc.sendLate(askId, LATE_ANSWER);
  assert.deepStrictEqual({ ok: r.ok, how: r.how, to: r.to }, { ok: true, how: 'submitted', to: orchSession.settings.name });
  const typed = typedInto(mgr, fresh.tabId);
  assert.match(typed, /Late answer to your question from \d\d:\d\d:\nYour question had already ended at \d\d:\d\d \(session replaced by a refresh\)/);
  assert.match(typed, /1\. Which database\?\n {3}Options:\n {3}- Postgres\n {3}- SQLite[\s\S]*→ SQLite/);
  assert.doesNotMatch(typedInto(mgr, orchSession.tabId), /Late answer/, 'never to the dead session');

  // Its prompt is the owner's text, recorded once (at the send), flagged late.
  const prompt = mgr.submits.find(x => x.tabId === fresh.tabId && /^Late answer/.test(x.data)).data;
  hook(orch, fresh, { hook_event_name: 'UserPromptSubmit', prompt });
  const late = ownerLog(run()).filter(m => /Late answer/.test(m.text));
  assert.strictEqual(late.length, 1);
  assert.deepStrictEqual({ kind: late[0].kind, late: late[0].late }, { kind: 'form', late: true });

  hook(orch, fresh, { hook_event_name: 'Stop' });
  orch.refreshOrchestrator(run().runId);
  const third = await finishRefresh(orch, mgr, fresh);
  assert.match(seedOf(third), /answer to an orchestrator form \(late: the question had expired; sent to the orchestrator as a message\)\n+Late answer to your question/);
});

test('late answer: a busy orchestrator gets it at its next hook; discard is logged, nothing sent', async (t) => {
  const ctx = await openOrchestrator(t, { isolation: 'none' });
  const { orch, orchSession, mgr, run } = ctx;
  const { lc, ask } = lateAsks(ctx);
  const askId = ask(orchSession);
  lc.onHook(orchSession.instanceId, { hook_event_name: 'Stop' });
  assert.strictEqual(lc.expiredInfo(askId).reason, 'turn ended');
  orchSession.busy = true;
  const before = mgr.submits.length;
  const r = lc.sendLate(askId, LATE_ANSWER);
  assert.strictEqual(r.how, 'queued');
  assert.match(r.message, /queued for .*: it gets it at its next step/);
  assert.strictEqual(mgr.submits.length, before, 'not typed into a busy terminal');
  const ctxText = ctxOf(hook(orch, orchSession, { hook_event_name: 'PostToolUse', tool_name: 'Read' }));
  assert.match(ctxText, /Late answer to your question from[\s\S]*→ SQLite/);

  const second = ask(orchSession, 'Ship it?');
  lc.onSessionEnd(orchSession.tabId, orchSession, 'exit');
  assert.strictEqual(lc.discard(second).ok, true);
  const last = ownerLog(run()).pop();
  assert.deepStrictEqual({ kind: last.kind, late: last.late, discarded: last.discarded }, { kind: 'form', late: true, discarded: true });
  assert.match(last.text, /^\(discarded\)[\s\S]*Q: Ship it\?/);
});

test('late answer: a worker not running — queued in its inbox, the owner told, taken at its next start; an idle worker\'s is an owner follow-up', async (t) => {
  const ctx = await openOrchestrator(t, { isolation: 'none' });
  const { orch, orchSession, mgr, run } = ctx;
  const { lc, ask } = lateAsks(ctx);
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'brief A' });
  const ws = mgr.sessions.get(w.tabId);
  const askId = ask(ws);
  ws.running = false;
  lc.sweep();
  assert.strictEqual(lc.expiredInfo(askId).reason, 'session no longer running');
  const r = lc.sendLate(askId, LATE_ANSWER);
  assert.deepStrictEqual({ how: r.how, to: r.to }, { how: 'queued-not-running', to: w.worker });
  assert.match(r.message, /^No session is running at .*: the late answer is queued for its next start\.$/);
  ws.running = true;   // it is back (a restart)
  assert.match(ctxOf(hook(orch, ws, { hook_event_name: 'SessionStart', source: 'startup' })), /Late answer to your question from[\s\S]*→ SQLite/);

  const again = ask(ws, 'Ship it?');
  lc.onHook(ws.instanceId, { hook_event_name: 'PostToolUseFailure', tool_name: 'mcp__integrated__vista-AskUserQuestion', tool_use_id: 'toolu_9', is_interrupt: true });
  assert.strictEqual(lc.expiredInfo(again).reason, 'tool call interrupted');
  assert.strictEqual(lc.sendLate(again, [{ id: 'q', question: 'Ship it?', answer: 'Friday' }]).how, 'submitted');
  const prompt = mgr.submits.filter(x => x.tabId === w.tabId).pop().data;
  assert.match(prompt, /^Late answer to your question from/);
  hook(orch, ws, { hook_event_name: 'UserPromptSubmit', prompt });
  const ups = run().workers.find(x => x.name === w.worker).followUps || [];
  const lateUps = ups.filter(u => /Late answer/.test(u.text));
  assert.deepStrictEqual(lateUps.map(u => [u.from, /→ SQLite/.test(u.text), /→ Friday/.test(u.text)]), [['owner', true, false], ['owner', false, true]], 'each recorded once, as the owner\'s');
});

// --- Owner messages across a refresh: none lost, the unanswered ones head the seed ---

// The SDK panel's send (ws sdk:send) into the orchestrator.
const ownerSend = (orch, session, text) => orch.ownerSubmit(session, text, { images: [] });
// A final reply in an SDK orchestrator's transcript (lastReplies reads it).
const sdkReply = (session, text, ts = Date.now()) => fs.appendFileSync(path.join(session.settings.sessionDir, 'transcript.jsonl'),
  JSON.stringify({ ts, ev: { sdk: { type: 'result', result: text } } }) + '\n');

test('owner message typed during a refresh: never into the old session; the fresh orchestrator gets it verbatim; logged once', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none', engine: 'sdk' });
  orch.refreshOrchestrator(run().runId);
  const text = 'STOP the deploy, the DB migration is wrong\nsee ticket 42';
  const out = ownerSend(orch, orchSession, text);
  assert.strictEqual(out.how, 'queued-refresh');
  assert.ok(!mgr.submits.some(x => x.tabId === orchSession.tabId && x.data.includes('STOP the deploy')), 'not submitted into the old session');
  assert.deepStrictEqual(ownerLog(run()).filter(m => m.text === text).map(m => [m.kind, m.queued]), [['prompt', 'refresh']], 'on the owner log at the send');

  // A pending turn the old session never took in (an SdkSession's queued turn,
  // dropped by its close) is carried over too.
  orchSession.unsentInputs = () => [{ id: 'u-1', text: 'QUEUED WHILE BUSY: also rename the table', at: Date.now() }];
  const fresh = await finishRefresh(orch, mgr, orchSession);
  const first = ctxOf(hook(orch, fresh, { hook_event_name: 'SessionStart', source: 'startup' }));
  assert.ok(first.includes(text), 'the fresh orchestrator receives the text verbatim');
  assert.ok(first.includes('QUEUED WHILE BUSY: also rename the table'));
  const seed = seedOf(fresh);
  assert.match(seed, /^## Unanswered owner messages\n[\s\S]*STOP the deploy, the DB migration is wrong\nsee ticket 42[\s\S]*QUEUED WHILE BUSY/m);
  assert.ok(seed.indexOf('## Unanswered owner messages') < seed.indexOf('## The original request'), 'the first section');
  assert.match(typedInto(mgr, fresh.tabId), /2 owner message\(s\) went unanswered[\s\S]*Handle them first/);
  assert.strictEqual(ownerLog(run()).filter(m => m.text === text).length, 1);
  assert.deepStrictEqual(ownerLog(run()).filter(m => /QUEUED WHILE BUSY/.test(m.text)).map(m => [m.id, m.carried]), [['u-1', true]]);
  // After the swap the owner's text goes straight to the fresh one again.
  assert.strictEqual(ownerSend(orch, fresh, 'next').how, 'submitted');
});

test('owner message sent, refresh before a reply: it heads the seed as unanswered; an answered one does not; logged once at the send', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none', engine: 'sdk' });
  const asked = 'What is the plan for the importer?';
  assert.strictEqual(ownerSend(orch, orchSession, asked).how, 'submitted');
  hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit', prompt: asked });
  await wait(5);
  sdkReply(orchSession, 'The plan: parse, then load.');
  await wait(5);
  const pending = 'ALSO add a CSV export please';
  ownerSend(orch, orchSession, pending);
  hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit', prompt: pending });
  const log = ownerLog(run());
  assert.deepStrictEqual(log.filter(m => m.kind === 'prompt').map(m => m.text), [asked, pending], 'each logged once, at the send');
  assert.strictEqual(log.filter(m => m.kind === 'started').length, 2, 'its turn start is a marker');

  hook(orch, orchSession, { hook_event_name: 'Stop' });   // its turn ends without a reply (interrupted, say)
  orch.refreshOrchestrator(run().runId);
  await wait(5);
  sdkReply(orchSession, 'Notes written. PAUSED');   // the refresh's PAUSED is no answer
  const fresh = await finishRefresh(orch, mgr, orchSession);
  const seed = seedOf(fresh);
  const head = seed.slice(seed.indexOf('## Unanswered owner messages'), seed.indexOf('## The original request'));
  assert.match(head, /ALSO add a CSV export please/);
  assert.doesNotMatch(head, /plan for the importer/);
  assert.match(typedInto(mgr, fresh.tabId), /1 owner message\(s\) went unanswered[\s\S]*Handle them first/);
  assert.strictEqual(orch.describeRun(run()).unansweredOwner, 1);
});

// --- Watch: a worker blocked on a finished peer; an owner message left unanswered ---

const MIN = 60000;
const watchEvents = (run) => run.events.filter(e => e.kind === 'watch');

async function watchSetup(t, opts = {}) {
  const ctx = await openOrchestrator(t, { isolation: 'none', engine: 'sdk', ...opts, setup: { watchCheckMs: 0 } });
  const { orch, orchSession, mgr } = ctx;
  const launch = (title) => {
    const w = orch.launchWorker(orchSession.instanceId, { title, task: 'x' });
    return { ...w, session: mgr.sessions.get(w.tabId), report: (status, summary = 's', open = '') => orch.report(mgr.sessions.get(w.tabId).instanceId, { status, summary, open }) };
  };
  return { ...ctx, launch, watch: (afterMs = 0) => orch.checkWatch({ now: Date.now() + afterMs }), events: () => watchEvents(ctx.run()) };
}

test('watch: a worker blocked on a peer that finished is one action event after WAIT_PEER_MS, then once more after 30 min, then never', async (t) => {
  const { launch, watch, events, run } = await watchSetup(t);
  const a = launch('a');
  const b = launch('b');
  b.report('blocked', `waiting for ${a.worker} to finish the schema`, 'then I migrate');
  await wait(5);
  watch(10 * MIN);
  assert.deepStrictEqual(events(), [], 'the peer has not finished');
  a.report('done', 'schema done');
  watch(2 * MIN);
  assert.deepStrictEqual(events(), [], 'within WAIT_PEER_MS of the peer\'s report');
  watch(4 * MIN);
  assert.strictEqual(events().length, 1);
  assert.strictEqual(events()[0].text, `${b.worker} is blocked on ${a.worker}, which finished 4 min ago: message ${b.worker} what to do.`);
  assert.ok(!events()[0].quiet, 'it wakes the orchestrator');
  assert.strictEqual(events()[0].worker, null);

  watch(10 * MIN);
  watch(29 * MIN);
  assert.strictEqual(events().length, 1, 'within the cooldown');
  watch(35 * MIN);
  assert.strictEqual(events().length, 2, 'repeated once after 30 min');
  watch(70 * MIN);
  watch(200 * MIN);
  assert.strictEqual(events().length, 2, 'never a third time');
  assert.ok(run().workers.length === 2);
});

test('watch: the peer is found by id too; a peer closed counts; negatives: peer running or busy again, worker busy, peer not named, not blocked', async (t) => {
  const { launch, watch, events, orch, orchSession, run } = await watchSetup(t);
  const a = launch('a');
  const b = launch('b');
  const c = launch('c');
  const id = (w) => run().workers.find(x => x.name === w.worker).id;
  b.report('blocked', `waiting for ${id(a)}`);   // by id
  c.report('update', `waiting for ${a.worker}`);   // not blocked
  await wait(5);
  a.session.busy = false;
  a.report('update', 'still going');
  watch(10 * MIN);
  assert.deepStrictEqual(events(), [], 'peer still running (last report update)');
  a.report('done', 'done');
  a.session.busy = true;   // resumed and working again
  watch(10 * MIN);
  assert.deepStrictEqual(events(), [], 'peer busy again');
  a.session.busy = false;
  b.session.busy = true;
  watch(10 * MIN);
  assert.deepStrictEqual(events(), [], 'the blocked worker is busy');
  b.session.busy = false;
  watch(10 * MIN);
  assert.strictEqual(events().length, 1, 'by id once all is quiet');
  assert.match(events()[0].text, new RegExp(`^${b.worker} is blocked on ${a.worker},`));
  assert.ok(!events()[0].text.includes(c.worker + ' is'), 'the update-status worker is not reported');

  // Closed peer.
  const d = launch('d');
  const e = launch('e');
  e.report('blocked', `needs ${d.worker}'s output`);
  await wait(5);
  d.report('done', 'finished');
  orch.closeWorker(orchSession.instanceId, { worker: d.worker });
  watch(20 * MIN);
  assert.ok(events().some(ev => ev.text.includes(`${e.worker} is blocked on ${d.worker}`)));

  // A blocked report that names nobody.
  const f = launch('f');
  f.report('blocked', 'waiting for the owner');
  watch(60 * MIN);
  assert.ok(!events().some(ev => ev.text.includes(`${f.worker} is blocked`)));
});

test('watch: an owner message unanswered for 10 min while the orchestrator is idle — once, again after 30 min; not busy, not answered', async (t) => {
  const { orch, orchSession, watch, events, run } = await watchSetup(t);
  const asked = 'Why is the importer slow?';
  ownerSend(orch, orchSession, asked);
  hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit', prompt: asked });   // the orchestrator is in its turn
  watch(11 * MIN);
  assert.deepStrictEqual(events(), [], 'busy in the turn (run.busy)');
  hook(orch, orchSession, { hook_event_name: 'Stop' });
  orchSession.busy = true;
  watch(11 * MIN);
  assert.deepStrictEqual(events(), [], 'the session is busy');
  orchSession.busy = false;
  watch(5 * MIN);
  assert.deepStrictEqual(events(), [], 'not yet 10 min');
  watch(11 * MIN);
  assert.strictEqual(events().length, 1);
  assert.match(events()[0].text, /^An owner message has been unanswered for 11 min while you are idle \(“Why is the importer slow\?”\): answer it or act on it now\.$/);
  assert.ok(!events()[0].quiet);
  watch(20 * MIN);
  assert.strictEqual(events().length, 1, 'cooldown');
  watch(45 * MIN);
  assert.strictEqual(events().length, 2);
  watch(100 * MIN);
  assert.strictEqual(events().length, 2);

  // Answered: nothing for a later check of a fresh message.
  const second = 'And the exporter?';
  ownerSend(orch, orchSession, second);
  hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit', prompt: second });
  await wait(5);
  sdkReply(orchSession, 'Both are fixed.');
  hook(orch, orchSession, { hook_event_name: 'Stop' });
  const before = events().length;
  watch(200 * MIN);
  assert.strictEqual(events().length, before, 'answered');
  assert.ok(run().watchSent);
});

// A blocked worker on a finished peer and an unanswered owner message, the orchestrator idle.
async function watchBoth(t) {
  const ctx = await watchSetup(t);
  const { orch, orchSession, launch } = ctx;
  const a = launch('a');
  const b = launch('b');
  b.report('blocked', `waiting for ${a.worker}`);
  await wait(5);
  a.report('done', 'done');
  ownerSend(orch, orchSession, 'status please');
  hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit', prompt: 'status please' });
  hook(orch, orchSession, { hook_event_name: 'Stop' });
  return { ...ctx, a, b };
}

test('watch: two findings of one pass are one event, one line each', async (t) => {
  const { watch, events, a, b } = await watchBoth(t);
  watch(11 * MIN);
  assert.strictEqual(events().length, 1);
  const lines = events()[0].text.split('\n');
  assert.strictEqual(lines.length, 2);
  assert.match(lines[0], new RegExp(`^${b.worker} is blocked on ${a.worker}, which finished 11 min ago`));
  assert.match(lines[1], /^An owner message has been unanswered for 11 min/);
});

test('watch: off while the orchestrator is being refreshed', async (t) => {
  const { orch, watch, events, run } = await watchBoth(t);
  watch(11 * MIN);
  assert.strictEqual(events().length, 1, 'both are found before the refresh');
  const before = run().events.length;
  orch.refreshOrchestrator(run().runId);
  assert.ok(run().refreshing);
  const afterRefresh = run().events.length;
  watch(60 * MIN);
  watch(120 * MIN);
  assert.strictEqual(run().events.length, afterRefresh, 'no event while refreshing, not even the repeat');
  assert.ok(afterRefresh >= before);
});

test('watch: off while the run is pausing', async (t) => {
  const { orch, watch, events, run } = await watchBoth(t);
  orch.pauseRun(run().runId);
  assert.ok(run().pausing || run().paused);
  watch(60 * MIN);
  assert.deepStrictEqual(events(), []);
});

// --- A "blocked" report is earlier news only while the worker works again in a later turn ---

test('blocked report: superseded only while the worker is busy in a turn that began after it; idle again (follow-up or not) it is blocked; a new report counts', async (t) => {
  const { launch, orch, orchSession, run } = await watchSetup(t);
  const b = launch('b');
  const view = () => orch.describeRun(run()).workers.find(x => x.worker === b.worker).lastReport;
  const compact = () => orch.listWorkers(orchSession.instanceId, { detail: 'all' }).detail.find(x => x.worker === b.worker).lastReport;
  const startTurn = () => { b.session.busy = true; b.session.busySince = Date.now(); };   // what the session does at a turn's start
  const endTurn = () => { b.session.busy = false; };

  b.report('blocked', 'need the schema');
  endTurn();
  assert.ok(!view().superseded, 'blocked and idle: still blocked');
  await wait(5);

  // (2) a follow-up alone changes nothing: the worker is idle, nothing delivered it a turn.
  orch.sendMessage(orchSession.instanceId, { to: b.worker, message: 'FYI the schema is in review' });
  assert.ok(!view().superseded, 'idle with a later follow-up: still blocked');
  assert.strictEqual(run().workers[0].followUps.length, 1);

  // (1) it is busy again, in a turn that began after the report.
  startTurn();
  assert.strictEqual(view().superseded, true, 'busy after the report: working, the report is earlier');
  assert.strictEqual(view().status, 'blocked', 'the report itself is kept');
  assert.strictEqual(compact().superseded, true, 'list_workers too');
  assert.strictEqual(run().workers[0].lastReport.superseded, undefined, 'the stored record is not marked');

  // The turn ends without a new report (only a message to the orchestrator): blocked again.
  endTurn();
  assert.ok(!view().superseded, 'idle again without a new report: blocked again');

  // (3) busy, then a new blocked report: that one is current, busy or idle.
  await wait(5);
  startTurn();
  assert.strictEqual(view().superseded, true);
  await wait(5);
  b.report('blocked', 'still need the schema (new)');
  assert.ok(!view().superseded, 'a report made in the running turn is not earlier');
  endTurn();
  assert.ok(!view().superseded, 'idle after the new report: blocked');
  assert.strictEqual(view().summary, 'still need the schema (new)');
});

// --- Smaller orchestrator payloads: list_workers lines, owner_items returns, the RESTART.md cap, `after` a queue id, closeWhenDone ---

// A run with `n` closed workers and `items` open owner items written into run.json (nothing is launched).
function bulkRun(ctx, { n = 100, items = 50, running = 0 } = {}) {
  const r = ctx.run();
  r.ownerItems ||= [];
  const base = r.workerSeq || 0;
  const now = new Date().toISOString();
  for (let i = 1; i <= n; i++) {
    const id = `w${base + i}`;
    const slug = `task-number-${i}-with-a-realistic-title`;
    r.workers.push({
      id, name: `${r.orchestrator}-${id}-${slug}`, title: slug, task: `Brief ${i}. ${'Do the thing and keep going. '.repeat(40)}`, cwd: r.root,
      branch: `orch/${r.runId}/${id}`, worktree: null, sessionDir: path.join(r.runDir, 'sessions', id), launchedAt: now, exitedAt: now, closed: i > running, closedAt: now, ...(i > running ? {} : { exitedAt: null }),
      model: i % 3 ? 'sonnet' : 'opus', area: ['src/**'], base: 'main',
      lastReport: { status: 'done', summary: `Worker ${i} finished the parser change. ${'It touched many files and verified them with the whole suite. '.repeat(8)}`, filesChanged: ['a.js', 'b.js'], verified: 'npm test passes', open: i % 4 ? '' : `open question ${i} ${'x'.repeat(300)}`, at: now },
      landingResult: { outcome: 'landed', report: now, at: now, sha: 'abcdef0123456789', base: 'main' },
    });
  }
  r.workerSeq = base + n;
  for (let i = 1; i <= items; i++) {
    r.ownerItems.push({ id: `o${i}`, what: `Owner item number ${i}: decide something`, why: `Because the worker needs it. ${'More reasoning here. '.repeat(15)}`, kind: i % 2 ? 'decision' : 'action', options: i % 2 ? ['yes', 'no', 'later'] : undefined, recommended: i % 2 ? 'yes' : undefined, worker: r.workers[0]?.name || null, at: now, state: 'open', key: `k${i}` });
  }
  r.ownerSeq = items;
  fs.writeFileSync(path.join(r.runDir, 'run.json'), JSON.stringify(r));
}

test('list_workers: short by default (one line per worker, closed ones too, under 15K for 100 workers); detail gives the full entries of exactly those', async (t) => {
  const ctx = await openOrchestrator(t, { isolation: 'none' });
  const { orch, orchSession } = ctx;
  const w1 = orch.launchWorker(orchSession.instanceId, { title: 'live', task: 'x' });
  bulkRun(ctx, { n: 100, items: 5 });
  const out = orch.listWorkers(orchSession.instanceId);
  const text = JSON.stringify(out);
  assert.ok(text.length < 15000, `100+ workers listed in ${text.length} chars`);
  assert.strictEqual(out.workers.length, 101, 'every worker, the closed ones too');
  assert.ok(out.workers.every(l => typeof l === 'string' && !l.includes('\n')), 'one line each');
  assert.ok(out.workers.some(l => l.startsWith(`${w1.worker} | `)), 'the running one');
  const closed = out.workers.find(l => l.includes('task-number-7-with'));
  assert.match(closed, /\| closed \| sonnet \| done: Worker 7 finished the parser change\./);
  assert.match(closed, /\| landed$/);
  assert.strictEqual(out.counts.closed, 100);
  assert.strictEqual(out.openOwnerItems, 5);
  assert.strictEqual(out.maxWorkers, 5);
  assert.ok(!('ownerItems' in out) && !JSON.stringify(out).includes('Because the worker needs it'), 'no item bodies');
  assert.ok(!text.includes('Do the thing and keep going'), 'no briefs');

  // detail: the full entries of exactly those workers.
  const one = orch.listWorkers(orchSession.instanceId, { detail: ['w8', w1.worker, 'w999'] });
  assert.strictEqual(one.workers, undefined);
  assert.deepStrictEqual(one.detail.map(d => d.id), ['w8', 'w1']);
  assert.ok(one.detail[0].brief && one.detail[0].todo && one.detail[0].cwd, 'the full entry, a closed worker too');
  assert.deepStrictEqual(one.notFound, ['w999']);
  assert.deepStrictEqual(orch.listWorkers(orchSession.instanceId, { detail: 'open' }).detail.map(d => d.id), ['w1'], 'open: running or paused only');
  assert.strictEqual(orch.listWorkers(orchSession.instanceId, { detail: 'all' }).detail.length, 101);
  assert.throws(() => orch.listWorkers(orchSession.instanceId, { detail: [' '] }), /detail must name workers/);
});

test('owner_items: add, resolve, drop and reorder return only what changed and openCount; ids resolves or drops several at once; list is the full list', async (t) => {
  const ctx = await openOrchestrator(t, { isolation: 'none' });
  const { orch, orchSession } = ctx;
  bulkRun(ctx, { n: 3, items: 50 });
  const tool = (args) => orch.ownerItems(orchSession.instanceId, args);
  assert.ok(JSON.stringify(tool({ action: 'list' })).length > 15000, 'the full list is long');
  assert.strictEqual(tool({ action: 'list' }).openCount, 50);

  const added = tool({ action: 'add', items: [{ what: 'A new one', key: 'new' }] });
  assert.deepStrictEqual([added.added, added.openCount, added.items.map(i => i.id)], [1, 51, ['o51']]);
  assert.ok(JSON.stringify(added).length < 500);
  const one = tool({ action: 'resolve', id: 'o2', answer: 'ok' });
  assert.deepStrictEqual(one.resolved.map(i => [i.id, i.state]), [['o2', 'done']]);
  assert.strictEqual(one.openCount, 50);
  assert.strictEqual(one.ownerItems, undefined);
  assert.ok(JSON.stringify(one).length < 500);

  // Batch: ids; the same answer for each, a bad id is reported and the rest are done.
  const batch = tool({ action: 'resolve', ids: ['o1', 'o3', 'o2', 'nope'], answer: 'fine' });
  assert.deepStrictEqual(batch.resolved.map(i => i.id), ['o1', 'o3']);
  assert.deepStrictEqual(batch.errors.map(e => e.id), ['o2', 'nope']);
  assert.match(batch.errors[0].error, /already done/);
  assert.strictEqual(batch.openCount, 48);
  const dropped = tool({ action: 'drop', ids: ['o4', 'o6', 'o8'] });
  assert.deepStrictEqual(dropped.dropped.map(i => i.id), ['o4', 'o6', 'o8']);
  assert.strictEqual(dropped.openCount, 45);
  assert.deepStrictEqual(ctx.run().ownerItems.filter(i => i.state === 'dropped').map(i => i.id), ['o4', 'o6', 'o8'], 'saved');
  assert.throws(() => tool({ action: 'drop', ids: ['o4'] }), /already dropped/);
  assert.throws(() => tool({ action: 'drop', ids: [] }), /needs `id` or `ids`/);
  assert.strictEqual(tool({ action: 'drop', id: 'o10' }).dropped[0].id, 'o10', 'id still works');

  const re = tool({ action: 'reorder', order: ['o20', 'o19'] });
  assert.deepStrictEqual(re.order.slice(0, 3), ['o20', 'o19', 'o5']);
  assert.strictEqual(re.openCount, 44);
  assert.strictEqual(tool({ action: 'list' }).ownerItems.length, 44 + 7, 'open ones, then the latest resolved');
});

test('RESTART.md: held near 30 KB for a 100-worker run; sidecars list what they hold; the unanswered owner words and the resume note are whole', async (t) => {
  const ctx = await openOrchestrator(t, { isolation: 'none' });
  const { orch, orchSession, mgr, run } = ctx;
  const p = (prompt) => hook(orch, orchSession, { hook_event_name: 'UserPromptSubmit', prompt });
  for (let i = 0; i < 30; i++) p(`Owner message ${i} ${'blah '.repeat(20)}`);
  hook(orch, orchSession, { hook_event_name: 'Stop' });
  p(`Unanswered request START ${'z'.repeat(5000)} END-OF-UNANSWERED`);
  const live = orch.launchWorker(orchSession.instanceId, { title: 'live', task: `LIVE BRIEF ${'b'.repeat(800)}` });
  bulkRun(ctx, { n: 100, items: 50 });
  const r = run();
  const seq0 = r.events.at(-1)?.seq || 0;
  for (let i = 0; i < 200; i++) r.events.push({ seq: seq0 + i + 1, at: new Date().toISOString(), kind: 'report', text: `event ${i} ${'detail '.repeat(60)}`, worker: null });
  r.delivered = r.events.at(-1).seq;
  fs.writeFileSync(path.join(r.runDir, 'run.json'), JSON.stringify(r));
  const resume = `RESUME NOTE START ${'important state '.repeat(300)} RESUME NOTE END`;
  writeResume(orchSession, resume);
  orch.writeSeed(run(), { reason: 'paused' });
  const dir = orchSession.settings.sessionDir;
  const seed = fs.readFileSync(path.join(dir, 'RESTART.md'), 'utf8');
  assert.ok(seed.length < 31000, `RESTART.md is ${seed.length} chars`);
  assert.ok(seed.includes('END-OF-UNANSWERED') && seed.includes(`Unanswered request START ${'z'.repeat(5000)}`), 'unanswered words whole');
  assert.ok(seed.includes('RESUME NOTE START') && seed.includes('RESUME NOTE END'), 'the resume note whole');
  for (const [name, what] of [['RESTART-owner.md', /original request in full, every owner message verbatim/], ['RESTART-events.md', /every event since the last refresh/], ['RESTART-workers.md', /every worker in full/]]) {
    assert.ok(fs.existsSync(path.join(dir, name)), `${name} written`);
    assert.match(seed, new RegExp(`${name} — .*${what.source}`), `RESTART.md lists ${name} with a line`);
  }
  assert.ok(fs.readFileSync(path.join(dir, 'RESTART-owner.md'), 'utf8').includes('Owner message 3 '), 'the whole history is in the sidecar');
  assert.ok(fs.readFileSync(path.join(dir, 'RESTART-events.md'), 'utf8').includes('event 0 '));
  const workers = fs.readFileSync(path.join(dir, 'RESTART-workers.md'), 'utf8');
  assert.ok(workers.includes('Worker 50 finished the parser change'), 'a closed worker in the sidecar');
  // Workers: open ones in full, closed ones one line each.
  assert.ok(seed.includes(`### \`${live.worker}\` (w1) — `) && seed.includes('LIVE BRIEF'), 'the running worker has its block');
  const closedLines = seed.split('\n').filter(l => /^- `[^`]*-w\d+-task-number-\d+/.test(l));
  assert.strictEqual(closedLines.length, 100, 'one line per closed worker');
  assert.ok(!seed.includes('Brief 50.'), 'no closed worker brief');

  // A small run keeps one file: no sidecars, and the stale ones are removed.
  fs.writeFileSync(path.join(dir, 'RESTART-events.md'), 'stale');
  const small = await openOrchestrator(t, { isolation: 'none' });
  fs.writeFileSync(path.join(small.orchSession.settings.sessionDir, 'RESTART-events.md'), 'stale');
  small.orch.writeSeed(small.run(), {});
  assert.ok(!fs.existsSync(path.join(small.orchSession.settings.sessionDir, 'RESTART-events.md')), 'a stale sidecar is removed');
  assert.ok(fs.statSync(path.join(small.orchSession.settings.sessionDir, 'RESTART.md')).size < 5000);
});

test('refresh prompt: list_workers is called for the short lines and detail', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  orch.refreshOrchestrator(run().runId);
  hook(orch, orchSession, { hook_event_name: 'Stop' });
  const fresh = await finishRefresh(orch, mgr, orchSession);
  assert.match(typedInto(mgr, fresh.tabId), /2\. Call list_workers \(one short line per worker, closed ones too; list_workers\(\{ detail: \["<address>", …\] \}\)/);
});

test('launch queue: `after` accepts a queued launch id; it waits until that one started and landed', async (t) => {
  const { orch, orchSession, mgr, launch, run, events } = await landingRun(t);
  const ws = Array.from({ length: 4 }, (_, i) => launch(`f${i}`));    // 5 slots, 4 used
  const a = launch('a');                                              // the 5th
  const qa = orch.launchWorker(orchSession.instanceId, { title: 'qa', task: 'second', area: ['x'] });
  assert.strictEqual(qa.queued, true);
  const qb = orch.launchWorker(orchSession.instanceId, { title: 'qb', task: 'third', area: ['y'], after: [qa.id] });
  assert.deepStrictEqual([qb.queued, qb.waitingFor], [true, [`queued launch ${qa.id} to start and finish`]]);
  assert.deepStrictEqual(run().queue.find(e => e.id === qb.id).after, [qa.id]);
  assert.deepStrictEqual(orch.listWorkers(orchSession.instanceId).queue.find(q => q.id === qb.id).after, [qa.id]);
  assert.throws(() => orch.launchWorker(orchSession.instanceId, { title: 'x', task: 'x', after: ['q99'] }), /after: no queued launch q99/);

  // A slot frees: qa starts, but qb still waits (qa has not landed).
  exitWorker(mgr, orch, a.tabId);
  const started = run().workers.find(w => w.title === 'qa');
  assert.ok(started, 'qa started');
  assert.strictEqual(started.queueId, qa.id);
  assert.deepStrictEqual(run().queue.map(e => e.id), [qb.id]);
  assert.deepStrictEqual(orch.listWorkers(orchSession.instanceId).queue[0].waitingFor, [`${started.name} to land`]);
  // Free another slot: still not started, qa has not reported.
  exitWorker(mgr, orch, ws[0].tabId);
  assert.strictEqual(run().queue.length, 1, 'waits for qa to finish, not just to start');

  // After it started, `after: [qa id]` maps to the worker.
  const later = orch.launchWorker(orchSession.instanceId, { title: 'later', task: 'x', after: [qa.id] });
  assert.strictEqual(later.queued, true);
  assert.deepStrictEqual(run().queue.find(e => e.id === later.id).after, [started.id]);

  // qa lands: qb starts.
  const qaSession = mgr.sessions.get([...mgr.sessions.values()].find(s => s.settings.name === started.name).tabId);
  commitAll(started.cwd, { 'qa.txt': 'qa' });
  orch.report(qaSession.instanceId, { status: 'done', summary: 'qa did it' });
  await orch.landingOf(started.name);
  assert.ok(events('landed').length >= 1);
  assert.ok(run().workers.some(w => w.title === 'qb'), 'qb started once qa landed');
  assert.ok(run().workers.some(w => w.title === 'later'));

  // A cancelled queued dependency is an event; the launch keeps waiting.
  const q1 = orch.launchWorker(orchSession.instanceId, { title: 'c1', task: 'x' });
  const q2 = orch.launchWorker(orchSession.instanceId, { title: 'c2', task: 'x', after: [q1.id] });
  assert.ok(q1.queued && q2.queued);
  orch.cancelLaunch(orchSession.instanceId, { id: q1.id });
  assert.deepStrictEqual(orch.listWorkers(orchSession.instanceId).queue.find(q => q.id === q2.id).waitingFor, [`queued launch ${q1.id} (cancelled)`]);
  exitWorker(mgr, orch, ws[1].tabId);
  assert.ok(queueEvents(run()).some(e => new RegExp(`queued launch ${q2.id} \\(c2\\) waits on queued launch ${q1.id} which was cancelled`).test(e.text)), 'a cancelled dependency is an event');
  assert.ok(run().queue.some(e => e.id === q2.id), 'it keeps waiting');
});

test('launch_cli closeWhenDone: closed automatically only when idle, done, landed and clean; never blocked, failed, busy, dirty or not landed; off by default', async (t) => {
  const { orch, orchSession, mgr, repo, launch, done, run } = await landingRun(t);
  orch.setRunMaxWorkers(run().runId, 10);
  const L = (title, flag = true) => {
    const w = orch.launchWorker(orchSession.instanceId, { title, task: 'x', ...(flag ? { closeWhenDone: true } : {}) });
    return { ...w, session: mgr.sessions.get(w.tabId) };
  };
  const rec = (w) => run().workers.find(x => x.name === w.worker);
  const sweep = () => { const x = L('sweeper', false); orch.report(x.session.instanceId, { status: 'update', summary: 'tick' }); };   // any report pumps the queue and so sweeps
  assert.strictEqual(rec(L('flagged')).closeWhenDone, true, 'recorded on the worker');
  assert.strictEqual(rec(L('plain', false)).closeWhenDone, undefined, 'off by default');
  assert.throws(() => orch.launchWorker(orchSession.instanceId, { title: 'r', task: 'x', host: 'nohost', closeWhenDone: true }), /./);

  const landed = L('landed'), plain = L('plain2', false), failed = L('failed'), blocked = L('blocked'), busy = L('busy');
  for (const w of [landed, plain, busy]) commitAll(w.cwd, { [`${w.worker.slice(-6)}.txt`]: 'x' });
  busy.session.busy = true;
  await done(plain);
  await done(busy);
  orch.report(failed.session.instanceId, { status: 'failed', summary: 'no' });
  orch.report(blocked.session.instanceId, { status: 'blocked', summary: 'need x' });
  assert.ok(!rec(landed).closed, 'not done yet');
  await done(landed);
  assert.strictEqual(rec(landed).closed, true, 'done + landed + idle + clean: closed');
  assert.strictEqual(rec(landed).autoClosed.for, 'closeWhenDone');
  assert.ok(run().events.some(e => e.kind === 'closed' && /closed automatically \(closeWhenDone/.test(e.text)));
  assert.ok(mgr.closed.length >= 1);
  sweep();
  for (const [w, why] of [[plain, 'no flag'], [failed, 'failed'], [blocked, 'blocked'], [busy, 'busy']]) assert.ok(!rec(w).closed, `${why}: not closed`);
  assert.strictEqual(rec(busy).landingResult.outcome, 'landed', 'landed, yet still busy');

  // Its turn ends, but its worktree is dirty: it stays; clean, the Stop hook's delayed sweep closes it.
  fs.writeFileSync(path.join(busy.cwd, 'junk.txt'), 'x');
  busy.session.busy = false;
  sweep();
  assert.ok(!rec(busy).closed, 'dirty worktree: not closed');
  fs.rmSync(path.join(busy.cwd, 'junk.txt'));
  hook(orch, busy.session, { hook_event_name: 'Stop' });
  await waitFor(() => rec(busy).closed, { what: 'the idle, landed, clean worker closed after its Stop', timeout: 5000 });

  // Not landed (a conflict): never closed.
  const nl = L('conflict');
  commitAll(nl.cwd, { 'f.txt': 'one\nTWO-worker\nthree\n' });
  commitAll(repo, { 'f.txt': 'one\nTWO-owner\nthree\n' });
  await done(nl);
  assert.strictEqual(rec(nl).landingResult.outcome, 'not landed');
  sweep();
  assert.ok(!rec(nl).closed, 'not landed: stays open');
});

test('launch_cli closeWhenDone without a worktree: closed on a done report once idle', async (t) => {
  const { orch, orchSession, mgr, run } = await openOrchestrator(t, { isolation: 'none' });
  const w = orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'x', closeWhenDone: true });
  const s = mgr.sessions.get(w.tabId);
  orch.report(s.instanceId, { status: 'blocked', summary: 'wait' });
  assert.ok(!run().workers[0].closed);
  orch.report(s.instanceId, { status: 'done', summary: 'ok' });
  assert.strictEqual(run().workers[0].closed, true);
});

test('the cards: "hard" marks a sub-task, defects go back to their author, early objection, output discipline; length budget', () => {
  const { orchestratorCard, workerCard, WORKER_AGENTS } = require('../src/orchestration');
  const run = { runId: 'abc123', orchestrator: 'orch-abc123', runDir: '/tmp/run' };
  // Lengths of the cards before this change (+600 chars allowed); +900 for
  // the worker-models paragraph of group D (Claude and agy choices).
  const oldOrch = { worktree: 6844, none: 6404 };
  const oldWorker = { branch: 4694, shared: 4349 };
  for (const isolation of ['worktree', 'none']) {
    const o = orchestratorCard({ ...run, isolation });
    assert.ok(o.length <= oldOrch[isolation] + 600 + 900, `orchestrator card ${isolation}: ${o.length}`);
    assert.match(o, /"hard" in a brief marks a SUB-TASK for the architect, never a whole task/);
    assert.match(o, /it works in its main thread and delegates mechanical steps \(runner\) and surveys \(explorer\) downward/);
    assert.match(o, /A defect or follow-up in a worker's own deliverable goes back to that worker with resume_worker \("continue" if its context is under ~150k tokens, else "fresh"\), not to a new worker/);
    assert.match(o, /`closeWhenDone: true` closes a worker once it is done, landed and clean/);
    assert.match(o, /or `closeWhenDone` at launch/);
    assert.match(o, /`after` \(workers or queue ids\) orders them/);
    assert.match(o, /`list_workers` is one short line per worker; `detail: \[worker\]` gives the paths/);
    assert.match(o, /`list` once, not after each change \(the others return only what changed; resolve and drop take `ids`\)/);
    assert.match(o, /more than 3 workers, send the owner a 5-line plan with a cost estimate as a message \(not an owner item\) and go on without waiting/);
    assert.match(o, /"smallest useful slice" and a "not worth building" list/);
    assert.ok(!/goes straight to the architect/.test(o));
  }
  for (const [kind, worker, max] of [['branch', { name: 'orch-abc123-w1', cwd: '/tmp/w', branch: 'b', base: 'main' }, oldWorker.branch], ['shared', { name: 'orch-abc123-w1', cwd: '/tmp/w' }, oldWorker.shared]]) {
    const w = workerCard(run, worker);
    assert.ok(w.length <= max + 600, `worker card ${kind}: ${w.length}`);
    assert.match(w, /Never hand your whole task to the architect; only a sub-task marked "hard" goes to it\. A hard whole task is yours: work in your main thread, delegate mechanical steps to runner, surveys to explorer/);
    assert.ok(!/goes straight to the architect/.test(w));
    assert.match(w, /clip command output \(`\| tail -40`, grep\), read big files in slices, batch independent tool calls in one turn, send multi-file surveys to parallel explorers and long builds or gate runs to runner/);
    assert.match(w, /aim under ~150k/);
    assert.match(w, /If the task looks unnecessary, mismatched to the use case, more complex than needed, or a simpler route exists, say so in one message to the orchestrator, then continue with the part that is safe either way/);
  }
  assert.match(WORKER_AGENTS.architect.prompt, /You get a sub-task marked hard/);
});

test('the report tool description matches the worker card: no "started" report', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'orchestrator-mcp.js'), 'utf8');
  assert.ok(!/Call it when you start/.test(src));
  assert.match(src, /name: "report"[^]*?never to say you started or for progress/);
  assert.match(src, /defect or follow-up in this worker's own deliverable use continue while its context is under ~150k tokens/);
  assert.match(src, /Launch with closeWhenDone to skip this call/);
});

test('describeRun: an agy member\'s apiCost (API-equivalent, billed cost 0) comes from its session folder\'s transcript', async (t) => {
  const { orch, orchSession, run } = await openOrchestrator(t, { isolation: 'none' });
  orch.launchWorker(orchSession.instanceId, { title: 'a', task: 'brief A' });
  const dir = run().workers[0].sessionDir;
  assert.ok(dir);
  assert.ok(!('apiCost' in orch.describeRun(run()).workers[0]), 'no transcript, no figure');
  fs.mkdirSync(dir, { recursive: true });
  const line = (sessId, apiUsd) => JSON.stringify({ sessId, ts: 1, ev: { platform: { kind: 'status', state: 'idle', costUsd: 0, apiUsd } } }) + '\n';
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), line('s1', 0.02) + line('s1', 0.0635));
  const d = orch.describeRun(run()).workers[0];
  assert.ok(Math.abs(d.apiCost - 0.0635) < 1e-12, `apiCost ${d.apiCost}`);
  assert.ok(!d.cost, 'the billed cost stays 0');
  assert.ok(Math.abs(orch.listWorkers(orchSession.instanceId, { detail: 'all' }).detail[0].apiCost - 0.0635) < 1e-12, 'list_workers detail carries it');
});
