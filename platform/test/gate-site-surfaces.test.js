// What follows a gate site (docs/sites-gate.md): the Mini App URL
// (ctx.telegram.entryUrl / webAppUrl, no platform-address fallback), the access
// card's ways in, the app-lint warnings (a sign-in without a gate site, the
// obsolete dashboard-door keys) and the deployed auto-signal.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const appManager = require('../src/apps/app-manager');
const telegram = require('../src/apps/telegram');
const accessCard = require('../src/apps/access-card');
const { lint } = require('../src/apps/app-lint');

const tmp = fs.mkdtempSync(path.join(process.env.VISTACLAIR_FIXTURE_TMP || os.tmpdir(), 'vc-gate-surf-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function writeApp(dir, name, manifest, files = {}) {
  const d = path.join(dir, name);
  fs.mkdirSync(path.join(d, 'public'), { recursive: true });
  fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({ name, description: 'x', ...manifest }, null, 2));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true });
    fs.writeFileSync(path.join(d, rel), body);
  }
  return d;
}
const GATE_SITE = { pages: ['app.html', 'app/**'], gate: true, defaultPort: 9300, access: 'public', platform: 'controlled' };

test('entryUrl: the gate site\'s domain on this host, else null — never the platform address', () => {
  const appsDir = path.join(tmp, 'apps');
  fs.mkdirSync(appsDir, { recursive: true });
  appManager.setAppsDir(appsDir);
  telegram.init(appsDir, { readSecretFile: () => ({ publicUrl: 'https://platform.example', apps: {} }), writeSecretFile: () => {} });
  const tx = writeApp(appsDir, 'tx', { auth: { telegram: true }, sites: { app: GATE_SITE } });
  const nx = writeApp(appsDir, 'nx', { auth: { telegram: true }, sites: { main: { handler: 'site/index.js', defaultPort: 9301, access: 'public' } } }, { 'site/index.js': 'module.exports = () => (q, s) => s.end()' });
  writeApp(appsDir, 'px', { auth: { telegram: true }, domain: 'px.example.org', surfaces: { public: { pages: ['**'] } } });

  // a gate site without a domain on this host: no Mini App URL
  assert.equal(telegram.entryUrl('tx'), null);
  assert.equal(telegram.webAppUrl('tx'), null);
  // the host record gives it a domain → the Mini App opens on the site
  fs.writeFileSync(path.join(tx, '.sites.json'), JSON.stringify({ app: { domain: 'tx.example.org' } }));
  assert.equal(telegram.entryUrl('tx'), 'https://tx.example.org/app.html');
  assert.equal(telegram.webAppUrl('tx'), 'https://tx.example.org/');
  // a site WITHOUT the gate never takes the Mini App, domain or not
  fs.writeFileSync(path.join(nx, '.sites.json'), JSON.stringify({ main: { domain: 'nx.example.org' } }));
  assert.equal(telegram.entryUrl('nx'), null);
  // no site at all: an app-level domain or a public surface buys nothing
  assert.equal(telegram.entryUrl('px'), null);
  assert.equal(telegram.webAppUrl('px'), null);
  // the gate site's first html when it does not list app.html
  const ox = writeApp(appsDir, 'ox', { auth: { telegram: true }, sites: { web: { ...GATE_SITE, pages: ['client.html', 'client/**'] } } });
  fs.writeFileSync(path.join(ox, '.sites.json'), JSON.stringify({ web: { domain: 'ox.example.org' } }));
  assert.equal(telegram.entryUrl('ox'), 'https://ox.example.org/client.html');
});

test('deployed auto-signal: a site with a domain or bind 0.0.0.0; an app domain, a login channel or a public surface is no signal', () => {
  const appsDir = path.join(tmp, 'apps-deployed');
  fs.mkdirSync(appsDir, { recursive: true });
  appManager.setAppsDir(appsDir);
  const deploymentMode = require('../src/apps/deployment-mode');
  const detect = () => { deploymentMode.init({ hostConfig: { isSlave: () => false }, appManager }); return deploymentMode.autoDetect(); };
  writeApp(appsDir, 'old', { auth: { telegram: true }, domain: 'old.example.org', surfaces: { public: { pages: ['**'] } } });
  const sx = writeApp(appsDir, 'sx', { sites: { main: { handler: 'site/index.js', defaultPort: 9320, access: 'public' } } }, { 'site/index.js': 'module.exports = () => (q, s) => s.end()' });
  assert.equal(detect().mode, 'local');
  fs.writeFileSync(path.join(sx, '.sites.json'), JSON.stringify({ main: { bind: '0.0.0.0' } }));
  assert.deepEqual(detect(), { mode: 'deployed', reason: 'Site sx/main listens on all interfaces (0.0.0.0)' });
  fs.writeFileSync(path.join(sx, '.sites.json'), JSON.stringify({ main: { domain: 'sx.example.org' } }));
  assert.deepEqual(detect(), { mode: 'deployed', reason: 'Site sx/main has the domain sx.example.org' });
  fs.writeFileSync(path.join(sx, '.sites.json'), JSON.stringify({ main: { bind: '127.0.0.1' } }));
  assert.equal(detect().mode, 'local');
  deploymentMode.init({ hostConfig: { isSlave: () => true }, appManager });
  assert.equal(deploymentMode.autoDetect().mode, 'deployed');
});

test('sites.normalizeDomain: a bare lowercase hostname or null; anything else refused', () => {
  const { normalizeDomain } = require('../src/apps/sites');
  assert.equal(normalizeDomain(''), null);
  assert.equal(normalizeDomain(null), null);
  assert.equal(normalizeDomain(' App.Example.COM '), 'app.example.com');
  assert.equal(normalizeDomain('https://app.example.com/'), 'app.example.com');
  for (const bad of ['app.example.com/x', 'app.example.com:8443', 'localhost', 'a b.com', '-x.example.com']) {
    assert.throws(() => normalizeDomain(bad), /not a hostname/, bad);
  }
});

test('access card: dashboard you only, then sites (a gate site with URL, port, gate on and the sign-in methods), bots', () => {
  const manifest = { auth: { telegram: true, email: true }, sites: { app: GATE_SITE, main: { handler: 'site/index.js', defaultPort: 8347, access: 'public' } } };
  const eff = { app: { ...GATE_SITE, port: 9310, domain: 'tx.example.org' }, main: { port: 8347, domain: null, gate: false } };
  const card = accessCard.summaryCard({
    manifest, aiDecl: { declared: false, tools: [] },
    protection: { protected: false, override: 'default', hostMode: 'local', enforce: true, source: 'host' },
    effective: (s) => eff[s], bots: { telegram: true, whatsapp: false },
  });
  assert.deepEqual(card.who.ways.map((w) => w.kind), ['dashboard', 'site', 'site', 'bot']);
  assert.equal(card.who.ways[0].text, 'Dashboard: you only (always, full access)');
  assert.equal(card.who.ways[3].text, 'Telegram bot: anyone who writes to it');
  assert.equal(card.who.level, undefined, 'no access level any more');
  const sites = card.who.ways.filter((w) => w.kind === 'site');
  assert.equal(sites[0].text, 'Website app on port 9310 (public), gate on: the app\'s pages and API for people who sign in (Telegram, email)');
  assert.equal(sites[0].url, 'https://tx.example.org/');
  assert.equal(sites[0].gate, true);
  assert.deepEqual(sites[0].signIn, ['Telegram', 'email']);
  assert.equal(sites[1].text, 'Website main on port 8347 (public)');
  assert.equal(sites[1].gate, false);
  const groups = accessCard.groupManifest(manifest);
  const row = groups.find((g) => g.id === 'websites').rows.find((r) => r.key === 'sites');
  assert.equal(row.text, 'app (port 9300; gate on; pages app.html, app/**), main (port 8347)');
});

test('app-lint: a sign-in without a gate site warns (gate-site); the dashboard-door keys warn as obsolete, never as errors', () => {
  const dir = path.join(tmp, 'lint');
  const warns = (name, rule = 'gate-site') => lint(path.join(dir, name)).filter((f) => f.rule === rule);
  writeApp(dir, 'a-auth', { auth: { telegram: true, email: true, sender: 'me@example.com' } });
  writeApp(dir, 'a-gated', { auth: { telegram: true }, sites: { app: GATE_SITE } }, { 'public/app.html': '<!doctype html>' });
  writeApp(dir, 'a-plain-site', { auth: { email: true }, sites: { main: { handler: 'site/index.js', defaultPort: 9302, access: 'public' } } }, { 'site/index.js': 'module.exports = () => (q, s) => s.end()' });
  writeApp(dir, 'a-private', {});
  writeApp(dir, 'a-old', {
    domain: 'old.example.org', public: true, publicHome: 'landing.html', entry: 'app',
    auth: { telegram: true, publicRoutes: ['/api/feed'] },
    surfaces: { public: { pages: ['share.html'], landing: 'landing.html', api: ['/api/botqr'] }, user: { entry: 'app' } },
    sites: { app: GATE_SITE },
  }, { 'public/app.html': '<!doctype html>' });
  let w = warns('a-auth');
  assert.equal(w.length, 1);
  assert.equal(w[0].level, 'warn');
  assert.match(w[0].message, /sign-in by telegram, email \("auth"\) but no site with "gate": true — the sign-in is unreachable for outsiders/);
  assert.deepEqual(warns('a-gated'), []);
  assert.equal(warns('a-plain-site').length, 1, 'a site without the gate does not count');
  assert.deepEqual(warns('a-private'), []);

  const old = lint(path.join(dir, 'a-old'));
  const obsolete = old.filter((f) => f.rule === 'obsolete-key');
  assert.ok(obsolete.every((f) => f.level === 'warn'));
  const keys = obsolete.map((f) => f.message.match(/^"([^"]+)"/)[1]).sort();
  assert.deepEqual(keys, ['auth.publicRoutes', 'domain', 'entry', 'public', 'publicHome', 'surfaces.public', 'surfaces.user']);
  assert.match(obsolete.find((f) => f.message.startsWith('"surfaces.public"')).message, /obsolete: outsiders come through a gate site/);
  assert.match(obsolete.find((f) => f.message.startsWith('"domain"')).message, /obsolete: a domain belongs to a site/);
  assert.deepEqual(old.filter((f) => f.level === 'error' && /surfaces|public|domain|access/.test(f.message)), [], 'no error for an obsolete key');
  assert.deepEqual(warns('a-old'), [], 'it has a gate site');
  writeApp(dir, 'a-defaults', { public: false, domain: null, surfaces: {} });
  assert.deepEqual(warns('a-defaults', 'obsolete-key'), [], 'public:false / domain:null ask for nothing');
});
