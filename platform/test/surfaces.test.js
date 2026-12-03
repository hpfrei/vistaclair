// The dashboard origin serves the platform owner only (docs/apps.md "Who
// reaches an app"). No app path is cookie-exempt, whatever the manifest
// declares; outsiders reach an app through its sites. The doors that stay for
// callers without the owner cookie are none of them app pages (webhooks, the
// peer plane, the owner's Mini Apps). Checked against the platform's own
// exemption lists and core's real owner gate. Temp dirs and ephemeral ports.
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.realpathSync(fs.mkdtempSync(path.join(process.env.VISTACLAIR_FIXTURE_TMP || os.tmpdir(), 'vc-owner-only-')));
process.env.VISTACLAIR_HOME = HOME;

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { createLogin } = require('../../src/login');
const { createAuth } = require('../../src/auth');
const addons = require('../../src/addons');
const platform = require('../index');

test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const TOKEN = 'owner-only-test-token';
const quiet = { error() {}, log() {} };

// Every manifest shape that once opened a dashboard door: login channels, the
// open level, landing pages, narrow public pages and API, the legacy keys.
const FLEET = [
  { name: 'priv', manifest: {} },
  { name: 'users-email', manifest: { auth: { email: true } } },
  { name: 'open', manifest: { surfaces: { public: { pages: ['**'] } } } },
  { name: 'open-legacy', manifest: { public: true } },
  { name: 'landing', manifest: { surfaces: { public: { landing: 'landing.html' } } } },
  { name: 'landing-legacy', manifest: { publicHome: 'landing.html' } },
  { name: 'pages', manifest: { surfaces: { public: { pages: ['share.html'] } } } },
  { name: 'pixachat', manifest: { auth: { telegram: true, whatsapp: true, email: true }, domain: 'pixa.example.com', surfaces: { public: { api: ['/api/app', '/api/botqr'] }, user: { entry: 'app' } } } },
  { name: 'gymihorst', manifest: { auth: { telegram: true, publicRoutes: ['/api/app/pdf'] } } },
];

const PROBES = [
  '', '/', '/index.html', '/share.html', '/landing.html', '/login',
  '/app.html', '/app.css', '/app/mod.js', '/app/sub/deep.glb',
  '/api/app', '/api/app/pub/pair', '/api/app/state', '/api/auth/login', '/api/botqr',
  '/__surface/kit.js', '/__surface/info',
];

// Core's addon registry with the platform's real lists in it.
function registerPlatformLists(t) {
  assert.ok(Array.isArray(platform.AUTH_EXEMPT_PATHS) && Array.isArray(platform.AUTH_EXEMPT_PATTERNS), 'the platform exports its exemption lists');
  assert.ok(addons.registerAddon({
    id: 'owner-only-test',
    authExemptPaths: platform.AUTH_EXEMPT_PATHS,
    authExemptPatterns: platform.AUTH_EXEMPT_PATTERNS,
  }));
  t.after(() => addons.removeAddon('owner-only-test'));
}

test('no /apps/<n>/ path is cookie-exempt for any fixture', (t) => {
  registerPlatformLists(t);
  // the manifests are on disk, as an installed app's would be
  const appsDir = path.join(HOME, 'apps');
  for (const a of FLEET) {
    fs.mkdirSync(path.join(appsDir, a.name, 'public'), { recursive: true });
    fs.writeFileSync(path.join(appsDir, a.name, 'manifest.json'), JSON.stringify({ name: a.name, ...a.manifest }));
  }
  const exempt = [];
  for (const a of FLEET) {
    for (const probe of PROBES) {
      if (addons.isAuthExempt(`/apps/${a.name}${probe}`)) exempt.push(`/apps/${a.name}${probe}`);
    }
  }
  assert.deepEqual(exempt, []);
  for (const rx of platform.AUTH_EXEMPT_PATTERNS) {
    assert.ok(!rx.test('/apps/x/app.html') && !rx.test('/s/x/main/'), `${rx} opens no app page`);
  }
  for (const p of platform.AUTH_EXEMPT_PATHS) assert.ok(!p.startsWith('/apps') && !p.startsWith('/s/'), p);
});

test('the doors that stay are none of them app pages: webhooks, the peer plane, the owner\'s Mini Apps', (t) => {
  registerPlatformLists(t);
  for (const p of ['/pro/telegram/my-app/webhook', '/pro/whatsapp/my-app/webhook', '/pro/calendar/webhook',
    '/pro/auth/google/callback', '/api/peer/hello', '/pro/tg-session/', '/pro/tg-session/api/x', '/pro/vista/api/cards', '/pro/mcp/s/abc-1']) {
    assert.ok(addons.isAuthExempt(p), p);
  }
  for (const p of ['/pro/app-launcher.html', '/pro/app-auth.js', '/pro/apps.css', '/pro/app-theme.css', '/pro/app-overlays.js',
    '/s/homepage/main/', '/s/homepage/main/index.html', '/api/app/pub/x', '/pro/horst/api/x']) {
    assert.ok(!addons.isAuthExempt(p), p);
  }
});

// The server.js wiring in miniature: the owner gate with the platform's lists,
// then the byte-proxy and a stand-in for the app dispatch behind it.
async function startServer(t) {
  registerPlatformLists(t);
  const dataHome = fs.mkdtempSync(path.join(HOME, 'srv-'));
  const login = createLogin({ dataHome, log: quiet });
  const auth = createAuth({ authToken: TOKEN, login });
  const sid = login.createSession({ via: 'test' }).sid;
  const reached = [];
  const app = express();
  app.use(auth.gateMiddleware({ isAuthExempt: (p) => addons.isAuthExempt(p), log: () => {} }));
  app.use(require('../src/apps/sites-proxy').middleware({ authToken: TOKEN }));
  app.use('/apps', (req, res) => { reached.push(req.originalUrl); res.status(200).send('APP'); });
  app.use((req, res) => res.status(404).end());
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }));
  return { port: server.address().port, sid, reached };
}

function get(port, p, headers = {}) {
  return new Promise((resolve, reject) => {
    // a non-loopback client: the gate never trusts loopback alone, but say so
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'GET', headers: { 'x-forwarded-for': '203.0.113.9', ...headers } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || null, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('a non-owner request to /apps/<app>/app.html and /apps/<app>/api/app/* is refused for an app with auth + surfaces.public', async (t) => {
  const s = await startServer(t);
  for (const p of ['/apps/pixachat/', '/apps/pixachat/app.html', '/apps/pixachat/app/mod.js', '/apps/open/index.html', '/apps/pixachat/login',
    '/apps/pixachat/api/app/state', '/apps/pixachat/api/app/pub/pair', '/apps/pixachat/api/auth/login']) {
    const r = await get(s.port, p);
    assert.equal(r.status, 302, p); // core's gate: a browser path → the owner login
    assert.equal(r.location, '/login', p);
  }
  assert.deepEqual(s.reached, [], 'nothing reached the app');
  // the owner does
  const own = await get(s.port, '/apps/pixachat/app.html', { cookie: `sid=${s.sid}` });
  assert.equal(own.status, 200);
  assert.deepEqual(s.reached, ['/apps/pixachat/app.html']);
});

test('the byte-proxy refuses a request without the owner cookie; the owner reaches it (owner preview)', async (t) => {
  const s = await startServer(t);
  assert.equal(require('../src/apps/sites-proxy').EXEMPT_RE, undefined, 'no anonymous pattern for the byte-proxy');
  const anon = await get(s.port, '/s/homepage/main/');
  assert.equal(anon.status, 302);
  assert.equal(anon.location, '/login');
  // the owner passes the gate and gets the proxy's own answer (no such site running → 404)
  const own = await get(s.port, '/s/homepage/main/', { cookie: `sid=${s.sid}` });
  assert.equal(own.status, 404);
  assert.equal(own.body, 'Not found');
});
