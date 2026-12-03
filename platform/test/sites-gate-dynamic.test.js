// The gate, part two (docs/sites-gate.md): `dynamicPages` (a page answered by
// the app's own GET route through the gate — Open Graph tags per shared link)
// and the dashboard's body parsers on the gate (req.rawBody for signed
// webhooks, the same limits). Offline: a temp apps dir, a real site child.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');

process.env.AUTH_TOKEN = 'gate-dyn-auth-token';
const AUTH_TOKEN = process.env.AUTH_TOKEN;
const OWNER_SID = 'owner-session-id';

const { makeAppsDir, freePort } = require('./helpers');
const appManager = require('../src/apps/app-manager');
const sites = require('../src/apps/sites');
const sitesGate = require('../src/apps/sites-gate');
const spendContext = require('../src/apps/spend-context');
const internalHeaders = require('../src/apps/internal-headers');
const { appsDispatcher } = require('../index');
// core's one definition, handed to the platform through the add-on ctx (docs/seam.md)
const { hostBodyParsers } = require('../../src/body-parsers');

function fakeCoreIsOwner(req) {
  const h = req.headers || {};
  return /(^|;\s*)sid=owner-session-id(;|$)/.test(String(h.cookie || '')) || h.authorization === `Bearer ${AUTH_TOKEN}`;
}
const ownerCheck = internalHeaders.ownerAware(fakeCoreIsOwner);
const SECRET = 'whsec_test';

const ROUTES = `
const crypto = require('crypto');
const sc = require(${JSON.stringify(require.resolve('../src/apps/spend-context'))});
module.exports = (router, ctx) => {
  // pixachat-style: app.html with Open Graph tags from the shared link's query
  router.get('/app.html', (req, res) => {
    const p = String(req.query.p || '').replace(/[^0-9]/g, '');
    res.type('html').send('<!doctype html><meta property="og:title" content="Pixa ' + p + '">'
      + '<meta name="vc-audience" content="' + sc.audience() + '">'
      + '<meta name="vc-identity" content="' + JSON.stringify(ctx.identity.resolve(req)).replace(/"/g, '&quot;') + '">'
      + '<meta name="vc-cookie" content="' + (req.headers.cookie || '') + '">'
      + '<meta name="vc-url" content="' + req.originalUrl + '">');
  });
  router.post('/app.html', (req, res) => res.end('POST reached the app'));
  // a signed webhook: HMAC over the exact bytes
  router.post('/api/app/pub/hook', (req, res) => {
    if (!Buffer.isBuffer(req.rawBody)) return res.status(400).json({ error: 'raw_body_unavailable' });
    const sig = crypto.createHmac('sha256', ${JSON.stringify(SECRET)}).update(req.rawBody).digest('hex');
    res.json({ ok: sig === req.headers['x-sig'], len: req.rawBody.length, body: req.body });
  });
};
`;

let appsDir, sitePort, dash;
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
const meta = (html, name) => (new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`).exec(html) || [])[1];

test.before(async () => {
  sitePort = await freePort();
  appsDir = makeAppsDir({
    dx: {
      sites: { web: { pages: ['app.html', 'other.html', 'app/**'], dynamicPages: ['app.html'], gate: true, defaultPort: sitePort, access: 'public', platform: 'controlled', autostart: false } },
    },
  });
  const d = path.join(appsDir, 'dx');
  fs.writeFileSync(path.join(d, 'routes.js'), ROUTES);
  fs.writeFileSync(path.join(d, 'public', 'app.html'), 'STATIC app.html');
  fs.writeFileSync(path.join(d, 'public', 'other.html'), 'STATIC other.html');
  fs.mkdirSync(path.join(d, 'public', 'app'));
  fs.writeFileSync(path.join(d, 'public', 'app', 'main.js'), 'console.log(1)');
  appManager.setAppsDir(appsDir);
  spendContext.init({ isOwnerRequest: ownerCheck });
  appManager.setOwnerCheck(ownerCheck);
  sites.init({ broadcast() {}, dashboardPort: 3457, proxyPort: 3456, authToken: AUTH_TOKEN, hostBodyParsers });
  await appManager.mountRoutes('dx', { broadcast() {} });
  await sites.start('dx', 'web');
  // the dashboard as server.js builds it: the same parsers, then the /apps dispatcher
  const app = express();
  app.use(...hostBodyParsers());
  app.use('/apps', appsDispatcher({ isOwnerRequest: fakeCoreIsOwner }));
  dash = await new Promise((resolve) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s)); });
});

test.after(async () => {
  await sites.stopAll();
  dash?.close();
  appManager.setOwnerCheck(null);
  fs.rmSync(appsDir, { recursive: true, force: true });
});

test('dynamicPages: a listed page is the app\'s own GET route (query kept), others stay files; POST refused; never the owner', async () => {
  assert.deepEqual(sites.status('dx', 'web').dynamicPages, ['app.html']);
  let r = await req(sitePort, '/app.html?p=42&x=1');
  assert.equal(r.status, 200, r.body);
  assert.equal(meta(r.body, 'og:title'), 'Pixa 42');
  assert.equal(meta(r.body, 'vc-url'), '/app.html?p=42&x=1', 'the route sees the original path and query');
  assert.match(r.headers['content-type'], /text\/html/);
  assert.match(String(r.headers['content-security-policy']), /frame-ancestors 'self' https:\/\/web\.telegram\.org/);
  assert.equal((await req(sitePort, '/app.html?p=7', { method: 'HEAD' })).status, 200);
  // not listed: still the files of `pages`
  assert.equal((await req(sitePort, '/other.html')).body, 'STATIC other.html');
  assert.equal((await req(sitePort, '/app/main.js')).body, 'console.log(1)');
  // `/` → the first html
  assert.equal((await req(sitePort, '/')).headers.location, 'app.html');
  // other methods on a dynamic page are refused before the app
  for (const method of ['POST', 'PUT', 'DELETE']) {
    r = await req(sitePort, '/app.html', method === 'DELETE' ? { method } : { method, body: 'x', headers: { 'content-length': '1' } });
    assert.equal(r.status, 405, method);
    assert.equal(r.headers.allow, 'GET, HEAD');
    assert.notEqual(r.body, 'POST reached the app');
  }
  // the owner's cookie / token never count, and never reach the app
  for (const headers of [{ cookie: `sid=${OWNER_SID}; keep=1` }, { authorization: `Bearer ${AUTH_TOKEN}` }]) {
    r = await req(sitePort, '/app.html?p=1', { headers });
    assert.equal(r.status, 200);
    assert.notEqual(meta(r.body, 'vc-audience'), 'owner');
    assert.equal(meta(r.body, 'vc-identity'), 'null');
    assert.ok(!meta(r.body, 'vc-cookie').includes('sid='), 'sid is dropped');
  }
  // the control: the same cookie is the owner on the dashboard origin
  r = await req(dash.address().port, '/apps/dx/app.html?p=1', { headers: { cookie: `sid=${OWNER_SID}` } });
  assert.equal(meta(r.body, 'vc-audience'), 'owner');

  // the gate itself: a dynamic page only from the key's own list, GET/HEAD only
  const key = sitesGate.issue('dx', 'probe', { dynamicPages: ['app.html'] });
  const g = sitesGate.address();
  try {
    assert.equal((await req(g.port, '/app.html?p=3', { headers: { 'x-vc-gate-key': key } })).status, 200);
    assert.equal((await req(g.port, '/app.html', { method: 'POST', headers: { 'x-vc-gate-key': key } })).status, 405);
    assert.equal((await req(g.port, '/other.html', { headers: { 'x-vc-gate-key': key } })).status, 404, 'not listed → off the allowlist');
    assert.equal((await req(g.port, '/app.html', { headers: { 'x-vc-gate-key': 'f'.repeat(64) } })).status, 403);
  } finally { sitesGate.revoke('dx', 'probe'); }
  const none = sitesGate.issue('dx', 'probe2');
  try {
    assert.equal((await req(g.port, '/app.html', { headers: { 'x-vc-gate-key': none } })).status, 404, 'a site without dynamicPages');
  } finally { sitesGate.revoke('dx', 'probe2'); }
});

test('gate body: the dashboard\'s parsers keep req.rawBody (JSON and urlencoded) and refuse an oversized body the same way', async () => {
  const sign = (b) => crypto.createHmac('sha256', SECRET).update(b).digest('hex');
  const json = Buffer.from('{"a": 1,   "b":"ü",\n "c":[1,2]}');
  let r = await req(sitePort, '/api/app/pub/hook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-sig': sign(json) }, body: json });
  assert.equal(r.status, 200, r.body);
  assert.deepEqual(r.json, { ok: true, len: json.length, body: { a: 1, b: 'ü', c: [1, 2] } });
  const form = Buffer.from('a=1&b=%C3%BC+x&c=');
  r = await req(sitePort, '/api/app/pub/hook', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-sig': sign(form) }, body: form });
  assert.equal(r.status, 200, r.body);
  assert.deepEqual(r.json, { ok: true, len: form.length, body: { a: '1', b: 'ü x', c: '' } });
  // the same request on the dashboard origin gives the same answer
  const d = await req(dash.address().port, '/apps/dx/api/app/pub/hook', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-sig': sign(form) }, body: form });
  assert.deepEqual(d.json, r.json);

  // above the limit (JSON 50 MB): refused before the app on both origins, the same status
  const oversized = async (port, p) => new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => {
      // express's final handler drains the body before it answers, on the dashboard as here
      const n = 50 * 1024 * 1024 + 1;
      s.write(`POST ${p} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${n}\r\nConnection: close\r\n\r\n`);
      s.write(Buffer.alloc(n, 0x20));
    });
    let buf = '';
    s.on('data', (c) => { buf += c; if (/\r\n\r\n/.test(buf)) { s.destroy(); resolve(buf); } });
    s.on('error', () => resolve(buf));
    s.setTimeout(20000, () => { s.destroy(); resolve(buf); });
  });
  const viaSite = await oversized(sitePort, '/api/app/pub/hook');
  const viaDash = await oversized(dash.address().port, '/apps/dx/api/app/pub/hook');
  assert.match(viaDash, /^HTTP\/1\.1 413 /);
  assert.match(viaSite, /^HTTP\/1\.1 413 /);
  // a malformed JSON body: 400 on both
  const bad = Buffer.from('{"a":');
  assert.equal((await req(sitePort, '/api/app/pub/hook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: bad })).status, 400);
  assert.equal((await req(dash.address().port, '/apps/dx/api/app/pub/hook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: bad })).status, 400);
});

test('dynamicPages: the validator', () => {
  const { validateSites } = require('../src/apps/sites-manifest');
  const base = { defaultPort: 9200, access: 'public', platform: 'controlled' };
  const ok = validateSites({ w: { ...base, dynamicPages: ['app.html'], gate: true } });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.sites.w.handler, null, 'dynamicPages alone make the handler optional');
  const e = validateSites({
    a: { ...base, defaultPort: 9201, pages: ['app.html'], dynamicPages: ['app.html'] },
    b: { ...base, defaultPort: 9202, pages: ['app.html'], gate: true, dynamicPages: ['app/**'] },
    c: { ...base, defaultPort: 9203, pages: ['app.html'], gate: true, dynamicPages: ['../x.html'] },
    d: { ...base, defaultPort: 9204, pages: ['app.html'], gate: true, dynamicPages: [] },
    f: { ...base, defaultPort: 9205, pages: ['app.html'], gate: true, dynamicPages: ['api/app/x'] },
  });
  const text = e.errors.join('\n');
  assert.match(text, /sites\.a\.dynamicPages: needs "gate": true/);
  assert.match(text, /sites\.b\.dynamicPages: "app\/\*\*" — each entry is one exact page path/);
  assert.match(text, /sites\.c\.dynamicPages: /);
  assert.match(text, /sites\.d\.dynamicPages: a list of 1/);
  assert.match(text, /sites\.f\.dynamicPages: \/api\/app\/\*\* and \/api\/auth\/\*\* already go through the gate/);
  assert.deepEqual(Object.keys(e.sites), []);
});
