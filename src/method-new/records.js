'use strict';
// The record library of the new session method: `<launchDir>/.cli_sessions/records.json`,
// its limits and its write rules. Pure logic: no caller yet, no require outside
// src/method-new/ except fs and path. Rendering the .md files is render.js.
//
//   const rec = openRecords(launchDir);
//   rec.read()                       -> a copy of the whole record
//   rec.apply(op, caller)            -> { ok, op, collection, keys, ... } (never throws on a refusal)
//
// op     = { op: 'row.put', key, ... }   (names: OPS)
// caller = { role: 'orchestrator', roots? } | { role: 'worker', domain, row, roots? } | { role: 'owner' }
//          roots = absolute dirs a tool script may be copied from (the first resolves a relative `file`)
//
// Rules, in short:
//  - The same key replaces. Every answer, ok or refused, carries `keys`: the existing keys of the
//    collection the op touched (rows, decisions, items, domains, entries of the op's domain, look).
//  - A size over its limit is refused: "<field>: shorten or replace (n of max)".
//  - A NEW key over a total is refused: "<what>: merge or remove one first (n of max)", with `keys`.
//  - An orchestrator may do anything; so may the owner (the dashboard's edits). A worker may write
//    only: its own row (key === caller.row, which must exist), the entries of its own domain, board
//    decisions, and the note of its row.
//  - row.close deletes the row with its task text and note; an optional `look` text puts it on the
//    to-look-at list. A replaced or removed decision answers `rows`: the rows that name its key.
//  - row.put and domain.put on an existing key patch: a field the op does not carry keeps its value.
//  - The server stamps `at` (ISO timestamp) on every write; the op cannot set it.
//  - Tools of a domain (and the orchestrator's own list): `tool.put` / `tool.remove`. A tool is a
//    script (copied from the caller's folders into `.cli_sessions/tools/<domain>/<key>`, mode 0755),
//    an app tool (name in `where`) or a repo command. A worker writes the tools of its own domain only.
//    Files are written and moved after the checks, before the record is saved; then a sweep removes
//    everything under `.cli_sessions/tools/` that no record names.
//  - Notes for a domain: `dnote.put` / `dnote.remove`. A session leaves a note for ANOTHER domain (what it
//    changed there and why, or what it found); the server keys it (`n<seq>`, never reused) and stamps `from`
//    from the caller. A worker may not close its row while its domain has notes (`notesGateText`).

const fs = require('fs');
const path = require('path');

const RECORDS_DIR = '.cli_sessions';
const RECORDS_FILE = 'records.json';

// One place for every limit. Characters are code points.
const LIMITS = Object.freeze({
  title: 300,            // row title
  decision: 300,         // decision text
  entry: 600,            // domain entry text
  task: 4000,            // row task text
  note: 4000,            // row note (resume note) and the orchestrator's note
  area: 600,             // a domain's area text
  short: 300,            // check, state, owner, source, owner-item question, look text, one file name
  list: 50,              // items in touches / files / blocks
  entriesPerDomain: 30,  // entries per domain
  openRows: 40,          // open rows (a closed row leaves the file)
  toolScript: 65536,     // bytes of a stored tool script
  toolsPerDomain: 20,    // tools per domain, and in the orchestrator's own list
  run: 600,              // a tool's run line
  notesPerDomain: 10,    // notes left for a domain by other sessions
});

const OPS = Object.freeze([
  'row.put', 'row.close', 'row.remove',
  'decision.put', 'decision.remove',
  'domain.put', 'domain.rename', 'domain.merge', 'domain.remove',
  'entry.put', 'entry.remove',
  'note.put',
  'item.put', 'item.remove',   // owner items (question for the owner, blocks rows)
  'look.remove',               // the owner has looked
  'tool.put', 'tool.remove',   // tools of a domain (domain absent: the orchestrator's list)
  'dnote.put', 'dnote.remove', // notes other sessions leave for a domain
]);

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const DOMAIN_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/; // becomes a file name: lowercase, no dots
const TOOLS_DIR = 'tools';
const ORCH_DIR = '_orchestrator'; // never a domain name: DOMAIN_RE starts with a letter or digit
const TOOL_KINDS = Object.freeze(['script', 'app', 'command']);

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const len = (s) => [...s].length;
const clone = (v) => JSON.parse(JSON.stringify(v));

function emptyRecords() {
  return { version: 1, rows: [], decisions: [], items: [], domains: {}, look: [], orchestratorNote: '', tools: [] };
}

function normalize(raw) {
  const r = emptyRecords();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return r;
  for (const k of ['rows', 'decisions', 'items', 'look', 'tools']) if (Array.isArray(raw[k])) r[k] = raw[k];
  if (raw.domains && typeof raw.domains === 'object' && !Array.isArray(raw.domains)) {
    for (const [name, d] of Object.entries(raw.domains)) {
      if (!d || typeof d !== 'object') continue;
      r.domains[name] = {
        area: typeof d.area === 'string' ? d.area : '',
        files: Array.isArray(d.files) ? d.files : [],
        entries: Array.isArray(d.entries) ? d.entries : [],
        usedAt: typeof d.usedAt === 'string' ? d.usedAt : '',
        tools: Array.isArray(d.tools) ? d.tools : [],
        notes: Array.isArray(d.notes) ? d.notes : [],
        ...(Number.isInteger(d.noteSeq) && d.noteSeq >= 0 ? { noteSeq: d.noteSeq } : {}),
      };
    }
  }
  if (typeof raw.orchestratorNote === 'string') r.orchestratorNote = raw.orchestratorNote;
  return r;
}

const fail = (error, extra) => ({ ok: false, error, ...(extra || {}) });

// ---- validation helpers: each returns an error text or null ----

function checkKey(v, what) {
  if (typeof v !== 'string' || !KEY_RE.test(v)) return `${what}: a key is 1-40 characters of letters, digits, . _ - (starts with a letter or digit)`;
  return null;
}
function checkDomainName(v) {
  if (typeof v !== 'string' || !DOMAIN_RE.test(v)) return 'domain name: 1-40 characters of a-z, 0-9, _ - (lowercase, starts with a letter or digit)';
  return null;
}
function checkText(field, v, max, { required = false } = {}) {
  if (typeof v !== 'string') return `${field}: must be a string`;
  const n = len(v);
  if (required && !v.trim()) return `${field}: must not be empty`;
  if (n > max) return `${field}: shorten or replace (${n} of ${max})`;
  return null;
}
function checkList(field, v) {
  if (!Array.isArray(v)) return `${field}: must be a list of strings`;
  if (v.length > LIMITS.list) return `${field}: shorten or replace (${v.length} of ${LIMITS.list})`;
  for (const s of v) {
    const e = checkText(`${field} item`, s, LIMITS.short, { required: true });
    if (e) return e;
  }
  return null;
}
const overTotal = (what, n, max, keys) => fail(`${what}: merge or remove one first (${n} of ${max}); existing: ${keys.join(', ') || '-'}`, { keys });

function firstError(...errs) { return errs.find(Boolean) || null; }

// A row names a decision when its key stands as a word in title, check, state, task or note.
function rowsNaming(rec, key) {
  const re = new RegExp(`(^|[^A-Za-z0-9._-])${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Za-z0-9._-])`);
  return rec.rows
    .filter((r) => [r.title, r.check, r.state, r.task, r.note].some((t) => typeof t === 'string' && re.test(t)))
    .map((r) => r.key);
}

function touchDomains(rec, names, at) {
  for (const n of names) if (typeof n === 'string' && has(rec.domains, n)) rec.domains[n].usedAt = at;
}

const idx = (list, key) => list.findIndex((x) => x.key === key);

// Who left a note, as text: `<domain>, row <row>` | the orchestrator | the owner.
function noteFromText(from) {
  if (!from || typeof from !== 'object') return 'unknown';
  if (from.role === 'orchestrator') return 'the orchestrator';
  if (from.role === 'owner') return 'the owner';
  return from.row ? `${from.domain}, row ${from.row}` : String(from.domain || 'unknown');
}

const clipText = (t, n) => { const c = [...String(t).replace(/\s+/g, ' ').trim()]; return c.length > n ? `${c.slice(0, n - 1).join('').trimEnd()}…` : c.join(''); };

// The refusal text of a worker closing its row while its domain has notes.
function notesGateText(domain, notes) {
  const list = notes.map((n) => `${n.key} (from ${noteFromText(n.from)}): ${clipText(n.text, 80)}`).join('; ');
  return `your domain ${domain} has ${notes.length} note(s) left by other sessions: settle each before you close your row. ${list}. `
    + 'Settle a note: write it as an entry (board action entry), fix what it reports, or drop it; work beyond your row goes to the orchestrator in one message. '
    + `Then remove it: board { action: "remove", kind: "domain_note", domain: "${domain}", key: "<key>" }.`;
}

// ---- handlers: (rec, op, caller, at) -> answer; they mutate rec only after every check passed ----

const isWorker = (c) => c.role === 'worker';

function rowPut(rec, op, caller, at) {
  const e0 = checkKey(op.key, 'row key');
  if (e0) return fail(e0);
  const i = idx(rec.rows, op.key);
  const old = i >= 0 ? rec.rows[i] : null;
  if (isWorker(caller)) {
    if (op.key !== caller.row) return fail(`a worker writes only its own row (${caller.row || 'none'})`);
    if (!old) return fail('a worker does not create rows; the orchestrator does');
    if (op.owner !== undefined && op.owner !== old.owner) return fail('a worker cannot hand its row to another domain');
  }
  if (!old && rec.rows.length >= LIMITS.openRows) return overTotal('open rows', rec.rows.length, LIMITS.openRows, rec.rows.map((r) => r.key));
  const next = old ? { ...old } : { key: op.key, title: '', owner: '', touches: [], check: '', state: 'open', task: '', note: '' };
  const specs = [['title', LIMITS.title], ['owner', LIMITS.short], ['check', LIMITS.short], ['state', LIMITS.short], ['task', LIMITS.task], ['note', LIMITS.note]];
  for (const [f, max] of specs) {
    if (op[f] === undefined) continue;
    const e = checkText(f, op[f], max);
    if (e) return fail(e);
    next[f] = f === 'task' || f === 'note' ? op[f] : op[f].trim();
  }
  if (op.touches !== undefined) {
    const e = checkList('touches', op.touches);
    if (e) return fail(e);
    next.touches = op.touches.map((s) => s.trim());
  }
  if (!next.title) return fail('title: must not be empty');
  next.at = at;
  if (old) rec.rows[i] = next; else rec.rows.push(next);
  touchDomains(rec, [next.owner, ...next.touches], at);
  return { ok: true, collection: 'rows', replaced: !!old, row: clone(next) };
}

function rowClose(rec, op, caller, at) {
  const e0 = checkKey(op.key, 'row key');
  if (e0) return fail(e0);
  if (isWorker(caller) && op.key !== caller.row) return fail(`a worker closes only its own row (${caller.row || 'none'})`);
  const i = idx(rec.rows, op.key);
  if (i < 0) return fail(`no such row: ${op.key}`);
  if (isWorker(caller) && caller.domain && has(rec.domains, caller.domain) && rec.domains[caller.domain].notes.length) {
    const notes = rec.domains[caller.domain].notes;
    return fail(notesGateText(caller.domain, notes), { collection: 'notes', keys: notes.map((n) => n.key) });
  }
  let look = null;
  if (op.look !== undefined && op.look !== null && op.look !== '') {
    const e = checkText('look', op.look, LIMITS.short, { required: true });
    if (e) return fail(e);
    look = { row: op.key, what: op.look.trim(), closedAt: at };
  }
  const [row] = rec.rows.splice(i, 1); // the task text and the note go with it
  touchDomains(rec, [row.owner, ...(row.touches || [])], at);
  rec.look = rec.look.filter((l) => l.row !== op.key);
  if (look) rec.look.push(look);
  return { ok: true, collection: 'rows', closed: op.key, look };
}

function rowRemove(rec, op, caller) {
  const e0 = checkKey(op.key, 'row key');
  if (e0) return fail(e0);
  if (isWorker(caller) && op.key !== caller.row) return fail(`a worker removes only its own row (${caller.row || 'none'})`);
  const i = idx(rec.rows, op.key);
  if (i < 0) return fail(`no such row: ${op.key}`);
  rec.rows.splice(i, 1);
  return { ok: true, collection: 'rows', removed: op.key };
}

function decisionPut(rec, op, caller, at) {
  const e = firstError(checkKey(op.key, 'decision key'), checkText('decision', op.text, LIMITS.decision, { required: true }),
    op.source === undefined ? null : checkText('source', op.source, LIMITS.short));
  if (e) return fail(e);
  const i = idx(rec.decisions, op.key);
  const old = i >= 0 ? rec.decisions[i] : null;
  const next = { key: op.key, text: op.text.trim(), source: op.source === undefined ? (old ? old.source : '') : op.source.trim(), at };
  if (old) rec.decisions[i] = next; else rec.decisions.push(next);
  return { ok: true, collection: 'decisions', replaced: !!old, decision: clone(next), rows: old ? rowsNaming(rec, op.key) : [] };
}

function decisionRemove(rec, op) {
  const e = checkKey(op.key, 'decision key');
  if (e) return fail(e);
  const i = idx(rec.decisions, op.key);
  if (i < 0) return fail(`no such decision: ${op.key}`);
  rec.decisions.splice(i, 1);
  return { ok: true, collection: 'decisions', removed: op.key, rows: rowsNaming(rec, op.key) };
}

function itemPut(rec, op, caller, at) {
  const e = firstError(checkKey(op.key, 'item key'), checkText('question', op.question, LIMITS.short, { required: true }),
    op.blocks === undefined ? null : checkList('blocks', op.blocks));
  if (e) return fail(e);
  const i = idx(rec.items, op.key);
  const old = i >= 0 ? rec.items[i] : null;
  const next = { key: op.key, question: op.question.trim(), blocks: op.blocks === undefined ? (old ? old.blocks : []) : op.blocks.map((s) => s.trim()), at };
  if (old) rec.items[i] = next; else rec.items.push(next);
  return { ok: true, collection: 'items', replaced: !!old, item: clone(next) };
}

function itemRemove(rec, op) {
  const e = checkKey(op.key, 'item key');
  if (e) return fail(e);
  const i = idx(rec.items, op.key);
  if (i < 0) return fail(`no such item: ${op.key}`);
  rec.items.splice(i, 1);
  return { ok: true, collection: 'items', removed: op.key };
}

function domainPut(rec, op, caller, at) {
  const e0 = checkDomainName(op.name);
  if (e0) return fail(e0);
  const old = has(rec.domains, op.name) ? rec.domains[op.name] : null;
  const next = old ? { ...old } : { area: '', files: [], entries: [], usedAt: at, tools: [], notes: [] };
  if (op.area !== undefined) {
    const e = checkText('area', op.area, LIMITS.area);
    if (e) return fail(e);
    next.area = op.area.trim();
  }
  if (op.files !== undefined) {
    const e = checkList('files', op.files);
    if (e) return fail(e);
    next.files = op.files.map((s) => s.trim());
  }
  next.usedAt = at;
  rec.domains[op.name] = next;
  return { ok: true, collection: 'domains', replaced: !!old, domain: clone(next), name: op.name };
}

// Rows name their domain in owner and touches: a rename or merge keeps them true.
function renameInRows(rec, from, to) {
  for (const r of rec.rows) {
    if (r.owner === from) r.owner = to;
    if (Array.isArray(r.touches)) r.touches = [...new Set(r.touches.map((t) => (t === from ? to : t)))];
  }
}

// Notes name the domain of the session that left them: a rename or merge keeps them true.
function renameInNotes(rec, from, to) {
  for (const d of Object.values(rec.domains)) {
    for (const n of d.notes) if (n.from && n.from.domain === from) n.from = { ...n.from, domain: to };
  }
}

function domainRename(rec, op, caller, at, ctx) {
  const e = firstError(checkDomainName(op.name), checkDomainName(op.to));
  if (e) return fail(e);
  if (!has(rec.domains, op.name)) return fail(`no such domain: ${op.name}`);
  if (has(rec.domains, op.to)) return fail(`domain ${op.to} exists: use domain.merge`);
  const moved = moveTools(rec.domains[op.name].tools, op.name, op.to, ctx);
  if (moved.error) return fail(moved.error);
  rec.domains[op.name].tools = moved.tools;
  ctx.pending.push(...moved.pending);
  const out = {};
  for (const [n, d] of Object.entries(rec.domains)) out[n === op.name ? op.to : n] = d;
  rec.domains = out;
  rec.domains[op.to].usedAt = at;
  renameInRows(rec, op.name, op.to);
  renameInNotes(rec, op.name, op.to);
  return { ok: true, collection: 'domains', renamed: { from: op.name, to: op.to } };
}

function domainMerge(rec, op, caller, at, ctx) {
  const e = firstError(checkDomainName(op.name), checkDomainName(op.into));
  if (e) return fail(e);
  if (op.name === op.into) return fail('domain.merge: a domain cannot merge into itself');
  if (!has(rec.domains, op.name)) return fail(`no such domain: ${op.name}`);
  if (!has(rec.domains, op.into)) return fail(`no such domain: ${op.into}`);
  const from = rec.domains[op.name];
  const into = rec.domains[op.into];
  const entries = into.entries.slice();
  for (const en of from.entries) {
    const j = idx(entries, en.key);
    if (j >= 0) entries[j] = en; else entries.push(en); // the moved entry replaces the same key
  }
  if (entries.length > LIMITS.entriesPerDomain) {
    return overTotal(`entries in ${op.into}`, entries.length, LIMITS.entriesPerDomain, entries.map((x) => x.key));
  }
  const files = [...new Set([...into.files, ...from.files])];
  const fe = checkList('files', files);
  if (fe) return fail(fe);
  const moved = moveTools(from.tools, op.name, op.into, ctx);
  if (moved.error) return fail(moved.error);
  const tools = into.tools.slice();
  for (const t of moved.tools) {
    const j = idx(tools, t.key);
    if (j >= 0) tools[j] = t; else tools.push(t); // the moved tool replaces the same key, file included
  }
  if (tools.length > LIMITS.toolsPerDomain) return overTotal(`tools in ${op.into}`, tools.length, LIMITS.toolsPerDomain, tools.map((x) => x.key));
  // The moved notes take the next keys of the receiving domain.
  let seq = Number.isInteger(into.noteSeq) ? into.noteSeq : 0;
  const notes = into.notes.concat(from.notes.map((n) => ({ ...n, key: `n${++seq}` })));
  if (notes.length > LIMITS.notesPerDomain) return overTotal(`notes in ${op.into}`, notes.length, LIMITS.notesPerDomain, notes.map((x) => x.key));
  ctx.pending.push(...moved.pending);
  into.notes = notes;
  if (from.notes.length) into.noteSeq = seq;
  into.tools = tools;
  into.entries = entries;
  into.files = files;
  into.usedAt = at;
  delete rec.domains[op.name];
  renameInRows(rec, op.name, op.into);
  renameInNotes(rec, op.name, op.into);
  return { ok: true, collection: 'domains', merged: { from: op.name, into: op.into }, entries: entries.length };
}

function domainRemove(rec, op) {
  const e = checkDomainName(op.name);
  if (e) return fail(e);
  if (!has(rec.domains, op.name)) return fail(`no such domain: ${op.name}`);
  delete rec.domains[op.name];
  return { ok: true, collection: 'domains', removed: op.name };
}

function domainOf(rec, name) {
  const e = checkDomainName(name);
  if (e) return { err: fail(e) };
  if (!has(rec.domains, name)) return { err: fail(`no such domain: ${name} (create it with domain.put)`, { collection: 'domains' }) };
  return { d: rec.domains[name] };
}

function entryPut(rec, op, caller, at) {
  if (isWorker(caller) && op.domain !== caller.domain) return fail(`a worker writes only the entries of its own domain (${caller.domain || 'none'})`);
  const { d, err } = domainOf(rec, op.domain);
  if (err) return err;
  const e = firstError(checkKey(op.key, 'entry key'), checkText('entry', op.text, LIMITS.entry, { required: true }),
    op.source === undefined ? null : checkText('source', op.source, LIMITS.short));
  if (e) return fail(e);
  const i = idx(d.entries, op.key);
  const old = i >= 0 ? d.entries[i] : null;
  if (!old && d.entries.length >= LIMITS.entriesPerDomain) {
    return overTotal(`entries in ${op.domain}`, d.entries.length, LIMITS.entriesPerDomain, d.entries.map((x) => x.key));
  }
  const next = { key: op.key, text: op.text.trim(), source: op.source === undefined ? (old ? old.source : '') : op.source.trim(), at };
  if (old) d.entries[i] = next; else d.entries.push(next);
  d.usedAt = at;
  return { ok: true, collection: 'entries', replaced: !!old, entry: clone(next) };
}

function entryRemove(rec, op, caller, at) {
  if (isWorker(caller) && op.domain !== caller.domain) return fail(`a worker removes only the entries of its own domain (${caller.domain || 'none'})`);
  const { d, err } = domainOf(rec, op.domain);
  if (err) return err;
  const e = checkKey(op.key, 'entry key');
  if (e) return fail(e);
  const i = idx(d.entries, op.key);
  if (i < 0) return fail(`no such entry: ${op.key} in ${op.domain}`);
  d.entries.splice(i, 1);
  d.usedAt = at;
  return { ok: true, collection: 'entries', removed: op.key };
}

// A note for another domain: the key and `from` are the server's, never the op's.
function dnotePut(rec, op, caller, at) {
  if (op.from !== undefined) return fail('from: set by the server from the caller');
  if (op.key !== undefined) return fail('key: set by the server');
  if (isWorker(caller)) {
    if (!caller.domain) return fail('a worker without a domain cannot leave a note');
    if (op.domain === caller.domain) return fail(`for your own domain (${op.domain}) write an entry (board action entry), not a note`);
  }
  const { d, err } = domainOf(rec, op.domain);
  if (err) return err;
  const e = checkText('note', op.text, LIMITS.entry, { required: true });
  if (e) return fail(e);
  if (d.notes.length >= LIMITS.notesPerDomain) {
    return fail(`domain ${op.domain} has ${d.notes.length} unsettled notes: tell the orchestrator (one message: what, where, what you found)`, { keys: d.notes.map((x) => x.key) });
  }
  const seq = (Number.isInteger(d.noteSeq) ? d.noteSeq : 0) + 1;
  const from = isWorker(caller) ? { role: 'worker', domain: caller.domain, row: caller.row || '' } : { role: caller.role };
  const next = { key: `n${seq}`, text: op.text.trim(), from, at };
  d.notes.push(next);
  d.noteSeq = seq;
  d.usedAt = at;
  return { ok: true, collection: 'notes', note: clone(next), keys: d.notes.map((x) => x.key) };
}

function dnoteRemove(rec, op, caller, at) {
  if (isWorker(caller) && op.domain !== caller.domain) return fail(`a worker removes only the notes left for its own domain (${caller.domain || 'none'})`);
  const { d, err } = domainOf(rec, op.domain);
  if (err) return err;
  const e = checkKey(op.key, 'note key');
  if (e) return fail(e);
  const i = idx(d.notes, op.key);
  if (i < 0) return fail(`no such note: ${op.key} in ${op.domain}`);
  d.notes.splice(i, 1);
  d.usedAt = at;
  return { ok: true, collection: 'notes', removed: op.key, keys: d.notes.map((x) => x.key) };
}

// A worker's note is the resume note of its row. The orchestrator's note is the one without `row`.
function notePut(rec, op, caller, at) {
  const e = checkText('note', op.text, LIMITS.note);
  if (e) return fail(e);
  let rowKey = op.row;
  if (isWorker(caller)) {
    if (rowKey !== undefined && rowKey !== caller.row) return fail(`a worker writes only the note of its own row (${caller.row || 'none'})`);
    rowKey = caller.row;
    if (!rowKey) return fail('a worker without a row has no note to write');
  }
  if (rowKey === undefined) {
    rec.orchestratorNote = op.text;
    return { ok: true, collection: 'note', target: 'orchestrator' };
  }
  const i = idx(rec.rows, rowKey);
  if (i < 0) return fail(`no such row: ${rowKey}`, { collection: 'rows' });
  rec.rows[i] = { ...rec.rows[i], note: op.text, at };
  return { ok: true, collection: 'rows', target: 'row', row: rowKey };
}

function lookRemove(rec, op) {
  const i = rec.look.findIndex((l) => l.row === op.row);
  if (i < 0) return fail(`no such look entry: ${op.row}`);
  rec.look.splice(i, 1);
  return { ok: true, collection: 'look', removed: op.row };
}

// ---- tools of a domain ----

const oneLine = (v) => !/[\r\n]/.test(v);
const toolDirName = (domain) => (domain === null ? ORCH_DIR : domain);
const toolsRoot = (ctx) => path.join(ctx.launchDir, RECORDS_DIR, TOOLS_DIR);
const toolPath = (ctx, dirName, key) => path.join(toolsRoot(ctx), dirName, key);

// Moves the scripts of `tools` from the dir of domain `from` to that of `to`: the tools with
// `where` and `run` rewritten, and the file moves to do. Does not touch the disk.
function moveTools(tools, from, to, ctx) {
  const oldDir = path.join(toolsRoot(ctx), from) + path.sep;
  const newDir = path.join(toolsRoot(ctx), to) + path.sep;
  const pending = [];
  const out = [];
  for (const t of tools) {
    if (t.kind !== 'script') { out.push(t); continue; }
    const next = { ...t, where: toolPath(ctx, to, t.key), run: String(t.run).split(oldDir).join(newDir) };
    if (len(next.run) > LIMITS.run) return { error: `run of tool ${t.key}: shorten or replace (${len(next.run)} of ${LIMITS.run}) before the move` };
    pending.push({ type: 'move', from: toolPath(ctx, from, t.key), to: next.where });
    out.push(next);
  }
  return { tools: out, pending };
}

// The list a tool op addresses: { list, domain (null: the orchestrator's), label, d } or { err }.
function toolScope(rec, op, caller) {
  let domain = op.domain === undefined || op.domain === null ? null : op.domain;
  if (isWorker(caller)) {
    if (!caller.domain) return { err: fail('a worker without a domain has no tools to write') };
    if (domain === null) domain = caller.domain;
    if (domain !== caller.domain) return { err: fail(`a worker writes only the tools of its own domain (${caller.domain})`) };
  }
  if (domain === null) return { list: rec.tools, domain: null, label: 'the orchestrator\'s list', d: null };
  const { d, err } = domainOf(rec, domain);
  if (err) return { err };
  return { list: d.tools, domain, label: domain, d };
}

// Reads the source script of a tool: a regular file (no symlink) inside one of the caller's roots.
function readScript(file, roots) {
  if (typeof file !== 'string' || !file.trim()) return { error: 'file: must be a non-empty path' };
  if (file.includes('\0')) return { error: 'file: not a valid path' };
  const bases = (roots || []).filter((r) => typeof r === 'string' && r);
  if (!bases.length) return { error: 'file: this caller has no folder to copy a script from (the orchestrator or a worker copies it)' };
  const abs = path.resolve(bases[0], file);
  let st;
  try { st = fs.lstatSync(abs); } catch { return { error: `file: no such file: ${abs}` }; }
  if (st.isSymbolicLink()) return { error: `file: ${abs} is a symbolic link; give the real file` };
  if (!st.isFile()) return { error: `file: ${abs} is not a regular file` };
  let real;
  try { real = fs.realpathSync(abs); } catch { return { error: `file: no such file: ${abs}` }; }
  const inside = bases.some((r) => {
    let rr;
    try { rr = fs.realpathSync(r); } catch { return false; }
    const rel = path.relative(rr, real);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  });
  if (!inside) return { error: `file: ${abs} is outside your folders (${bases.join(', ')})` };
  if (st.size > LIMITS.toolScript) return { error: `file: shorten or replace (${st.size} of ${LIMITS.toolScript} bytes)` };
  let fd;
  try {
    fd = fs.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) return { error: `file: ${abs} is not a regular file` };
    if (fst.size > LIMITS.toolScript) return { error: `file: shorten or replace (${fst.size} of ${LIMITS.toolScript} bytes)` };
    const data = Buffer.alloc(fst.size);
    let n = 0;
    while (n < data.length) {
      const r = fs.readSync(fd, data, n, data.length - n, n);
      if (!r) break;
      n += r;
    }
    return { data: data.subarray(0, n) };
  } catch (e) {
    return { error: `file: cannot read ${abs}: ${e.code || e.message}` };
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ }
  }
}

function toolPut(rec, op, caller, at, ctx) {
  const { list, domain, label, d, err } = toolScope(rec, op, caller);
  if (err) return err;
  const e0 = checkKey(op.key, 'tool key');
  if (e0) return fail(e0);
  const i = idx(list, op.key);
  const old = i >= 0 ? list[i] : null;
  const kind = op.kind !== undefined ? op.kind : old ? old.kind : undefined;
  if (!TOOL_KINDS.includes(kind)) return fail(`kind: one of ${TOOL_KINDS.join(', ')}`);
  const same = !!old && old.kind === kind;
  const base = same ? old : { what: '', run: '', where: '' };
  const what = op.what !== undefined ? op.what : base.what;
  const e1 = checkText('what', what, LIMITS.short, { required: true }) || (oneLine(what) ? null : 'what: must be one line');
  if (e1) return fail(e1);
  const next = { key: op.key, what: what.trim(), run: '', kind, where: '', at };
  let write = null;
  if (op.run !== undefined) {
    const e = checkText('run', op.run, LIMITS.run, { required: true }) || (oneLine(op.run) ? null : 'run: must be one line');
    if (e) return fail(e);
  }
  if (kind === 'script') {
    const where = toolPath(ctx, toolDirName(domain), op.key);
    if (op.where !== undefined) return fail(`where: the server sets it for a script (${where}); do not give it`);
    if (op.file === undefined && !same) return fail('file: required for a new script (a path in your folders)');
    if (op.run !== undefined && !op.run.includes(where)) return fail(`run: must contain the path of the stored script (${where})`);
    if (op.file !== undefined) {
      const r = readScript(op.file, caller.roots);
      if (r.error) return fail(r.error);
      write = { type: 'write', to: where, data: r.data };
    }
    next.where = where;
    next.run = op.run !== undefined ? op.run.trim() : same ? old.run : where;
  } else {
    if (op.file !== undefined) return fail(`file: only a script has a file (kind is ${kind})`);
    const run = op.run !== undefined ? op.run : base.run;
    const e = checkText('run', run, LIMITS.run, { required: true }) || (oneLine(run) ? null : 'run: must be one line');
    if (e) return fail(e);
    next.run = run.trim();
    if (kind === 'app') {
      const where = op.where !== undefined ? op.where : base.where;
      const e2 = checkText('where', where, LIMITS.short, { required: true }) || (oneLine(where) ? null : 'where: must be one line');
      if (e2) return fail(e2);
      next.where = where.trim();
    } else if (op.where !== undefined && op.where !== '') {
      return fail('where: a command has none; put the command in run');
    }
  }
  if (!old && list.length >= LIMITS.toolsPerDomain) return overTotal(`tools in ${label}`, list.length, LIMITS.toolsPerDomain, list.map((x) => x.key));
  if (old) list[i] = next; else list.push(next);
  if (write) ctx.pending.push(write);
  if (d) d.usedAt = at;
  return { ok: true, collection: 'tools', replaced: !!old, tool: clone(next), keys: list.map((x) => x.key) };
}

function toolRemove(rec, op, caller, at) {
  const { list, d, err } = toolScope(rec, op, caller);
  if (err) return err;
  const e = checkKey(op.key, 'tool key');
  if (e) return fail(e);
  const i = idx(list, op.key);
  if (i < 0) return fail(`no such tool: ${op.key}`);
  list.splice(i, 1); // the file goes with the sweep
  if (d) d.usedAt = at;
  return { ok: true, collection: 'tools', removed: op.key, keys: list.map((x) => x.key) };
}

// Runs the file operations of an accepted op. Throws on a disk error (nothing is saved then).
function applyPending(pending) {
  for (const p of pending) {
    fs.mkdirSync(path.dirname(p.to), { recursive: true });
    if (p.type === 'write') {
      const tmp = `${p.to}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, p.data, { mode: 0o755 });
      fs.chmodSync(tmp, 0o755);
      fs.renameSync(tmp, p.to);
    } else {
      try { fs.renameSync(p.from, p.to); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  }
}

// Removes what no record names under .cli_sessions/tools/: dirs of unknown domains, files that are
// not a recorded script, anything that is not a plain dir / file, a dir left without a script.
// Never follows a symlink.
function sweepTools(rec, ctx) {
  const root = toolsRoot(ctx);
  let top;
  try { top = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  const rm = (f) => { try { fs.rmSync(f, { recursive: true, force: true }); } catch { /* best effort */ } };
  const scripts = (list) => new Set(list.filter((t) => t.kind === 'script').map((t) => t.key));
  for (const e of top) {
    const f = path.join(root, e.name);
    const list = e.name === ORCH_DIR ? rec.tools : has(rec.domains, e.name) ? rec.domains[e.name].tools : null;
    if (!e.isDirectory() || !list) { rm(f); continue; }
    const keep = scripts(list);
    let inner = [];
    try { inner = fs.readdirSync(f, { withFileTypes: true }); } catch { continue; }
    for (const x of inner) if (!x.isFile() || !keep.has(x.name)) rm(path.join(f, x.name));
    if (!keep.size) rm(f); // no script left: no directory
  }
}

const HANDLERS = {
  'row.put': rowPut, 'row.close': rowClose, 'row.remove': rowRemove,
  'decision.put': decisionPut, 'decision.remove': decisionRemove,
  'domain.put': domainPut, 'domain.rename': domainRename, 'domain.merge': domainMerge, 'domain.remove': domainRemove,
  'entry.put': entryPut, 'entry.remove': entryRemove,
  'note.put': notePut,
  'item.put': itemPut, 'item.remove': itemRemove,
  'look.remove': lookRemove,
  'tool.put': toolPut, 'tool.remove': toolRemove,
  'dnote.put': dnotePut, 'dnote.remove': dnoteRemove,
};

// What a worker may not touch at all, whatever the keys.
const ORCHESTRATOR_ONLY = new Set(['domain.put', 'domain.rename', 'domain.merge', 'domain.remove', 'item.put', 'item.remove', 'look.remove']);

const COLLECTION_OF = { row: 'rows', decision: 'decisions', item: 'items', domain: 'domains', entry: 'entries', look: 'look', note: 'note', tool: 'tools', dnote: 'notes' };

function keysOf(rec, collection, op, caller) {
  switch (collection) {
    case 'rows': return rec.rows.map((x) => x.key);
    case 'decisions': return rec.decisions.map((x) => x.key);
    case 'items': return rec.items.map((x) => x.key);
    case 'domains': return Object.keys(rec.domains);
    case 'look': return rec.look.map((x) => x.row);
    case 'entries': return op && typeof op.domain === 'string' && has(rec.domains, op.domain) ? rec.domains[op.domain].entries.map((x) => x.key) : [];
    case 'notes': return op && typeof op.domain === 'string' && has(rec.domains, op.domain) ? rec.domains[op.domain].notes.map((x) => x.key) : [];
    case 'tools': {
      let dom = op && op.domain !== undefined && op.domain !== null ? op.domain : null;
      if (dom === null && caller && isWorker(caller)) dom = caller.domain;
      if (dom === null || dom === undefined) return rec.tools.map((x) => x.key);
      return typeof dom === 'string' && has(rec.domains, dom) ? rec.domains[dom].tools.map((x) => x.key) : [];
    }
    default: return [];
  }
}

function dispatch(rec, op, caller, at, ctx) {
  if (!op || typeof op !== 'object' || typeof op.op !== 'string') return fail('op: an object with an op name is required');
  const handler = has(HANDLERS, op.op) ? HANDLERS[op.op] : null;
  if (!handler) return fail(`unknown op: ${op.op} (known: ${OPS.join(', ')})`);
  if (!caller || (caller.role !== 'orchestrator' && caller.role !== 'worker' && caller.role !== 'owner')) return fail('caller: role must be "orchestrator", "worker" or "owner"');
  if (isWorker(caller) && ORCHESTRATOR_ONLY.has(op.op)) return fail(`${op.op}: the orchestrator only`);
  return handler(rec, op, caller, at, ctx);
}

function openRecords(launchDir, opts = {}) {
  if (typeof launchDir !== 'string' || !launchDir) throw new TypeError('openRecords: launchDir is required');
  const now = opts.now || (() => new Date());
  const dir = path.join(launchDir, RECORDS_DIR);
  const file = path.join(dir, RECORDS_FILE);

  function load() {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') return emptyRecords();
      throw e;
    }
    let raw;
    try { raw = JSON.parse(text); } catch (e) { throw new Error(`${file} is not valid JSON: ${e.message}`); }
    return normalize(raw);
  }

  function save(rec) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2) + '\n');
    fs.renameSync(tmp, file);
  }

  function read() { return clone(load()); }

  function apply(op, caller) {
    const name = op && typeof op.op === 'string' ? op.op : undefined;
    const prefix = name ? name.split('.')[0] : '';
    let rec;
    try { rec = load(); } catch (e) { return { ok: false, op: name, error: e.message, collection: null, keys: [] }; }
    const ctx = { launchDir: path.resolve(launchDir), pending: [] };
    let res = dispatch(rec, op, caller, now().toISOString(), ctx);
    const collection = res.collection || (has(COLLECTION_OF, prefix) ? COLLECTION_OF[prefix] : null);
    if (res.ok) {
      try {
        applyPending(ctx.pending);
        save(rec);
        sweepTools(rec, ctx);
      } catch (e) {
        res = fail(`could not write: ${e.message}`);
      }
    }
    const keys = res.keys || keysOf(rec, collection, op, caller);
    return { ...res, op: name, collection, keys };
  }

  return { file, read, apply };
}

module.exports = { openRecords, emptyRecords, LIMITS, OPS, RECORDS_DIR, RECORDS_FILE, TOOLS_DIR, ORCH_DIR, TOOL_KINDS, notesGateText, noteFromText };
