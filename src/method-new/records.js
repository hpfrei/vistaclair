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
// caller = { role: 'orchestrator' } | { role: 'worker', domain, row } | { role: 'owner' }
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
});

const OPS = Object.freeze([
  'row.put', 'row.close', 'row.remove',
  'decision.put', 'decision.remove',
  'domain.put', 'domain.rename', 'domain.merge', 'domain.remove',
  'entry.put', 'entry.remove',
  'note.put',
  'item.put', 'item.remove',   // owner items (question for the owner, blocks rows)
  'look.remove',               // the owner has looked
]);

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const DOMAIN_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/; // becomes a file name: lowercase, no dots

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const len = (s) => [...s].length;
const clone = (v) => JSON.parse(JSON.stringify(v));

function emptyRecords() {
  return { version: 1, rows: [], decisions: [], items: [], domains: {}, look: [], orchestratorNote: '' };
}

function normalize(raw) {
  const r = emptyRecords();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return r;
  for (const k of ['rows', 'decisions', 'items', 'look']) if (Array.isArray(raw[k])) r[k] = raw[k];
  if (raw.domains && typeof raw.domains === 'object' && !Array.isArray(raw.domains)) {
    for (const [name, d] of Object.entries(raw.domains)) {
      if (!d || typeof d !== 'object') continue;
      r.domains[name] = {
        area: typeof d.area === 'string' ? d.area : '',
        files: Array.isArray(d.files) ? d.files : [],
        entries: Array.isArray(d.entries) ? d.entries : [],
        usedAt: typeof d.usedAt === 'string' ? d.usedAt : '',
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
  const next = old ? { ...old } : { area: '', files: [], entries: [], usedAt: at };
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

function domainRename(rec, op, caller, at) {
  const e = firstError(checkDomainName(op.name), checkDomainName(op.to));
  if (e) return fail(e);
  if (!has(rec.domains, op.name)) return fail(`no such domain: ${op.name}`);
  if (has(rec.domains, op.to)) return fail(`domain ${op.to} exists: use domain.merge`);
  const out = {};
  for (const [n, d] of Object.entries(rec.domains)) out[n === op.name ? op.to : n] = d;
  rec.domains = out;
  rec.domains[op.to].usedAt = at;
  renameInRows(rec, op.name, op.to);
  return { ok: true, collection: 'domains', renamed: { from: op.name, to: op.to } };
}

function domainMerge(rec, op, caller, at) {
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
  into.entries = entries;
  into.files = files;
  into.usedAt = at;
  delete rec.domains[op.name];
  renameInRows(rec, op.name, op.into);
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

const HANDLERS = {
  'row.put': rowPut, 'row.close': rowClose, 'row.remove': rowRemove,
  'decision.put': decisionPut, 'decision.remove': decisionRemove,
  'domain.put': domainPut, 'domain.rename': domainRename, 'domain.merge': domainMerge, 'domain.remove': domainRemove,
  'entry.put': entryPut, 'entry.remove': entryRemove,
  'note.put': notePut,
  'item.put': itemPut, 'item.remove': itemRemove,
  'look.remove': lookRemove,
};

// What a worker may not touch at all, whatever the keys.
const ORCHESTRATOR_ONLY = new Set(['domain.put', 'domain.rename', 'domain.merge', 'domain.remove', 'item.put', 'item.remove', 'look.remove']);

const COLLECTION_OF = { row: 'rows', decision: 'decisions', item: 'items', domain: 'domains', entry: 'entries', look: 'look', note: 'note' };

function keysOf(rec, collection, op) {
  switch (collection) {
    case 'rows': return rec.rows.map((x) => x.key);
    case 'decisions': return rec.decisions.map((x) => x.key);
    case 'items': return rec.items.map((x) => x.key);
    case 'domains': return Object.keys(rec.domains);
    case 'look': return rec.look.map((x) => x.row);
    case 'entries': return op && typeof op.domain === 'string' && has(rec.domains, op.domain) ? rec.domains[op.domain].entries.map((x) => x.key) : [];
    default: return [];
  }
}

function dispatch(rec, op, caller, at) {
  if (!op || typeof op !== 'object' || typeof op.op !== 'string') return fail('op: an object with an op name is required');
  const handler = has(HANDLERS, op.op) ? HANDLERS[op.op] : null;
  if (!handler) return fail(`unknown op: ${op.op} (known: ${OPS.join(', ')})`);
  if (!caller || (caller.role !== 'orchestrator' && caller.role !== 'worker' && caller.role !== 'owner')) return fail('caller: role must be "orchestrator", "worker" or "owner"');
  if (isWorker(caller) && ORCHESTRATOR_ONLY.has(op.op)) return fail(`${op.op}: the orchestrator only`);
  return handler(rec, op, caller, at);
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
    const res = dispatch(rec, op, caller, now().toISOString());
    const collection = res.collection || (has(COLLECTION_OF, prefix) ? COLLECTION_OF[prefix] : null);
    if (res.ok) save(rec);
    const keys = res.keys || keysOf(rec, collection, op);
    return { ...res, op: name, collection, keys };
  }

  return { file, read, apply };
}

module.exports = { openRecords, emptyRecords, LIMITS, OPS, RECORDS_DIR, RECORDS_FILE };
