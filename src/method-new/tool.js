'use strict';
// The `board` MCP tool of the new session method: one tool that reads and writes the board of the
// launch directory (`.cli_sessions/records.json`, see records.js) and renders it (render.js).
// Requires only fs, path and the two files beside it.
//
//   tools(run, role)                              -> [BOARD_TOOL] for the orchestrator and a worker
//   callTool(run, caller, name, args, api)        -> a JSON-able answer ({ error } on a refusal)
//
// caller = { role, worker }; api = { launchDirOf(cwd), excludeFromGit(dir), addOwnerItems(run, items), now? }.
// The launch directory is only api.launchDirOf(run.root), never from args.

const fs = require('fs');
const path = require('path');
const { openRecords, RECORDS_DIR } = require('./records');
const { renderBoard, renderDomain, writeRendered, unusedDomains } = require('./render');

const UNUSED_DOMAIN_WEEKS = 8; // a domain idle this long is offered to the owner for removal

const ACTIONS = Object.freeze(['read', 'row', 'close_row', 'decision', 'domain', 'entry', 'item', 'remove', 'note', 'tool', 'tell_domain']);
const KINDS = Object.freeze(['row', 'decision', 'domain', 'entry', 'item', 'look', 'tool', 'domain_note']); // what `remove` takes
const TOOL_KINDS = Object.freeze(['script', 'app', 'command']); // what a tool is

// The fields each action takes (besides `action`).
const FIELDS = Object.freeze({
  read: ['key', 'domain'],
  row: ['key', 'title', 'owner', 'touches', 'check', 'state', 'task'],
  close_row: ['key', 'look'],
  decision: ['key', 'text', 'source'],
  domain: ['domain', 'area', 'files', 'rename_to', 'merge_into'],
  entry: ['domain', 'key', 'text', 'source'],
  item: ['key', 'question', 'blocks'],
  remove: ['kind', 'key', 'domain'],
  note: ['text', 'row'],
  tool: ['domain', 'key', 'what', 'run', 'kind', 'where', 'file'],
  tell_domain: ['domain', 'text'],
});

const BOARD_TOOL = Object.freeze({
  name: 'board',
  description: [
    'The board of this launch directory: .cli_sessions/records.json, rendered to .cli_sessions/BOARD.md and',
    'domains/<name>.md after every write (edits of the .md files are overwritten). Every item has a key and the',
    'same key replaces. Every answer names the existing keys. Over a limit the answer says shorten or replace',
    'and nothing is written. Read first.',
    'Tools of a domain (action tool; the orchestrator\'s own list when domain is omitted): a script is copied from',
    'your folder into .cli_sessions/tools/<domain>/<key> and run from there; an app tool or a repo command is',
    'recorded by name. Read the Tools table of a domain (read with domain) before you write a script again.',
    'A note for another domain (action tell_domain: domain, text): what you changed there and why, or what you learned there; that domain\'s worker settles it. Your own domain gets entries.',
  ].join('\n'),
  inputSchema: {
    type: 'object',
    required: ['action'],
    properties: {
      action: { type: 'string', enum: [...ACTIONS], description: 'What to do: read the board, or write a row, close_row, decision, domain, entry, tool, item, remove, note or tell_domain (a note for another domain).' },
      key: { type: 'string', description: 'The row / decision / entry / item key. close_row: the row. remove: the key to remove (kind look: the row\'s key; kind domain_note: the note\'s key). read: a row to return whole (task text and note).' },
      kind: { type: 'string', enum: [...KINDS, ...TOOL_KINDS], description: 'remove: what to remove (row, decision, domain, entry, item, look, tool, domain_note). tool: script, app or command.' },
      title: { type: 'string', description: 'row: the title.' },
      owner: { type: 'string', description: 'row: the owner domain.' },
      check: { type: 'string', description: 'row: how it is checked.' },
      state: { type: 'string', description: 'row: its state.' },
      task: { type: 'string', description: 'row: the task text.' },
      touches: { type: 'array', items: { type: 'string' }, description: 'row: the domains it touches.' },
      text: { type: 'string', description: 'decision, entry, note, tell_domain: the text (tell_domain: the note, what you changed there and why or what you found).' },
      source: { type: 'string', description: 'decision, entry: where it comes from.' },
      domain: { type: 'string', description: 'domain: its name. entry, tool: its domain (tool: omit for your own domain, or the orchestrator\'s list). tell_domain: the domain the note is for (not your own). remove kind domain, entry, tool or domain_note. read: also return this domain rendered.' },
      what: { type: 'string', description: 'tool: one line, what the tool does.' },
      run: { type: 'string', description: 'tool: the one-line command that runs it (a script: must contain its stored path; default the path).' },
      where: { type: 'string', description: 'tool kind app: the app tool\'s name. A script has none (the server sets its path).' },
      file: { type: 'string', description: 'tool kind script: the file to copy into the store (a path in your folder; no symlink; max 64 KB).' },
      area: { type: 'string', description: 'domain: what the domain covers.' },
      files: { type: 'array', items: { type: 'string' }, description: 'domain: its files.' },
      rename_to: { type: 'string', description: 'domain: rename it to this name.' },
      merge_into: { type: 'string', description: 'domain: merge it into this one (its entries move; the same key replaces).' },
      question: { type: 'string', description: 'item: an owner question on the board (orchestrator only).' },
      blocks: { type: 'array', items: { type: 'string' }, description: 'item: the rows it blocks.' },
      look: { type: 'string', description: 'close_row: what the owner should look at (goes on the "to look at" list).' },
      row: { type: 'string', description: 'note: the row whose resume note this is; omit for the orchestrator\'s own note.' },
    },
  },
});

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function tools(run, role) {
  return role === 'orchestrator' || role === 'worker' ? [BOARD_TOOL] : [];
}

// The args' fields in `names` that are present, as a plain object.
function pick(args, names) {
  const out = {};
  for (const n of names) if (args[n] !== undefined) out[n] = args[n];
  return out;
}

// args -> a library op, `{ read: true, key, domain }` for read, or `{ error }`.
function opOf(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { error: `action: one of ${ACTIONS.join(', ')}` };
  const action = args.action;
  if (typeof action !== 'string' || !has(FIELDS, action)) return { error: `action: one of ${ACTIONS.join(', ')}` };
  const takes = FIELDS[action];
  for (const k of Object.keys(args)) {
    if (k !== 'action' && !takes.includes(k)) return { error: `unknown field "${k}" for ${action} — ${action} takes: ${takes.join(', ')}` };
  }
  const f = pick(args, takes);
  switch (action) {
    case 'read': return { read: true, ...f };
    case 'row': return { op: 'row.put', ...f };
    case 'close_row': return { op: 'row.close', ...f };
    case 'decision': return { op: 'decision.put', ...f };
    case 'entry': return { op: 'entry.put', ...f };
    case 'item': return { op: 'item.put', ...f };
    case 'note': return { op: 'note.put', ...f };
    case 'tool': return { op: 'tool.put', ...f };
    case 'tell_domain': return { op: 'dnote.put', ...f };
    case 'domain': {
      const { domain, rename_to: to, merge_into: into, area, files } = f;
      if (to !== undefined && into !== undefined) return { error: 'domain: rename_to and merge_into do not go together' };
      if ((to !== undefined || into !== undefined) && (area !== undefined || files !== undefined)) {
        return { error: 'domain: rename_to or merge_into do not go with area or files; write them in a separate call' };
      }
      if (to !== undefined) return { op: 'domain.rename', name: domain, to };
      if (into !== undefined) return { op: 'domain.merge', name: domain, into };
      return { op: 'domain.put', name: domain, ...pick(f, ['area', 'files']) };
    }
    case 'remove': {
      const { kind, key, domain } = f;
      if (!KINDS.includes(kind)) return { error: `kind: one of ${KINDS.join(', ')}` };
      switch (kind) {
        case 'row': return { op: 'row.remove', key };
        case 'decision': return { op: 'decision.remove', key };
        case 'item': return { op: 'item.remove', key };
        case 'domain': return { op: 'domain.remove', name: domain };
        case 'entry': return { op: 'entry.remove', domain, key };
        case 'tool': return { op: 'tool.remove', domain, key };
        case 'domain_note': return { op: 'dnote.remove', domain, key };
        default: return { op: 'look.remove', row: key };
      }
    }
    default: return { error: `action: one of ${ACTIONS.join(', ')}` };
  }
}

function read(launchDir, f) {
  const records = openRecords(launchDir).read();
  const out = { ok: true, board: renderBoard(records, { name: path.basename(launchDir) }) };
  if (f.domain !== undefined) {
    const text = renderDomain(records, f.domain, { launchDir });
    if (text === null) return { error: `no such domain: ${f.domain}`, keys: Object.keys(records.domains) };
    out.domain = text;
  }
  if (f.key !== undefined) {
    const row = records.rows.find((r) => r.key === f.key);
    if (!row) return { error: `no such row: ${f.key}`, keys: records.rows.map((r) => r.key) };
    out.row = row;
  }
  return out;
}

const excluded = new Set(); // absolute .cli_sessions dirs already passed to api.excludeFromGit in this process

function offerUnusedDomains(run, launchDir, records, api, now) {
  const items = [];
  const taken = new Set(((run && run.ownerItems) || []).map((i) => i && i.key));
  for (const { name, usedAt, idleWeeks } of unusedDomains(records, UNUSED_DOMAIN_WEEKS, now())) {
    const key = `unused-domain-${name}`;
    if (taken.has(key)) continue;
    items.push({
      key,
      kind: 'decision',
      what: `Remove the board domain "${name}"? ${idleWeeks === null ? 'Never used' : `Unused for ${idleWeeks} weeks`}`,
      why: `${path.join(launchDir, RECORDS_DIR, 'domains', `${name}.md`)}: no row or entry used it since ${usedAt ? usedAt.slice(0, 10) : '-'}. Answer remove or keep; the orchestrator acts on it.`,
      options: ['remove', 'keep'],
      recommended: 'remove',
    });
  }
  if (items.length) api.addOwnerItems(run, items);
}

function callTool(run, caller, name, args, api) {
  try {
    if (name !== 'board') return { error: `no such tool: ${name}` };
    const launchDir = api.launchDirOf(run.root);
    if (!launchDir) return { error: 'the board needs a launch directory; this run\'s root has none (a worktree)' };
    const op = opOf(args);
    if (op.error) return { error: op.error };
    if (op.read) return read(launchDir, op);

    const now = typeof api.now === 'function' ? api.now : () => new Date();
    const worker = caller && caller.worker;
    const role = caller && caller.role;
    if (role !== 'orchestrator' && role !== 'worker') return { error: 'the board is for the sessions of a run' };
    const roots = (list) => list.filter((r) => typeof r === 'string' && r);
    const libCaller = role === 'worker'
      ? {
        role: 'worker',
        domain: worker && worker.method && worker.method.domain,
        row: worker && worker.method && worker.method.row,
        roots: roots([worker && worker.cwd, worker && worker.sessionDir]),
      }
      // The orchestrator's working directory comes first (an agy one runs in its session folder).
      : { role: 'orchestrator', roots: roots(run.orchestratorEngine === 'agy' ? [run.orchestratorDir || run.runDir, run.root] : [run.root, run.orchestratorDir || run.runDir]) };
    const recs = openRecords(launchDir, { now });
    const res = recs.apply(op, libCaller);
    if (!res.ok) return { error: res.error, op: res.op, collection: res.collection, keys: res.keys };

    const dir = path.join(launchDir, RECORDS_DIR);
    fs.mkdirSync(dir, { recursive: true });
    const abs = path.resolve(dir);
    if (!excluded.has(abs)) {
      api.excludeFromGit(dir);
      excluded.add(abs);
    }
    const { written } = writeRendered(launchDir, { name: path.basename(launchDir) });
    offerUnusedDomains(run, launchDir, recs.read(), api, now);
    return { ...res, rendered: written };
  } catch (e) {
    return { error: e.message };
  }
}

module.exports = { tools, callTool, BOARD_TOOL, ACTIONS, opOf };
