// The session-method registry (src/session-methods.js) and the launch
// directory rule (src/launch-dir.js).
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { launchDirOf } = require('../src/launch-dir');
const { META, POINTS, OWN, createMethods } = require('../src/session-methods');
const { needs } = require('./session-methods-present');

let tmp, core, apps, wt, store;
const cur = { name: 'current', label: 'Current', detail: 'd', oneSessionKind: false };
const neo = { name: 'new', label: 'New', detail: 'd', oneSessionKind: true };

function make(extra = {}) {
  return createMethods({ dataHome: tmp, coreRoot: core, appsDir: apps, worktreesDir: wt, ownDir: path.join(tmp, 'none'), env: {}, ...extra });
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-methods-'));
  core = path.join(tmp, 'core');
  apps = path.join(tmp, 'core', 'vistaclair-apps');
  wt = path.join(tmp, 'home', 'data', 'worktrees');
  tmp = path.join(tmp, 'home');
  fs.mkdirSync(tmp, { recursive: true });
  store = path.join(tmp, 'data', 'launch-methods.json');
});
afterEach(() => fs.rmSync(path.dirname(core), { recursive: true, force: true }));

test('launchDirOf rules', () => {
  const o = { appsDir: '/a/apps', worktreesDir: '/h/wt', coreRoot: '/a' };
  assert.equal(launchDirOf('', o), null);
  assert.equal(launchDirOf(undefined, o), null);
  assert.equal(launchDirOf('/h/wt/run1/x', o), null);
  assert.equal(launchDirOf('/h/wt', o), null);
  assert.equal(launchDirOf('/a/apps/shop/src/deep', o), '/a/apps/shop');
  assert.equal(launchDirOf('/a/apps', o), '/a/apps');
  assert.equal(launchDirOf('/a/src', o), '/a');
  assert.equal(launchDirOf('/a', o), '/a');
  assert.equal(launchDirOf('/elsewhere/x/', o), '/elsewhere/x/');
  assert.equal(launchDirOf('/a/apps/shop', { appsDir: '/a/apps' }), '/a/apps/shop');
  assert.equal(launchDirOf('/a/src', { appsDir: '/a/apps' }), '/a/src');
  assert.equal(launchDirOf('/h/wt/r', { appsDir: '/a/apps' }), '/h/wt/r');
  assert.equal(launchDirOf('/a/x'), '/a/x');
  // worktrees inside coreRoot still give null
  assert.equal(launchDirOf('/a/wt/r', { worktreesDir: '/a/wt', coreRoot: '/a' }), null);
});

test('registry constants', () => {
  assert.deepEqual(META, ['name', 'label', 'detail']);
  assert.equal(POINTS.oneSessionKind.type, 'boolean');
  assert.deepEqual(OWN.current.functions, ['agyOrchestratorNote', 'workerFreshText', 'currentEditDecision', 'refreshText', 'resumeGaps', 'warmupText', 'freshPrompt', 'relayText', 'finalText', 'workerPauseText', 'workerRestartText', 'currentSeedState', 'currentRecapState']);
});

test('register refuses missing and extra members, bad types and duplicates', () => {
  const m = make();
  assert.throws(() => m.register({ name: 'x', label: 'X', detail: 'd' }), /oneSessionKind/);
  assert.throws(() => m.register({ ...cur, bogus: 1 }), /bogus/);
  assert.throws(() => m.register({ ...cur, name: '' }), /name/);
  assert.throws(() => m.register({ ...cur, label: 5 }), /label/);
  assert.throws(() => m.register({ ...cur, oneSessionKind: 'yes' }), /oneSessionKind/);
  assert.throws(() => m.register(null), /object/);
  assert.equal(m.register(cur), true);
  assert.throws(() => m.register({ ...cur }), /already/);
  assert.ok(Object.isFrozen(m.list()[0]));
});

test('of(): default, absent, unknown, run object; list order', () => {
  const m = make();
  assert.equal(m.of(), null);
  m.register(cur);
  m.register(neo);
  assert.equal(m.of().name, 'current');
  assert.equal(m.of('').name, 'current');
  assert.equal(m.of(null).name, 'current');
  assert.equal(m.of({}).name, 'current');
  assert.equal(m.of('new').name, 'new');
  assert.equal(m.of('nope'), null);
  assert.equal(m.of({ method: 'new' }).name, 'new');
  assert.equal(m.of({ method: 'nope' }), null);
  assert.deepEqual(m.list().map((x) => x.name), ['current', 'new']);
  assert.notEqual(m.list(), m.list());
});

test('VISTACLAIR_METHODS skips a method', () => {
  const m = make({ env: { VISTACLAIR_METHODS: ' current , other' } });
  assert.equal(m.register(cur), true);
  assert.equal(m.register(neo), false);
  assert.deepEqual(m.list().map((x) => x.name), ['current']);
});

test('remembered() is the default without a file; remember() stores per app', () => {
  const m = make();
  assert.equal(m.remembered(path.join(apps, 'shop')), null);
  m.register(cur);
  m.register(neo);
  assert.equal(m.remembered(path.join(apps, 'shop')), 'current');
  assert.equal(m.remember(path.join(apps, 'shop', 'src'), 'new'), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(store, 'utf8')), { [path.join(apps, 'shop')]: 'new' });
  assert.equal(m.remembered(path.join(apps, 'shop', 'lib')), 'new');
  assert.equal(m.remembered(path.join(apps, 'other')), 'current');
  assert.equal(m.remember(path.join(apps, 'shop'), 'new'), false);
  assert.equal(m.remember(path.join(apps, 'shop'), 'current'), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(store, 'utf8')), {});
  assert.equal(m.remember(path.join(apps, 'shop'), 'current'), false);
  assert.equal(fs.readdirSync(path.dirname(store)).length, 1);
});

test('remember(): coreRoot dir, worktree, unknown name, bad file', () => {
  const m = make();
  m.register(cur);
  m.register(neo);
  assert.equal(m.remember(path.join(wt, 'run1'), 'new'), false);
  assert.equal(m.remember(path.join(apps, 'shop'), 'nope'), false);
  assert.equal(m.remember('', 'new'), false);
  assert.equal(fs.existsSync(store), false);
  assert.equal(m.remember(path.join(core, 'src'), 'new'), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(store, 'utf8')), { [core]: 'new' });
  fs.writeFileSync(store, '{not json');
  assert.equal(m.remembered(core), 'current');
  fs.writeFileSync(store, JSON.stringify({ [core]: 'gone' }));
  assert.equal(m.remembered(core), 'current');
});

test('loadOwn: missing dir gives null; real src/method-new registers new', () => {
  const m = make();
  assert.equal(m.loadOwn({}), null);
});

test('loadOwn: missing dir gives null; real src/method-new registers new (real part)', { skip: needs('new') }, () => {
  const real = createMethods({ dataHome: tmp, coreRoot: core, env: {} });
  real.register(cur);
  const got = real.loadOwn({});
  assert.equal(got.name, 'new');
  assert.equal(got.oneSessionKind, true);
  assert.equal(real.of('new'), got);
});

test('loadOwn: a function module receives api; other errors propagate', () => {
  const dir = path.join(tmp, 'own-fn');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'index.js'),
    "module.exports = (api) => ({ name: api.name, label: 'L', detail: 'D', oneSessionKind: false });");
  const m = make({ ownDir: dir });
  const got = m.loadOwn({ name: 'viaapi' });
  assert.equal(got.name, 'viaapi');
  assert.equal(make({ ownDir: dir, env: { VISTACLAIR_METHODS: 'x' } }).loadOwn({ name: 'viaapi' }), null);
  const bad = path.join(tmp, 'own-bad');
  fs.mkdirSync(bad);
  fs.writeFileSync(path.join(bad, 'index.js'), 'throw new Error("boom");');
  assert.throws(() => make({ ownDir: bad }).loadOwn({}), /boom/);
});

test('stampOf: nothing for the method an absent run.method means, the name for any other', () => {
  const { UNSTAMPED } = require('../src/session-methods');
  assert.equal(UNSTAMPED, 'current');
  const m = make({ env: { VISTACLAIR_METHODS: 'new' } });
  for (const v of [UNSTAMPED, undefined, null, '']) assert.equal(m.stampOf(v), null, String(v));
  assert.equal(m.stampOf('new'), 'new', 'also when the unstamped method is not registered');
  assert.equal(make().stampOf('other'), 'other');
});

test('OWN: both methods list the same keys', () => {
  const keys = ['files', 'tests', 'lines', 'block', 'functions'];
  for (const name of ['current', 'new']) assert.deepEqual(Object.keys(OWN[name]).sort(), [...keys].sort(), name);
});

// A removed method's lists name what is gone: each part runs while its method is present.
for (const name of ['current', 'new']) {
  test(`OWN.${name}: its files exist and its lines are in their files`, { skip: needs(name) }, () => {
    const root = path.join(__dirname, '..');
    for (const p of OWN[name].files) assert.ok(fs.existsSync(path.join(root, p)), `${p} exists`);
    for (const l of OWN[name].lines) assert.ok(fs.readFileSync(path.join(root, l.file), 'utf8').includes(l.has), `${l.file} has ${l.has}`);
  });
}
