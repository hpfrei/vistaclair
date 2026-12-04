// An app start starts the app's autostart sites (not the ones the owner
// stopped); the byte-proxy answers 503 for a known site that is down, 404 for
// an unknown one (docs/sites.md). Offline: a temp apps dir, real runner children.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');

const { makeAppsDir, freePort } = require('./helpers');
const appManager = require('../src/apps/app-manager');
const sites = require('../src/apps/sites');
const sitesProxy = require('../src/apps/sites-proxy');

const HANDLER = `module.exports = function createSite(site) { return async (req, res) => { res.end('hello ' + site.name); }; };\n`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, ms, step = 50) {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* not yet */ }
    if (Date.now() > end) return null;
    await sleep(step);
  }
}
function get(port, p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p, agent: false }, (res) => {
      let body = ''; res.on('data', d => { body += d; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
}

let appsDir, P = {};
function writeApp(name, siteDefs) {
  const d = path.join(appsDir, name);
  fs.mkdirSync(path.join(d, 'site'), { recursive: true });
  fs.writeFileSync(path.join(d, 'site', 'index.js'), HANDLER);
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name, private: true }));
  fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({ name, sites: siteDefs }, null, 2));
  fs.writeFileSync(path.join(d, 'routes.js'), 'module.exports = (router, ctx) => {};\n');
}

test.before(async () => {
  for (const k of ['a', 'b', 'c']) P[k] = await freePort();
  appsDir = makeAppsDir({});
  appManager.setAppsDir(appsDir);
  writeApp('late', {
    main: { handler: 'site/index.js', defaultPort: P.a, access: 'public', autostart: true },
    off: { handler: 'site/index.js', defaultPort: P.b, access: 'public', autostart: false },
  });
  writeApp('owned', { main: { handler: 'site/index.js', defaultPort: P.c, access: 'public', autostart: true } });
  sites.init({ broadcast() {}, dashboardPort: 3457, proxyPort: 3456 });
});

test.after(async () => {
  await sites.stopAll();
  for (const a of ['late', 'owned']) await appManager.stopApp(a).catch(() => {});
  fs.rmSync(appsDir, { recursive: true, force: true });
});

test('(a) startApp starts the autostart sites of the app, and only those', async () => {
  assert.equal(sites.status('late', 'main').state, 'stopped');
  await appManager.startApp('late', { broadcast() {} });
  assert.ok(await until(() => sites.status('late', 'main').state === 'running', 15000), 'autostart site is running');
  assert.equal((await get(P.a, '/')).body, 'hello main');
  assert.equal(sites.status('late', 'off').state, 'stopped', 'a site with autostart false stays stopped');
  // a restart of the app keeps a running site running and starts a missing one
  await sites.stop('late', 'main');
  await sites.start('late', 'main'); // clears the owner flag again
  await appManager.restartApp('late', { broadcast() {} });
  assert.ok(await until(() => sites.status('late', 'main').state === 'running', 15000));
});

test('(b) a site the owner stopped stays stopped across an app start/restart', async () => {
  await sites.start('owned', 'main');
  await sites.stop('owned', 'main');
  assert.equal(sites.status('owned', 'main').ownerStopped, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(appsDir, 'owned', sites.HOST_FILE), 'utf8')).main.stopped, true, 'persisted');
  await appManager.startApp('owned', { broadcast() {} });
  await sites.autostartApp('owned');
  await sleep(500);
  assert.equal(sites.status('owned', 'main').state, 'stopped');
  await appManager.restartApp('owned', { broadcast() {} });
  await sleep(500);
  assert.equal(sites.status('owned', 'main').state, 'stopped');
  // the engine's own stops do not count as the owner's: Start clears the flag, stopApp does not set it
  await sites.start('owned', 'main');
  assert.equal(sites.status('owned', 'main').ownerStopped, false);
  await sites.stopApp('owned');
  assert.equal(sites.status('owned', 'main').ownerStopped, false);
});

test('(c) the byte-proxy answers 503 for a known site that is down and 404 for an unknown one', async () => {
  const proxy = http.createServer((req, res) => sitesProxy.middleware({})(req, res, () => { res.statusCode = 418; res.end(); }));
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  const pp = proxy.address().port;
  try {
    const down = await get(pp, '/s/late/off/x');
    assert.equal(down.status, 503);
    assert.match(down.headers['content-type'], /text\/html/);
    assert.match(down.body, /<code>off<\/code>/);
    assert.match(down.body, /Sites/);
    assert.doesNotMatch(down.body, /<script/i);
    assert.match(down.headers['content-security-policy'], /default-src 'none'/);
    assert.equal((await get(pp, '/s/late/nosuch/x')).status, 404);
    assert.equal((await get(pp, '/s/noapp/main/x')).status, 404);
    assert.equal((await get(pp, '/s/late/main/')).status, 200, 'a running site still passes through');
  } finally { proxy.close(); }
});
