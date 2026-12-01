// bin/session-baseline.js, the "tool runs" measure: Bash commands in the
// transcripts that run a file of the tools store (.cli_sessions/tools/).
//
//   node --test test/session-baseline-tool-runs.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'bin', 'session-baseline.js');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const line = (sdk) => JSON.stringify({ sessId: 's1', runId: 'x', ts: 1, ev: { sdk } }) + '\n';
const use = (id, name, input, parent = null) => line({
  type: 'assistant', parent_tool_use_id: parent,
  message: { content: [{ type: 'tool_use', id, name, input }], usage: { input_tokens: 1, cache_read_input_tokens: 1, cache_creation_input_tokens: 1 } },
});
const bash = (id, command, parent) => use(id, 'Bash', { command }, parent);

function makeRun(transcript) {
  const app = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vistaclair-toolruns-')));
  dirs.push(app);
  const runDir = path.join(app, '.vistaclair', 'orchestrator', 'r1');
  const sessions = path.join(app, '.vistaclair', 'sessions');
  const sessionDir = path.join(sessions, 'w1');
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'transcript.jsonl'), transcript);
  fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({
    runId: 'r1', orchestrator: 'orch', orchestratorDir: path.join(sessions, 'orch'), sessionsRoot: sessions,
    createdAt: '2026-01-01T00:00:00Z', workers: [{ id: 'w1', name: 'w1', sessionDir, launchedAt: '2026-01-01T00:00:00Z', costUsd: 0 }],
  }));
  return runDir;
}

const run = (runDir, ...extra) => spawnSync(process.execPath, [SCRIPT, '--run', runDir, ...extra], { encoding: 'utf8' });

const transcript = [
  bash('t1', '/x/.cli_sessions/tools/api/build --fast'),
  bash('t2', 'node .cli_sessions/tools/_orchestrator/status'),
  bash('t2', 'node .cli_sessions/tools/_orchestrator/status'),            // same tool_use id: once
  bash('t3', '  .cli_sessions/tools/api/test', 'toolu_parent'),            // a sub-agent's run counts
  bash('r1', 'cat /x/.cli_sessions/tools/api/build'),                     // a read
  bash('r2', 'git log -- .cli_sessions/tools/api/build'),                 // management
  bash('r3', 'ls .cli_sessions/tools/'),                                  // no file segment, a read
  bash('n1', 'npm test'),                                                 // no store path
  use('n2', 'Read', { file_path: '/x/.cli_sessions/tools/api/build' }),   // not Bash
  use('n3', 'Write', { command: '.cli_sessions/tools/api/build' }),       // not Bash
].join('');

test('tool runs counts store runs once each, reads and other tools not', () => {
  const runDir = makeRun(transcript);
  const out = JSON.parse(run(runDir, '--json').stdout);
  assert.strictEqual(out.groups.current.toolRuns, 3);
  assert.strictEqual(out.groups.current.toolRunsPerRun, 3);
});

test('the text output has a "tool runs" line', () => {
  const text = run(makeRun(transcript)).stdout;
  assert.match(text, /^ {2}tool runs +3 \(3 per run\)$/m);
});

test('a run without any prints 0 and the sub-agent line does not change the peak', () => {
  const runDir = makeRun(bash('n1', 'npm test'));
  assert.match(run(runDir).stdout, /^ {2}tool runs +0 \(0 per run\)$/m);
  assert.strictEqual(JSON.parse(run(runDir, '--json').stdout).groups.current.toolRuns, 0);
  const sub = JSON.parse(run(makeRun(bash('t3', '.cli_sessions/tools/a/b', 'p')), '--json').stdout).groups.current;
  assert.strictEqual(sub.toolRuns, 1);
  assert.strictEqual(sub.medianPeakContext, 0);
});
