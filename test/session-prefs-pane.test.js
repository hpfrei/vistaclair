// Setup → Sessions pane: the pure rows helper of platform/public/sessions-pane.js
// (loaded in vm, like test/agy-orchestrator.test.js loads public/new-cli.js) and
// the reqId ack of prefs:sessions:set. docs/apps-view.md "Sessions pane".
//
//   node --test test/session-prefs-pane.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'session-prefs-pane-'));
process.env.VISTACLAIR_HOME = home; // before the handler is required: never the real data/app-prefs.json
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const FILE = path.join(__dirname, '..', 'platform', 'public', 'sessions-pane.js');
function paneApi() {
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(FILE, 'utf8'), ctx);
  return ctx.window.sessionsPane;
}
const plain = (v) => JSON.parse(JSON.stringify(v));

const ANSWER = {
  type: 'prefs:sessions',
  methods: ['current', 'new'],
  perMethod: {
    workerRestartAt: { current: 0, new: 0.8 },
    doneNeedsVerified: { current: false, new: true },
  },
  global: { secondStartAsk: true, pruneImagesDays: 0, agyWorkerContext: 200000 },
};

test('per-method keys become rows with one cell per method', () => {
  const { methods, rows } = plain(paneApi().rowsOf(ANSWER));
  assert.deepStrictEqual(methods, ['current', 'new']);
  const per = rows.filter((r) => r.scope === 'method');
  assert.deepStrictEqual(per.map((r) => r.key), ['workerRestartAt', 'doneNeedsVerified']);
  assert.deepStrictEqual(per[0].cells, [{ method: 'current', value: 0 }, { method: 'new', value: 0.8 }]);
  assert.deepStrictEqual(per[1].cells, [{ method: 'current', value: false }, { method: 'new', value: true }]);
});

test('global keys become rows with one cell, after the per-method rows', () => {
  const { rows } = plain(paneApi().rowsOf(ANSWER));
  assert.deepStrictEqual(rows.map((r) => r.scope), ['method', 'method', 'global', 'global', 'global']);
  const g = rows.filter((r) => r.scope === 'global');
  assert.deepStrictEqual(g.map((r) => r.key), ['secondStartAsk', 'pruneImagesDays', 'agyWorkerContext']);
  for (const r of g) { assert.strictEqual(r.cells.length, 1); assert.strictEqual(r.cells[0].method, null); }
  assert.strictEqual(g[1].cells[0].value, 0);
});

test('an unknown key still gets a row (label falls back to the key); a third method gets a column', () => {
  const { methods, rows } = plain(paneApi().rowsOf({
    methods: ['current', 'new'],
    perMethod: { futureKey: { current: false, new: false, extra: true }, mystery: { current: 3, new: 4 } },
    global: { somethingNew: 'abc' },
  }));
  assert.deepStrictEqual(methods, ['current', 'new']);
  const g = rows.find((r) => r.key === 'futureKey');
  assert.strictEqual(g.label, 'futureKey');
  assert.deepStrictEqual(g.cells.map((c) => c.method), ['current', 'new', 'extra']);
  assert.strictEqual(rows.find((r) => r.key === 'mystery').cells.length, 2);
  const s = rows.find((r) => r.key === 'somethingNew');
  assert.strictEqual(s.type, 'text');
  assert.strictEqual(s.cells[0].value, 'abc');
  assert.strictEqual(paneApi().labelOf('workerRestartAt'), 'Worker restart at');
});

test('a value type picks the control: on/off → checkbox, number → number input, else text', () => {
  const api = paneApi();
  const { rows } = plain(api.rowsOf(ANSWER));
  const type = Object.fromEntries(rows.map((r) => [r.key, r.type]));
  assert.deepStrictEqual(type, {
    workerRestartAt: 'number', doneNeedsVerified: 'boolean', secondStartAsk: 'boolean',
    pruneImagesDays: 'number', agyWorkerContext: 'number',
  });
  // the markup render() draws
  const root = { dataset: {}, innerHTML: '', querySelectorAll: () => [] };
  const noop = () => {};
  api.render(root, ANSWER, { sendWs: noop, escHtml: String, newReq: noop, feedback: noop, fbSpan: () => '', fbRestore: noop, syncControl: noop, revertControl: noop });
  const html = root.innerHTML;
  assert.strictEqual((html.match(/<input type="checkbox"/g) || []).length, 3, 'doneNeedsVerified x2, secondStartAsk');
  assert.strictEqual((html.match(/<input type="number"/g) || []).length, 4, 'workerRestartAt x2, two global numbers');
  assert.match(html, /<th class="sp-method">current<\/th><th class="sp-method">new<\/th>/);
  // a value read back from a control
  assert.strictEqual(api.valueOf('boolean', { checked: true }), true);
  assert.strictEqual(api.valueOf('number', { value: '0.8' }), 0.8);
  assert.strictEqual(api.valueOf('number', { value: '' }), null);
  assert.strictEqual(api.valueOf('number', { value: 'x' }), null);
  assert.strictEqual(api.valueOf('text', { value: 'abc' }), 'abc');
});

test('the answer of the real store draws without a hard-coded key list', () => {
  const { createSessionPrefs } = require('../src/session-prefs');
  const all = plain(createSessionPrefs(home).all());
  const { rows } = plain(paneApi().rowsOf(all));
  const keys = [...Object.keys(all.perMethod), ...Object.keys(all.global)];
  assert.deepStrictEqual(rows.map((r) => r.key), keys);
  for (const r of rows) assert.ok(r.cells.every((c) => c.value !== null), r.key);
});

test('prefs:sessions:set echoes the reqId as ack, or answers prefs:sessions:error with it', () => {
  const { handleMessage } = require('../src/ws/capabilities-handler');
  const sent = [];
  const broadcast = [];
  const ws = { send: (s) => sent.push(JSON.parse(s)) };
  const bc = { broadcast: (m) => broadcast.push(m) };

  handleMessage(ws, { type: 'prefs:sessions:set', key: 'doneNeedsVerified', method: 'current', value: true, reqId: 'r1' }, bc);
  assert.strictEqual(broadcast.length, 1);
  assert.strictEqual(broadcast[0].type, 'prefs:sessions');
  assert.deepStrictEqual(broadcast[0].ack, { reqId: 'r1', key: 'doneNeedsVerified' });
  assert.strictEqual(broadcast[0].perMethod.doneNeedsVerified.current, true);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(home, 'data', 'app-prefs.json'), 'utf8')).sessions.doneNeedsVerified.current, true);

  handleMessage(ws, { type: 'prefs:sessions:set', key: 'workerRestartAt', method: 'new', value: 5, reqId: 'r2' }, bc);
  assert.strictEqual(broadcast.length, 1, 'a refused value broadcasts nothing');
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].type, 'prefs:sessions:error');
  assert.strictEqual(sent[0].reqId, 'r2');
  assert.match(sent[0].error, /workerRestartAt/);

  // without a reqId: as before, no ack field, the error is a chat:error
  handleMessage(ws, { type: 'prefs:sessions:set', key: 'secondStartAsk', value: false }, bc);
  assert.strictEqual('ack' in broadcast[1], false);
  handleMessage(ws, { type: 'prefs:sessions:set', key: 'nope', value: 1 }, bc);
  assert.strictEqual(sent[1].type, 'chat:error');
});

test('apps.js wires the pane: nav item, pane, the prefs:sessions module, the loader', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'platform', 'public', 'apps.js'), 'utf8');
  assert.match(src, /data-tab="sessions"/);
  assert.match(src, /id="setupPane-sessions"/);
  assert.match(src, /registerModule\('prefs:sessions'/);
  assert.match(src, /\/pro\/sessions-pane\.js/);
});

test('Gemini workers: a labelled on/off row with a cell per method, from the real store', () => {
  const { createSessionPrefs } = require('../src/session-prefs');
  const { rows } = plain(paneApi().rowsOf(plain(createSessionPrefs(home).all())));
  const g = rows.find((r) => r.key === 'geminiWorkers');
  assert.strictEqual(g.label, 'Gemini workers');
  assert.strictEqual(g.scope, 'method');
  assert.strictEqual(g.type, 'boolean');
  assert.deepStrictEqual(g.cells, [{ method: 'current', value: true }, { method: 'new', value: false }]);
});
