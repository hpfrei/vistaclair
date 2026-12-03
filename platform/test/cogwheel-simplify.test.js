// The simplified app cogwheel: ONE limits profile per app (v1 per-mode files
// migrate on load, `paused` is Locked), the gate uses that one profile when the
// app is protected, no subscriber paths, no licence gate (auth.license answers
// no 402), the lint warning, and the read-only summary card / grouped manifest.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { makeAppsDir } = require('./helpers');
const appManager = require('../src/apps/app-manager');
const spendPolicy = require('../src/apps/spend-policy');
const spendLedger = require('../src/apps/spend-ledger');
const spendContext = require('../src/apps/spend-context');
const spendGate = require('../src/apps/spend-gate');
const deploymentMode = require('../src/apps/deployment-mode');
const accessCard = require('../src/apps/access-card');

const appsDir = makeAppsDir({ 'cw-one': { capabilities: { ai: true } }, 'cw-two': { capabilities: { ai: true } } });
appManager.setAppsDir(appsDir);
const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-cogwheel-'));
spendPolicy.init({ dataHome });
spendLedger.init({ dataHome });
deploymentMode.init({ hostConfig: { isSlave: () => false }, appManager: { list: () => [] } });
test.after(() => {
  fs.rmSync(appsDir, { recursive: true, force: true });
  fs.rmSync(dataHome, { recursive: true, force: true });
});
const file = (app) => path.join(dataHome, 'spend-policy', `${app}.json`);
const writeV1 = (app, v1) => fs.writeFileSync(file(app), JSON.stringify(v1));

test('migration: two profiles collapse to one (the deployed one), on disk, on first read', () => {
  writeV1('cw-one', { v: 1, local: { preset: 'unlimited' }, deployed: { preset: 'custom', caps: { app: { day: 77 } }, grants: { email: false } }, mode: 'deployed' });
  const got = spendPolicy.get('cw-one');
  assert.equal(got.v, 2);
  assert.equal(got.local, undefined);
  assert.equal(got.deployed, undefined);
  assert.equal(got.profile.caps.app.day, 77);
  assert.equal(got.profile.grants.email, false);
  assert.equal(got.mode, 'deployed', 'the protected override survives');
  const disk = JSON.parse(fs.readFileSync(file('cw-one'), 'utf8'));
  assert.equal(disk.v, 2);
  assert.ok(disk.profile && !disk.local && !disk.deployed, 'rewritten on disk');
  assert.deepEqual([...spendPolicy.revokedCapabilities('cw-one')].sort(), ['email'].filter((k) => require('../src/apps/capabilities').get(k)?.revocable));
});

test('migration: only a local profile is used; grants of the dropped profile are kept when the kept one has none', () => {
  writeV1('cw-two', { v: 1, local: { preset: 'metered', grants: { telegram: false } } });
  assert.equal(spendPolicy.get('cw-two').profile.preset, 'metered');
  writeV1('cw-two', { v: 1, local: { preset: 'custom', grants: { telegram: false } }, deployed: { preset: 'locked' } });
  const p = spendPolicy.get('cw-two').profile;
  assert.equal(p.preset, 'locked');
  assert.equal(p.grants.telegram, false);
});

test('migration: paused:true becomes the Locked preset; the separate Paused control is gone', () => {
  writeV1('cw-two', { v: 1, deployed: { preset: 'metered', paused: true } });
  const p = spendPolicy.get('cw-two').profile;
  assert.equal(p.preset, 'locked');
  assert.equal(p.paused, true);
  assert.equal(spendPolicy.normalizeProfile({ preset: 'custom', paused: true }).preset, 'locked');
  assert.equal(spendPolicy.normalizeProfile({ preset: 'locked', paused: false }).preset, 'locked');
  assert.equal(spendPolicy.normalizeProfile({ preset: 'metered' }).paused, false);
  // set() accepts the old per-mode shape and stores one profile
  spendPolicy.set('cw-two', { local: { preset: 'unlimited' }, deployed: { preset: 'metered' } });
  const raw = JSON.parse(fs.readFileSync(file('cw-two'), 'utf8'));
  assert.equal(raw.profile.preset, 'metered');
  assert.equal(raw.deployed, undefined);
  spendPolicy.remove('cw-two');
});

test('gate: a protected app is limited by its ONE profile; an unprotected app only records', () => {
  spendPolicy.saveHost({ mode: 'local', enforce: true }); deploymentMode.invalidate();
  spendPolicy.set('cw-one', { profile: { preset: 'custom', caps: { app: { day: 10 }, principal: { day: 1 }, unattributed: { day: 0 } } } });
  // not protected (host Local, no override): nothing refused, still recorded
  deploymentMode.setAppMode('cw-one', 'default');
  assert.equal(deploymentMode.forApp('cw-one').protected, false);
  const free = spendContext.run({ app: 'cw-one', origin: 'route', principal: 'acct:1' }, () => spendGate.authorize('cw-one', 'ai.transcribe', { via: 'ctx' }));
  assert.equal(free.ok, true);
  // protected by the app's own override: the same single profile now refuses
  deploymentMode.setAppMode('cw-one', 'deployed');
  assert.equal(deploymentMode.forApp('cw-one').protected, true);
  spendGate.settle('cw-one', 'ai.prompt', { costUsd: 0.002, priced: true, principal: 'acct:1', subscribed: false });
  assert.throws(() => spendContext.run({ app: 'cw-one', origin: 'route', principal: 'acct:1' },
    () => spendGate.authorize('cw-one', 'ai.transcribe', { via: 'ctx' })), (e) => e.code === 'E_NO_CREDITS');
  // locked refuses every metered call
  spendPolicy.set('cw-one', { profile: { preset: 'locked' } });
  assert.throws(() => spendGate.authorize('cw-one', 'ai.transcribe', { via: 'ctx', principal: 'acct:2' }), (e) => e.code === 'E_PAUSED');
  assert.equal(spendPolicy.resolve('cw-one', 'deployed', {}).paused, true);
  // the default (no admin policy) follows the protected state
  spendPolicy.remove('cw-one');
  assert.equal(spendPolicy.resolve('cw-one', 'deployed', {}).preset, 'metered');
  assert.equal(spendPolicy.resolve('cw-one', 'local', {}).preset, 'unlimited');
  deploymentMode.setAppMode('cw-one', 'default');
});

test('subscribers: no mode, no pool, no licence-cache input in the gate', () => {
  assert.equal(spendPolicy.SUBSCRIBER_MODES, undefined);
  assert.throws(() => require('../src/apps/app-license'), /Cannot find module/);
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'apps', 'spend-gate.js'), 'utf8');
  assert.ok(!/subscriberDay|'exempt'|'separate'|tierCredits|subscriber-exempt/.test(src));
  const prof = spendPolicy.normalizeProfile({ preset: 'custom', caps: { app: { day: 5, subscribers: 'exempt' } } });
  assert.equal('subscribers' in prof.caps.app, false);
});

// --- the licence slot is gone ----------------------------------------------------

test('auth.license no longer gates: a non-owner request gets no 402, the license routes are gone', async () => {
  const express = require('express');
  const appAuth = require('../src/apps/app-auth');
  const ctx = {
    appName: 'cw-lic', basePath: '/apps/cw-lic', ensureSchema: async () => {},
    identity: { resolve: () => ({ via: 'session', userId: 1 }), hashPassword: (x) => x },
    async dbQuery(sql) { return /FROM accounts WHERE id=\?/.test(sql) ? [{ id: 1, email: 'a@b.c', is_owner: 0, license_key: null }] : []; },
  };
  const app = express();
  app.use(express.json());
  const router = express.Router();
  await appAuth.mount(router, ctx, { auth: { email: true, license: { product: 'p' } } }); // no `free`: used to 402 everybody
  router.get('/api/data', (req, res) => res.json({ ok: true }));
  app.use(router);
  const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const call = async (method, p) => {
      const r = await globalThis.fetch(`http://127.0.0.1:${srv.address().port}${p}`, { method });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const data = await call('GET', '/api/data');
    assert.notEqual(data.status, 402);
    assert.equal(data.status, 200);
    assert.deepEqual(data.body, { ok: true });
    assert.equal((await call('GET', '/api/auth/me')).body.license, undefined);
    for (const p of ['/api/auth/license/products']) assert.notEqual((await call('GET', p)).status, 200);
    assert.notEqual((await call('POST', '/api/auth/license/claim')).status, 200);
    assert.notEqual((await call('POST', '/api/auth/license/release')).status, 200);
  } finally { srv.close(); }
});

test('app-lint warns (does not fail) on auth.license', () => {
  const lint = require('../src/apps/app-lint');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-lint-lic-'));
  try {
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ name: 'x', auth: { telegram: true, license: { product: 'p', free: {} } } }));
    fs.mkdirSync(path.join(dir, 'public'));
    fs.writeFileSync(path.join(dir, 'public', 'app.html'), '<!doctype html>');
    const r = lint.lint ? lint.lint(dir) : lint.run(dir);
    const f = (r.findings || r).filter((x) => x.rule === 'auth-license');
    assert.equal(f.length, 1);
    assert.equal(f[0].level, 'warn');
    assert.match(f[0].message, /auth\.license is obsolete: licences are the licencing app's job/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// --- the summary card and the grouped manifest ---------------------------------------

test('summary card: who, AI, protection, licences — in plain words', () => {
  const prot = (o) => ({ protected: false, profile: 'local', override: 'default', hostMode: 'local', enforce: true, source: 'host', ...o });
  const m = { auth: { telegram: true, email: true }, sites: { main: { port: 8347, access: 'public' } }, domain: 'x.example.com', aiExternal: { tools: ['Read', 'mcp__app-tools__lookup', 'Bash'] } };
  const aiDecl = require('../src/apps/capabilities').manifestKey('aiExternal').parse(m.aiExternal);
  const c = accessCard.summaryCard({ manifest: m, level: 'users', protection: prot({ protected: true, profile: 'deployed', hostMode: 'deployed' }), aiDecl, deps: [{ provider: 'licencing', status: 'approved' }], effective: () => ({ port: 9000, domain: 's.example.com' }) });
  assert.equal(c.who.text, 'People who sign in (Telegram, email)');
  assert.deepEqual(c.who.sites, [{ site: 'main', port: 9000, domain: 's.example.com', access: 'public', gate: false, url: 'https://s.example.com/', signIn: [] }]);
  assert.equal(c.who.domain, 'x.example.com');
  assert.match(c.ai.text, /read files.*"lookup".*run shell commands/);
  assert.equal(c.protection.label, 'Deployed');
  assert.equal(c.licences, 'uses licencing');
  const local = accessCard.summaryCard({ manifest: m, level: 'open', protection: prot(), aiDecl, deps: [{ provider: 'licencing', status: 'revoked' }] });
  assert.equal(local.who.text, 'Everyone (no login)');
  assert.equal(local.ai.text, 'not limited: this app is Local', 'an open app is reachable: Local is the explanation');
  assert.equal(local.protection.label, 'Local');
  assert.equal(local.licences, null);
  const none = accessCard.summaryCard({ manifest: {}, level: 'private', protection: prot({ protected: true, profile: 'deployed', source: 'app', override: 'deployed' }), aiDecl: { declared: false, tools: [] } });
  assert.equal(none.who.text, 'Only me');
  assert.match(none.ai.text, /^No outside users reach this app's AI through the platform \(only you\)/, 'private, no site: no outside door');
  assert.match(none.ai.declared, /^text only/);
  assert.match(none.protection.why, /You set this app to Deployed/);
});

test('manifest view: groups with plain labels, empty groups left out', () => {
  const g = accessCard.groupManifest({ name: 'a', auth: { telegram: true, license: { product: 'p' } }, aiExternal: { tools: ['Read'] }, sites: { main: { port: 1 } }, tools: [{ name: 't1' }, { name: 't2' }], cron: ['x'], autostart: true });
  assert.deepEqual(g.map((x) => x.title), ['Ways in', 'AI for outside users', 'Websites', 'Tools', 'Scheduled jobs', 'Other']);
  assert.match(g[0].rows[0].text, /sign in by Telegram/);
  assert.match(g[0].rows[0].text, /obsolete/);
  assert.equal(g[3].rows[0].text, '2 tools: t1, t2');
  assert.deepEqual(accessCard.groupManifest({ name: 'a' }).map((x) => x.title), ['Other']);
});
