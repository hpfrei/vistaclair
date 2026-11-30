'use strict';
// The owner's view and actions of the new session method: what GET /api/orchestration/run adds for
// a run of this method (runView), the dashboard's writes to the board (ownerAction, caller role
// 'owner') and where a run's / worker's state lives (stateRefs). Requires only fs, path and the
// files beside it.
//
//   runView(run, api)           -> { todoText, board, domains }
//   ownerAction(run, body, api) -> the library answer + rendered, or { error[, op, collection, keys] }
//   stateRefs                   -> { run(run, api), worker(run, w), listNote }
//
// api = { launchDirOf(cwd), excludeFromGit(dir), now? }. The launch directory is only
// api.launchDirOf(run.root), never from the body.

const fs = require('fs');
const path = require('path');
const { openRecords, RECORDS_DIR } = require('./records');
const { renderBoard, writeRendered, checkMe } = require('./render');

const NO_DIR = 'the board needs a launch directory; this run\'s root has none (a worktree)';

// The fields each owner action takes (besides `action`).
const OWNER_ACTIONS = Object.freeze({
  row: Object.freeze(['key', 'title', 'owner', 'touches', 'check', 'state', 'task']),
  close_row: Object.freeze(['key', 'look']),
  decision: Object.freeze(['key', 'text', 'source']),
  remove_decision: Object.freeze(['key']),
  remove_entry: Object.freeze(['domain', 'key']),
  looked: Object.freeze(['key']),
});

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const str = (v) => (typeof v === 'string' ? v : '');
const list = (v) => (Array.isArray(v) ? [...v] : []);

const boardFile = (launchDir) => path.join(launchDir, RECORDS_DIR, 'BOARD.md');

function runView(run, api) {
  const launchDir = api.launchDirOf(run.root);
  if (!launchDir) return { todoText: '(no board: this run\'s root has no launch directory)', board: null, domains: [] };
  let records;
  try { records = openRecords(launchDir).read(); } catch (e) {
    return { todoText: `(the board cannot be read: ${e.message})`, board: null, domains: [] };
  }
  const file = boardFile(launchDir);
  let todoText;
  try { todoText = fs.readFileSync(file, 'utf8'); } catch { todoText = renderBoard(records, { name: path.basename(launchDir) }); }
  const board = {
    file,
    rows: records.rows.map((r) => ({
      key: r.key, title: str(r.title), owner: str(r.owner), touches: list(r.touches), check: str(r.check),
      state: str(r.state), task: str(r.task), note: str(r.note), at: str(r.at),
    })),
    decisions: records.decisions.map((d) => ({ key: d.key, text: str(d.text), source: str(d.source), at: str(d.at) })),
    items: records.items.map((i) => ({ key: i.key, question: str(i.question), blocks: list(i.blocks), at: str(i.at) })),
    look: records.look.map((l) => ({ row: l.row, what: str(l.what), closedAt: str(l.closedAt) })),
    note: str(records.orchestratorNote),
  };
  const domains = Object.keys(records.domains).sort().map((name) => {
    const d = records.domains[name];
    return {
      name, area: str(d.area), files: list(d.files), usedAt: str(d.usedAt),
      file: path.join(launchDir, RECORDS_DIR, 'domains', `${name}.md`),
      entries: list(d.entries).map((e) => ({ key: e.key, text: str(e.text), source: str(e.source), at: str(e.at), checkMe: checkMe(e, launchDir) })),
    };
  });
  return { todoText, board, domains };
}

const stateRefs = Object.freeze({
  run(run, api) {
    const launchDir = api.launchDirOf(run.root);
    return { boardFile: launchDir ? boardFile(launchDir) : null };
  },
  worker(run, w) {
    return { domain: (w && w.method && w.method.domain) ?? null, row: (w && w.method && w.method.row) ?? null };
  },
  listNote: 'workers: one line each, "address | state | model | last report | [branch, when not orch/<runId>/<id> |] landing". Full entries (domain and row, brief, cost): list_workers({ detail: ["<address or id>", …] }) or detail "open" (every running or paused worker). A worker\'s state is its row on the board: board { action: "read", key: "<row>" } (task text and its resume note).',
});

// body -> a library op, or { error }.
function opOf(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: `action: one of ${Object.keys(OWNER_ACTIONS).join(', ')}` };
  const action = body.action;
  if (typeof action !== 'string' || !has(OWNER_ACTIONS, action)) return { error: `action: one of ${Object.keys(OWNER_ACTIONS).join(', ')}` };
  const takes = OWNER_ACTIONS[action];
  for (const k of Object.keys(body)) {
    if (k !== 'action' && !takes.includes(k)) return { error: `unknown field "${k}" for ${action} — ${action} takes: ${takes.join(', ')}` };
  }
  const f = {};
  for (const n of takes) if (body[n] !== undefined) f[n] = body[n];
  switch (action) {
    case 'row': return { op: 'row.put', ...f };
    case 'close_row': return { op: 'row.close', ...f };
    case 'decision': return { op: 'decision.put', ...f, source: f.source === undefined ? 'owner' : f.source };
    case 'remove_decision': return { op: 'decision.remove', ...f };
    case 'remove_entry': return { op: 'entry.remove', ...f };
    default: return { op: 'look.remove', row: f.key };
  }
}

const excluded = new Set(); // absolute .cli_sessions dirs already passed to api.excludeFromGit in this process

function ownerAction(run, body, api) {
  try {
    const op = opOf(body);
    if (op.error) return { error: op.error };
    const launchDir = api.launchDirOf(run.root);
    if (!launchDir) return { error: NO_DIR };
    const now = typeof api.now === 'function' ? api.now : () => new Date();
    const res = openRecords(launchDir, { now }).apply(op, { role: 'owner' });
    if (!res.ok) return { error: res.error, op: res.op, collection: res.collection, keys: res.keys };

    const dir = path.join(launchDir, RECORDS_DIR);
    fs.mkdirSync(dir, { recursive: true });
    const abs = path.resolve(dir);
    if (!excluded.has(abs)) {
      api.excludeFromGit(dir);
      excluded.add(abs);
    }
    const { written } = writeRendered(launchDir, { name: path.basename(launchDir) });
    return { ...res, rendered: written };
  } catch (e) {
    return { error: e.message };
  }
}

module.exports = { runView, ownerAction, stateRefs, OWNER_ACTIONS };
