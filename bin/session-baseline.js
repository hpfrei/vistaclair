#!/usr/bin/env node
'use strict';
// session-baseline: prints the measures of one orchestration run or of every
// run of one app, grouped by session method. Read-only: it reads run.json, the
// transcripts and owner-messages.jsonl, makes no server call and writes nothing
// into a run directory. What each measure reads: docs/session-measures.md.
//
//   node bin/session-baseline.js --run <runDir> | --app <appDir>
//        [--repo <dir>] [--json] [--compare]

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const BAR = 0.20;            // "better" = at least 20 % lower than the current method
const DAY = 86400000;

// Owner messages that ask for the state of things: a short message (at most
// STATUS_MAX_CHARS) that matches. Listed in the output so the owner can check
// each match.
const STATUS_MAX_CHARS = 300;
const STATUS_RE = new RegExp([
  '\\bstatus\\b', '\\bany (news|update)s?\\b', '\\bupdate me\\b',
  '\\bwhere (are|do) we\\b', '\\bhow far\\b', '\\bhow(\'s| is| are) (it|things|the|we)\\b',
  '\\bwhat(\'s| is) (the )?(state|going on|happening)\\b',
  '\\bare you (done|working|still)\\b', '\\bis it done\\b',
  '\\bwie weit\\b', '\\bstand der dinge\\b', '\\b(wie ist|was ist) der stand\\b', '\\baktueller stand\\b',
].join('|'), 'i');

// ---------- reading ----------

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function fileSize(file) {
  try { const st = fs.statSync(file); return st.isFile() ? st.size : 0; } catch { return 0; }
}

// Calls fn(line) for each line of a file, in 1 MB chunks (an orchestrator
// transcript is tens of MB). Missing file: nothing.
function eachLine(file, fn) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return; }
  try {
    const { StringDecoder } = require('string_decoder');
    const dec = new StringDecoder('utf8');
    const buf = Buffer.alloc(1 << 20);
    let rest = '';
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      const parts = (rest + dec.write(buf.subarray(0, n))).split('\n');
      rest = parts.pop();
      for (const l of parts) if (l) fn(l);
    }
    rest += dec.end();
    if (rest) fn(rest);
  } finally { fs.closeSync(fd); }
}

function readJsonl(file) {
  const out = [];
  eachLine(file, (l) => { try { out.push(JSON.parse(l)); } catch { /* skip a torn line */ } });
  return out;
}

// A command that runs a file of the tools store (.cli_sessions/tools/<domain>/<key>);
// a command that starts with a read or file-management tool only names one.
const TOOL_PATH_RE = /\.cli_sessions\/tools\/[\w.-]/;
const NOT_A_RUN_RE = /^\s*(cat|less|head|tail|sed|grep|ls|wc|stat|file|rm|cp|mv|chmod|diff|git)(\s|$)/;
const isToolRun = (b) => b && b.type === 'tool_use' && b.name === 'Bash' && b.input && typeof b.input.command === 'string'
  && TOOL_PATH_RE.test(b.input.command) && !NOT_A_RUN_RE.test(b.input.command);

const ctxOf = (u) => (u ? (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) : 0);

// One transcript: peak and first-call context of the session's own assistant
// messages (a sub-agent's carry parent_tool_use_id), compactions, done reports.
function scanTranscript(file) {
  const r = { exists: fileSize(file) > 0, peak: 0, first: 0, compactions: 0, toolRuns: 0, doneReports: 0, emptyVerified: 0, cost: 0, bySess: {} };
  const seenReports = new Set(), seenToolRuns = new Set();
  eachLine(file, (line) => {
    const isAsst = line.includes('"type":"assistant"');
    const isCompact = line.includes('compact_boundary');
    const isResult = line.includes('"total_cost_usd"');
    if (!isAsst && !isCompact && !isResult) return;
    let o;
    try { o = JSON.parse(line); } catch { return; }
    const s = o && o.ev && o.ev.sdk;
    if (!s) return;
    if (s.type === 'system' && s.subtype === 'compact_boundary') { r.compactions++; return; }
    if (s.type === 'result' && typeof s.total_cost_usd === 'number') {
      const id = o.sessId || '';
      r.bySess[id] = Math.max(r.bySess[id] || 0, s.total_cost_usd);
      return;
    }
    if (s.type !== 'assistant' || !s.message) return;
    const content = Array.isArray(s.message.content) ? s.message.content : [];
    for (const b of content) if (isToolRun(b) && !seenToolRuns.has(b.id)) { seenToolRuns.add(b.id); r.toolRuns++; }
    if (s.parent_tool_use_id) return;
    const c = ctxOf(s.message.usage);
    if (c > 0) { if (!r.first) r.first = c; if (c > r.peak) r.peak = c; }
    for (const b of content) {
      if (b && b.type === 'tool_use' && /report$/.test(b.name || '') && b.input && b.input.status === 'done' && !seenReports.has(b.id)) {
        seenReports.add(b.id);
        r.doneReports++;
        if (!String(b.input.verified || '').trim()) r.emptyVerified++;
      }
    }
  });
  r.cost = Object.values(r.bySess).reduce((a, b) => a + b, 0);
  return r;
}

// ---------- one run ----------

function median(a) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function pct(a, p) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
}

function restartFiles(orchDir, method) {
  if (method === 'new') {
    const files = ['RESTART.md', 'BOARD.md'].map(f => path.join(orchDir, f));
    const dd = path.join(orchDir, 'domains');
    try { for (const f of fs.readdirSync(dd).sort()) if (f.endsWith('.md')) files.push(path.join(dd, f)); } catch { /* none */ }
    return files;
  }
  return ['RESTART.md', 'NOTES.md', 'TODO.md'].map(f => path.join(orchDir, f));
}

function gitCount(repo, since) {
  try {
    const out = execFileSync('git', ['-C', repo, 'rev-list', '--count', `--since=${since}`, 'HEAD', '--', '.'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return parseInt(out.trim(), 10) || 0;
  } catch { return null; }
}

function measureRun(runDir, opts = {}) {
  const runFile = path.join(runDir, 'run.json');
  const run = readJson(runFile);
  if (!run) throw new Error(`cannot read ${runFile}`);
  const method = run.method === 'new' ? 'new' : (run.method || 'current');
  const sessionsRoot = run.sessionsRoot || path.join(path.dirname(path.dirname(path.dirname(runDir))), 'sessions');
  const orchDir = run.orchestratorDir || path.join(sessionsRoot, run.orchestrator || '');
  const workers = Array.isArray(run.workers) ? run.workers : [];

  // transcripts
  const peaks = [], firsts = [];
  let workerCost = 0, workerCompactions = 0, toolRuns = 0, doneReports = 0, emptyVerified = 0, transcripts = 0;
  const dailyCost = {};
  const stamps = [Date.parse(run.createdAt), Date.parse(run.refreshedAt)];
  for (const w of workers) {
    const dir = (w.sessionDir && fs.existsSync(w.sessionDir)) ? w.sessionDir : path.join(sessionsRoot, w.name || '');
    const t = scanTranscript(path.join(dir, 'transcript.jsonl'));
    if (t.exists) transcripts++;
    if (t.peak) peaks.push(t.peak);
    if (t.first) firsts.push(t.first);
    workerCompactions += t.compactions;
    toolRuns += t.toolRuns;
    doneReports += t.doneReports;
    emptyVerified += t.emptyVerified;
    const cost = typeof w.costUsd === 'number' ? w.costUsd : t.cost;
    workerCost += cost;
    const day = String(w.launchedAt || '').slice(0, 10);
    if (day) dailyCost[day] = (dailyCost[day] || 0) + cost;
    stamps.push(Date.parse(w.launchedAt), Date.parse(w.exitedAt), Date.parse(w.closedAt), Date.parse(w.lastReport && w.lastReport.at));
  }
  // the orchestrator's own sessions: the highest total of each session id
  const orch = scanTranscript(path.join(orchDir, 'transcript.jsonl'));
  const totalCost = workerCost + orch.cost;

  const start = Date.parse(run.createdAt);
  const end = Math.max(...stamps.filter(Number.isFinite));
  const days = Math.max(1, (end - start) / DAY);

  // landed commits
  const repo = opts.repo || run.root;
  const commits = repo && run.createdAt ? gitCount(repo, run.createdAt) : null;

  // owner messages
  const messages = readJsonl(path.join(runDir, 'owner-messages.jsonl'));
  const statusMessages = messages
    .filter(m => m.kind === 'prompt' && typeof m.text === 'string' && m.text.length <= STATUS_MAX_CHARS && STATUS_RE.test(m.text))
    .map(m => ({ at: m.at, id: m.id, text: m.text.replace(/\s+/g, ' ').slice(0, 160) }));

  const restartBytes = restartFiles(orchDir, method).reduce((a, f) => a + fileSize(f), 0);
  const events = Array.isArray(run.events) ? run.events : [];
  const workerRestarts = workers.reduce((a, w) => a + (Array.isArray(w.restarts) ? w.restarts.length : (Number(w.restarts) || 0)), 0)
    + events.filter(e => e && e.kind === 'worker-restart').length;

  return {
    runId: run.runId || path.basename(runDir),
    method,
    workers: workers.length,
    transcripts,
    days,
    costUsd: totalCost,
    workerCostUsd: workerCost,
    orchestratorCostUsd: orch.cost,
    dailyWorkerCostUsd: dailyCost,
    commits,
    peaks, firsts,
    restartBytes,
    runJsonBytes: fileSize(runFile),
    refreshes: Number(run.refreshes) || 0,
    workerRestarts,
    compactions: workerCompactions + (orch.exists ? orch.compactions : (Number(run.compactions) || 0)),
    toolRuns: toolRuns + orch.toolRuns,
    doneReports,
    emptyVerified,
    ownerMessages: messages.filter(m => m.kind === 'prompt').length,
    statusMessages,
  };
}

// ---------- groups ----------

function mean(a) { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0; }

function aggregate(runs) {
  const cost = runs.reduce((a, r) => a + r.costUsd, 0);
  const days = runs.reduce((a, r) => a + r.days, 0);
  const known = runs.filter(r => r.commits != null);
  const commits = known.length ? known.reduce((a, r) => a + r.commits, 0) : null;
  const peaks = runs.flatMap(r => r.peaks), firsts = runs.flatMap(r => r.firsts);
  const done = runs.reduce((a, r) => a + r.doneReports, 0);
  const empty = runs.reduce((a, r) => a + r.emptyVerified, 0);
  const sum = (k) => runs.reduce((a, r) => a + r[k], 0);
  return {
    runs: runs.map(r => r.runId),
    workers: sum('workers'),
    days,
    costUsd: cost,
    costPerDay: days ? cost / days : 0,
    commits,
    costPerCommit: commits ? (known.reduce((a, r) => a + r.costUsd, 0) / commits) : null,
    medianPeakContext: median(peaks),
    p90PeakContext: pct(peaks, 0.9),
    firstCallContext: median(firsts),
    restartBytes: mean(runs.map(r => r.restartBytes)),
    runJsonBytes: mean(runs.map(r => r.runJsonBytes)),
    refreshes: sum('refreshes'),
    workerRestarts: sum('workerRestarts'),
    compactions: sum('compactions'),
    toolRuns: sum('toolRuns'),
    toolRunsPerRun: runs.length ? sum('toolRuns') / runs.length : 0,
    doneReports: done,
    emptyVerified: empty,
    statusMessages: runs.flatMap(r => r.statusMessages),
    statusMessagesPerDay: days ? runs.reduce((a, r) => a + r.statusMessages.length, 0) / days : 0,
  };
}

// The measures --compare judges, each "lower is better".
const COMPARED = [
  ['costPerDay', 'cost per day'],
  ['costPerCommit', 'cost per landed commit'],
  ['medianPeakContext', 'median worker peak context'],
  ['p90PeakContext', 'p90 worker peak context'],
  ['firstCallContext', 'context at first model call'],
  ['restartBytes', 'bytes read at an orchestrator restart'],
  ['runJsonBytes', 'size of run.json'],
  ['statusMessagesPerDay', 'status messages per day'],
];

function compare(groups) {
  const cur = groups.current, neu = groups.new;
  if (!cur || !neu) return null;
  const rows = COMPARED.map(([key, label]) => {
    const a = cur[key], b = neu[key];
    if (a == null || b == null || !(a > 0)) return { key, label, current: a, new: b, change: null, passes: null };
    const change = (b - a) / a;
    return { key, label, current: a, new: b, change, passes: change <= -BAR };
  });
  const judged = rows.filter(r => r.passes !== null);
  return { bar: BAR, rows, passesTheBar: judged.length > 0 && judged.every(r => r.passes) };
}

// ---------- output ----------

const fmtUsd = (n) => n == null ? 'n/a' : '$' + n.toFixed(n >= 100 ? 0 : 2);
const fmtTok = (n) => n ? Math.round(n / 1000) + 'k tokens' : '0';
const fmtBytes = (n) => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : Math.round(n) + ' B';
const fmtNum = (n) => (n == null ? 'n/a' : (Number.isInteger(n) ? String(n) : n.toFixed(2)));

function renderGroup(method, g) {
  const L = [];
  const row = (k, v) => L.push('  ' + k.padEnd(42) + v);
  L.push(`Method: ${method}   runs: ${g.runs.join(', ')}   workers: ${g.workers}   days: ${g.days.toFixed(1)}`);
  row('cost, total', fmtUsd(g.costUsd));
  row('cost per day', fmtUsd(g.costPerDay));
  row('cost per landed commit', g.costPerCommit == null ? 'n/a' : `${fmtUsd(g.costPerCommit)} over ${g.commits} commits`);
  row('worker peak context, median', fmtTok(g.medianPeakContext));
  row('worker peak context, p90', fmtTok(g.p90PeakContext));
  row('context at a worker\'s first model call', fmtTok(g.firstCallContext));
  row('bytes read at an orchestrator restart', fmtBytes(g.restartBytes));
  row('size of run.json', fmtBytes(g.runJsonBytes));
  row('refreshes', fmtNum(g.refreshes));
  row('worker restarts', fmtNum(g.workerRestarts));
  row('compactions', fmtNum(g.compactions));
  row('tool runs', `${fmtNum(g.toolRuns)} (${fmtNum(g.toolRunsPerRun)} per run)`);
  row('done reports with an empty "verified"', `${g.emptyVerified} of ${g.doneReports}`);
  row('owner messages asking for status', String(g.statusMessages.length));
  for (const m of g.statusMessages) L.push(`      ${String(m.at || '').slice(0, 16)}  ${m.text}`);
  return L.join('\n');
}

function renderCompare(c) {
  const L = ['Compare: new against current (bar: at least ' + Math.round(c.bar * 100) + ' % lower)'];
  for (const r of c.rows) {
    const verdict = r.passes === null ? 'not judged' : (r.passes ? 'passes the bar' : 'does not pass');
    const ch = r.change == null ? '' : ` (${r.change > 0 ? '+' : ''}${(r.change * 100).toFixed(1)} %)`;
    L.push(`  ${r.label.padEnd(42)}${fmtNum(r.current)} -> ${fmtNum(r.new)}${ch}  ${verdict}`);
  }
  L.push(c.passesTheBar ? 'The new method passes the bar.' : 'The new method does not pass the bar.');
  return L.join('\n');
}

// ---------- main ----------

function runDirsOfApp(appDir) {
  const base = path.join(appDir, '.vistaclair', 'orchestrator');
  let ids = [];
  try { ids = fs.readdirSync(base); } catch { /* none */ }
  return ids.map(i => path.join(base, i)).filter(d => fileSize(path.join(d, 'run.json')) > 0).sort();
}

function parseArgs(argv) {
  const a = { json: false, compare: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--run') a.run = argv[++i];
    else if (k === '--app') a.app = argv[++i];
    else if (k === '--repo') a.repo = argv[++i];
    else if (k === '--json') a.json = true;
    else if (k === '--compare') a.compare = true;
    else if (k === '-h' || k === '--help') a.help = true;
    else throw new Error(`unknown argument ${k}`);
  }
  return a;
}

function baseline(args) {
  const dirs = args.run ? [path.resolve(args.run)] : runDirsOfApp(path.resolve(args.app));
  if (!dirs.length) throw new Error('no run found');
  const runs = dirs.map(d => measureRun(d, { repo: args.repo }));
  const byMethod = {};
  for (const r of runs) (byMethod[r.method] = byMethod[r.method] || []).push(r);
  const groups = {};
  for (const m of Object.keys(byMethod)) groups[m] = aggregate(byMethod[m]);
  const out = { groups };
  if (args.compare) out.compare = compare(groups);
  return out;
}

function main(argv) {
  let args;
  try { args = parseArgs(argv); } catch (e) { console.error(e.message); return 2; }
  if (args.help || (!args.run && !args.app)) {
    console.log('usage: session-baseline --run <runDir> | --app <appDir> [--repo <dir>] [--json] [--compare]');
    return args.help ? 0 : 2;
  }
  let out;
  try { out = baseline(args); } catch (e) { console.error(e.message); return 1; }
  if (args.json) { console.log(JSON.stringify(out, null, 2)); return 0; }
  console.log(Object.keys(out.groups).map(m => renderGroup(m, out.groups[m])).join('\n\n'));
  if (args.compare) {
    console.log('');
    console.log(out.compare ? renderCompare(out.compare) : 'Compare: needs runs of both methods (new and current).');
  }
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { measureRun, aggregate, compare, baseline, STATUS_RE, STATUS_MAX_CHARS, main };
