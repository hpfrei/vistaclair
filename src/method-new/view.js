'use strict';
// The owner's view and actions of the new session method: what GET /api/orchestration/run adds for
// a run of this method (runView), the dashboard's writes to the board (ownerAction, caller role
// 'owner') and where a run's / worker's state lives (stateRefs). Requires only fs, path and the
// files beside it.
//
//   runView(run, api)           -> { todoText, board, domains }
//   ownerAction(run, body, api) -> the library answer + rendered, or { error[, op, collection, keys] }
//   stateRefs                   -> { run(run, api), worker(run, w), listNote }
//   panes(run, { role, worker }, api) -> { rows, notes, empty: { todo, notes } } (the session panel's TODO / NOTES)
//
// api = { launchDirOf(cwd), excludeFromGit(dir), now?, stateChanged?(run) }. The launch directory is only
// api.launchDirOf(run.root), never from the body.

const fs = require('fs');
const path = require('path');
const { openRecords, RECORDS_DIR, noteFromText } = require('./records');
const { renderBoard, writeRendered, checkMe } = require('./render');

const NO_DIR = 'the board needs a launch directory; this run\'s root has none (a worktree)';

// The fields each owner action takes (besides `action`).
const OWNER_ACTIONS = Object.freeze({
  row: Object.freeze(['key', 'title', 'owner', 'touches', 'check', 'state', 'task']),
  close_row: Object.freeze(['key', 'look']),
  decision: Object.freeze(['key', 'text', 'source']),
  remove_decision: Object.freeze(['key']),
  remove_entry: Object.freeze(['domain', 'key']),
  remove_tool: Object.freeze(['domain', 'key']),
  remove_domain_note: Object.freeze(['domain', 'key']),
  looked: Object.freeze(['key']),
});

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const str = (v) => (typeof v === 'string' ? v : '');
const list = (v) => (Array.isArray(v) ? [...v] : []);

// A script tool whose stored file is not a regular file.
function toolGone(t) {
  if (!t || t.kind !== 'script') return false;
  try { return fs.statSync(t.where).isFile() !== true; } catch { return true; }
}
const toolView = (t) => ({ key: t.key, what: str(t.what), run: str(t.run), kind: str(t.kind), where: str(t.where), at: str(t.at), checkMe: toolGone(t) });
const toolBullet = (t) => `- **${t.key}** ${str(t.what)} — \`${str(t.run)}\`${toolGone(t) ? ' — check me' : ''}`;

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
    tools: list(records.tools).map(toolView),
  };
  const domains = Object.keys(records.domains).sort().map((name) => {
    const d = records.domains[name];
    return {
      name, area: str(d.area), files: list(d.files), usedAt: str(d.usedAt),
      file: path.join(launchDir, RECORDS_DIR, 'domains', `${name}.md`),
      tools: list(d.tools).map(toolView),
      notes: list(d.notes).map((n) => ({
        key: n.key, text: str(n.text), from: noteFromText(n.from), fromDomain: str(n.from && n.from.domain), fromRow: str(n.from && n.from.row), at: str(n.at),
      })),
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
    case 'remove_domain_note': return { op: 'dnote.remove', ...f };
    case 'remove_tool': return { op: 'tool.remove', key: f.key, ...(typeof f.domain === 'string' && f.domain ? { domain: f.domain } : {}) };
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
    if (typeof api.stateChanged === 'function') api.stateChanged(run);
    return { ...res, rendered: written };
  } catch (e) {
    return { error: e.message };
  }
}

const oneLine = (v) => str(v).replace(/\s+/g, ' ').trim();
const clip = (t, n) => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t);
const day = (iso) => str(iso).slice(0, 10);
const paren = (...xs) => { const t = xs.map(str).filter(Boolean).join(', '); return t ? ` (${t})` : ''; };

// A board row as a TODO row of the panel. The state stays first: the panel colours by the status prefix.
function paneRow(r) {
  const note = oneLine(r.note);
  const state = str(r.state);
  return {
    id: r.key,
    description: str(r.title),
    dependsOn: [str(r.owner), ...list(r.touches).filter((t) => t !== r.owner)].filter(Boolean).join(', '),
    status: note ? `${state} — ${clip(note, 200)}` : state,
  };
}

// The TODO and NOTES panes of a session of a run: this method keeps no TODO.md / NOTES.md, its state is the board.
function panes(run, { role, worker } = {}, api) {
  const launchDir = api.launchDirOf(run.root);
  const gone = (why) => ({ rows: [], notes: '', empty: { todo: why, notes: why } });
  if (!launchDir) return gone('No board: this run\'s root has no launch directory.');
  let records;
  try { records = openRecords(launchDir).read(); } catch (e) { return gone(`The board cannot be read: ${e.message}`); }

  if (role === 'worker') {
    const key = worker && worker.method && worker.method.row;
    const domain = worker && worker.method && worker.method.domain;
    const row = key ? records.rows.find((r) => r.key === key) : null;
    const parts = [];
    if (row) {
      const head = [`## Row ${row.key}: ${str(row.title)}`];
      if (str(row.check)) head.push(`Check: ${str(row.check)}`);
      parts.push(head.join('\n\n'));
      if (str(row.task).trim()) parts.push(`### Task\n\n${str(row.task).trim()}`);
      if (str(row.note).trim()) parts.push(`### Note\n\n${str(row.note).trim()}`);
    }
    const d = domain && has(records.domains, domain) ? records.domains[domain] : null;
    if (d) {
      const lines = [`## Domain ${domain}`];
      if (str(d.area).trim()) lines.push(str(d.area).trim());
      const entries = list(d.entries).map((e) => `- **${e.key}** ${str(e.text)}${paren(e.source)}${checkMe(e, launchDir) ? ' — check me' : ''}`);
      const tools = list(d.tools).map(toolBullet);
      parts.push(lines.join('\n\n') + (entries.length ? `\n\n${entries.join('\n')}` : '') + (tools.length ? `\n\n### Tools\n\n${tools.join('\n')}` : ''));
      const notes = list(d.notes).map((n) => `- **${n.key}** ${str(n.text)} (from ${noteFromText(n.from)}, ${day(n.at)})`);
      if (notes.length) parts.push(`### Notes left for your domain (settle each before you close your row)\n\n${notes.join('\n')}`);
    }
    return {
      rows: row ? [paneRow(row)] : [],
      notes: parts.join('\n\n'),
      empty: {
        todo: key ? `Row ${key} is not open on the board (closed or removed).` : 'This session has no board row.',
        notes: 'No row text or domain entries on the board yet.',
      },
    };
  }

  const sections = [];
  if (str(records.orchestratorNote).trim()) sections.push(`## Orchestrator note\n\n${str(records.orchestratorNote).trim()}`);
  if (list(records.tools).length) sections.push(`## Your tools\n\n${list(records.tools).map(toolBullet).join('\n')}`);
  if (records.decisions.length) {
    sections.push(`## Decisions in force\n\n${records.decisions.map((x) => `- **${x.key}** ${str(x.text)}${paren(x.source, day(x.at))}`).join('\n')}`);
  }
  if (records.items.length) {
    sections.push(`## Owner items\n\n${records.items.map((i) => `- **${i.key}** ${str(i.question)}${list(i.blocks).length ? ` (blocks: ${list(i.blocks).join(', ')})` : ''}`).join('\n')}`);
  }
  if (records.look.length) {
    sections.push(`## To look at\n\n${records.look.map((l) => `- **${l.row}** ${str(l.what)}${day(l.closedAt) ? ` (closed ${day(l.closedAt)})` : ''}`).join('\n')}`);
  }
  return {
    rows: records.rows.map(paneRow),
    notes: sections.join('\n\n'),
    empty: {
      todo: 'No open rows on the board.',
      notes: 'No orchestrator note, decisions, owner items or rows to look at on the board yet.',
    },
  };
}

module.exports = { runView, ownerAction, stateRefs, panes, OWNER_ACTIONS };
