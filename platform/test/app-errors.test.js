// The per-app error log (app-errors.js, fed by app-guard): browser reports and
// failed routes land in `events.errors` and the script with their location,
// secrets are redacted before storing, repeats fold into one row, the log is
// capped at 200 rows / 7 days, one app never reads another's, and since /
// source / limit filter. Throwaway apps dir and data dir; no live server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const express = require('express');

const { makeAppsDir, call } = require('./helpers');
const apps = require('../src/apps/index');
const guard = require('../src/apps/app-guard');
const errors = require('../src/apps/app-errors');
const appManager = require('../src/apps/app-manager');
const appBridge = require('../src/apps/app-bridge');
const { writeSidecars } = require('../src/apps/app-builder-prompt');

const appsDir = makeAppsDir({ 'er-a': {}, 'er-b': {} });
appManager.setAppsDir(appsDir);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-app-errors-'));
fs.writeFileSync(path.join(appsDir, 'er-a', 'routes.js'), `
module.exports = (router) => {
  router.get('/api/projects', (req, res) => res.status(500).json({ error: 'ER_NO_SUCH_TABLE: projects' }));
  router.get('/api/leak', (req, res) => res.status(500).json({ error: 'upstream https://x.test/v1?key=abc123SECRETQ&a=1 failed' }));
  router.get('/api/boom', () => { throw new Error('boom ' + process.env.VC_TEST_PLANTED); });
};
`);
const bc = { broadcast() {} };
guard.init({ broadcaster: bc });
let server, port;

test.before(async () => {
  process.env.VC_TEST_PLANTED = 'planted-env-secret-value-9981';
  errors.init({ dir: dataDir });
  apps.initSessions({ appsDir, broadcaster: bc });
  const orig = { e: console.error, w: console.warn };
  console.error = console.warn = () => {};
  const entry = await appManager.mountRoutes('er-a', bc);
  const app = express();
  app.use('/', entry.router);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  test.after(() => { Object.assign(console, { error: orig.e, warn: orig.w }); });
});
test.after(async () => {
  delete process.env.VC_TEST_PLANTED;
  if (server) await new Promise((r) => server.close(r));
  guard._reset(); errors._reset();
  fs.rmSync(appsDir, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const get = (p) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: p }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject));
const ask = async (app, params) => { const r = await call(appBridge, app, 'events.errors', params); assert.ok(r.result || !r.error, JSON.stringify(r)); return r.result; };

test('a browser report and a failed route both appear in events.errors and the script, with location', async () => {
  const ws = { send() {} };
  await apps.handleMessage(ws, { type: 'app:clientError', name: 'er-a', error: {
    message: 'TypeError: VM.onReset is not a function', source: 'http://h/app/er-a/storyboard.js', lineno: 27, colno: 9,
    stack: 'TypeError: VM.onReset is not a function\n    at http://h/app/er-a/storyboard.js:27:9', kind: 'error',
  } }, bc);
  assert.equal(await get('/api/projects'), 500);
  assert.equal(await get('/api/boom'), 500);
  const r = await ask('er-a', {});
  const b = r.entries.find((e) => e.source === 'browser');
  assert.equal(b.location, 'public/storyboard.js:27:9');
  assert.equal(b.message, 'TypeError: VM.onReset is not a function');
  assert.match(b.stack, /storyboard\.js:27:9/);
  const s = r.entries.find((e) => e.path === '/api/projects');
  assert.equal(s.source, 'server'); assert.equal(s.method, 'GET'); assert.equal(s.status, 500);
  assert.match(s.message, /ER_NO_SUCH_TABLE/);
  const thrown = r.entries.find((e) => e.path === '/api/boom');
  assert.equal(thrown.kind, 'route');
  assert.equal(r.total, 3);
  // newest first
  assert.deepEqual(r.entries.map((e) => e.lastAt), [...r.entries.map((e) => e.lastAt)].sort((x, y) => y - x));

  errors.flush();
  const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'app-errors.js'), path.join(appsDir, 'er-a'), '--dir', dataDir], { encoding: 'utf-8' });
  assert.match(out, /^browser\s+public\/storyboard\.js:27:9\s+TypeError: VM\.onReset is not a function\s+×1\s+first \d\d:\d\d:\d\d last/m);
  assert.match(out, /^server\s+GET \/api\/projects → 500 "ER_NO_SUCH_TABLE: projects"\s+×1/m);
  const j = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'app-errors.js'), path.join(appsDir, 'er-a'), '--dir', dataDir, '--json', '--source', 'browser'], { encoding: 'utf-8' }));
  assert.equal(j.entries.length, 1);
});

test('secrets are stored redacted: env values, stored secrets, key=/token= query values, header values', async () => {
  await get('/api/leak');
  const r = await ask('er-a', { limit: 200 });
  const leak = r.entries.find((e) => e.path === '/api/leak');
  assert.ok(leak.message.includes('key=[redacted]&a=1'), leak.message);
  assert.ok(!JSON.stringify(r).includes('planted-env-secret-value-9981'), 'env value must not be stored');
  assert.ok(JSON.stringify(r).includes('boom [redacted]'));
  errors.add('er-a', { source: 'server', kind: 'x', message: 'GET /x?token=tok-12345678 with Authorization: Bearer abcdefghijklmnop and x-goog-api-key: AIzaSyFAKEFAKEFAKE' });
  const m = (await ask('er-a', { limit: 200 })).entries.find((e) => e.kind === 'x').message;
  assert.ok(!/tok-12345678|abcdefghijklmnop|AIzaSyFAKE/.test(m), m);
  assert.ok(m.includes('token=[redacted]'));
  // an app's stored secret
  const { core } = require('../src/apps/core-services');
  const mem = new Map();
  const prev = core.secretStore;
  core.secretStore = { readSecretFile: (f, r, o) => mem.get(f) || o.fallback, writeSecretFile: (f, v) => mem.set(f, v) };
  test.after(() => { core.secretStore = prev; });
  require('../src/apps/app-secrets').set(path.join(appsDir, 'er-b'), 'API', 'stored-secret-value-77');
  errors.add('er-b', { source: 'server', kind: 'y', message: 'failed with stored-secret-value-77 inside' });
  assert.equal((await ask('er-b', {})).entries[0].message, 'failed with [redacted] inside');
  errors.flush();
  assert.ok(!fs.readFileSync(path.join(dataDir, 'er-a.json'), 'utf-8').includes('planted-env-secret-value-9981'));
});

test('1,000 repeats of one error are one row with count 1000', async () => {
  for (let i = 0; i < 1000; i++) errors.add('er-b', { source: 'browser', kind: 'error', message: 'same', location: 'public/a.js:1:1' });
  const r = await ask('er-b', { source: 'browser' });
  assert.equal(r.entries.length, 1);
  assert.equal(r.entries[0].count, 1000);
  assert.ok(r.entries[0].lastAt >= r.entries[0].firstAt);
});

test('the log keeps at most 200 rows and drops entries older than 7 days', async () => {
  errors.init({ dir: dataDir }); // fresh memory, same files: proves a reload reads the persisted log
  for (let i = 0; i < 260; i++) errors.add('er-b', { source: 'server', kind: 'k', message: `distinct ${i}`, at: Date.now() + i });
  errors.add('er-b', { source: 'server', kind: 'k', message: 'ancient', at: Date.now() - 8 * 864e5 });
  const all = errors.query('er-b', { limit: 999 });
  assert.equal(all.total, 200);
  assert.equal(all.entries.length, 200);
  assert.ok(!all.entries.some((e) => e.message === 'ancient'));
  assert.ok(all.entries.some((e) => e.message === 'distinct 259'));
  assert.ok(!all.entries.some((e) => e.message === 'distinct 0'));
  // a persisted old row is dropped on read
  errors.flush();
  const file = path.join(dataDir, 'er-b.json');
  const doc = JSON.parse(fs.readFileSync(file, 'utf-8'));
  doc.entries.push({ source: 'server', kind: 'k', message: 'stale', location: '', count: 1, firstAt: Date.now() - 9 * 864e5, lastAt: Date.now() - 9 * 864e5 });
  fs.writeFileSync(file, JSON.stringify(doc));
  errors.init({ dir: dataDir });
  assert.ok(!errors.query('er-b', { limit: 200 }).entries.some((e) => e.message === 'stale'));
});

test('one app cannot read another app\'s entries', async () => {
  const a = await ask('er-a', { limit: 200 });
  const b = await ask('er-b', { limit: 200 });
  assert.ok(a.entries.length > 0 && b.entries.length > 0);
  assert.ok(!a.entries.some((e) => /distinct|stored-secret|same/.test(e.message)));
  assert.ok(!b.entries.some((e) => /ER_NO_SUCH_TABLE|VM\.onReset/.test(e.message)));
  // there is no way to name another app: an `app` param is ignored
  const sneaky = await ask('er-b', { limit: 200, app: 'er-a' });
  assert.ok(!sneaky.entries.some((e) => /ER_NO_SUCH_TABLE/.test(e.message)));
});

test('since / source / limit filter; defaults and bad input', async () => {
  const a = await ask('er-a', { limit: 200 });
  assert.ok(a.entries.every((e) => e.source === 'server' || e.source === 'browser'));
  assert.deepEqual([...new Set((await ask('er-a', { source: 'browser' })).entries.map((e) => e.source))], ['browser']);
  assert.ok((await ask('er-a', { source: 'server' })).entries.every((e) => e.source === 'server'));
  assert.equal((await ask('er-a', { limit: 1 })).entries.length, 1);
  assert.equal((await ask('er-a', { limit: 1 })).total, a.total);
  assert.equal((await ask('er-a', { since: '1h' })).total, a.total);
  assert.equal((await ask('er-a', { since: Date.now() + 60000 })).total, 0);
  assert.equal((await ask('er-b', {})).entries.length, 50); // default limit
  assert.equal((await ask('er-b', { limit: 5000 })).entries.length, 200); // max
  errors.add('er-a', { source: 'server', kind: 'old', message: 'older', at: Date.now() - 3 * 3600e3 });
  assert.ok(!(await ask('er-a', { since: '1h', limit: 200 })).entries.some((e) => e.message === 'older'));
  assert.ok((await ask('er-a', { since: '1d', limit: 200 })).entries.some((e) => e.message === 'older'));
  const bad = await call(appBridge, 'er-a', 'events.errors', { since: 'yesterday' });
  assert.ok(bad.error, 'a bad since is an error');
  assert.equal(errors.parseSince('30m', 1e12), 1e12 - 30 * 60000);
});

test('the existing guard behaviour is unchanged: counts, ring, no stack in the ring', async () => {
  guard._reset();
  const orig = console.error; console.error = () => {};
  guard.record('er-a', 'browser', 'x', { where: 'a.js:1:1', report: { kind: 'error', location: 'public/a.js:1:1', stack: 's' } });
  console.error = orig;
  const rec = guard.recent('er-a');
  assert.deepEqual(Object.keys(rec[0]).sort(), ['at', 'error', 'surface', 'where']);
  assert.equal(guard.status('er-a').count, 1);
});

test('writeSidecars writes .vistaclair/errors.json for the app, redacted', async () => {
  const d = path.join(appsDir, 'er-a');
  fs.mkdirSync(path.join(d, '.vistaclair'), { recursive: true });
  writeSidecars(d, { action: 'extend', appName: 'er-a' });
  const doc = JSON.parse(fs.readFileSync(path.join(d, '.vistaclair', 'errors.json'), 'utf-8'));
  assert.equal(doc.app, 'er-a');
  assert.ok(doc.entries.some((e) => /ER_NO_SUCH_TABLE/.test(e.message)));
  assert.ok(!doc.entries.some((e) => /distinct/.test(e.message)));
  assert.ok(!JSON.stringify(doc).includes('planted-env-secret-value-9981'));
});

test('events.errors is a listed bridge method of events, and the manifest-free Horst lane is never', () => {
  const ev = require('../src/apps/capabilities/events');
  assert.ok(ev.methods.includes('events.errors'));
  assert.ok(ev.horst.lane.never.includes('events.errors'));
  for (const m of ['events.subscribe', 'events.unsubscribe', 'events.history']) assert.ok(ev.methods.includes(m));
});
