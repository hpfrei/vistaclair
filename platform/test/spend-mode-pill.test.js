// The header pill of the protection mode (public/spend-admin.js): it shows the
// END RESULT for apps on the server default (+ the apps that override it), never
// a bare "…", and asks the server again if the mode message was missed. Plus the
// server payload (modePayload) over a v2 host file and migrated per-app files.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'spend-admin.js'), 'utf8');

function load() {
  const sent = [];
  const timers = [];
  const els = new Map();
  const mkEl = () => ({
    className: '', innerHTML: '', title: '', type: '', _l: {},
    addEventListener(t, f) { this._l[t] = f; },
    remove() {}, querySelector() { return null; }, querySelectorAll() { return []; },
  });
  const actions = { insertBefore(el) { els.set(el.id, el); }, appendChild(el) { els.set(el.id, el); } };
  const document = {
    getElementById: (id) => els.get(id) || null,
    querySelector: (sel) => (sel === '.header-actions' ? actions : null),
    createElement: () => mkEl(),
    addEventListener() {}, removeEventListener() {}, body: { appendChild() {} },
  };
  const window = { dashboard: { sendWs: (m) => sent.push(m), showToast() {} } };
  const ctx = vm.createContext({ window, document, setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; }, clearTimeout() {}, console, localStorage: { getItem() { return null; } } });
  vm.runInContext(SRC, ctx, { filename: 'spend-admin.js' });
  return { window, sent, timers, pill: () => els.get('spendModePill'), msg: (m) => window.spendAdmin.onMessage(m) };
}

test('pill: loading shows a sensible label, never a bare "…", and the page asks for the mode again', () => {
  const h = load();
  assert.ok(h.pill(), 'the pill exists from the start');
  assert.doesNotMatch(h.pill().innerHTML, />\s*…\s*$/);
  assert.match(h.pill().innerHTML, /Protection…/);
  assert.equal(h.sent.length, 0);
  h.timers.shift().f(); // the first retry fires
  assert.equal(JSON.stringify(h.sent[0]), '{"type":"app:spend:mode"}');
  h.msg({ type: 'app:spend:mode', mode: 'local', auto: 'local', reason: 'x', override: null, enforce: true, overrides: [] });
  assert.match(h.pill().innerHTML, /Open · no limits/);
  const n = h.sent.length;
  while (h.timers.length) h.timers.shift().f();
  assert.equal(h.sent.length, n, 'no more asking once the mode is here');
});

test('pill: the end result for local/deployed x enforce on/off, with and without app overrides', () => {
  const h = load();
  const text = (m) => h.window.spendAdmin.pillInfo({ reason: 'r', override: null, auto: m.mode, overrides: [], ...m }).text;
  assert.equal(text({ mode: 'local', enforce: true }), 'Open · no limits');
  assert.equal(text({ mode: 'local', enforce: false }), 'Open · no limits');
  assert.equal(text({ mode: 'deployed', enforce: false }), 'Open · no limits');
  assert.equal(text({ mode: 'deployed', enforce: true }), 'Protected · limits on');
  const ov = (...modes) => modes.map((mode, i) => ({ app: `a${i}`, mode }));
  assert.equal(text({ mode: 'local', enforce: true, overrides: ov('deployed', 'deployed') }), 'Open · no limits · 2 apps protected');
  assert.equal(text({ mode: 'local', enforce: true, overrides: ov('deployed') }), 'Open · no limits · 1 app protected');
  assert.equal(text({ mode: 'deployed', enforce: true, overrides: ov('local') }), 'Protected · limits on · 1 app open');
  assert.equal(text({ mode: 'local', enforce: true, overrides: ov('local') }), 'Open · no limits', 'an override equal to the result is no news');
  const t = h.window.spendAdmin.pillInfo({ mode: 'deployed', enforce: false, auto: 'deployed', reason: 'r', override: null, overrides: [] }).title;
  assert.match(t, /Enforce limits" is off/);
});

test('modePayload: v2 host file + migrated per-app files give the mode, the result and the overrides', () => {
  const appManager = require('../src/apps/app-manager');
  const spendPolicy = require('../src/apps/spend-policy');
  const deploymentMode = require('../src/apps/deployment-mode');
  const { makeAppsDir } = require('./helpers');
  const appsDir = makeAppsDir({ 'mp-a': {}, 'mp-b': {}, 'mp-c': {} });
  appManager.setAppsDir(appsDir);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-modepill-'));
  try {
    spendPolicy.init({ dataHome: home });
    deploymentMode.init({ hostConfig: { isSlave: () => false }, appManager: { list: () => appManager.list() } });
    spendPolicy.saveHost({ mode: 'deployed', enforce: true });
    const dir = path.join(home, 'spend-policy');
    fs.writeFileSync(path.join(dir, 'mp-a.json'), JSON.stringify({ v: 1, local: { preset: 'unlimited' }, deployed: { preset: 'metered' }, mode: 'local' }));
    fs.writeFileSync(path.join(dir, 'mp-b.json'), JSON.stringify({ v: 2, profile: { preset: 'locked' } }));
    deploymentMode.invalidate();
    const p = require('../src/apps/spend-admin').modePayload();
    assert.equal(p.mode, 'deployed');
    assert.equal(p.hostProtected, true);
    assert.deepEqual(p.overrides, [{ app: 'mp-a', mode: 'local' }]);
  } finally { fs.rmSync(appsDir, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); }
});
