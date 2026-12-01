'use strict';
// launch_cli of the new session method: the extra parameters (domain, row, check, touches) and the
// check of a launch (B6). A launch names the domain the worker works for and a row of the board;
// nothing is written here before commit(), which the caller runs once every other check passed.
// Requires only the files beside it.
//
//   launchParams                      -> { name: JSON-schema property } (added to launch_cli's schema)
//   launchFields(run, args, api)      -> { args, note?, commit({ queued, after }?) }; throws an Error on a refusal
//                                        args.title = "<domain> · <row title>" (a prefix already on the title is stripped first, also from the row's own title)
//                                        the domain's app tools join `tools` when the run may grant them (note: what was handed over or skipped)
//                                        commit() writes the row through the board tool (state "doing"; with queued: "queued"
//                                        plus " after <ids>") and answers the worker's method record { domain, row[, touches] }
//   launchState(run, method, event, api) -> nothing; event 'started' sets the row of method.row to "doing" when it is not,
//                                        'dropped' sets a "queued..." or "doing" row back to "open"; never throws, never makes a row
//
// api = { launchDirOf(cwd), excludeFromGit(dir), addOwnerItems(run, items), grantableTools(run, names, { model, engine }) }
// (src/orchestration.js methodApi).

const { openRecords, LIMITS } = require('./records');
const tool = require('./tool');

const launchParams = Object.freeze({
  domain: { type: 'string', description: 'The board domain this worker works for (required). An existing one, or add it first with the board tool: board { action: "domain", domain, area, files }.' },
  row: { type: 'string', description: 'The board row this worker works: an existing row key, or the key of a new row. Left out: the next free key (r1, r2, ...).' },
  check: { type: 'string', description: 'A new row: the check that proves it done (an existing row keeps its check unless given).' },
  touches: { type: 'array', items: { type: 'string' }, description: 'The other domains the row touches.' },
});

const len = (s) => [...s].length;
const isText = (v) => typeof v === 'string' && v.trim() !== '';
const given = (v) => v !== undefined && v !== null;

// `title` without a leading "<domain> · " (the dot with any spaces around it, any case).
function bare(domain, title) {
  if (typeof title !== 'string') return title;
  const esc = domain.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const out = title.replace(new RegExp(`^\\s*${esc}\\s*·\\s*`, 'i'), '');
  return out.trim() ? out : title;
}

// The records of `launchDir`, or null when there are none to read.
function recordsOf(launchDir) {
  try { return openRecords(launchDir).read(); } catch { return null; }
}

const names = (list) => (list.length ? list.join(', ') : 'none yet');

function tooBig(field, v, max) {
  const n = len(v);
  return n > max ? `${field}: shorten or replace (${n} of ${max})` : null;
}

// The first refusal of the sizes of the fields the launch gives, or null.
function sizeError({ title, task, check, touches }) {
  if (given(title) && typeof title === 'string') { const e = tooBig('title', title, LIMITS.title); if (e) return e; }
  if (given(task) && typeof task === 'string') { const e = tooBig('task', task, LIMITS.task); if (e) return e; }
  if (given(check)) { const e = tooBig('check', check, LIMITS.short); if (e) return e; }
  if (Array.isArray(touches)) {
    if (touches.length > LIMITS.list) return `touches: shorten or replace (${touches.length} of ${LIMITS.list})`;
    for (const s of touches) { const e = tooBig('touches item', s, LIMITS.short); if (e) return e; }
  }
  return null;
}

function nextFreeKey(records) {
  const taken = new Set([...records.rows.map((r) => r.key), ...records.look.map((l) => l.row)]);
  let n = 1;
  while (taken.has(`r${n}`)) n += 1;
  return `r${n}`;
}

// The app tools of a domain a launch may hand its worker: { out, note } where `tools` is the list to
// set (absent: leave as given). A name goes through the normal grant path (api.grantableTools only probes).
function domainTools(run, domain, records, rest, api) {
  if (given(rest.tools) && !Array.isArray(rest.tools)) return {}; // the grant path refuses its shape
  const have = Array.isArray(rest.tools) ? rest.tools : [];
  const list = (records.domains[domain].tools || []).filter((t) => t && t.kind === 'app' && isText(t.where)).map((t) => t.where.trim());
  const names = [...new Set(list)].filter((n) => !have.includes(n));
  if (!names.length) return {};
  if (given(rest.host) && rest.host !== '') {
    return { note: `domain "${domain}" app tools (${names.join(', ')}) are not handed to a remote worker.` };
  }
  if (typeof api.grantableTools !== 'function') {
    return { note: `domain ${domain}'s app tools (not handed over): ${names.join(', ')}; pass them in tools` };
  }
  const { ok, skipped } = api.grantableTools(run, names, { model: rest.model, engine: rest.engine });
  const parts = [];
  if (ok.length) parts.push(`domain "${domain}" app tools handed over: ${ok.join(', ')}.`);
  if (skipped.length) parts.push(`Not granted (skipped): ${skipped.map((s) => `${s.name} (${String(s.why).slice(0, 160)})`).join(', ')}.`);
  return { ...(ok.length ? { tools: [...have, ...ok] } : {}), note: parts.join(' ') };
}

function launchFields(run, args, api) {
  const a = args && typeof args === 'object' ? args : {};
  const { domain, row, check, touches, ...rest } = a;

  const launchDir = api.launchDirOf(run.root);
  const early = launchDir ? recordsOf(launchDir) : null;
  if (typeof domain !== 'string' || !domain.trim()) {
    const known = early ? Object.keys(early.domains) : [];
    throw new Error(`domain is required: the board domain this worker works for. Existing domains: ${names(known)}; add one first with board { action: "domain", domain, area, files }. `
      + 'Also pass row: an existing row key, or a new row with title, task and check (touches: the other domains it touches).');
  }
  if (!launchDir) throw new Error(`there is no board for this run: its root ${run.root} has no launch directory (a worktree). Launch the run from the launch directory itself`);
  const records = early || recordsOf(launchDir);
  if (!records) throw new Error('the board cannot be read: .cli_sessions/records.json is not valid');
  if (!Object.hasOwn(records.domains, domain)) {
    throw new Error(`domain "${domain}" is not on the board. Existing domains: ${names(Object.keys(records.domains))}. Add it first: board { action: "domain", domain: "${domain}", area, files }`);
  }
  if (given(row) && !isText(row)) throw new Error('row: an existing row key, or the key of a new row');
  if (given(check) && typeof check !== 'string') throw new Error('check: must be a string');
  if (given(touches) && (!Array.isArray(touches) || touches.some((s) => !isText(s)))) throw new Error('touches: must be a list of strings (domain names)');
  const touchList = given(touches) ? touches : undefined;
  const checkText = given(check) ? check : undefined;

  const old = isText(row) ? records.rows.find((r) => r.key === row) : null;
  let key;
  let title = bare(domain, rest.title);
  let task = rest.task;
  const patch = {}; // what the launch gives of the row: written at commit
  if (old) {
    key = old.key;
    if (old.owner !== domain) {
      throw new Error(old.owner
        ? `row ${key} belongs to domain "${old.owner}", not "${domain}": launch it with domain "${old.owner}"`
        : `row ${key} has no owner domain: give it one first (board { action: "row", key: "${key}", owner: "${domain}" })`);
    }
    if (given(title) && !isText(title)) throw new Error('title: a non-empty string');
    if (given(task) && !isText(task)) throw new Error('task: a non-empty string');
    if (isText(title)) patch.title = title; else title = bare(domain, old.title);
    if (isText(task)) patch.task = task; else task = isText(old.task) ? old.task : old.title;
    if (checkText !== undefined) patch.check = checkText;
  } else {
    key = isText(row) ? row.trim() : nextFreeKey(records);
    const missing = [];
    if (!isText(title)) missing.push('title');
    if (!isText(task)) missing.push('task');
    if (!isText(checkText)) missing.push('check');
    if (missing.length) {
      throw new Error(`${isText(row) ? `row ${key} is not on the board` : 'no row given'}: a new row (${key}) needs ${missing.join(', ')}. Pass these, or the key of an existing row (${names(records.rows.map((r) => r.key))})`);
    }
    Object.assign(patch, { title, task, check: checkText });
  }
  if (touchList !== undefined) patch.touches = touchList;
  const sizeErr = sizeError({ title, task, check: checkText, touches: touchList });
  if (sizeErr) throw new Error(sizeErr);

  const out = { ...rest, title: `${domain} · ${title}`, task };
  const remote = given(rest.host) && rest.host !== '';
  if (out.closeWhenDone === undefined && !remote) out.closeWhenDone = true;

  const dt = domainTools(run, domain, records, rest, api);
  if (dt.tools) out.tools = dt.tools;

  return {
    args: out,
    ...(dt.note ? { note: dt.note } : {}),
    commit({ queued = false, after = [] } = {}) {
      const state = queued ? `queued${Array.isArray(after) && after.length ? ` after ${after.join(', ')}` : ''}` : 'doing';
      const call = { action: 'row', key, ...patch, owner: domain, state };
      const res = tool.callTool(run, { role: 'orchestrator', worker: null }, 'board', call, api);
      if (res && res.error) throw new Error(`the row was not written: ${res.error}`);
      return { domain, row: key, ...(touchList !== undefined ? { touches: touchList } : {}) };
    },
  };
}

// What became of a launch: the row of method.row follows it. Never throws; a missing row stays missing.
function launchState(run, method, event, api) {
  try {
    const dir = api.launchDirOf(run.root);
    const records = dir ? recordsOf(dir) : null;
    const row = records && method && records.rows.find((r) => r.key === method.row);
    if (!row) return;
    const state = typeof row.state === 'string' ? row.state : '';
    let next = null;
    if (event === 'started' && state !== 'doing') next = 'doing';
    else if (event === 'dropped' && (state === 'doing' || state.startsWith('queued'))) next = 'open';
    if (next) tool.callTool(run, { role: 'orchestrator', worker: null }, 'board', { action: 'row', key: row.key, state: next }, api);
  } catch { /* the launch path goes on */ }
}

module.exports = { launchParams, launchFields, launchState };
