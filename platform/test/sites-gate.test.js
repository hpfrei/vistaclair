// The gate (docs/sites-gate.md): a site with `pages` + `gate: true`
// serves the app's pages itself and carries /api/app/** and /api/auth/** into
// the app's routes through the dashboard's loopback gate, as an outsider.
// Offline: a temp apps dir, a real site child, an in-memory accounts table in
// place of MariaDB.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const express = require('express');

process.env.AUTH_TOKEN = 'gate-test-auth-token';
const AUTH_TOKEN = process.env.AUTH_TOKEN;
const OWNER_SID = 'owner-session-id';

const { makeAppsDir } = require('./helpers');
const appManager = require('../src/apps/app-manager');
const sites = require('../src/apps/sites');
const sitesGate = require('../src/apps/sites-gate');
const spendContext = require('../src/apps/spend-context');
const internalHeaders = require('../src/apps/internal-headers');
const appIdentity = require('../src/apps/app-identity');
const appDb = require('../src/apps/app-db');
const { appsDispatcher } = require('../index');

// Core's isOwnerRequest in miniature: the owner cookie, or Bearer AUTH_TOKEN,
// or the loopback internal header. What the dashboard origin recognises.
function fakeCoreIsOwner(req) {
  const h = req.headers || {};
  if (/(^|;\s*)sid=owner-session-id(;|$)/.test(String(h.cookie || ''))) return true;
  if (h.authorization === `Bearer ${AUTH_TOKEN}`) return true;
  if (h['x-vistaclair-internal'] === AUTH_TOKEN) return true;
  return false;
}
const ownerCheck = internalHeaders.ownerAware(fakeCoreIsOwner);

// In-memory stand-in for the app's MariaDB: just what app-auth asks.
const accounts = [
  { id: 1, email: null, display_name: 'Admin', is_owner: 1, email_verified: 0 },
  { id: 7, email: 'u@example.com', display_name: 'u', is_owner: 0, email_verified: 1 },
];
const PORT_LO = 20000, PORT_HI = 32000;
const claimDir = path.join(os.tmpdir(), 'vc-test-ports');
const claimed = new Set();
function tryClaim(p) {
  const f = path.join(claimDir, String(p));
  try { fs.writeFileSync(f, String(process.pid), { flag: 'wx' }); claimed.add(p); return true; }
  catch (e) {
    if (e.code !== 'EEXIST') throw e;
    let pid = 0; try { pid = Number(fs.readFileSync(f, 'utf8')); } catch {}
    let alive = false; if (pid > 0) { try { process.kill(pid, 0); alive = true; } catch (er) { alive = er.code === 'EPERM'; } }
    if (alive) return false;
    try { fs.unlinkSync(f); } catch {}
    return tryClaim(p);
  }
}
process.on('exit', () => { for (const p of claimed) { try { fs.unlinkSync(path.join(claimDir, String(p))); } catch {} } });
function bindable(p) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(p, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}
async function freePort() {
  fs.mkdirSync(claimDir, { recursive: true });
  for (let i = 0; i < 500; i++) {
    const p = PORT_LO + Math.floor(Math.random() * (PORT_HI - PORT_LO));
    if (claimed.has(p) || !tryClaim(p)) continue;
    if (await bindable(p)) return p;
    claimed.delete(p); try { fs.unlinkSync(path.join(claimDir, String(p))); } catch {}
  }
  throw new Error('no free port');
}
function req(port, p, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json = null; try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: text, json });
      });
    });
    r.on('error', reject);
    r.setTimeout(5000, () => r.destroy(new Error('timeout')));
    r.end(body);
  });
}

let appsDir, sitePort, dash;
const ROUTES = `
const sc = require(${JSON.stringify(require.resolve('../src/apps/spend-context'))});
module.exports = (router, ctx) => {
  router.get('/api/app/whoami', (req, res) => res.json({
    audience: sc.audience(), principal: sc.principal(), origin: sc.origin(),
    cookie: req.headers.cookie || null, internal: req.headers['x-vistaclair-internal'] || null,
    ip: req.headers['x-real-ip'] || null, gateKey: req.headers['x-vc-gate-key'] || null,
  }));
  router.get('/api/app/stream', (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write('data: one\\n\\n');
    setTimeout(() => { res.write('data: two\\n\\n'); res.end(); }, 400);
  });
  router.post('/api/app/echo', (req, res) => res.json({ got: req.body }));
  router.get('/api/app/pub/cookie', (req, res) => { res.setHeader('set-cookie', ['sid=evil; Path=/', 'token=x', 'keep=1']); res.json({ ok: true }); });
  router.get('/api/secret', (req, res) => res.end('owner-data'));
};
`;

test.before(async () => {
  sitePort = await freePort();
  appsDir = makeAppsDir({
    gx: {
      auth: { email: true },
      surfaces: { public: { api: ['/api/app/pub'] } },
      sites: { web: { pages: ['app.html'], gate: true, defaultPort: sitePort, access: 'public', platform: 'controlled', autostart: false } },
    },
  });
  const d = path.join(appsDir, 'gx');
  fs.writeFileSync(path.join(d, 'routes.js'), ROUTES);
  fs.writeFileSync(path.join(d, 'public', 'app.html'), '<!doctype html><title>gx app</title>');
  fs.writeFileSync(path.join(d, 'public', 'secret.html'), 'not a page');
  appManager.setAppsDir(appsDir);
  appIdentity.init(appsDir, { readSecretFile: () => ({}), writeSecretFile: () => {} });
  // the app's database: an in-memory accounts table
  appDb.getPool = () => ({});
  appDb.getAppDb = () => ({ database: 'gx' });
  appDb.query = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/^(CREATE|ALTER)/i.test(s)) return [];
    if (/FROM accounts WHERE id=\?/.test(s)) return accounts.filter(a => String(a.id) === String(params[0])).map(a => ({ ...a }));
    if (/FROM accounts WHERE is_owner=1/.test(s)) return accounts.filter(a => a.is_owner).map(a => ({ ...a }));
    return [];
  };
  spendContext.init({ isOwnerRequest: ownerCheck });
  appManager.setOwnerCheck(ownerCheck);
  sites.init({ broadcast() {}, dashboardPort: 3457, proxyPort: 3456, authToken: AUTH_TOKEN });
  await appManager.mountRoutes('gx', { broadcast() {} });
  await sites.start('gx', 'web');
  // the dashboard origin, for the control: the same app as the owner sees it
  const app = express();
  app.use('/apps', appsDispatcher({ isOwnerRequest: fakeCoreIsOwner }));
  dash = await new Promise((resolve) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s)); });
});

test.after(async () => {
  await sites.stopAll();
  dash?.close();
  appManager.setOwnerCheck(null);
  fs.rmSync(appsDir, { recursive: true, force: true });
});

test('gate: a site with pages + gate serves app.html and /api/app/* as a signed-in user; the owner is never recognised; owner routes are 404', async () => {
  const st = sites.status('gx', 'web');
  assert.equal(st.state, 'running');
  assert.equal(st.gate, true);
  assert.deepEqual(st.pages, ['app.html']);
  if (sites.fenceAvailable()) assert.equal(st.fence, 'fenced');

  // pages: app.html is served by the site itself; `/` → the first html; nothing else of public/
  let r = await req(sitePort, '/app.html');
  assert.equal(r.status, 200);
  assert.equal(r.body, '<!doctype html><title>gx app</title>');
  assert.match(r.headers['content-type'], /text\/html/);
  r = await req(sitePort, '/?tgWebAppStartParam=1');
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, 'app.html?tgWebAppStartParam=1');
  assert.equal((await req(sitePort, '/secret.html')).status, 404);
  assert.equal((await req(sitePort, '/routes.js')).status, 404);

  // a signed-in user (app-identity session bearer) → the app's route, audience user
  const bearer = appIdentity.issueSession('gx', 7);
  r = await req(sitePort, '/api/app/whoami', { headers: { authorization: `Bearer ${bearer}`, 'x-real-ip': '203.0.113.9' } });
  assert.equal(r.status, 200, r.body);
  assert.equal(r.json.audience, 'user');
  assert.equal(r.json.principal, 'acct:7');
  assert.equal(r.json.origin, 'site');
  assert.equal(r.json.gateKey, null, 'the gate key never reaches the app');
  assert.equal(r.json.ip, '203.0.113.9', 'the client IP the runner resolved');

  // no bearer → app-auth's default-deny guard
  r = await req(sitePort, '/api/app/whoami');
  assert.equal(r.status, 401);

  // the owner's credentials never work through the gate
  for (const headers of [
    { cookie: `sid=${OWNER_SID}` },
    { cookie: `token=${AUTH_TOKEN}` },
    { authorization: `Bearer ${AUTH_TOKEN}` },
    { 'x-vistaclair-internal': AUTH_TOKEN },
  ]) {
    r = await req(sitePort, '/api/app/whoami', { headers });
    assert.equal(r.status, 401, `owner credential ${Object.keys(headers)[0]} must not pass: ${r.body}`);
  }
  // the control: the same cookie IS the owner on the dashboard origin
  r = await req(dash.address().port, '/apps/gx/api/app/whoami', { headers: { cookie: `sid=${OWNER_SID}` } });
  assert.equal(r.status, 200);
  assert.equal(r.json.audience, 'owner');

  // a bearer for the app's is_owner account plus the owner cookie: still capped at user
  r = await req(sitePort, '/api/app/whoami', { headers: { authorization: `Bearer ${appIdentity.issueSession('gx', 1)}`, cookie: `sid=${OWNER_SID}; keep=1` } });
  assert.equal(r.status, 200, r.body);
  assert.equal(r.json.audience, 'user');
  assert.equal(r.json.cookie, 'keep=1', 'sid is dropped, the app\'s own cookies pass');

  // owner routes: off the allowlist → 404, also with the owner cookie and dot-segments
  for (const p of ['/api/secret', '/api/app/../secret', '/api/app/%2e%2e/secret', '/api/app/%2E%2E/%2E%2E/gx/api/secret', '/api/appx/secret']) {
    r = await req(sitePort, p, { headers: { cookie: `sid=${OWNER_SID}` } });
    assert.equal(r.status, 404, `${p} → ${r.status} ${r.body}`);
    assert.notEqual(r.body, 'owner-data');
  }

  // SSE: both events, the first before the response ends
  const sse = await new Promise((resolve, reject) => {
    const out = { chunks: [], firstBeforeEnd: false, ended: false };
    const rq = http.get({ host: '127.0.0.1', port: sitePort, path: '/api/app/stream', headers: { authorization: `Bearer ${bearer}` }, agent: false }, (res) => {
      out.status = res.statusCode;
      out.type = res.headers['content-type'];
      res.on('data', (c) => {
        const text = c.toString();
        if (!out.chunks.length && text.includes('data: one') && !text.includes('data: two') && !out.ended) out.firstBeforeEnd = true;
        out.chunks.push(text);
      });
      res.on('end', () => { out.ended = true; resolve(out); });
    });
    rq.on('error', reject);
    rq.setTimeout(5000, () => rq.destroy(new Error('timeout')));
  });
  assert.equal(sse.status, 200);
  assert.match(sse.type, /text\/event-stream/);
  assert.ok(sse.firstBeforeEnd, 'the first event arrives before the stream ends');
  assert.equal(sse.chunks.join(''), 'data: one\n\ndata: two\n\n');

  // a POST body goes through byte for byte
  r = await req(sitePort, '/api/app/echo', { method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify({ a: 'ü' }) });
  assert.equal(r.status, 200, r.body);
  assert.deepEqual(r.json.got, { a: 'ü' });

  // responses: no sid / token Set-Cookie, the Telegram frame-ancestors
  r = await req(sitePort, '/api/app/pub/cookie');
  assert.equal(r.status, 200, r.body);
  assert.deepEqual(r.headers['set-cookie'], ['keep=1']);
  assert.match(String(r.headers['content-security-policy']), /frame-ancestors 'self' https:\/\/web\.telegram\.org/);

  // /api/auth/** reaches app-auth (the session bearer's account)
  r = await req(sitePort, '/api/auth/me', { headers: { authorization: `Bearer ${bearer}` } });
  assert.equal(r.status, 200, r.body);
  assert.equal(r.json.account.id, 7);

  // straight to the gate: a wrong or missing key → 403, also for an upgrade
  const g = sitesGate.address();
  assert.ok(g && g.host === '127.0.0.1' && g.port !== 3457);
  r = await req(g.port, '/api/app/whoami', { headers: { 'x-vc-gate-key': 'f'.repeat(64), authorization: `Bearer ${bearer}` } });
  assert.equal(r.status, 403);
  r = await req(g.port, '/api/app/whoami', { headers: { authorization: `Bearer ${bearer}` } });
  assert.equal(r.status, 403);
  const up = await new Promise((resolve) => {
    const s = net.connect(g.port, '127.0.0.1', () => s.write('GET /api/app/ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nx-vc-gate-key: nope\r\n\r\n'));
    let buf = ''; s.on('data', (c) => { buf += c; }); s.on('close', () => resolve(buf)); s.on('error', () => resolve(buf));
  });
  assert.match(up, /^HTTP\/1\.1 403/);
});

test('gate: the key dies with the child; the env carries no platform secret', async () => {
  const rt = sites._runtimes.get('gx/web');
  const environ = fs.readFileSync(`/proc/${rt.pid}/environ`, 'utf8');
  assert.ok(!environ.includes(AUTH_TOKEN), 'no AUTH_TOKEN in the site env');
  assert.match(environ, /VC_SITE_GATE_KEY=[0-9a-f]{64}/);
  assert.equal(sitesGate._keys.size, 1);
  await sites.stop('gx', 'web');
  assert.equal(sitesGate._keys.size, 0, 'a stopped site\'s key is revoked');
});

test('gate: the validator — pages make handler optional, gate needs platform controlled', () => {
  const { validateSites } = require('../src/apps/sites-manifest');
  const ok = validateSites({ web: { pages: ['app.html', 'app/**'], gate: true, defaultPort: 9100, access: 'public', platform: 'controlled' } });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.sites.web.handler, null);
  assert.equal(ok.sites.web.gate, true);
  const bad = validateSites({
    a: { gate: true, pages: ['app.html'], defaultPort: 9101, access: 'public' },
    b: { pages: ['../x', '.env', 'a/*'], defaultPort: 9102, access: 'public' },
    c: { defaultPort: 9103, access: 'public' },
    d: { pages: [], defaultPort: 9104, access: 'public' },
  });
  const e = bad.errors.join('\n');
  assert.match(e, /sites\.a\.gate: .*"platform": "controlled"/);
  assert.match(e, /sites\.b\.pages: /);
  assert.match(e, /sites\.c\.handler: required \(unless the site lists "pages"\)/);
  assert.match(e, /sites\.d\.pages: a list of 1/);
  assert.deepEqual(Object.keys(bad.sites), []);
});
