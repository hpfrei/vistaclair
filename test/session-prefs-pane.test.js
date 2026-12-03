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
  settings: { workerRestartAt: 0.8, doneNeedsVerified: false, secondStartAsk: true, pruneImagesDays: 0, agyWorkerContext: 200000 },
};

test('each setting becomes one row with one value, in the order the server sent them', () => {
  const { rows } = plain(paneApi().rowsOf(ANSWER));
  assert.deepStrictEqual(rows.map((r) => r.key), ['workerRestartAt', 'doneNeedsVerified', 'secondStartAsk', 'pruneImagesDays', 'agyWorkerContext']);
  assert.deepStrictEqual(rows.map((r) => r.value), [0.8, false, true, 0, 200000]);
  assert.strictEqual(rows[0].label, 'Worker restart at');
  assert.match(rows[0].hint, /restarted/);
});

test('an unknown key still gets a row (label falls back to the key); a bad answer draws no rows', () => {
  const { rows } = plain(paneApi().rowsOf({ settings: { futureKey: false, mystery: 3, somethingNew: 'abc' } }));
  const g = rows.find((r) => r.key === 'futureKey');
  assert.strictEqual(g.label, 'futureKey');
  assert.strictEqual(g.type, 'boolean');
  assert.strictEqual(rows.find((r) => r.key === 'mystery').type, 'number');
  const s = rows.find((r) => r.key === 'somethingNew');
  assert.strictEqual(s.type, 'text');
  assert.strictEqual(s.value, 'abc');
  assert.strictEqual(paneApi().labelOf('workerRestartAt'), 'Worker restart at');
  for (const bad of [null, {}, { settings: [1] }]) assert.deepStrictEqual(plain(paneApi().rowsOf(bad)).rows, []);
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
  api.render(root, ANSWER, { sendWs: noop, escHtml: String, newReq: noop, feedback: noop, fbSpan: () => '', fbRestore: noop, syncControl: noop, revertControl: noop, formGroup: noop, fbSlot: () => '', saveRow: (h) => h });
  const html = root.innerHTML;
  assert.strictEqual((html.match(/<input type="checkbox"/g) || []).length, 2, 'doneNeedsVerified, secondStartAsk');
  assert.strictEqual((html.match(/<input type="number"/g) || []).length, 3, 'workerRestartAt and two more numbers');
  assert.match(html, /<tr><th>Setting<\/th><th class="sp-value">Value<\/th><\/tr>/);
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
  assert.deepStrictEqual(rows.map((r) => r.key), Object.keys(all.settings));
  for (const r of rows) assert.ok(r.value !== null, r.key);
});

test('prefs:sessions:set echoes the reqId as ack, or answers prefs:sessions:error with it', () => {
  const { handleMessage } = require('../src/ws/capabilities-handler');
  const sent = [];
  const broadcast = [];
  const ws = { send: (s) => sent.push(JSON.parse(s)) };
  const bc = { broadcast: (m) => broadcast.push(m) };

  handleMessage(ws, { type: 'prefs:sessions:set', key: 'doneNeedsVerified', value: true, reqId: 'r1' }, bc);
  assert.strictEqual(broadcast.length, 1);
  assert.strictEqual(broadcast[0].type, 'prefs:sessions');
  assert.deepStrictEqual(broadcast[0].ack, { reqId: 'r1', key: 'doneNeedsVerified' });
  assert.strictEqual(broadcast[0].settings.doneNeedsVerified, true);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(home, 'data', 'app-prefs.json'), 'utf8')).sessions.doneNeedsVerified.current, true);

  handleMessage(ws, { type: 'prefs:sessions:set', key: 'workerRestartAt', value: 5, reqId: 'r2' }, bc);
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

test('Gemini workers: a labelled on/off row, from the real store', () => {
  const { createSessionPrefs } = require('../src/session-prefs');
  const { rows } = plain(paneApi().rowsOf(plain(createSessionPrefs(home).all())));
  const g = rows.find((r) => r.key === 'geminiWorkers');
  assert.strictEqual(g.label, 'Gemini workers');
  assert.strictEqual(g.type, 'boolean');
  assert.strictEqual(g.value, true);
});
