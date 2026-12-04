// ctx.secrets: the routes.js side of the secrets capability. Same store as the
// Bridge methods, own app only, and no value ever lands in a fixture.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { makeAppsDir, call, silenceWarn } = require('./helpers');
const gen = require('./gen-fixtures');
const appManager = require('../src/apps/app-manager');
const appBridge = require('../src/apps/app-bridge');
const capabilities = require('../src/apps/capabilities');

// Stand-in for core's secretStore: one JSON file per path, so the test checks
// the store the app dir names, not an in-memory shortcut.
const secretStore = {
  readSecretFile: (p, _d, o) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf-8')) : (o?.fallback ?? {})),
  writeSecretFile: (p, data) => { fs.writeFileSync(p, JSON.stringify(data)); },
};
appBridge.init({ secretStore });

const SENTINEL = 'sk-test-SENTINEL-9f3a1c';
const appsDir = makeAppsDir({ 'sec-a': {}, 'sec-b': {} });
appManager.setAppsDir(appsDir);
test.after(() => { appBridge.cleanup(); fs.rmSync(appsDir, { recursive: true, force: true }); });

async function ctxOf(name, mode) {
  global.__testCtx = null;
  await silenceWarn(() => appManager.mountRoutes(name, { broadcast() {} }, { mode }));
  assert.ok(global.__testCtx, `${name} ctx`);
  return global.__testCtx;
}

test('a Bridge secret is readable from ctx and the other way round', async () => {
  const ctx = await ctxOf('sec-a');
  assert.equal((await call(appBridge, 'sec-a', 'secrets.set', { key: 'stripe', value: SENTINEL })).result, true);
  assert.equal(ctx.secrets.get('stripe'), SENTINEL);
  assert.equal(ctx.secrets.has('stripe'), true);

  ctx.secrets.set('webhook', 'whsec_1');
  assert.equal((await call(appBridge, 'sec-a', 'secrets.get', { key: 'webhook' })).result, 'whsec_1');
  assert.deepEqual(ctx.secrets.names().sort(), ['stripe', 'webhook']);
  assert.deepEqual((await call(appBridge, 'sec-a', 'secrets.get', {})).result.sort(), ['stripe', 'webhook']);

  assert.equal(ctx.secrets.delete('webhook'), true);
  assert.equal(ctx.secrets.get('webhook'), null);
  assert.equal(ctx.secrets.has('webhook'), false);
  assert.equal((await call(appBridge, 'sec-a', 'secrets.get', { key: 'webhook' })).result, null);
});

test('the standalone profile has ctx.secrets too', async () => {
  const ctx = await ctxOf('sec-a', 'standalone');
  assert.equal(ctx.secrets.get('stripe'), SENTINEL);
});

test('app A cannot read app B\'s secret', async () => {
  const a = await ctxOf('sec-a');
  const b = await ctxOf('sec-b');
  b.secrets.set('stripe', 'B-VALUE');
  assert.equal(a.secrets.get('stripe'), SENTINEL);
  assert.equal(b.secrets.get('stripe'), 'B-VALUE');
  assert.equal((await call(appBridge, 'sec-b', 'secrets.get', { key: 'stripe' })).result, 'B-VALUE');
  assert.deepEqual(b.secrets.names(), ['stripe']);
  // The ctx takes no app argument: extra arguments are ignored, the dir is fixed.
  assert.equal(a.secrets.get('stripe', 'sec-b'), SENTINEL);
  assert.ok(!fs.readFileSync(path.join(appsDir, 'sec-a', '.secrets.enc'), 'utf-8').includes('B-VALUE'));
});

test('bad keys and values are refused without echoing the value', async () => {
  const ctx = await ctxOf('sec-a');
  for (const bad of ['', null, undefined, 5, '__proto__']) assert.throws(() => ctx.secrets.set(bad, 'x'), /key/);
  assert.throws(() => ctx.secrets.get(undefined), /key/);
  assert.throws(() => ctx.secrets.set('k', null), (e) => !e.message.includes('k=') && /value required/.test(e.message));
  assert.equal(ctx.secrets.get('constructor'), null);
  assert.equal(ctx.secrets.has('toString'), false);
});

test('ctx.secrets is a ctx member of the module, with no horst facet', () => {
  const cap = capabilities.get('secrets');
  assert.deepEqual(cap.ctx, ['secrets']);
  assert.ok(!cap.horst?.tools?.length && !cap.horst?.senses?.length && !cap.horst?.kinds?.length);
  assert.equal(cap.horst.lane.default, 'never');
});

test('no secret value reaches the ctx fixtures', async () => {
  const dir = gen.makeAppsDir();
  appManager.setAppsDir(dir);
  try {
    for (const app of gen.APPS) {
      const p = path.join(dir, app.name);
      secretStore.writeSecretFile(path.join(p, '.secrets.enc'), { stripe: SENTINEL });
    }
    const { result } = await silenceWarn(() => gen.captureCtx(appManager));
    assert.ok(!JSON.stringify(result).includes(SENTINEL));
    for (const app of gen.APPS) assert.equal(result[app.file].members.secrets.kind, 'object');
  } finally {
    appManager.setAppsDir(appsDir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const fx = path.join(__dirname, 'fixtures');
  for (const f of fs.readdirSync(fx).filter((n) => fs.statSync(path.join(fx, n)).isFile())) assert.ok(!fs.readFileSync(path.join(fx, f), 'utf-8').includes(SENTINEL), f);
});
