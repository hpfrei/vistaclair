// bin/session-baseline.js: the measures of an orchestration run, per method.
// A fixture app in a temp dir holds two runs (one current, one new), each with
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
const { compare } = require(SCRIPT);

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

  // current method (no `method` in run.json): 3 workers, 70 dollars over 2 days, 2 landed commits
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
    // BOARD.md is not read by the current method
    orchFiles: { 'RESTART.md': 100, 'NOTES.md': 200, 'TODO.md': 50, 'BOARD.md': 999 },
    owner: [
      { at: '2026-01-01T05:00:00Z', kind: 'prompt', id: 'p1', text: "what's the status?" },
      { at: '2026-01-01T06:00:00Z', kind: 'prompt', id: 'p2', text: 'ok thanks, go on' },
      { at: '2026-01-01T07:00:00Z', kind: 'prompt', id: 'p3', text: 'status of the whole thing, in detail: ' + 'x'.repeat(400) },
      { at: '2026-01-01T08:00:00Z', kind: 'started', id: 'p4', text: "what's the status?" },
    ],
  });

  // new method: 1 worker, 10 dollars over 1 day, 2 landed commits
  const x1 = line('x', asst(1, 500, 299)) + line('x', asst(5, 1000, 995))
    + line('x', report('t9', { status: 'done', summary: 's', verified: 'node --test passes' }));
  const neu = makeRun(app, 'new001', {
    method: 'new', createdAt: '2026-02-01T00:00:00.000Z', commitDates: ['2026-02-01T10:00:00Z', '2026-02-01T11:00:00Z'],
    refreshes: 1,
    workers: [{ cost: 6, launchedAt: '2026-02-01T01:00:00Z', exitedAt: '2026-02-02T00:00:00Z', transcript: x1 }],
    orchTranscript: line('s9', result(4)),
    // NOTES.md and TODO.md are not read by the new method
    orchFiles: { 'RESTART.md': 100, 'BOARD.md': 40, 'domains/a.md': 10, 'domains/b.md': 20, 'NOTES.md': 5000, 'TODO.md': 77 },
    owner: [{ at: '2026-02-01T05:00:00Z', kind: 'prompt', id: 'q1', text: 'carry on' }],
  });
  return { app, cur, neu };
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

test('--app --json: every number, per method', () => {
  const { app, cur, neu } = fixtureApp();
  const before = snapshot(path.join(app, '.vistaclair'));
  const r = runCli(['--app', app, '--json', '--compare']);
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepStrictEqual(Object.keys(out.groups).sort(), ['current', 'new']);

  const c = out.groups.current;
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

  const n = out.groups.new;
  assert.deepStrictEqual(n.runs, ['new001']);
  assert.strictEqual(n.days, 1);
  assert.strictEqual(n.costUsd, 10);
  assert.strictEqual(n.costPerDay, 10);
  assert.strictEqual(n.commits, 2);
  assert.strictEqual(n.costPerCommit, 5);
  assert.strictEqual(n.medianPeakContext, 2000);
  assert.strictEqual(n.p90PeakContext, 2000);
  assert.strictEqual(n.firstCallContext, 800);
  assert.strictEqual(n.restartBytes, 170);                         // RESTART.md + BOARD.md + domains/*.md
  assert.strictEqual(n.refreshes, 1);
  assert.strictEqual(n.doneReports, 1);
  assert.strictEqual(n.emptyVerified, 0);
  assert.strictEqual(n.statusMessages.length, 0);

  // the compare: new against current, every measure at least 20 % lower
  assert.strictEqual(out.compare.passesTheBar, true);
  const row = (k) => out.compare.rows.find(x => x.key === k);
  assert.strictEqual(row('costPerDay').passes, true);
  assert.ok(Math.abs(row('costPerDay').change - (-25 / 35)) < 1e-9);
  assert.strictEqual(row('restartBytes').passes, true);
  assert.strictEqual(row('runJsonBytes').passes, true);

  // nothing was written into the app
  assert.deepStrictEqual(snapshot(path.join(app, '.vistaclair')), before);
});

test('--run prints one run as text, with the listed status messages', () => {
  const { cur } = fixtureApp();
  const r = runCli(['--run', cur.runDir]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /Method: current/);
  assert.match(r.stdout, /cost per day\s+\$35\.00/);
  assert.match(r.stdout, /cost per landed commit\s+\$35\.00 over 2 commits/);
  assert.match(r.stdout, /worker peak context, median\s+7k tokens/);
  assert.match(r.stdout, /bytes read at an orchestrator restart\s+350 B/);
  assert.match(r.stdout, /empty "verified"\s+2 of 3/);
  assert.match(r.stdout, /asking for status\s+1\n\s+2026-01-01T05:00\s+what's the status\?/);
  assert.doesNotMatch(r.stdout, /Method: new/);
});

test('--compare in text: the verdict per measure and the overall line', () => {
  const { app } = fixtureApp();
  const r = runCli(['--app', app, '--compare']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /Method: current/);
  assert.match(r.stdout, /Method: new/);
  assert.match(r.stdout, /cost per day\s+35 -> 10 \(-71\.4 %\)\s+passes the bar/);
  assert.match(r.stdout, /The new method passes the bar\./);
});

test('--repo overrides the repository the commits are counted in', () => {
  const { cur, app } = fixtureApp();
  const other = path.join(app, 'other-repo');
  makeRepo(other, ['2026-01-05T10:00:00Z', '2026-01-06T10:00:00Z', '2026-01-07T10:00:00Z', '2026-01-08T10:00:00Z']);
  const out = JSON.parse(runCli(['--run', cur.runDir, '--repo', other, '--json']).stdout);
  assert.strictEqual(out.groups.current.commits, 4);
});

test('the bar: 19 % better does not pass, 20 % does; a worse measure fails the whole', () => {
  const g = (v) => ({ costPerDay: v, costPerCommit: v, medianPeakContext: v, p90PeakContext: v, firstCallContext: v, restartBytes: v, runJsonBytes: v, statusMessagesPerDay: 0 });
  assert.strictEqual(compare({ current: g(100), new: g(81) }).rows[0].passes, false);
  assert.strictEqual(compare({ current: g(100), new: g(80) }).rows[0].passes, true);
  assert.strictEqual(compare({ current: g(100), new: g(80) }).passesTheBar, true);
  const worse = { ...g(50), costPerCommit: 120 };
  const c = compare({ current: g(100), new: worse });
  assert.strictEqual(c.passesTheBar, false);
  assert.strictEqual(c.rows.find(r => r.key === 'costPerCommit').passes, false);
  // a measure that is zero in the current method is not judged
  assert.strictEqual(c.rows.find(r => r.key === 'statusMessagesPerDay').passes, null);
  assert.strictEqual(compare({ current: g(100) }), null);
});

test('errors: unreadable run, no arguments', () => {
  const empty = tmpDir();
  assert.strictEqual(runCli(['--run', empty]).status, 1);
  assert.strictEqual(runCli(['--app', empty]).status, 1);
  assert.strictEqual(runCli([]).status, 2);
  assert.strictEqual(runCli(['--bogus']).status, 2);
});
