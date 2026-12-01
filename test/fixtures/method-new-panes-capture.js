'use strict';
// Captures what the session panel's `sdk:todo` asks (src/ws/cli-handler.js) answer for sessions of a run
// of the current method and for sessions it keeps no notes of, for test/method-new-view.test.js: the
// orchestrator (TODO.md with two rows, ARCHIVE.md with one finished row, NOTES.md), its worker, a plain
// session that is no run's member (a sessionDir with a TODO.md) and a session id nobody knows. Temp
// paths, ids and UUIDs are replaced by placeholders, so the same scenario on the same code gives the
// same object.
//
//   node test/fixtures/method-new-panes-capture.js <coreRoot>   prints the JSON
//   capture(coreRoot)                                            the same, as an object
//
// test/fixtures/method-new-panes-current.json was produced once by running this against the tree
// before the panes point existed (git archive of 698a41e, node_modules linked): these answers must stay
// byte for byte. Nothing here spawns `claude`: a fake session manager stands in for the PTYs.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { fakeMgr, bus } = require('./method-new-handover-capture');

const TODO = (rows) => `# TODO\n\n| id | description | depends on | status |\n|----|-------------|------------|--------|\n${rows.map((r) => `| ${r.join(' | ')} |`).join('\n')}\n`;

async function run(REPO) {
  const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'panessnap-'));
  let seq = 0;
  const tmpDir = (p = 'd') => { const d = path.join(BASE, `${p}${++seq}`); fs.mkdirSync(d, { recursive: true }); return fs.realpathSync(d); };
  const mgr = fakeMgr();
  // As src/cli-sessions.js has them.
  mgr.getBySessId = (id) => { for (const s of mgr.sessions.values()) if (s.sessId === id) return s; return null; };
  mgr.sessionDirOf = (id) => { const live = mgr.getBySessId(id); return live ? live.getSettings().sessionDir || null : mgr.findSaved(id)?.settings?.sessionDir || null; };
  const b = bus();
  const { createOrchestration } = require(path.join(REPO, 'src/orchestration'));
  const { createSessionControl } = require(path.join(REPO, 'src/session-control'));
  const { handleMessage } = require(path.join(REPO, 'src/ws/cli-handler'));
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
  fs.writeFileSync(path.join(dir, 'ARCHIVE.md'), '| t0 | Set up the repo | | done |\n');
  fs.writeFileSync(path.join(dir, 'NOTES.md'), '# Notes\n\nSome notes.\n\n## Resume\n\nContinue with t2.\n');
  const wdir = orch.getRun(stamp.runId).workers[0].sessionDir;
  fs.writeFileSync(path.join(wdir, 'TODO.md'), TODO([['a1', 'Open parser', '', 'doing'], ['a2', 'Tests', 'a1', 'todo']]));
  fs.writeFileSync(path.join(wdir, 'NOTES.md'), 'Worker notes.\n');
  // A simple session: no run's member, its folder holds a TODO.md.
  const plainDir = tmpDir('plain');
  fs.writeFileSync(path.join(plainDir, 'TODO.md'), TODO([['p1', 'Plain row', '', 'done']]));
  const plain = mgr.launchSession('tab-plain', { cwd: tmpDir('plaincwd'), settings: { sessionDir: plainDir } });

  const bc = { cliSessionManager: mgr, orchestration: orch };
  const ask = (sessId) => {
    const out = [];
    handleMessage({ readyState: 1, send: (s) => out.push(JSON.parse(s)) }, { type: 'sdk:todo', sessId }, bc);
    return out;
  };
  const out = {
    orchestrator: ask(orchSession.sessId),
    worker: ask(ws.sessId),
    plain: ask(plain.sessId),
    unknown: ask(crypto.randomUUID()),
  };

  let t = JSON.stringify(out);
  t = t.split(stamp.runId).join('<RUN>');
  t = t.split(BASE).join('<TMP>');
  t = t.split(REPO).join('<REPO>');
  t = t.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<TS>');
  t = t.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<UUID>');
  const parsed = JSON.parse(t);
  fs.rmSync(BASE, { recursive: true, force: true });
  return parsed;
}

// The run's debounce and valve (600000 ms) must not keep the process alive.
async function capture(repo) {
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn, ms, ...a) => { const t = realSetTimeout(fn, ms, ...a); if (ms >= 600000) t.unref?.(); return t; };
  try {
    return await run(repo);
  } finally {
    global.setTimeout = realSetTimeout;
  }
}

module.exports = { capture };

if (require.main === module) {
  const root = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
  capture(root).then((o) => { process.stdout.write(`${JSON.stringify(o, null, 1)}\n`); process.exit(0); }, (e) => { console.error(e); process.exit(1); });
}
