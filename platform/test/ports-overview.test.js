// The Ports overview (docs/apps-view.md "Ports"): the listing (site rows from the host record, own-server
// rows from a throwaway listener), the edit path through app:site:settings, and the column / view helpers
// (platform/public/apps-ports.js). Offline: a temp apps dir; no site is started.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const { makeAppsDir, freePort } = require('./helpers');
const appManager = require('../src/apps/app-manager');
const sites = require('../src/apps/sites');
const ports = require('../src/apps/ports-overview');
const listeners = require('../src/apps/app-listeners');
const lib = require('../public/apps-ports');

let appsDir, P = {};
const site = (port, extra = {}) => ({ handler: 'site/index.js', defaultPort: port, access: 'public', autostart: false, ...extra });

function writeApp(name, siteDefs) {
  const d = path.join(appsDir, name);
  fs.mkdirSync(path.join(d, 'site'), { recursive: true });
  fs.writeFileSync(path.join(d, 'site', 'index.js'), 'module.exports = () => ({ request(q, r) { r.end("x"); } });\n');
  fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({ name, sites: siteDefs }));
}

test.before(async () => {
  for (const k of ['a', 'b', 'a2', 'free']) P[k] = await freePort();
  appsDir = makeAppsDir({ plain: {} });
  appManager.setAppsDir(appsDir);
  writeApp('one', { main: site(P.a), api: site(P.a2, { platform: 'controlled', gate: true }) });
  writeApp('two', { main: site(P.b) });
  sites.init({ broadcast() {}, dashboardPort: 3457, proxyPort: 3456 });
});

test('listing: site rows carry port / bind / domain / state from the host record', async () => {
  await sites.ownerAction('settings', 'one', 'main', { patch: { domain: 'www.example.com', bind: '0.0.0.0' } });
  const { rows, host, reserved } = ports.overview();
  assert.ok(host);
  assert.ok(reserved.includes(3456) && reserved.includes(3457));
  const main = rows.find((r) => r.app === 'one' && r.site === 'main');
  assert.deepEqual({ kind: main.kind, port: main.port, bind: main.bind, domain: main.domain, state: main.state }, { kind: 'site', port: P.a, bind: '0.0.0.0', domain: 'www.example.com', state: 'stopped' });
  const api = rows.find((r) => r.app === 'one' && r.site === 'api');
  assert.equal(api.gate, true);
  assert.equal(api.domain, null);
  assert.equal(rows.filter((r) => r.app === 'plain').length, 0, 'an app with no ports has no rows');
});

test('listing: a throwaway listener in an app dir is an own-server row; a site port is not listed twice', { skip: process.platform !== 'linux' }, async () => {
  const cwd = path.join(appsDir, 'plain');
  const { child, port } = await new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['-e', "const s=require('net').createServer().listen(0,'127.0.0.1',()=>console.log(s.address().port));setInterval(()=>{},1000)"], { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
    c.stdout.once('data', (d) => resolve({ child: c, port: Number(String(d).trim()) }));
    c.once('error', reject);
  });
  try {
    listeners.invalidate();
    const own = ports.overview().rows.filter((r) => r.kind === 'own');
    assert.deepEqual(own.map((r) => [r.app, r.port, r.bind, r.state]), [['plain', port, '127.0.0.1', 'running']]);
    assert.equal(own[0].site, null);
    assert.equal(own[0].domain, null);
  } finally { child.kill(); listeners.invalidate(); }
});

test('edit through the view\'s path: refused for another site\'s port, accepted for a free one', async () => {
  await assert.rejects(sites.ownerAction('settings', 'two', 'main', { patch: { port: P.a } }), /already used by the site one\/main/);
  assert.equal(ports.overview().rows.find((r) => r.app === 'two').port, P.b, 'a refused change is not stored');
  await assert.rejects(sites.ownerAction('settings', 'two', 'main', { patch: { port: 3457 } }), /already used/);
  await sites.ownerAction('settings', 'two', 'main', { patch: { port: P.free, domain: 'two.example.org' } });
  const row = ports.overview().rows.find((r) => r.app === 'two');
  assert.equal(row.port, P.free);
  assert.equal(row.domain, 'two.example.org');
});

test('column helper: website ports with the site name, own ports as a range marked "own", states and tooltips', () => {
  const rows = [
    { app: 'vr', kind: 'site', site: 'app', port: 8352, bind: '0.0.0.0', domain: 'vr.example.com', state: 'running', gate: true },
    ...[8443, 8444, 8445, 8446, 8447].map((port) => ({ app: 'vr', kind: 'own', port, bind: '127.0.0.1', state: 'running' })),
    { app: 'x', kind: 'site', site: 'main', port: 8100, bind: '127.0.0.1', domain: null, state: 'crashed', error: 'boom <b>' },
  ];
  const items = lib.cellItems(lib.byApp(rows).get('vr'));
  assert.deepEqual(items.map((i) => i.text), [':8352 app', ':8443–8447 own']);
  assert.match(items[0].title, /bind 0\.0\.0\.0/);
  assert.match(items[0].title, /domain vr\.example\.com/);
  assert.match(items[0].title, /gate on/);
  assert.deepEqual(lib.cellItems(undefined), [], 'empty when the app has no ports');
  const html = lib.cellHtml(lib.byApp(rows).get('x'), 'x', (a) => `data-a="${a}"`);
  assert.match(html, /vc-dot bad/);
  assert.match(html, /data-a="x"/);
  assert.ok(!html.includes('<b>'), 'escaped');
  assert.equal(lib.cellHtml([], 'x'), '');
  assert.equal(lib.rangeText([9000, 8443, 8444, 8445]), ':8443–8445 · :9000');
});

test('view helper: site rows are editable, own rows are read-only, patchOf sends only what changed', () => {
  const rows = [
    { app: 'a', kind: 'site', site: 'main', port: 8080, bind: '127.0.0.1', domain: null, state: 'stopped', gate: false },
    { app: 'a', kind: 'own', site: null, port: 9000, bind: '0.0.0.0', domain: null, state: 'running' },
  ];
  const html = lib.viewHtml(rows, { focus: 'a' });
  assert.equal((html.match(/data-pv-f="port"/g) || []).length, 1, 'one editable port');
  assert.match(html, /website main/);
  assert.match(html, /gate off/);
  assert.match(html, /own server/);
  assert.match(html, /is-focus/);
  assert.deepEqual(lib.patchOf(rows[0], { port: '8080', bind: '127.0.0.1', domain: '' }), {});
  assert.deepEqual(lib.patchOf(rows[0], { port: '8081', bind: '0.0.0.0', domain: ' a.example.com ' }), { port: 8081, bind: '0.0.0.0', domain: 'a.example.com' });
});
