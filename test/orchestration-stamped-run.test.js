// A run record that carries a `method` field (run.json of a run made while a second session method existed, and
// its worker's `method` record) still loads: at the server's start (createOrchestration over the saved sessions),
// in the run list, and when the run's tab opens it (describeRun, GET /run's answer). The record is never rewritten
// by reading it. Fixture: test/fixtures/run-with-method.json.
//
//   node --test test/orchestration-stamped-run.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CORE = path.join(__dirname, '..');
const FIXTURE = path.join(__dirname, 'fixtures', 'run-with-method.json');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
function tmpDir(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

// The fixture placed in a launch directory's runs directory, with one saved orchestrator session stamped with it.
function world() {
  const root = tmpDir('vistaclair-stamped-root-');
  const dataHome = tmpDir('vistaclair-stamped-home-');
  const sessions = path.join(dataHome, 'data', 'sessions');
  const raw = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  const runDir = path.join(root, '.orchestrator', raw.runId);
  const text = fs.readFileSync(FIXTURE, 'utf8').replaceAll('@RUNDIR@', runDir).replaceAll('@ROOT@', root).replaceAll('@SESSIONS@', sessions);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'run.json'), text);
  const orchDir = path.join(sessions, raw.orchestrator);
  fs.mkdirSync(orchDir, { recursive: true });
  fs.writeFileSync(path.join(orchDir, 'TODO.md'), '| id | description | depends on | status |\n|----|----|----|----|\n| 1 | the wall | | doing |\n');
  const saved = [{
    id: '00000000-0000-4000-8000-000000000001', cwd: orchDir, title: 'Orchestrator', startedAt: Date.parse(raw.createdAt),
    settings: { engine: 'sdk', orchestration: { runId: raw.runId, runDir, role: 'orchestrator', name: raw.orchestrator } },
  }];
  const mgr = {
    sessions: new Map(),
    nextTabId: () => 'tab-x',
    get: () => null,
    getByInstanceId: () => null,
    listSaved: () => saved,
    findSaved: (id) => saved.find((e) => e.id === id) || null,
    forgetSaved() {},
    broadcastTabs() {},
    noteSessionState() {},
  };
  const { createOrchestration } = require('../src/orchestration');
  const orch = createOrchestration({
    mgr, pendingQuestions: new Map(), coreRoot: CORE, dataHome, broadcaster: { broadcast() {} },
    credentials: () => ({ apiKey: false, subscription: true }), models: () => [],
  });
  return { orch, runId: raw.runId, runDir, text };
}

test('a run record with a method field loads at start, in the run list and in its tab', () => {
  const { orch, runId, runDir, text } = world();

  const list = orch.listRuns();
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].runId, runId);
  assert.strictEqual(list[0].workerCount, 1);
  assert.strictEqual(list[0].state, 'paused');

  const d = orch.describeRunById(runId);
  assert.ok(d, 'describeRunById answers');
  assert.strictEqual(d.runId, runId);
  assert.match(d.todo, /TODO\.md$/);
  assert.strictEqual(d.workers.length, 1);

  const answer = orch.runAnswer(orch.getRun(runId));
  assert.strictEqual(answer.runId, runId);
  assert.match(answer.todoText, /the wall/);
  assert.ok(Array.isArray(answer.events));

  assert.strictEqual(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'), text, 'reading never rewrites the record');
});
