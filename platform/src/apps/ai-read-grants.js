// Owner-granted, read-only roots for an app's aiPrompt runs (docs/ai-read-scope.md
// "Read grants").
//
// An app ASKS (`request`); the owner decides on the `ai.readGrant` governance
// card (capabilities/ai.js declares the kind, owner-only approve) whose
// executor calls `add`. An app can never grant itself anything: `add` is
// reached only from that executor, the dashboard revokes (`revoke`) and ticks
// `.data/` (`setIncludesData`). The store is one JSON file under core's
// dataHome, outside every app directory; it is re-read on each call, so a
// revoke takes effect for the next aiPrompt and an own-process runner reads
// the same truth. The path guard rails (read only, refused names) live in
// ai-read-scope.js `decide`, which the hook runs.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readScope = require('./ai-read-scope');

const FILE = 'ai-read-grants.json';
const KIND = 'ai.readGrant';
const APP_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const REASON_MAX = 500;

let opts = {};
// init({ dataHome?, appsDir?, broadcaster?, governance?, audience? }) — tests inject.
function init(options = {}) { opts = { ...opts, ...options }; }

function appsDir() {
  return opts.appsDir || require('./app-manager').APPS_DIR;
}
function storeFile() {
  const home = opts.dataHome || path.join(appsDir(), '..', 'data');
  return path.join(home, FILE);
}
function governance() { return opts.governance || require('./governance/horst-governance'); }
function currentAudience() {
  if (typeof opts.audience === 'function') return opts.audience();
  return require('./spend-context').audience();
}

function load() {
  try {
    const data = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
    return { version: 1, grants: Array.isArray(data?.grants) ? data.grants : [] };
  } catch { return { version: 1, grants: [] }; }
}
function save(data) {
  const file = storeFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { opts.broadcaster?.broadcast({ type: 'app:aiReadGrants:changed' }); } catch { /* best effort */ }
}

function badParams(msg) { const e = new Error(msg); e.code = 'E_BAD_PARAMS'; return e; }
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const under = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

function appDirOf(name) {
  if (typeof name !== 'string' || !APP_NAME_RE.test(name)) return null;
  const dir = path.join(appsDir(), name);
  return fs.existsSync(path.join(dir, 'manifest.json')) ? real(dir) : null;
}

// The real root a request or a card names, or a thrown reason. Shared by the
// request, the kind's validate (also after an owner edit) and `add`.
function resolveRoot(requester, { app, path: p } = {}) {
  const ownDir = appDirOf(requester);
  if (!ownDir) throw badParams(`unknown app "${requester}"`);
  let root;
  let targetApp = null;
  if (app !== undefined && app !== null) {
    if (p !== undefined && p !== null) throw badParams('give { app } or { path }, not both');
    if (app === requester) throw badParams('an app reads its own directory without a grant');
    root = appDirOf(app);
    if (!root) throw badParams(`unknown app "${app}"`);
    targetApp = app;
  } else {
    if (typeof p !== 'string' || !path.isAbsolute(p) || p.includes('\0')) throw badParams('path must be an absolute path');
    if (p.split(/[\\/]+/).includes('..')) throw badParams('a ".." segment is not allowed');
    root = real(p);
    if (!root) throw badParams(`${p} does not exist`);
  }
  const c = readScope.canonicalizeRoots([root], { appsDir: appsDir() });
  if (!c.roots.length) throw badParams(`${root}: ${c.rejected[0]?.reason || 'not usable'}`);
  if (under(root, ownDir) || under(ownDir, root)) throw badParams(`${root}: the app's own directory or a parent of it`);
  const guard = readScope.grantGuard(root, { root, includesData: true });
  if (guard) throw badParams(`${root}: ${guard}`);
  return { root, targetApp };
}

const pub = (g) => ({ id: g.id, root: g.root, ...(g.targetApp ? { app: g.targetApp } : {}), at: g.at, includesData: g.includesData === true });

// The calling app's active grants (fs.readGrants), oldest first.
function list(requester) {
  return load().grants.filter((g) => g.app === requester && !g.revokedAt).map(pub);
}

// What an aiPrompt run may apply: only the owner's work, only roots that
// still exist (by their real path today).
function grantsFor(requester, audience) {
  if (audience !== 'owner' || requester === 'platform') return [];
  const out = [];
  for (const g of load().grants) {
    if (g.app !== requester || g.revokedAt) continue;
    const r = real(g.root);
    if (r) out.push({ id: g.id, root: r, ...(g.targetApp ? { app: g.targetApp } : {}), includesData: g.includesData === true });
  }
  return out;
}

const covering = (grants, requester, root, includesData) => grants.find((g) => g.app === requester && !g.revokedAt
  && under(root, g.root) && (g.includesData === true || !includesData));

// fs.requestReadGrant: never grants by itself. Returns the active grant when
// one already covers the root; else stages the owner's card and answers
// pending (or denied, when the owner refused this same request).
async function request(requester, target, reason, { includeData = false } = {}) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) throw badParams('requestReadGrant takes { app } or { path }');
  if (reason !== undefined && reason !== null && (typeof reason !== 'string' || reason.length > REASON_MAX)) throw badParams(`reason must be a string of at most ${REASON_MAX} chars`);
  if (typeof includeData !== 'boolean') throw badParams('includeData must be a boolean');
  const audience = currentAudience();
  if (audience !== 'owner') {
    const e = new Error('a read grant can only be requested by the owner\'s work, not for an app user or visitor');
    e.code = 'E_EXTERNAL_CEILING';
    throw e;
  }
  const { root, targetApp } = resolveRoot(requester, target);
  const data = load();
  const have = covering(data.grants, requester, root, includeData);
  if (have) return { granted: true, pending: false, ...pub(have), root: have.root };
  const generation = data.grants.filter((g) => g.app === requester && g.root === root).length;
  const payload = { app: requester, root, ...(targetApp ? { targetApp } : {}), includesData: includeData, reason: reason || '', generation };
  const r = await governance().requestAction(KIND, payload, { origin: 'app', summary: describe(payload) });
  const proposal = r?.proposal || r || null;
  const base = { granted: false, root, ...(targetApp ? { app: targetApp } : {}), includesData: includeData, proposalId: proposal?.id || null };
  if (proposal?.status === 'denied') return { ...base, pending: false, denied: true };
  if (proposal?.status === 'executed') {
    const now = covering(load().grants, requester, root, includeData);
    if (now) return { granted: true, pending: false, ...pub(now), root: now.root, proposalId: base.proposalId };
  }
  return { ...base, pending: true };
}

function describe(p) {
  const what = p.targetApp ? `app "${p.targetApp}" (${p.root})` : p.root;
  return `Let AI calls of "${p.app}" read ${what}${p.includesData ? ', including .data/' : ''}`;
}

// The kind's validate: the payload must still name a usable root.
function validatePayload(p) {
  if (!p || typeof p !== 'object') throw new Error('payload must be an object');
  if (typeof p.root !== 'string') throw new Error('payload requires root');
  const target = p.targetApp ? { app: p.targetApp } : { path: p.root };
  const { root } = resolveRoot(p.app, target);
  if (root !== p.root) throw new Error(`root must be the real path ${root}`);
  if (p.includesData !== undefined && typeof p.includesData !== 'boolean') throw new Error('includesData must be a boolean');
}

// The kind's executor (the owner approved): records the grant.
function add(p, proposal) {
  validatePayload(p);
  const data = load();
  const live = data.grants.find((g) => g.app === p.app && g.root === p.root && !g.revokedAt);
  if (live) {
    if (p.includesData === true) live.includesData = true;
    save(data);
    return { ok: true, id: live.id, summary: `${describe({ ...p, includesData: live.includesData })} (already granted)` };
  }
  const g = {
    id: `rg_${crypto.randomBytes(6).toString('hex')}`, app: p.app, root: p.root,
    ...(p.targetApp ? { targetApp: p.targetApp } : {}), includesData: p.includesData === true,
    at: new Date().toISOString(), reason: p.reason || '', proposalId: proposal?.id || null,
  };
  data.grants.push(g);
  save(data);
  return { ok: true, id: g.id, summary: describe(p) };
}

// Dashboard (owner): revoke one grant; the next aiPrompt no longer applies it.
function revoke(requester, id) {
  const data = load();
  const g = data.grants.find((x) => x.id === id && x.app === requester && !x.revokedAt);
  if (!g) return { error: `no active read grant ${id} for "${requester}"` };
  g.revokedAt = new Date().toISOString();
  save(data);
  return { ok: true };
}

// Dashboard (owner): the "include .data/" tick on one grant.
function setIncludesData(requester, id, on) {
  const data = load();
  const g = data.grants.find((x) => x.id === id && x.app === requester && !x.revokedAt);
  if (!g) return { error: `no active read grant ${id} for "${requester}"` };
  g.includesData = on === true;
  save(data);
  return { ok: true };
}

module.exports = { KIND, init, list, grantsFor, request, validatePayload, add, revoke, setIncludesData, describe, storeFile };
