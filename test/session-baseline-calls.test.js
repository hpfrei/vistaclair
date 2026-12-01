// bin/session-baseline.js: tool runs (a file under tools/ of the launch directory), tool calls
// per model call and the returns after over 60 minutes idle, on one small transcript fixture.
//
//   node --test test/session-baseline-calls.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { measureRun, aggregate } = require('../bin/session-baseline');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const MIN = 60000;
const T0 = 1800000000000;
// One transcript line: a model call is split over several lines with the same message id.
const msg = (sess, id, minute, usage, blocks, extra = {}) => JSON.stringify({
  sessId: sess, runId: 'x', ts: T0 + minute * MIN,
  ev: { sdk: { type: 'assistant', parent_tool_use_id: null, ...extra, message: { id, content: blocks, usage: { input_tokens: 1, cache_read_input_tokens: usage[0], cache_creation_input_tokens: usage[1] } } } },
}) + '\n';
const bash = (id, command) => ({ type: 'tool_use', id, name: 'Bash', input: { command } });
const other = (id, name) => ({ type: 'tool_use', id, name, input: {} });
const text = { type: 'text', text: 'ok' };

test('tool runs, tool calls per model call and returns after a long idle', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vistaclair-calls-')));
  dirs.push(root);
  const wt = path.join(root, 'wt1');
  const sessions = path.join(root, 'sessions');
  const orchDir = path.join(sessions, 'orch-r1');
  const wdir = path.join(sessions, 'orch-r1-w1');
  fs.mkdirSync(orchDir, { recursive: true }); fs.mkdirSync(wdir, { recursive: true });

  const worker =
    msg('a', 'm1', 0, [40000, 0], [text]) +
    msg('a', 'm1', 0, [40000, 0], [bash('t1', 'bash tools/check.sh')]) +
    msg('a', 'm1', 0, [40000, 0], [bash('t1', 'bash tools/check.sh')]) +                      // the same call again: once
    msg('a', 'm2', 1, [41000, 0], [other('t2', 'Read'), other('t3', 'Grep')]) +
    msg('a', 'm3', 2, [41500, 0], [text]) +
    msg('a', 'm4', 72, [10000, 41000], [bash('t4', `node ${wt}/tools/sub/r.mjs && ls tools/`)]) +   // 70 min later, cache cold
    msg('a', 'm5', 73, [41000, 100], [bash('t5', 'node /other/tools/y.mjs; cat tools/notes.md')]) +
    msg('a', 'sub', 74, [900000, 0], [bash('t6', 'python3 tools/s.py')], { parent_tool_use_id: 'toolu_sub' }) +   // a sub-agent: a tool run, not a model call
    msg('a', 'm6', 163, [40000, 1500], [text]) +                                              // 90 min later, cache warm: not a return
    msg('a', 'm7', 164, [20000, 0], [text]) +
    msg('a', 'm8', 300, [0, 20000], [text]) +                                                 // long idle but the call before had under 30k
    msg('b', 'n1', 900, [0, 50000], [text]);                                                  // another session: no call before it
  fs.writeFileSync(path.join(wdir, 'transcript.jsonl'), worker);
  fs.writeFileSync(path.join(orchDir, 'transcript.jsonl'), msg('o', 'o1', 0, [1000, 0], [bash('u1', `bash ${root}/tools/z.sh`)]));
  const runDir = path.join(root, 'run');
  fs.mkdirSync(runDir);
  fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({
    runId: 'r1', runDir, root, orchestrator: 'orch-r1', orchestratorDir: orchDir, sessionsRoot: sessions, createdAt: '2026-01-01T00:00:00Z',
    workers: [{ id: 'w1', name: 'orch-r1-w1', sessionDir: wdir, cwd: wt, launchedAt: '2026-01-01T01:00:00Z', costUsd: 1 }],
  }));

  const m = measureRun(runDir, { repo: root });
  // tool runs: check.sh, r.mjs (absolute path of the launch directory), s.py (sub-agent), the orchestrator's z.sh
  assert.strictEqual(m.toolRuns, 4);
  // main-thread model calls: worker m1..m8 + n1 (9) and the orchestrator's o1; the sub-agent's is none
  assert.strictEqual(m.modelCalls, 10);
  // calls with a tool: m1 (1), m2 (2), m4 (1), m5 (1), o1 (1)
  assert.strictEqual(m.toolCalls, 6);
  assert.strictEqual(m.toolCallsInCalls, 5);
  assert.strictEqual(m.singleToolCalls, 4);
  assert.strictEqual(m.idleReturns, 1);
  assert.strictEqual(m.idleRewritten, 41000);

  const g = aggregate([m]);
  assert.strictEqual(g.toolRuns, 4);
  assert.strictEqual(g.toolCallsPerCall, 6 / 5);
  assert.strictEqual(g.singleToolShare, 4 / 5);
  assert.strictEqual(g.idleReturns, 1);
  assert.strictEqual(g.idleRewrittenTokens, 41000);

  const out = spawnSync('node', [path.join(__dirname, '..', 'bin', 'session-baseline.js'), '--run', runDir, '--repo', root], { encoding: 'utf8' }).stdout;
  assert.match(out, /tool runs \(a file under tools\/\)\s+4\n/);
  assert.match(out, /tool calls per model call\s+1\.20 over 6 tool calls in the model calls that use a tool; 80% carry exactly one/);
  assert.match(out, /returns after over 60 min idle\s+1, 41k tokens re-written/);
});
