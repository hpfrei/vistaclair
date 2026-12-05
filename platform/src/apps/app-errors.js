// App error log — the persisted, per-app, redacted record of runtime errors
// that build/change sessions and the app's own page can read (`events.errors`,
// `.vistaclair/errors.json`, `scripts/app-errors.js`).
//
// OWNED BY app-guard (app-guard.js calls `add` from `record`, which every
// attributed failure already goes through) — this module is the storage and
// the query half of that duty, not a second collector. The two extra feeds
// are the ones app-guard cannot see: failed routes that answered ≥500 without
// throwing (`routeWatcher`) and `ctx.ensureSchema` failures (`add` directly).
//
// One row per distinct (source, kind, message, location, method, path); a
// repeat bumps `count` / `lastAt`. At most MAX_ENTRIES rows per app (the
// least recently seen goes first), none older than RETENTION_MS. Persisted as
// `<dir>/<app>.json`, written coalesced (FLUSH_MS) and atomically; with no
// `init({ dir })` (tests, throwaway harnesses) the log stays in memory.
//
// Everything stored is redacted first (`redact`): environment values, the
// app's own stored secrets, Authorization-style header values and `key=` /
// `token=` query values become `[redacted]`.
//
// No requires on app-manager at load time: scripts/app-errors.js reads the
// persisted file with this module and no running server.

const fs = require('fs');
const path = require('path');

const MAX_ENTRIES = 200;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const FLUSH_MS = 1000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MSG_MAX = 500;
const STACK_MAX = 4000;
const LOC_MAX = 200;
const REDACTED = '[redacted]';

let dir = null;
const logs = new Map();       // app → Map(key → entry)
const dirty = new Set();
let timer = null;

function init(options = {}) {
  flush();
  dir = options.dir || null;
  logs.clear();
}

const safeName = (app) => String(app).replace(/[^A-Za-z0-9._-]/g, '_');
const fileFor = (app, base) => path.join(base || dir, `${safeName(app)}.json`);

// ---- redaction -----------------------------------------------------------

// Environment names whose values are not secrets (paths, locale, shell).
const ENV_SKIP = /^(PATH|HOME|PWD|OLDPWD|SHELL|USER|LOGNAME|LANG|LANGUAGE|LC_.*|TERM|TMPDIR|TEMP|TMP|HOSTNAME|NODE_ENV|NODE_PATH|NODE_OPTIONS|XDG_.*|DISPLAY|EDITOR|PAGER|COLORTERM|SHLVL|_|INIT_CWD|npm_.*)$/i;
const SECRET_NAME = /key|token|secret|pass|auth|cred|private|cert|dsn|bearer|salt/i;
const QUERY_KEYS = 'key|api_?key|apikey|token|access_token|refresh_token|id_token|auth|authorization|secret|client_secret|password|passwd|pwd|sig|signature|code';
const QUERY_RE = new RegExp(`([?&;]|\\b)(${QUERY_KEYS})=([^&\\s"'<>)\\]]+)`, 'gi');
const HEADER_RE = /\b(authorization|proxy-authorization|x-goog-api-key|x-api-key|api-key|cookie|set-cookie)(["']?\s*[:=]\s*["']?)(?:(?:bearer|basic|token)\s+)?[^\r\n"',}]+/gi;
const BEARER_RE = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

function secretValues(app) {
  const out = [];
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== 'string' || ENV_SKIP.test(k) || v.startsWith('/')) continue;
    if (v.length >= (SECRET_NAME.test(k) ? 6 : 12)) out.push(v);
  }
  try {
    const appDir = require('./app-manager').appDir(app);
    const stored = require('./app-secrets').readSecrets(appDir);
    for (const v of Object.values(stored || {})) {
      if (typeof v === 'string' && v.length >= 4) out.push(v);
    }
  } catch { /* no manager / no secrets file: nothing more to hide */ }
  return out.sort((a, b) => b.length - a.length);
}

function redact(app, text, values) {
  let s = String(text == null ? '' : text);
  for (const v of values || secretValues(app)) {
    if (s.includes(v)) s = s.split(v).join(REDACTED);
  }
  return s
    .replace(HEADER_RE, (m, name, sep) => `${name}${sep}${REDACTED}`)
    .replace(BEARER_RE, (m, kind) => `${kind} ${REDACTED}`)
    .replace(QUERY_RE, (m, lead, k) => `${lead}${k}=${REDACTED}`);
}

// ---- locations -----------------------------------------------------------

// First `file:line:col` of a stack, made relative to the app dir. `at fn
// (file:1:2)`, `at file:1:2` and `fn@url:1:2` are all read.
function locationFromStack(stack, appDir) {
  if (typeof stack !== 'string') return '';
  for (const line of stack.split('\n')) {
    const m = /(?:\(|\bat\s+|@)((?:[a-z]+:\/\/|\/|[A-Za-z]:\\)?[^\s()]+?):(\d+):(\d+)\)?\s*$/.exec(line.trim());
    if (!m) continue;
    let file = m[1];
    if (/node:|node_modules/.test(file)) continue;
    if (appDir && file.startsWith(appDir + path.sep)) file = file.slice(appDir.length + 1);
    return `${file}:${m[2]}:${m[3]}`.slice(0, LOC_MAX);
  }
  return '';
}

// A browser script URL → the app-relative file the owner would open
// (`public/storyboard.js`): origin and `/app/<name>/` prefix off, query off.
function browserFile(source, app) {
  if (!source || /^\((?:unknown|promise)\)$/.test(source)) return '';
  let p = String(source);
  try { p = new URL(p, 'http://x').pathname; } catch { p = p.split(/[?#]/)[0]; }
  p = p.replace(new RegExp(`^/(?:app|apps|s)/${String(app).replace(/[^A-Za-z0-9_-]/g, '\\$&')}/`), '/').replace(/^\/+/, '');
  if (!p) return '';
  return /^(public|src|lib)\//.test(p) ? p : `public/${p}`;
}

// ---- the log -------------------------------------------------------------

function load(app) {
  let log = logs.get(app);
  if (log) return log;
  log = new Map();
  if (dir) {
    try {
      const doc = JSON.parse(fs.readFileSync(fileFor(app), 'utf-8'));
      for (const e of Array.isArray(doc.entries) ? doc.entries : []) log.set(keyOf(e), e);
    } catch { /* none yet / unreadable: start empty */ }
  }
  logs.set(app, log);
  return log;
}

const keyOf = (e) => [e.source, e.kind, e.message, e.location || '', e.method || '', e.path || ''].join('\u0001');

function prune(log, now) {
  const cutoff = now - RETENTION_MS;
  for (const [k, e] of log) if (!(e.lastAt >= cutoff)) log.delete(k);
  if (log.size > MAX_ENTRIES) {
    const keep = [...log.entries()].sort((a, b) => b[1].lastAt - a[1].lastAt).slice(0, MAX_ENTRIES);
    log.clear();
    for (const [k, e] of keep) log.set(k, e);
  }
}

function clip(v, n) { const s = String(v == null ? '' : v); return s.length > n ? s.slice(0, n) + '…' : s; }

// One error. `r`: { source: 'browser'|'server', kind, message, location?, stack?,
// method?, path?, status?, job?, at? }. Returns the stored entry, or null for a
// platform pseudo-app or an entry without a message.
function add(app, r) {
  if (typeof app !== 'string' || !app || app === 'horst' || app.startsWith('__') || !r) return null;
  try {
    const now = Number(r.at) || Date.now();
    const values = secretValues(app);
    const rd = (v, n) => clip(redact(app, v, values), n);
    const source = r.source === 'browser' ? 'browser' : 'server';
    const message = rd(r.message, MSG_MAX);
    if (!message) return null;
    const e = {
      source, kind: rd(r.kind || 'error', 60), message,
      location: rd(r.location || '', LOC_MAX),
      stack: rd(r.stack || '', STACK_MAX),
    };
    if (r.method) e.method = String(r.method).toUpperCase().slice(0, 10);
    if (r.path) e.path = rd(String(r.path).split('?')[0], LOC_MAX);
    if (Number.isFinite(Number(r.status)) && r.status !== null && r.status !== '') e.status = Number(r.status);
    if (r.job) e.job = rd(r.job, 100);
    const log = load(app);
    const key = keyOf(e);
    const hit = log.get(key);
    if (hit) {
      hit.count += 1;
      hit.lastAt = Math.max(hit.lastAt, now);
      if (e.status != null) hit.status = e.status;
      if (!hit.stack && e.stack) hit.stack = e.stack;
      log.delete(key); log.set(key, hit);   // newest last
    } else {
      log.set(key, { ...e, count: 1, firstAt: now, lastAt: now });
    }
    prune(log, Date.now());
    if (dir) { dirty.add(app); schedule(); }
    return log.get(key) || null;
  } catch { return null; }
}

// What app-guard hands over: its surface name, the thrown value and the extra
// fields of the record. `extra.report` carries what only the caller knows
// (browser location/stack/kind, route method/path/status, job name).
function fromGuard(app, surface, err, extra) {
  const rep = (extra && extra.report) || {};
  const message = err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err);
  const stack = typeof rep.stack === 'string' ? rep.stack : (err && typeof err === 'object' && typeof err.stack === 'string' ? err.stack : '');
  if (surface === 'browser') {
    return add(app, { source: 'browser', kind: rep.kind || 'error', message, location: rep.location || locationFromStack(stack), stack });
  }
  let appDir = '';
  try { appDir = require('./app-manager').appDir(app); } catch { /* no manager */ }
  const kinds = { route: 'route', 'routes.setup': 'setup', start: 'start', process: 'process', 'jobs.run': 'job' };
  const kind = kinds[surface] || (/^tools\./.test(surface) ? 'tool' : surface);
  return add(app, {
    source: 'server', kind, message, stack: stack.split(appDir ? appDir + path.sep : '\0').join(''),
    location: rep.location || locationFromStack(stack, appDir),
    method: rep.method, path: rep.path, status: rep.status, job: rep.job || (surface === 'jobs.run' ? (extra && extra.jobId) : undefined),
  });
}

// ---- queries -------------------------------------------------------------

function parseSince(since, now = Date.now()) {
  if (since == null || since === '') return 0;
  if (typeof since === 'number' && Number.isFinite(since)) return since;
  const s = String(since).trim();
  if (/^\d{10,}$/.test(s)) return Number(s);
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d|w)$/i.exec(s);
  if (!m) throw new Error('since must be epoch ms or a relative string like "30m", "1h", "7d"');
  const unit = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 }[m[2].toLowerCase()];
  return now - Number(m[1]) * unit;
}

// Newest first (by lastAt). { source, since, limit } all optional.
function select(entries, opts = {}, now = Date.now()) {
  const o = opts || {};
  if (o.source != null && o.source !== '' && o.source !== 'browser' && o.source !== 'server') {
    throw new Error("source must be 'browser' or 'server'");
  }
  const since = parseSince(o.since, now);
  let limit = Number(o.limit);
  if (!Number.isFinite(limit) || limit < 1) limit = DEFAULT_LIMIT;
  limit = Math.min(Math.floor(limit), MAX_LIMIT);
  const cutoff = Math.max(since, now - RETENTION_MS);
  const rows = entries
    .filter((e) => e.lastAt >= cutoff && (!o.source || e.source === o.source))
    .sort((a, b) => b.lastAt - a.lastAt);
  return { entries: rows.slice(0, limit), total: rows.length };
}

// The bridge method's body. Only this app's own entries are ever read.
function query(app, opts) {
  const log = load(app);
  prune(log, Date.now());
  return select([...log.values()].map((e) => ({ ...e })), opts);
}

// ---- persistence ---------------------------------------------------------

function schedule() {
  if (timer) return;
  timer = setTimeout(flush, FLUSH_MS);
  timer.unref?.();
}

function flush() {
  if (timer) { clearTimeout(timer); timer = null; }
  if (!dir) { dirty.clear(); return; }
  for (const app of dirty) {
    try {
      const log = logs.get(app);
      if (!log) continue;
      prune(log, Date.now());
      fs.mkdirSync(dir, { recursive: true });
      const file = fileFor(app);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ app, at: Date.now(), entries: [...log.values()] }) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) { console.warn(`[app-errors] ${app}: could not persist: ${err.message}`); }
  }
  dirty.clear();
}
process.on('exit', () => { try { flush(); } catch { /* exiting */ } });

// Entries of the persisted file with no server running (scripts/app-errors.js).
function readFile(app, baseDir) {
  try {
    const doc = JSON.parse(fs.readFileSync(fileFor(app, baseDir), 'utf-8'));
    return Array.isArray(doc.entries) ? doc.entries : [];
  } catch { return []; }
}

// `.vistaclair/errors.json` for a session: the same entries, newest first.
function sidecar(app) {
  const { entries, total } = query(app, { limit: MAX_LIMIT });
  return { app, at: new Date().toISOString(), retentionDays: RETENTION_MS / 864e5, total, entries };
}

// ---- human output --------------------------------------------------------

const hhmmss = (t) => new Date(t).toTimeString().slice(0, 8);

function formatLine(e) {
  const times = `first ${hhmmss(e.firstAt)} last ${hhmmss(e.lastAt)}`;
  const n = `×${e.count}`;
  if (e.source === 'server' && e.method && e.path) {
    const msg = e.message.length > 80 ? e.message.slice(0, 80) + '…' : e.message;
    return `server   ${e.method} ${e.path} → ${e.status || 500} "${msg}"  ${n}  ${times}`;
  }
  const where = e.location || (e.job ? `job ${e.job}` : e.kind);
  const msg = e.kind && e.kind !== 'error' && e.source === 'server' ? `${e.kind}: ${e.message}` : e.message;
  return `${e.source.padEnd(8)} ${where}  ${msg}  ${n}  ${times}`;
}

// ---- routes that answered ≥500 -------------------------------------------

// Express middleware for the app's router: a response with status ≥500 that
// the error middleware did not already log is recorded (method, path, status,
// the message of its JSON `error` / `message` or the start of its text body).
function routeWatcher(app) {
  return function appErrorWatcher(req, res, next) {
    const send = res.send;
    let body;
    res.send = function patched(b) { if (body === undefined) body = b; return send.apply(this, arguments); };
    res.on('finish', () => {
      if (res.statusCode < 500 || res.locals?.__appErrorLogged) return;
      let message = `HTTP ${res.statusCode}`;
      try {
        if (typeof body === 'string' || Buffer.isBuffer(body)) {
          const text = String(body);
          let j = null;
          try { j = JSON.parse(text); } catch { /* plain text */ }
          const m = j && (j.error || j.message);
          message = m ? (typeof m === 'string' ? m : JSON.stringify(m)) : (text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) || message);
        } else if (body && typeof body === 'object') {
          const m = body.error || body.message;
          if (m) message = typeof m === 'string' ? m : JSON.stringify(m);
        }
      } catch { /* keep the status line */ }
      add(app, { source: 'server', kind: 'route', message, method: req.method, path: req.path, status: res.statusCode });
    });
    next();
  };
}

// Tests only.
function _reset() {
  if (timer) { clearTimeout(timer); timer = null; }
  dirty.clear(); logs.clear(); dir = null;
}

module.exports = {
  init, add, fromGuard, query, select, parseSince, readFile, sidecar, flush, formatLine, routeWatcher,
  redact, locationFromStack, browserFile, _reset,
  MAX_ENTRIES, RETENTION_MS, DEFAULT_LIMIT, MAX_LIMIT,
};
