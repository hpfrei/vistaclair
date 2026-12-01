// bin/session-baseline.js: the measures of an orchestration run, and of every run of an app pooled.
// A fixture app in a temp dir holds two runs (the second's run.json carries a `method` field), each with
// its own git repo, worker transcripts, an orchestrator transcript and owner
// messages; every number the script prints is asserted here.
//
//   node --test test/session-baseline.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'bin', 'session-baseline.js');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function tmpDir() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vistaclair-baseline-')));
  dirs.push(d);
  return d;
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const line = (sessId, sdk) => JSON.stringify({ sessId, runId: 'x', ts: 1, ev: { sdk } }) + '\n';
const asst = (in_, cr, cc, extra = {}) => ({
  type: 'assistant', parent_tool_use_id: null,
  message: { content: [], usage: { input_tokens: in_, cache_read_input_tokens: cr, cache_creation_input_tokens: cc } }, ...extra,
});
const report = (id, input) => ({
  type: 'assistant', parent_tool_use_id: null,
  message: { content: [{ type: 'tool_use', id, name: 'mcp__orchestrator__report', input }], usage: { input_tokens: 1, cache_read_input_tokens: 1, cache_creation_input_tokens: 1 } },
});
const compactBoundary = { type: 'system', subtype: 'compact_boundary' };
const result = (total) => ({ type: 'result', subtype: 'success', total_cost_usd: total });

function git(cwd, args, date) {
  execFileSync('git', args, {
    cwd, stdio: 'ignore',
    env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  });
}

function makeRepo(dir, dates) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q'], dates[0]);
  dates.forEach((d, i) => {
    write(path.join(dir, `f${i}.txt`), String(i));
    git(dir, ['add', '.'], d);
    git(dir, ['commit', '-q', '-m', `c${i}`], d);
  });
}

// One run: the run directory, the orchestrator directory and the workers' directories.
function makeRun(app, id, spec) {
  const runDir = path.join(app, '.vistaclair', 'orchestrator', id);
  const sessions = path.join(app, '.vistaclair', 'sessions');
  const orchDir = path.join(sessions, `orch-${id}`);
  const repo = path.join(app, `repo-${id}`);
  makeRepo(repo, spec.commitDates);

  const workers = spec.workers.map((w, i) => {
    const name = `orch-${id}-w${i + 1}`;
    const sessionDir = path.join(sessions, name);
    write(path.join(sessionDir, 'transcript.jsonl'), w.transcript);
    return { id: `w${i + 1}`, name, sessionDir, launchedAt: w.launchedAt, exitedAt: w.exitedAt, costUsd: w.cost, ...(w.extra || {}) };
  });

  const run = {
    runId: id, runDir, root: repo, orchestrator: `orch-${id}`, orchestratorDir: orchDir, sessionsRoot: sessions,
    createdAt: spec.createdAt, refreshes: spec.refreshes, refreshedAt: spec.createdAt, compactions: 0,
    workers, events: spec.events || [], pad: 'x'.repeat(spec.pad || 0),
  };
  if (spec.method) run.method = spec.method;
  write(path.join(runDir, 'run.json'), JSON.stringify(run));
  write(path.join(runDir, 'owner-messages.jsonl'), spec.owner.map(o => JSON.stringify(o)).join('\n') + '\n');
  write(path.join(orchDir, 'transcript.jsonl'), spec.orchTranscript);
  for (const [f, n] of Object.entries(spec.orchFiles)) write(path.join(orchDir, f), 'a'.repeat(n));
  return { runDir, repo };
}

function fixtureApp() {
  const app = tmpDir();

  // the first run: 3 workers, 70 dollars over 2 days, 2 landed commits
  const w1 = line('a', asst(2, 1000, 500)) + line('a', asst(10, 5000, 2000))
    + line('a', asst(900000, 900000, 900000, { parent_tool_use_id: 'toolu_sub' }))   // a sub-agent: not the worker's own context
    + line('a', compactBoundary)
    + line('a', report('t1', { status: 'done', summary: 's', verified: 'npm test passes' }))
    + line('a', report('t1', { status: 'done', summary: 's', verified: '' }))         // the same tool call twice: counted once
    + line('a', report('t2', { status: 'done', summary: 's', verified: '   ' }))
    + line('a', report('t3', { status: 'blocked', summary: 's' }));
  const w2 = line('b', asst(1, 800, 199)) + line('b', asst(3, 2000, 997))
    + line('b', report('t4', { status: 'done', summary: 's' }));
  const w3 = line('c', asst(0, 1500, 500)) + line('c', asst(5, 8000, 995));
  const cur = makeRun(app, 'cur001', {
    createdAt: '2026-01-01T00:00:00.000Z', commitDates: ['2025-12-31T12:00:00Z', '2026-01-01T10:00:00Z', '2026-01-02T10:00:00Z'],
    refreshes: 3, pad: 2000,
    events: [{ kind: 'worker-restart', worker: 'x' }, { kind: 'report' }],
    workers: [
      { cost: 10, launchedAt: '2026-01-01T01:00:00Z', exitedAt: '2026-01-02T00:00:00Z', transcript: w1 },
      { cost: 20, launchedAt: '2026-01-01T02:00:00Z', exitedAt: '2026-01-02T12:00:00Z', transcript: w2, extra: { restarts: 1 } },
      { cost: 30, launchedAt: '2026-01-02T01:00:00Z', exitedAt: '2026-01-03T00:00:00Z', transcript: w3 },
    ],
    orchTranscript: line('s1', result(5)) + line('s1', result(8)) + line('s1', compactBoundary) + line('s2', result(2)),
    orchFiles: { 'RESTART.md': 100, 'NOTES.md': 200, 'TODO.md': 50 },
    owner: [
      { at: '2026-01-01T05:00:00Z', kind: 'prompt', id: 'p1', text: "what's the status?" },
      { at: '2026-01-01T06:00:00Z', kind: 'prompt', id: 'p2', text: 'ok thanks, go on' },
      { at: '2026-01-01T07:00:00Z', kind: 'prompt', id: 'p3', text: 'status of the whole thing, in detail: ' + 'x'.repeat(400) },
      { at: '2026-01-01T08:00:00Z', kind: 'started', id: 'p4', text: "what's the status?" },
    ],
  });

  // the second run (a record with a `method` field): 1 worker, 10 dollars over 1 day, 2 landed commits
  const x1 = line('x', asst(1, 500, 299)) + line('x', asst(5, 1000, 995))
    + line('x', report('t9', { status: 'done', summary: 's', verified: 'node --test passes' }));
  const two = makeRun(app, 'two001', {
    method: 'new', createdAt: '2026-02-01T00:00:00.000Z', commitDates: ['2026-02-01T10:00:00Z', '2026-02-01T11:00:00Z'],
    refreshes: 1,
    workers: [{ cost: 6, launchedAt: '2026-02-01T01:00:00Z', exitedAt: '2026-02-02T00:00:00Z', transcript: x1 }],
    orchTranscript: line('s9', result(4)),
    orchFiles: { 'RESTART.md': 100, 'NOTES.md': 40, 'TODO.md': 30 },
    owner: [{ at: '2026-02-01T05:00:00Z', kind: 'prompt', id: 'q1', text: 'carry on' }],
  });
  return { app, cur, two };
}

function snapshot(dir) {
  const out = {};
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else { const st = fs.statSync(p); out[p] = `${st.size}:${st.mtimeMs}`; }
    }
  })(dir);
  return out;
}

function runCli(args) {
  const r = spawnSync('node', [SCRIPT, ...args], { encoding: 'utf8' });
  return r;
}

test('--run --json: every number of one run', () => {
  const { app, cur } = fixtureApp();
  const before = snapshot(path.join(app, '.vistaclair'));
  const r = runCli(['--run', cur.runDir, '--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  const c = JSON.parse(r.stdout);

  assert.deepStrictEqual(c.runs, ['cur001']);
  assert.strictEqual(c.workers, 3);
  assert.strictEqual(c.days, 2);                                   // 2026-01-01 to the last worker exit, 2026-01-03
  assert.strictEqual(c.costUsd, 70);                               // 60 for the workers + 8 + 2 for the orchestrator sessions
  assert.strictEqual(c.costPerDay, 35);
  assert.strictEqual(c.commits, 2);                                // the commit before createdAt is not counted
  assert.strictEqual(c.costPerCommit, 35);
  assert.strictEqual(c.medianPeakContext, 7010);                   // peaks 7010, 3000, 9000 (sub-agent excluded)
  assert.strictEqual(c.p90PeakContext, 9000);
  assert.strictEqual(c.firstCallContext, 1502);                    // firsts 1502, 1000, 2000
  assert.strictEqual(c.restartBytes, 350);                         // RESTART.md + NOTES.md + TODO.md
  assert.strictEqual(c.runJsonBytes, fs.statSync(path.join(cur.runDir, 'run.json')).size);
  assert.strictEqual(c.refreshes, 3);
  assert.strictEqual(c.workerRestarts, 2);                         // restarts: 1 on a worker + one worker-restart event
  assert.strictEqual(c.compactions, 2);                            // one in a worker, one in the orchestrator
  assert.strictEqual(c.doneReports, 3);                            // t1 once, t2, t4; the blocked one is not a done
  assert.strictEqual(c.emptyVerified, 2);                          // t1 repeated is not counted again, so: t2 and t4
  assert.deepStrictEqual(c.statusMessages.map(m => m.id), ['p1']); // only a short owner prompt that asks
  assert.strictEqual(c.statusMessagesPerDay, 0.5);


  // nothing was written into the app
  assert.deepStrictEqual(snapshot(path.join(app, '.vistaclair')), before);
});

test('--app --json: every run pooled, also one whose run.json carries a method', () => {
  const { app, two } = fixtureApp();
  const before = snapshot(path.join(app, '.vistaclair'));
  const r = runCli(['--app', app, '--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  const p = JSON.parse(r.stdout);
  assert.deepStrictEqual(p.runs, ['cur001', 'two001']);
  assert.strictEqual(p.workers, 4);
  assert.strictEqual(p.days, 3);
  assert.strictEqual(p.costUsd, 80);
  assert.strictEqual(p.costPerDay, 80 / 3);
  assert.strictEqual(p.commits, 4);
  assert.strictEqual(p.costPerCommit, 20);
  assert.strictEqual(p.medianPeakContext, 5005);                   // peaks 2000, 3000, 7010, 9000
  assert.strictEqual(p.p90PeakContext, 9000);
  assert.strictEqual(p.firstCallContext, 1251);                    // firsts 800, 1000, 1502, 2000
  assert.strictEqual(p.restartBytes, 260);                         // the mean of 350 and 170
  assert.strictEqual(p.runJsonBytes, (fs.statSync(path.join(app, '.vistaclair', 'orchestrator', 'cur001', 'run.json')).size + fs.statSync(path.join(two.runDir, 'run.json')).size) / 2);
  assert.strictEqual(p.refreshes, 4);
  assert.strictEqual(p.doneReports, 4);
  assert.strictEqual(p.emptyVerified, 2);
  assert.deepStrictEqual(p.statusMessages.map(m => m.id), ['p1']);
  assert.strictEqual(p.statusMessagesPerDay, 1 / 3);

  // nothing was written into the app
  assert.deepStrictEqual(snapshot(path.join(app, '.vistaclair')), before);
});

test('--run prints one run as text, with the listed status messages', () => {
  const { cur } = fixtureApp();
  const r = runCli(['--run', cur.runDir]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Runs: cur001   workers: 3   days: 2\.0/);
  assert.match(r.stdout, /cost per day\s+\$35\.00/);
  assert.match(r.stdout, /cost per landed commit\s+\$35\.00 over 2 commits/);
  assert.match(r.stdout, /worker peak context, median\s+7k tokens/);
  assert.match(r.stdout, /bytes read at an orchestrator restart\s+350 B/);
  assert.match(r.stdout, /empty "verified"\s+2 of 3/);
  assert.match(r.stdout, /asking for status\s+1\n\s+2026-01-01T05:00\s+what's the status\?/);
});

test('--repo overrides the repository the commits are counted in', () => {
  const { cur, app } = fixtureApp();
  const other = path.join(app, 'other-repo');
  makeRepo(other, ['2026-01-05T10:00:00Z', '2026-01-06T10:00:00Z', '2026-01-07T10:00:00Z', '2026-01-08T10:00:00Z']);
  const out = JSON.parse(runCli(['--run', cur.runDir, '--repo', other, '--json']).stdout);
  assert.strictEqual(out.commits, 4);
});

test('errors: unreadable run, no arguments', () => {
  const empty = tmpDir();
  assert.strictEqual(runCli(['--run', empty]).status, 1);
  assert.strictEqual(runCli(['--app', empty]).status, 1);
  assert.strictEqual(runCli([]).status, 2);
  assert.strictEqual(runCli(['--bogus']).status, 2);
  assert.strictEqual(runCli(['--app', empty, '--compare']).status, 2);
});
