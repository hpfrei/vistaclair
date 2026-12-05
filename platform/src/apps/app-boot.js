#!/usr/bin/env node
// Boot check: run an app's real boot path headlessly and report what breaks.
// The dynamic half of the app gate (app-lint is the static half; `app-lint --boot` runs both).
//
//   node src/apps/app-boot.js <appDir> [--settle ms] [--timeout ms] [--json]
//   require('./app-boot').bootCheck(appDir, { settleMs, timeoutMs }) → { ok, findings, ms }
//
// What it does, all in a CHILD process (`--run`, its own process group) under a
// hard timeout — an app's routes.js is never mounted in the calling process:
//   - mounts routes.js on an express router at `/apps/<name>/` the way
//     app-manager.mountRoutes does (setup(router, ctx), then static public/),
//     on a loopback port of the child, with a ctx of the real shape whose
//     members are inert fakes — except the db members, which run on a
//     THROWAWAY schema `vc_bootcheck_<time>_<rand>` of the platform's MariaDB
//     (created on first use, dropped in finally; a killed run is dropped by a
//     `--drop` child; stale ones older than STALE_MS are swept on every run);
//   - loads a fake dashboard page in headless Chromium (app-browser's
//     launcher) holding `<iframe data-app-iframe src="/apps/<name>/">`, the
//     shape the dashboard uses, and answers the runtime's postMessage Bridge
//     with documented-shape fakes or a typed "not available in the boot
//     check" rejection. Every request is intercepted: `/pro/*` from the
//     platform's public files (vc.js through src/vc-bundle.js), `/apps/<name>/*`
//     forwarded to the child's router, everything else aborted; name
//     resolution is mapped to NOTFOUND, so nothing reaches the network.
// Findings (rule `boot-check`, app-lint's shape { level, rule, file, line, message }):
//   error — an uncaught exception / unhandled rejection in the page during load
//   and settleMs after DOMContentLoaded; a <script> or stylesheet answering 404;
//   ctx.ensureSchema failing (the statement named); routes.js failing to load
//   or its setup throwing; a boot-time API call answering 5xx; the page not
//   loading in time. warn — the schema could not be checked, an external URL
//   was blocked, the manifest opted out (`bootCheck: false | "<reason>"`).

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const cp = require('child_process');

const RULE = 'boot-check';
const BOOT_MARK = 'not available in the boot check';
const ORIGIN = 'https://boot.local';
const HOST_PATH = '/__vc_boot_host.html';
const SCHEMA_PREFIX = 'vc_bootcheck_';
const SCHEMA_RE = /^vc_bootcheck_([0-9a-z]+)_[0-9a-f]+$/;
const STALE_MS = 10 * 60 * 1000;
const DEFAULT_SETTLE_MS = 3000;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_CONCURRENT = 2;
const FORWARD_TIMEOUT_MS = 4000;
const SETUP_WAIT_MS = 5000;
// Chromium reports these when a ResizeObserver callback resizes what it
// observes; they are benign and the dashboard ignores them too.
const BENIGN = [/ResizeObserver loop completed with undelivered notifications/, /ResizeObserver loop limit exceeded/];

const PRO_PUBLIC = path.join(__dirname, '..', '..', 'public');          // platform/public → /pro/*
const CORE_PUBLIC = path.join(__dirname, '..', '..', '..', 'public');   // core public → /*

const clamp = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };
const oneLine = (s, n = 200) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);

function readManifest(appDir) {
  try { return JSON.parse(fs.readFileSync(path.join(appDir, 'manifest.json'), 'utf-8')); } catch { return {}; }
}

// The manifest opt-out. The key is owned by capabilities/browser.js.
function optOut(manifest) {
  const { parse } = require('./capabilities/browser').manifest.bootCheck;
  return parse(manifest && manifest.bootCheck);
}

function appNameOf(appDir) {
  const b = path.basename(appDir);
  return /^[a-z0-9][a-z0-9-]*$/.test(b) ? b : 'app';
}

// ---- parent side -------------------------------------------------------------

let _active = 0;

// Run the boot check of `appDir` in a child process. Never throws for an app
// failure — that is a finding; throws only for a bad call (no such dir, busy).
async function bootCheck(appDir, opts = {}) {
  const dir = path.resolve(String(appDir || ''));
  if (!appDir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`bootCheck: no such app directory: ${dir}`);
  const settleMs = clamp(opts.settleMs, 0, 30000, DEFAULT_SETTLE_MS);
  const timeoutMs = clamp(opts.timeoutMs, 5000, 120000, DEFAULT_TIMEOUT_MS);
  const started = Date.now();

  const skip = optOut(readManifest(dir));
  if (!skip.enabled) {
    return { ok: true, skipped: true, ms: 0, findings: [{ level: 'warn', rule: RULE, file: 'manifest.json', line: 0, message: `boot check skipped by manifest: ${skip.reason}` }] };
  }
  if (_active >= MAX_CONCURRENT) throw new Error('bootCheck: busy, too many boot checks running');
  _active++;
  try {
    return await runChild(dir, { settleMs, timeoutMs, env: opts.env }, started);
  } finally { _active--; }
}

function runChild(dir, { settleMs, timeoutMs, env }, started) {
  return new Promise((resolve) => {
    const childEnv = { ...process.env, ...(env || {}) };
    const child = cp.fork(__filename, ['--run', dir, '--settle', String(settleMs), '--timeout', String(timeoutMs)], {
      env: childEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let result = null;
    const schemas = new Set();
    let tail = '';
    const keep = (b) => { tail = (tail + b.toString()).slice(-4000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('message', (m) => {
      if (!m || typeof m !== 'object') return;
      if (m.type === 'schema' && SCHEMA_RE.test(m.name)) schemas.add(m.name);
      else if (m.type === 'dropped') schemas.delete(m.name);
      else if (m.type === 'result') result = m;
    });
    const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } };
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeoutMs);
    let done = false;
    const finish = async (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killGroup(); // Chromium and anything routes.js spawned
      for (const name of schemas) await dropInChild(name, dir, childEnv);
      const findings = result ? result.findings : [];
      if (!result) {
        findings.push(timedOut
          ? { level: 'error', rule: RULE, file: '(app)', line: 0, message: `boot check timed out after ${(timeoutMs / 1000).toFixed(1)} s: the page or routes.js setup did not finish (raise timeoutMs for a slow app)` }
          : { level: 'error', rule: RULE, file: '(app)', line: 0, message: `boot check process ended without a result (${signal || 'exit ' + code}): ${oneLine(tail.split('\n').filter(Boolean).slice(-3).join(' | '), 300) || 'no output'}` });
      }
      resolve({ ok: !findings.some((f) => f.level === 'error'), findings, ms: Date.now() - started });
    };
    child.on('exit', finish);
    child.on('error', (err) => { tail += `\n${err.message}`; finish(null, null); });
  });
}

// A run that was killed could not drop its schema: a short child does it.
function dropInChild(name, dir, env) {
  return new Promise((resolve) => {
    const c = cp.fork(__filename, ['--drop', name, dir], { env, stdio: 'ignore' });
    const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, 10000);
    c.on('exit', () => { clearTimeout(t); resolve(); });
    c.on('error', () => { clearTimeout(t); resolve(); });
  });
}

// ---- the throwaway schema (child side) ----------------------------------------

// Admin credentials of the platform's MariaDB: VC_BOOTCHECK_DB (JSON, used by
// tests), VC_BOOTCHECK_DB_CONFIG (a .db-config.json path), the apps dir the app
// lives in (`<appsDir>/.db-config.json`, as app-db.init reads it), then
// VISTACLAIR_APPS_DIR. Read only; app-db's config file is never written.
function findCreds(appDir) {
  if (process.env.VC_BOOTCHECK_DB) {
    try {
      const c = JSON.parse(process.env.VC_BOOTCHECK_DB);
      if (c && c.user) return { creds: c, source: 'VC_BOOTCHECK_DB' };
    } catch { /* fall through */ }
  }
  const files = [
    process.env.VC_BOOTCHECK_DB_CONFIG,
    appDir && path.join(path.dirname(appDir), '.db-config.json'),
    process.env.VISTACLAIR_APPS_DIR && path.join(process.env.VISTACLAIR_APPS_DIR, '.db-config.json'),
  ].filter(Boolean);
  for (const f of files) {
    try {
      const c = JSON.parse(fs.readFileSync(f, 'utf-8'));
      if (c && c.user) return { creds: c, source: f };
    } catch { /* next */ }
  }
  return { creds: null, why: `no database configured (looked for ${files.map((f) => path.basename(path.dirname(f)) + '/' + path.basename(f)).join(', ') || 'VC_BOOTCHECK_DB'})` };
}

function poolFor(creds, database) {
  const mariadb = require('mariadb');
  return mariadb.createPool({
    host: creds.host || 'localhost', port: creds.port || 3306, user: creds.user, password: creds.password || '',
    ...(database ? { database } : {}), connectionLimit: 3, connectTimeout: 3000, acquireTimeout: 5000,
  });
}

async function sweepStale(pool) {
  const rows = await pool.query("SHOW DATABASES LIKE 'vc\\_bootcheck\\_%'");
  for (const r of rows) {
    const name = Object.values(r)[0];
    const m = SCHEMA_RE.exec(name);
    if (!m) continue;
    const at = parseInt(m[1], 36);
    if (Number.isFinite(at) && Date.now() - at > STALE_MS) {
      try { await pool.query(`DROP DATABASE IF EXISTS \`${name}\``); } catch { /* next run */ }
    }
  }
}

function plainRows(rows) {
  if (Array.isArray(rows)) return rows.map((r) => ({ ...r }));
  return { affectedRows: Number(rows.affectedRows), insertId: Number(rows.insertId), warningStatus: rows.warningStatus };
}

function notAvailable(what) {
  const e = new Error(`${what}: ${BOOT_MARK}`);
  e.code = 'BOOT_CHECK_UNAVAILABLE';
  return e;
}

function makeDb(appDir, report) {
  const name = SCHEMA_PREFIX + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex');
  let ready = null;
  let admin = null;
  let pool = null;
  let created = false;
  let unavailable = null;

  const open = () => {
    if (!ready) {
      ready = (async () => {
        const { creds, why } = findCreds(appDir);
        if (!creds) throw new Error(why);
        admin = poolFor(creds);
        try { await sweepStale(admin); } catch { /* best-effort */ }
        await admin.query(`CREATE DATABASE \`${name}\``);
        created = true;
        if (process.send) process.send({ type: 'schema', name });
        pool = poolFor(creds, name);
        return pool;
      })().catch((err) => {
        unavailable = oneLine(err.message.split('\n')[0], 160);
        report({ level: 'warn', file: '(app)', line: 0, message: `schema not checked: ${unavailable}` });
        throw notAvailable('database');
      });
    }
    return ready;
  };

  async function query(sql, params) {
    const p = await open();
    return plainRows(await p.query(sql, params));
  }

  // ctx.ensureSchema's real contract (capabilities/db.js): provision, then each
  // statement in order. A failure names the statement and the call site.
  async function ensureSchema(statements, site) {
    await open();
    const list = statements || [];
    for (let i = 0; i < list.length; i++) {
      try { await query(list[i]); } catch (err) {
        if (err.code === 'BOOT_CHECK_UNAVAILABLE') throw err;
        const msg = oneLine(err.sqlMessage || err.message.split('\n')[0], 200);
        report({ level: 'error', file: site.file, line: site.line, message: `ctx.ensureSchema: statement ${i + 1} of ${list.length} failed: ${msg} — ${oneLine(list[i], 140)}` });
        err.__vcBootReported = true;
        throw err;
      }
    }
  }

  async function drop() {
    try {
      if (created && admin) {
        await admin.query(`DROP DATABASE IF EXISTS \`${name}\``);
        if (process.send) process.send({ type: 'dropped', name });
      }
    } catch { /* the parent's --drop child retries */ }
    for (const p of [pool, admin]) { try { if (p) await p.end(); } catch { /* closed */ } }
  }

  return { name, query, ensureSchema, drop, getPool: () => pool, get unavailable() { return unavailable; } };
}

async function dropMain(name, appDir) {
  if (!SCHEMA_RE.test(String(name))) return 2;
  const { creds } = findCreds(appDir ? path.resolve(appDir) : null);
  if (!creds) return 1;
  const p = poolFor(creds);
  try { await p.query(`DROP DATABASE IF EXISTS \`${name}\``); return 0; }
  catch { return 1; }
  finally { try { await p.end(); } catch { /* closed */ } }
}

// ---- locations -------------------------------------------------------------------

// The first stack frame inside the app (not node_modules) → { file, line }.
function siteFromStack(stack, appDir) {
  const lines = String(stack || '').split('\n');
  // A SyntaxError from require() starts with "<file>:<line>".
  const first = /^(\/[^:]+):(\d+)\s*$/.exec(lines[0] || '');
  if (first && first[1].startsWith(appDir + path.sep)) return { file: path.relative(appDir, first[1]), line: +first[2] };
  for (const l of lines) {
    const m = /\(?((?:file:\/\/)?\/[^():]+):(\d+):\d+\)?\s*$/.exec(l);
    if (!m) continue;
    const f = m[1].replace(/^file:\/\//, '');
    if (f.startsWith(appDir + path.sep) && !f.includes(`${path.sep}node_modules${path.sep}`)) return { file: path.relative(appDir, f), line: +m[2] };
  }
  return { file: 'routes.js', line: 0 };
}

// ---- the fake ctx --------------------------------------------------------------

// A callable thenable: awaiting it yields `value`, calling it or reading any
// property yields another one, so code written against a real member keeps
// running without the member doing anything.
function inert(value = null) {
  const target = function inertMember() {};
  return new Proxy(target, {
    get(t, k) {
      if (k === 'then') return (res, rej) => Promise.resolve(value).then(res, rej);
      if (k === 'catch') return (rej) => Promise.resolve(value).catch(rej);
      if (k === 'finally') return (fn) => Promise.resolve(value).finally(fn);
      if (k === Symbol.toPrimitive) return () => '';
      if (k === 'toJSON') return () => null;
      if (k === 'toString') return () => '';
      if (typeof k === 'symbol') return undefined;
      return inert(null);
    },
    apply() { return inert(null); },
  });
}
const inertFn = (key) => function inertCall() { return inert(/^list/.test(key) ? [] : null); };

function mirror(value, key, depth = 0) {
  if (typeof value === 'function') return inertFn(key);
  if (value && typeof value === 'object' && !Array.isArray(value) && depth < 3) {
    const out = {};
    for (const k of Object.keys(value)) {
      const d = Object.getOwnPropertyDescriptor(value, k);
      out[k] = d.get ? null : mirror(d.value, k, depth + 1);
    }
    return out;
  }
  return value;
}

function makeCtx(appDir, name, db, store) {
  const capabilities = require('./capabilities');
  const manifest = readManifest(appDir);
  const real = capabilities.buildCtx({ name, dir: appDir, manifest, broadcaster: { broadcast() {} } }, { profile: 'dashboard' });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-bootcheck-data-'));
  const ctx = {};
  for (const key of Object.keys(real)) {
    const d = Object.getOwnPropertyDescriptor(real, key);
    if (d.get) { Object.defineProperty(ctx, key, { enumerable: true, configurable: true, get: () => null }); continue; }
    ctx[key] = mirror(d.value, key);
  }
  Object.assign(ctx, {
    appName: real.appName, appDir: real.appDir, basePath: real.basePath,
    dataDir, // a scratch dir: the app's own .data is never written by the check
    capabilities: real.capabilities,
    broadcaster: { broadcast() {} },
    settings: {
      get: async (key) => (key != null ? (store.settings[key] ?? null) : { ...store.settings }),
      set: async (k, v) => { if (k && typeof k === 'object') Object.assign(store.settings, k); else store.settings[k] = v; return { ...store.settings }; },
      all: async (defaults) => ({ ...(defaults || {}), ...store.settings }),
    },
    getDb: () => db.getPool(),
    dbQuery: (sql, params) => db.query(sql, params),
    provisionDb: async () => { await db.query('SELECT 1'); return { database: db.name }; },
    ensureSchema(statements) {
      const site = siteFromStack(new Error().stack, appDir);
      return db.ensureSchema(statements, site);
    },
  });
  if (typeof real.vectorLiteral === 'function') ctx.vectorLiteral = real.vectorLiteral;
  Object.defineProperty(ctx, 'dbName', { enumerable: true, configurable: true, get: () => db.name });
  return { ctx, dataDir };
}

// ---- the fake Bridge -------------------------------------------------------------

function makeBridge(ctx, db, store) {
  const capabilities = require('./capabilities');
  const fakes = {
    'capabilities.list': () => ({ capabilities: ctx.capabilities.list(), legacy: false }),
    'state.get': (p) => (Object.prototype.hasOwnProperty.call(store.state, p.key) ? store.state[p.key] : null),
    'state.set': (p) => { store.state[p.key] = p.value; return { ok: true }; },
    'state.delete': (p) => { delete store.state[p.key]; return { ok: true }; },
    'state.clear': () => { store.state = {}; return { ok: true }; },
    'settings.get': (p) => ctx.settings.get(p.key),
    'settings.all': (p) => ctx.settings.all(p.defaults),
    'settings.set': (p) => ctx.settings.set(p.values && typeof p.values === 'object' ? p.values : p.key, p.value),
    'jobs.list': () => [],
    'jobs.get': () => null,
    'ai.models': () => ({ models: [], aliases: {}, default: null }),
    'ai.mediaModels': () => ({ models: [], defaults: {}, configured: {}, refreshedAt: null, lastRefresh: null, refreshing: false }),
    'db.status': () => ({ connected: !db.unavailable, config: null }),
    'db.provision': () => ctx.provisionDb(),
    'db.query': (p) => { if (!p.sql) throw new Error('No SQL provided'); return db.query(p.sql, p.params); },
    'toast.show': () => null,
  };
  return async function bridge(method, params) {
    try {
      const m = String(method || '');
      const known = m.startsWith('cli.') || !!capabilities.dispatch(m);
      if (!known) throw new Error(`Unknown bridge method: ${m}`);
      const fake = fakes[m];
      if (!fake) throw notAvailable(m);
      const result = await fake(params && typeof params === 'object' ? params : {});
      return { result: result === undefined ? null : result };
    } catch (err) {
      return { error: err.message };
    }
  };
}

// ---- the backend (child side) ------------------------------------------------------

async function mountBackend(appDir, name, ctx, report) {
  const express = require('express');
  const app = express();
  const router = express.Router();
  const errors = new Map(); // request id → Error
  router.use(express.json({ limit: '10mb' }));

  // As app-manager's safeRouter: handlers with < 4 params get their async
  // rejections routed to the error handler.
  const wrap = (fn) => function wrapped(req, res, next) {
    try {
      const r = fn.call(this, req, res, next);
      if (r && typeof r.then === 'function') r.then(undefined, next);
      return r;
    } catch (err) { return next(err); }
  };
  const safeRouter = new Proxy(router, {
    get(target, prop) {
      if (['get', 'post', 'put', 'delete', 'patch', 'all', 'use'].includes(prop)) {
        return (...args) => target[prop](...args.map((a) => (typeof a === 'function' && a.length < 4 ? wrap(a) : a)));
      }
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });

  const routesPath = path.join(appDir, 'routes.js');
  if (fs.existsSync(routesPath)) {
    let setup = null;
    try { setup = require(routesPath); } catch (err) {
      const site = siteFromStack(err.stack, appDir);
      report({ level: 'error', file: site.file, line: site.line, message: `routes.js failed to load: ${oneLine(err.message, 240)}` });
    }
    if (setup && typeof setup === 'object' && typeof setup.default === 'function') setup = setup.default;
    if (setup && typeof setup !== 'function') {
      report({ level: 'error', file: 'routes.js', line: 0, message: 'routes.js must export a setup function (router, ctx)' });
    } else if (setup) {
      try {
        const r = setup(safeRouter, ctx);
        if (r && typeof r.then === 'function') {
          await Promise.race([r, new Promise((res) => setTimeout(res, SETUP_WAIT_MS))]);
        }
      } catch (err) {
        if (!err || !err.__vcBootReported) {
          if (!String(err && err.message).includes(BOOT_MARK)) {
            const site = siteFromStack(err && err.stack, appDir);
            report({ level: 'error', file: site.file, line: site.line, message: `routes.js setup threw: ${oneLine(err && err.message, 240)}` });
          }
        }
      }
    }
  }
  router.use(express.static(path.join(appDir, 'public')));
  router.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    const id = req.get('x-vc-boot-req');
    if (id) errors.set(id, err);
    if (!res.headersSent) res.status(500).json({ error: err && err.message });
  });
  app.use(`/apps/${name}`, router);
  app.use((req, res) => res.status(404).type('text').send('Not found'));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  return { server, port: server.address().port, errors };
}

// Forward one intercepted browser request to the child's router.
function forward(port, req, id) {
  return new Promise((resolve) => {
    const u = new URL(req.url());
    const headers = { ...req.headers(), 'x-vc-boot-req': id };
    delete headers.host;
    const body = req.postData();
    const r = http.request({ host: '127.0.0.1', port, method: req.method(), path: u.pathname + u.search, headers }, (res) => {
      const type = String(res.headers['content-type'] || '');
      if (type.includes('text/event-stream')) { // a stream never ends: answer the headers, drop the rest
        res.destroy();
        return resolve({ status: res.statusCode, headers: { 'content-type': type }, body: '' });
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', () => resolve(null));
    });
    r.setTimeout(FORWARD_TIMEOUT_MS, () => { r.destroy(); resolve(null); });
    r.on('error', () => resolve(null));
    if (body) r.write(body);
    r.end();
  });
}

// ---- the page (child side) ----------------------------------------------------------

const CAPTURE = `(() => {
  if (window === window.top) return;
  const send = (ev) => { try { window.top.__vcBootReport(ev); } catch (e) {} };
  const now = () => Math.round(performance.now());
  window.addEventListener('error', (e) => {
    if (!(e instanceof ErrorEvent)) return;
    send({ kind: 'error', message: String(e.message || ''), filename: e.filename || '', lineno: e.lineno || 0,
      stack: e.error && e.error.stack ? String(e.error.stack) : null, t: now() });
  }, true);
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    const msg = r && r.message ? (r.name ? r.name + ': ' : '') + r.message : String(r);
    send({ kind: 'rejection', message: 'Uncaught (in promise) ' + msg, stack: r && r.stack ? String(r.stack) : null, t: now() });
  });
  // A rejected Bridge.call carries only the runtime's frames: append the
  // caller's, so the finding points at the app line that made the call.
  let bridge;
  Object.defineProperty(window, 'Bridge', { configurable: true, enumerable: true, get: () => bridge, set: (v) => {
    bridge = v;
    if (!v || typeof v.call !== 'function' || v.__vcBootWrapped) return;
    const call = v.call;
    v.call = function (method, params, opts) {
      const site = String(new Error().stack || '').split('\\n').slice(2).join('\\n');
      return call.call(this, method, params, opts).catch((err) => {
        try { if (err && err.stack) err.stack = String(err.stack) + '\\n' + site; } catch (e) {}
        throw err;
      });
    };
    v.__vcBootWrapped = true;
  } });
  document.addEventListener('DOMContentLoaded', () => send({ kind: 'dcl', t: now() }));
  window.addEventListener('load', () => send({ kind: 'load', t: now() }));
})();`;

function hostHtml(name) {
  return `<!doctype html><meta charset="utf-8"><title>boot check</title>
<style>html,body{margin:0;height:100%}iframe{border:0;width:100%;height:100%;display:block}</style>
<iframe data-app-iframe="${name}" src="/apps/${name}/"></iframe>
<script>
(function () {
  var f = document.querySelector('iframe');
  function reply(o) { try { f.contentWindow.postMessage(o, '*'); } catch (e) {} }
  window.addEventListener('message', function (e) {
    if (e.source !== f.contentWindow) return;
    var m = e.data || {};
    if (m.type === 'bridge') {
      var params = null;
      try { params = m.params === undefined ? null : JSON.parse(JSON.stringify(m.params)); } catch (err) { params = null; }
      window.__vcBootBridge(String(m.method), params).then(function (r) {
        reply(r && r.error ? { id: m.id, error: r.error } : { id: m.id, result: r ? r.result : null });
      }, function (err) { reply({ id: m.id, error: String(err && err.message || err) }); });
    } else if (m.type === 'app:pickModel') {
      reply({ type: 'app:pickModel:result', id: m.id, model: null });
    } else if (m.type === 'app:overlay') {
      reply({ type: 'app:overlay:result', id: m.id, result: null });
    }
  });
})();
</script>`;
}

async function runBoot(appDir, { settleMs = DEFAULT_SETTLE_MS, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + Math.max(3000, timeoutMs - 1500);
  const name = appNameOf(appDir);
  const findings = [];
  const seen = new Set();
  const report = (f) => {
    const key = `${f.level}|${f.file}|${f.line}|${f.message.replace(/\s+\(\w+, \+[\d.]+ s\)$/, '')}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ level: f.level, rule: RULE, file: f.file || '(app)', line: f.line || 0, message: f.message });
  };
  const benign = (msg) => BENIGN.some((re) => re.test(msg)) || String(msg).includes(BOOT_MARK);

  process.on('unhandledRejection', (err) => {
    if (!err || err.__vcBootReported || benign(err && err.message)) return;
    const site = siteFromStack(err.stack, appDir);
    report({ level: 'error', file: site.file, line: site.line, message: `server: unhandled rejection: ${oneLine(err.message, 240)}` });
  });
  process.on('uncaughtException', (err) => {
    if (!err || benign(err.message)) return;
    const site = siteFromStack(err.stack, appDir);
    report({ level: 'error', file: site.file, line: site.line, message: `server: uncaught exception: ${oneLine(err.message, 240)}` });
  });

  const store = { settings: {}, state: {} };
  const db = makeDb(appDir, report);
  let backend = null;
  let browser = null;
  let dataDir = null;
  try {
    const made = makeCtx(appDir, name, db, store);
    dataDir = made.dataDir;
    backend = await mountBackend(appDir, name, made.ctx, report);
    const bridge = makeBridge(made.ctx, db, store);

    if (!fs.existsSync(path.join(appDir, 'public', 'index.html'))) {
      report({ level: 'warn', file: 'public/index.html', line: 0, message: 'no public/index.html: the page boot was not checked (routes.js setup was)' });
      return findings;
    }

    const appBase = `/apps/${name}/`;
    const locate = (url, lineno) => {
      try {
        const u = new URL(url);
        if (u.origin !== ORIGIN) return { file: url, line: lineno || 0 };
        if (u.pathname.startsWith(appBase)) {
          let rest = decodeURIComponent(u.pathname.slice(appBase.length));
          if (!rest || rest.endsWith('/')) rest += 'index.html';
          return { file: `public/${rest}`, line: lineno || 0 };
        }
        return { file: u.pathname, line: lineno || 0 };
      } catch { return { file: url || '(page)', line: lineno || 0 }; }
    };
    const appFrame = (stack) => {
      for (const l of String(stack || '').split('\n')) {
        const m = /(https:\/\/boot\.local\/apps\/[^\s()]+?):(\d+):\d+/.exec(l);
        if (m) return locate(m[1], +m[2]);
      }
      return null;
    };
    // The line of the referencing file that names a missing resource.
    const refLine = (initiatorUrl, url) => {
      const where = locate(initiatorUrl);
      if (!where.file.startsWith('public/')) return where;
      try {
        const src = fs.readFileSync(path.join(appDir, where.file), 'utf-8').split('\n');
        const u = new URL(url);
        const needle = decodeURIComponent(u.pathname.split('/').pop() || u.pathname);
        const i = src.findIndex((l) => l.includes(needle));
        return { file: where.file, line: i + 1 };
      } catch { return where; }
    };

    let loadAt = null; // frame time of the app's DOMContentLoaded / load
    let dclAt = null;
    const phase = (t) => (loadAt == null || t <= loadAt ? 'load' : 'settle');
    const when = (t) => `(${phase(t)}, +${(t / 1000).toFixed(1)} s)`;
    const onClient = (ev) => {
      if (!ev || typeof ev !== 'object') return;
      if (ev.kind === 'dcl') { if (dclAt == null) dclAt = Date.now(); return; }
      if (ev.kind === 'load') { if (loadAt == null) loadAt = ev.t; return; }
      const msg = String(ev.message || '');
      if (benign(msg)) return;
      const where = appFrame(ev.stack) || (ev.filename ? locate(ev.filename, ev.lineno) : { file: '(page)', line: 0 });
      report({ level: 'error', file: where.file, line: where.line, message: `${oneLine(msg, 300)}  ${when(ev.t || 0)}` });
    };

    const { launchBrowser, mimeFor } = require('./app-browser');
    const vcBundle = require('../vc-bundle').makeVcBundler(PRO_PUBLIC);
    const { safeJoin } = require('../utils');
    browser = await launchBrowser(['--host-resolver-rules=MAP * ~NOTFOUND']);
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.exposeFunction('__vcBootReport', onClient);
    await page.exposeFunction('__vcBootBridge', bridge);
    await page.evaluateOnNewDocument(CAPTURE);
    await page.setRequestInterception(true);

    // Who asked for a request: the document/stylesheet URL, or a script's first call frame.
    const initiatorOf = (req) => {
      const i = (req.initiator && req.initiator()) || {};
      const fr = i.stack && i.stack.callFrames && i.stack.callFrames[0];
      if (fr && fr.url) return { url: fr.url, line: (fr.lineNumber || 0) + 1 };
      return { url: i.url || (req.frame() && req.frame().url()) || '', line: 0 };
    };
    let reqSeq = 0;
    const blocked = new Set();
    const missing = (req, url, status) => {
      const type = req.resourceType();
      if (type !== 'script' && type !== 'stylesheet') return;
      const init = initiatorOf(req);
      const where = init.line ? locate(init.url, init.line) : refLine(init.url, url);
      const tag = type === 'script' ? 'script' : 'stylesheet';
      const p = new URL(url).pathname;
      report({ level: 'error', file: where.file, line: where.line, message: `${tag} ${p.startsWith(appBase) ? p.slice(appBase.length) : p} answered ${status}` });
    };
    const serveFile = (req, file) => {
      const body = fs.readFileSync(file);
      return req.respond({ status: 200, contentType: mimeFor(file), body });
    };
    page.on('request', async (req) => {
      const url = req.url();
      let u;
      try { u = new URL(url); } catch { return req.abort(); }
      if (u.protocol === 'data:' || u.protocol === 'blob:') return req.continue();
      if (u.origin !== ORIGIN) {
        if (!blocked.has(u.origin)) {
          blocked.add(u.origin);
          const init = initiatorOf(req);
          const where = locate(init.url, init.line);
          report({ level: 'warn', file: where.file, line: where.line, message: `external request blocked (the boot check has no network): ${oneLine(url, 160)} — an error it causes may not happen in the dashboard` });
        }
        return req.abort();
      }
      try {
        if (u.pathname === HOST_PATH) return req.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: hostHtml(name) });
        if (u.pathname.startsWith(appBase) || u.pathname === appBase.slice(0, -1)) {
          const id = String(++reqSeq);
          const r = await forward(backend.port, req, id);
          if (!r) return req.abort();
          if (r.status === 404) missing(req, url, 404);
          if (r.status >= 500) {
            const err = backend.errors.get(id);
            const text = err ? (err.sqlMessage || err.message) : (() => { try { const j = JSON.parse(r.body.toString()); return j.error || j.message || ''; } catch { return r.body.toString().slice(0, 160); } })();
            if (!benign(text)) {
              const site = err ? siteFromStack(err.stack, appDir) : { file: 'routes.js', line: 0 };
              report({ level: 'error', file: site.file, line: site.line, message: `${req.method()} ${u.pathname.slice(appBase.length)}${u.search} answered ${r.status}: ${oneLine(text, 200)}` });
            }
          }
          const headers = {};
          for (const [k, v] of Object.entries(r.headers || {})) if (!/^(content-length|transfer-encoding|connection)$/i.test(k)) headers[k] = Array.isArray(v) ? v.join(', ') : String(v);
          return req.respond({ status: r.status, headers, body: r.body });
        }
        if (u.pathname.startsWith('/pro/')) {
          const body = vcBundle.bodyFor(u.pathname);
          if (body != null) return req.respond({ status: 200, contentType: 'application/javascript', body });
          try { return serveFile(req, safeJoin(PRO_PUBLIC, decodeURIComponent(u.pathname.slice(5)))); } catch { /* 404 below */ }
        } else {
          try {
            const f = safeJoin(CORE_PUBLIC, decodeURIComponent(u.pathname.replace(/^\/+/, '')));
            if (fs.statSync(f).isFile()) return serveFile(req, f);
          } catch { /* 404 below */ }
        }
        missing(req, url, 404);
        return req.respond({ status: 404, contentType: 'text/plain', body: 'Not found' });
      } catch {
        try { return req.abort(); } catch { return undefined; }
      }
    });

    try {
      await page.goto(`${ORIGIN}${HOST_PATH}`, { waitUntil: 'load', timeout: Math.max(1000, deadline - Date.now()) });
    } catch (err) {
      report({ level: 'error', file: 'public/index.html', line: 0, message: `the page did not finish loading: ${oneLine(err.message, 160)}` });
    }
    // Settle: settleMs after the app's DOMContentLoaded, inside the budget.
    const settleEnd = Math.min((dclAt || Date.now()) + settleMs, deadline);
    if (settleEnd > Date.now()) await new Promise((r) => setTimeout(r, settleEnd - Date.now()));
    return findings;
  } finally {
    if (browser) { try { await browser.close(); } catch { /* the parent kills the group */ } }
    if (backend) { try { backend.server.closeAllConnections?.(); backend.server.close(); } catch { /* exiting */ } }
    await db.drop();
    if (dataDir) { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* tmp */ } }
  }
}

// ---- CLI ---------------------------------------------------------------------------

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i !== -1 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

function format(f) {
  const loc = f.line ? `${f.file}:${f.line}` : f.file;
  return `${f.level === 'error' ? 'ERROR' : 'warn '} ${f.rule} ${loc}  ${f.message}`;
}

async function main(argv) {
  if (argv[0] === '--drop') return dropMain(argv[1], argv[2]);
  if (argv[0] === '--run') {
    const appDir = path.resolve(argv[1]);
    const settleMs = clamp(argValue(argv, '--settle'), 0, 30000, DEFAULT_SETTLE_MS);
    const timeoutMs = clamp(argValue(argv, '--timeout'), 5000, 120000, DEFAULT_TIMEOUT_MS);
    let findings;
    try { findings = await runBoot(appDir, { settleMs, timeoutMs }); } catch (err) {
      findings = [{ level: 'error', rule: RULE, file: '(app)', line: 0, message: `boot check failed to run: ${oneLine(err.message, 240)}` }];
    }
    await new Promise((r) => (process.send ? process.send({ type: 'result', findings }, r) : r()));
    return 0;
  }
  const flags = new Set(['--settle', '--timeout']);
  const args = argv.filter((a, i) => !a.startsWith('--') && !flags.has(argv[i - 1]));
  const json = argv.includes('--json');
  const appDir = path.resolve(args[0] || process.cwd());
  if (!fs.existsSync(appDir)) { console.error(`app-boot: no such directory: ${appDir}`); return 2; }
  const res = await bootCheck(appDir, { settleMs: argValue(argv, '--settle'), timeoutMs: argValue(argv, '--timeout') });
  const errors = res.findings.filter((f) => f.level === 'error').length;
  const warns = res.findings.length - errors;
  if (json) {
    console.log(JSON.stringify({ appDir, ...res }, null, 2));
  } else {
    for (const f of res.findings) console.log(format(f));
    console.log(`app-boot: ${errors} error(s), ${warns} warning(s) in ${path.basename(appDir)} (${(res.ms / 1000).toFixed(1)} s).`);
  }
  return errors ? 1 : 0;
}

module.exports = { bootCheck, runBoot, format, RULE, BOOT_MARK, SCHEMA_PREFIX, DEFAULT_SETTLE_MS, DEFAULT_TIMEOUT_MS };

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => { console.error(`app-boot: ${err.message}`); process.exit(2); });
}
