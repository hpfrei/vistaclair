// What follows a gate site (docs/sites-gate.md): the Mini App URL
// (ctx.telegram.entryUrl / webAppUrl), the access card's ways in, and the
// app-lint warning for an outsider door without a gate site.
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

test('entryUrl: the gate site\'s domain on this host when there is one, else the platform URL', () => {
  const appsDir = path.join(tmp, 'apps');
  fs.mkdirSync(appsDir, { recursive: true });
  appManager.setAppsDir(appsDir);
  telegram.init(appsDir, { readSecretFile: () => ({ publicUrl: 'https://platform.example', apps: {} }), writeSecretFile: () => {} });
  const tx = writeApp(appsDir, 'tx', { auth: { telegram: true }, sites: { app: GATE_SITE } });
  const nx = writeApp(appsDir, 'nx', { auth: { telegram: true }, sites: { main: { handler: 'site/index.js', defaultPort: 9301, access: 'public' } } }, { 'site/index.js': 'module.exports = () => (q, s) => s.end()' });
  writeApp(appsDir, 'px', { auth: { telegram: true } });

  // a gate site without a domain on this host: today's platform URL
  assert.equal(telegram.entryUrl('tx'), 'https://platform.example/apps/tx/app.html');
  assert.equal(telegram.webAppUrl('tx'), 'https://platform.example/apps/tx/');
  // the host record gives it a domain → the Mini App opens on the site
  fs.writeFileSync(path.join(tx, '.sites.json'), JSON.stringify({ app: { domain: 'tx.example.org' } }));
  assert.equal(telegram.entryUrl('tx'), 'https://tx.example.org/app.html');
  assert.equal(telegram.webAppUrl('tx'), 'https://tx.example.org/');
  assert.equal(telegram.entryUrl('tx', { customDomain: true }), 'https://tx.example.org/app.html');
  // a site WITHOUT the gate never takes the Mini App, domain or not
  fs.writeFileSync(path.join(nx, '.sites.json'), JSON.stringify({ main: { domain: 'nx.example.org' } }));
  assert.equal(telegram.entryUrl('nx'), 'https://platform.example/apps/nx/app.html');
  // no site at all: unchanged
  assert.equal(telegram.entryUrl('px'), 'https://platform.example/apps/px/app.html');
  // the gate site's first html when it does not list app.html
  const ox = writeApp(appsDir, 'ox', { auth: { telegram: true }, sites: { web: { ...GATE_SITE, pages: ['client.html', 'client/**'] } } });
  fs.writeFileSync(path.join(ox, '.sites.json'), JSON.stringify({ web: { domain: 'ox.example.org' } }));
  assert.equal(telegram.entryUrl('ox'), 'https://ox.example.org/client.html');
});

test('access card: a gate site lists its URL, port, gate on and the sign-in methods', () => {
  const manifest = { auth: { telegram: true, email: true }, sites: { app: GATE_SITE, main: { handler: 'site/index.js', defaultPort: 8347, access: 'public' } } };
  const eff = { app: { ...GATE_SITE, port: 9310, domain: 'tx.example.org' }, main: { port: 8347, domain: null, gate: false } };
  const card = accessCard.summaryCard({
    manifest, level: 'users', aiDecl: { declared: false, tools: [] },
    protection: { protected: false, override: 'default', hostMode: 'local', enforce: true, source: 'host' },
    effective: (s) => eff[s],
  });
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

test('app-lint: auth channels or surfaces.public without a gate site warn (gate-site)', () => {
  const dir = path.join(tmp, 'lint');
  const warns = (name) => lint(path.join(dir, name)).filter((f) => f.rule === 'gate-site');
  writeApp(dir, 'a-auth', { auth: { telegram: true, email: true, sender: 'me@example.com' } });
  writeApp(dir, 'a-public', { surfaces: { public: { pages: ['client.html'] } } });
  writeApp(dir, 'a-gated', { auth: { telegram: true }, sites: { app: GATE_SITE } }, { 'public/app.html': '<!doctype html>' });
  writeApp(dir, 'a-plain-site', { auth: { email: true }, sites: { main: { handler: 'site/index.js', defaultPort: 9302, access: 'public' } } }, { 'site/index.js': 'module.exports = () => (q, s) => s.end()' });
  writeApp(dir, 'a-private', {});
  let w = warns('a-auth');
  assert.equal(w.length, 1);
  assert.equal(w[0].level, 'warn');
  assert.match(w[0].message, /sign-in by telegram, email \("auth"\) but no site with "gate": true — outside users should come through a site on its own port/);
  w = warns('a-public');
  assert.equal(w.length, 1);
  assert.match(w[0].message, /"surfaces\.public"/);
  assert.deepEqual(warns('a-gated'), []);
  assert.equal(warns('a-plain-site').length, 1, 'a site without the gate does not count');
  assert.deepEqual(warns('a-private'), []);
});
