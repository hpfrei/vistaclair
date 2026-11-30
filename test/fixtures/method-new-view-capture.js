'use strict';
// Captures what the run board and list_workers answer for a run of the current method, for
// test/method-new-view.test.js: GET /api/orchestration/run's answer (runAnswer, or describeRun,
// todoText and events before the view points existed), list_workers in its short form, with
// detail "all" and with detail [<worker id>]. Temp paths, ids, timestamps and UUIDs are replaced
// by placeholders, so the same scenario on the same code gives the same object.
//
//   node test/fixtures/method-new-view-capture.js <coreRoot>   prints the JSON
//   capture(coreRoot)                                           the same, as an object
//
// test/fixtures/method-new-view-current.json was produced once by running this against the tree
// before M6a (git archive of 715881b, node_modules linked): the current method's answers must stay
// byte for byte. Nothing here spawns `claude`: a fake session manager stands in for the PTYs.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { fakeMgr, bus } = require('./method-new-handover-capture');

const TODO = (rows) => `# TODO\n\n| id | description | depends on | status |\n|----|-------------|------------|--------|\n${rows.map((r) => `| ${r.join(' | ')} |`).join('\n')}\n`;

// The run's answers, with the worker's `contextPeak` set when `peak` is given (a number).
async function run(REPO, { peak = null } = {}) {
  const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'm6asnap-'));
  let seq = 0;
  const tmpDir = (p = 'd') => { const d = path.join(BASE, `${p}${++seq}`); fs.mkdirSync(d, { recursive: true }); return fs.realpathSync(d); };
  const mgr = fakeMgr();
  const b = bus();
  const { createOrchestration } = require(path.join(REPO, 'src/orchestration'));
  const { createSessionControl } = require(path.join(REPO, 'src/session-control'));
  const control = createSessionControl({ mgr, broadcaster: b, finalizeDelayMs: 5, interruptSettleMs: 5 });
  const orch = createOrchestration({
    mgr, pendingQuestions: new Map(), coreRoot: REPO, dataHome: tmpDir('home'), broadcaster: b, control,
    credentials: () => ({ apiKey: true, subscription: false }), models: () => [],
    pushDebounceMs: 600000, relayFallbackMs: 40, quietValveMs: 600000,
  });
  const r = await orch.openCli({ cwd: tmpDir('proj'), mode: 'orchestrator', engine: 'cli', isolation: 'none' });
  const orchSession = mgr.sessions.get(r.tabId);
  const stamp = orchSession.settings.orchestration;
  const dir = orchSession.settings.sessionDir;
  const w = orch.launchWorker(orchSession.instanceId, { title: 'alpha', task: 'Build alpha: parse the files.' });
  const ws = mgr.sessions.get(w.tabId);
  fs.writeFileSync(path.join(dir, 'TODO.md'), TODO([['t1', 'Parse files', '', 'doing'], ['t2', 'Write docs', 't1', 'todo']]));
  const wdir = orch.getRun(stamp.runId).workers[0].sessionDir;
  fs.writeFileSync(path.join(wdir, 'TODO.md'), TODO([['a1', 'Open parser', '', 'doing'], ['a2', 'Tests', 'a1', 'todo']]));
  orch.report(ws.instanceId, { status: 'update', summary: 'parser half done' });
  // A second worker whose session has ended: list_workers shows it in its compact form.
  const wb = orch.launchWorker(orchSession.instanceId, { title: 'beta', task: 'Build beta: write the docs.' });
  const bs = mgr.sessions.get(wb.tabId);
  bs.running = false;
  orch.onSessionExit(bs.tabId, bs);
  const wid = orch.getRun(stamp.runId).workers[0].id;
  if (peak != null) {
    const file = path.join(stamp.runDir, 'run.json');
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    doc.workers.find((x) => x.id === wid).contextPeak = peak;
    fs.writeFileSync(file, JSON.stringify(doc, null, 2));
  }

  // GET /run, through the route as the router has it.
  const layer = orch.router().stack.find((l) => l.route?.path === '/run' && l.route.methods.get);
  const answer = await new Promise((resolve) => {
    layer.route.stack[0].handle({ query: { runId: stamp.runId } }, { status() { return this; }, json: resolve });
  });
  const out = {
    run: answer,
    list: orch.listWorkers(orchSession.instanceId),
    listAll: orch.listWorkers(orchSession.instanceId, { detail: 'all' }),
    listOne: orch.listWorkers(orchSession.instanceId, { detail: [wid] }),
  };

  let t = JSON.stringify(out);
  t = t.split(stamp.runId).join('<RUN>');
  t = t.split(BASE).join('<TMP>');
  t = t.split(REPO).join('<REPO>');
  t = t.replace(/\b(orch-)([0-9a-f]{6})\b/g, '$1<RUN>');
  t = t.replace(/\b(orch\/)([0-9a-f]{6})\//g, '$1<RUN>/');
  t = t.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<TS>');
  t = t.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<UUID>');
  t = t.replace(/m6asnap-[A-Za-z0-9]+/g, 'm6asnap-X');
  const parsed = JSON.parse(t);
  fs.rmSync(BASE, { recursive: true, force: true });
  return parsed;
}

// The run's debounce and valve (600000 ms) must not keep the process alive.
async function capture(repo, opts) {
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn, ms, ...a) => { const t = realSetTimeout(fn, ms, ...a); if (ms >= 600000) t.unref?.(); return t; };
  try {
    return await run(repo, opts);
  } finally {
    global.setTimeout = realSetTimeout;
  }
}

module.exports = { capture };

if (require.main === module) {
  const root = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
  capture(root).then((o) => { process.stdout.write(`${JSON.stringify(o, null, 1)}\n`); process.exit(0); }, (e) => { console.error(e); process.exit(1); });
}
