// Setup save feedback (public/apps.js: setupFeedback, setupSetSetting, setupFormGroup):
// the three kinds of control and the server-ack rule (docs/apps-view.md "Saving settings").
//   1 live-apply: Saving… next to the control, ✓ Saved only after the server's ack,
//     an error reverts the control to the server value;
//   2 form group: Save disabled while clean, "Unsaved changes", ✓ Saved after the ack;
//   3 server truth: a broadcast of a changed value re-renders the control, highlighted.
// Runs in the fake DOM of setup-email.test.js (core's test/desks-fake-dom.js).
//
//   node --test test/setup-feedback.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

function findCore() {
  const has = (d) => fs.existsSync(path.join(d, 'public', 'tab-host.js')) && fs.existsSync(path.join(d, 'test', 'desks-fake-dom.js'));
  if (process.env.VISTACLAIR_CORE_DIR) return has(process.env.VISTACLAIR_CORE_DIR) ? path.resolve(process.env.VISTACLAIR_CORE_DIR) : null;
  for (let d = path.resolve(__dirname, '..', '..'); ; d = path.dirname(d)) {
    if (has(d)) return d;
    if (path.dirname(d) === d) break;
  }
  const home = path.join(os.homedir(), 'vistaclair');
  return has(home) ? home : null;
}
const CORE = findCore();
if (!CORE) console.warn('\n*** apps-tabs SKIPPED: no core with public/tab-host.js (set VISTACLAIR_CORE_DIR) ***\n');
const opts = { skip: CORE ? false : 'no core with public/tab-host.js' };

// A small HTML parser for the fake DOM: tags, attributes, text, void and
// self-closing elements. Enough for the panels apps.js builds.
const BOOL_ATTRS = new Set(['checked', 'disabled', 'selected', 'readonly']);
const VOID = new Set(['br', 'img', 'input', 'hr', 'link', 'meta', 'circle', 'path', 'rect']);
function patchHtml(El) {
  function parse(parent, html) {
    const re = /<(\/?)([a-zA-Z][\w-]*)((?:\s+[\w:-]+(?:=(?:"[^"]*"|'[^']*'))?)*)\s*(\/?)>|([^<]+)/g;
    const stack = [parent];
    let m;
    while ((m = re.exec(html))) {
      const top = stack[stack.length - 1];
      if (m[5] !== undefined) { if (m[5].trim()) top._text += m[5]; continue; }
      const [, closing, tag, attrs, selfClose] = m;
      if (closing) { if (stack.length > 1) stack.pop(); continue; }
      const el = new El(tag);
      for (const a of attrs.matchAll(/([\w:-]+)(?:=(?:"([^"]*)"|'([^']*)'))?/g)) {
        const v = a[2] ?? a[3] ?? '';
        if (a[1].startsWith('data-')) el.dataset[a[1].slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
        else if (a[1] === 'class') el.className = v;
        else if (a[1] === 'id') el.id = v;
        else if (a[1] === 'style') { for (const decl of v.split(';')) { const [k, ...r] = decl.split(':'); if (r.length) el.style[k.trim().replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = r.join(':').trim(); } }
        else { el.attrs[a[1]] = v; el[a[1]] = BOOL_ATTRS.has(a[1]) ? true : v; }
      }
      top.appendChild(el);
      if (!selfClose && !VOID.has(tag.toLowerCase())) stack.push(el);
    }
  }
  Object.defineProperty(El.prototype, 'innerHTML', {
    configurable: true,
    get() { return this._html || ''; },
    set(v) { this.textContent = ''; this._html = String(v); parse(this, String(v)); },
  });
  El.prototype.insertAdjacentHTML = function (pos, html) { parse(this, html); };
  Object.defineProperty(El.prototype, 'outerHTML', {
    configurable: true,
    set(v) {
      const holder = new El('div');
      parse(holder, String(v));
      const i = this.parentNode.children.indexOf(this);
      const kids = holder.children.slice();
      kids.forEach(k => { k.parentNode = this.parentNode; });
      this.parentNode.children.splice(i, 1, ...kids);
      this.parentNode = null;
    },
  });
}

function setup({ apps = [], desks = null, header = false } = {}) {
  const { makeDom } = require(path.join(CORE, 'test', 'desks-fake-dom.js'));
  const dom = makeDom();
  const d = dom.doc;
  patchHtml(dom.El);
  d.head = d.createElement('head');
  const mk = (id) => { const e = d.createElement('div'); e.id = id; d.body.appendChild(e); return e; };
  const headerTabs = mk('headerTabs');
  if (header) {
    // The dashboard's header as core ships it: the tabs, a separator, the
    // views behind them (public/index.html).
    for (const v of ['home', 'claude', 'directories']) {
      const b = d.createElement('button'); b.className = 'header-tab'; b.dataset.view = v; headerTabs.appendChild(b);
      mk('view-' + v);
    }
    const sepEl = d.createElement('span'); sepEl.className = 'header-tab-sep'; headerTabs.appendChild(sepEl);
  }

  const sent = [];
  const confirms = [];
  const confirmAnswer = { value: true };
  const timers = [];   // setTimeout callbacks, run by runTimers()
  const handlers = {};
  const views = {};
  const window = {
    innerWidth: 1600, innerHeight: 900, addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
    localStorage: { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } },
    dashboard: {
      state: { ws: { readyState: 1 } },
      sendWs: (m) => sent.push(m),
      escHtml: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
      showAlert() {}, showConfirm: async (...a) => { confirms.push(a); return confirmAnswer.value; }, showToast() {},
      registerModule: (p, fn) => { handlers[p] = fn; },
      registerView: (v, fn) => { views[v] = fn; },
    },
  };
  window.location = { origin: 'http://localhost:3456', search: '', href: 'http://localhost:3456/', reload() {} };
  const ctx = {
    window, document: d, console, CSS: { escape: (s) => String(s) }, CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: () => 0, ResizeObserver: class { observe() {} disconnect() {} },
    location: window.location, navigator: {}, URLSearchParams,
    localStorage: window.localStorage, sessionStorage: window.localStorage,
    crypto: require('node:crypto').webcrypto, history: { state: null, replaceState() {} },
  };
  ctx.globalThis = ctx;
  // Core's switchView (public/core.js): show one [id^="view-"], light its header tab, call its callback.
  ctx.switchView = (view) => {
    for (const t of headerTabs.querySelectorAll('.header-tab')) t.classList.toggle('active', t.dataset.view === view);
    for (const el of d.body.children.filter((c) => (c.id || '').startsWith('view-'))) el.style.display = el.id === 'view-' + view ? '' : 'none';
    if (views[view]) views[view]();
  };
  // Browser globals that are window properties.
  for (const k of ['vcAct', 'spendAdmin']) Object.defineProperty(ctx, k, { get: () => window[k], configurable: true });
  window.document = d;
  vm.createContext(ctx);
  const run = (file) => vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  run(path.join(CORE, 'public', 'tab-context-menu.js'));
  run(path.join(CORE, 'public', 'tab-host.js'));
  if (desks) window.tabHosts.setDeskProvider(desks);
  run(path.join(__dirname, '..', 'public', 'apps.js'));
  if (header) {
    run(path.join(__dirname, '..', 'public', 'horst-tab.js'));
    run(path.join(__dirname, '..', 'public', 'setup-tab.js'));
  }

  const send = (msg) => handlers['app:'](msg);
  send({ type: 'app:list', apps });
  views.apps();  // the Apps view is shown
  const strip = d.getElementById('appsTabStrip');
  const content = d.getElementById('apps-content');
  const tabButtons = () => strip.querySelectorAll('.view-tab[data-tab-key]');
  return { handlers, confirms, confirmAnswer, window, switchView: ctx.switchView, d, dom, sent, send, runTimers: () => { while (timers.length) timers.shift()(); }, strip, content, host: window.tabHosts.get('apps'), mod: window.appsModule, tabButtons, mk };
}



const SETTINGS = { memoryMaintenanceEnabled: true, memoryConsolidateBatch: 50, memoryShortTtlDays: 14, memoryPromoteHitCount: 3, memoryLedgerRetentionDays: 365 };

function openMemory() {
  const t = setup({ apps: [{ name: 'alpha', running: true, runtime: 'in-process' }], header: true });
  t.mod.showSetup('memory');
  t.send({ type: 'app:settings', settings: SETTINGS });
  return t;
}
const el = (t, id) => t.d.getElementById(id);
const lastSet = (t) => t.sent.filter((m) => m.type === 'app:settings:set').pop();
const text = (e) => String(e.textContent);

test('live control: Saving… until the server acks, ✓ Saved only then; an error reverts it', opts, () => {
  const t = openMemory();
  const box = el(t, 'memEnabled');
  const fb = el(t, 'memEnabledStatus');
  assert.strictEqual(box.checked, true, 'shows the server value');

  box.checked = false;
  box.dispatch('change');
  const req = lastSet(t);
  assert.strictEqual(req.key, 'memoryMaintenanceEnabled');
  assert.strictEqual(req.value, false);
  assert.ok(req.reqId, 'the request carries a reqId the server echoes');
  assert.ok(/Saving/.test(text(fb)), 'Saving… while in flight');
  assert.ok(!/Saved/.test(text(fb)), 'no "Saved" before the server acknowledged');

  t.send({ type: 'app:settings', settings: { ...SETTINGS, memoryMaintenanceEnabled: false }, ack: { reqId: req.reqId, key: req.key } });
  assert.ok(/✓ Saved/.test(text(fb)), '✓ Saved after the ack');
  assert.ok(fb.classList.contains('success'));
  assert.strictEqual(box.checked, false);

  // A failure reply: red message, control back on the server value.
  box.checked = true;
  box.dispatch('change');
  const req2 = lastSet(t);
  assert.notStrictEqual(req2.reqId, req.reqId);
  t.send({ type: 'app:settings:error', reqId: req2.reqId, key: req2.key, error: 'disk full' });
  assert.ok(/disk full/.test(text(fb)));
  assert.ok(fb.classList.contains('error'));
  assert.ok(!/Saved/.test(text(fb)));
  assert.strictEqual(box.checked, false, 'reverted to the server value');
});

test('live control: no ack at all is an error, not a silent "Saved"', opts, () => {
  const t = openMemory();
  const box = el(t, 'memEnabled');
  box.checked = false;
  box.dispatch('change');
  assert.ok(!/Saved/.test(text(el(t, 'memEnabledStatus'))));
  t.runTimers();   // the 15 s timeout fires
  assert.ok(/No confirmation/.test(text(el(t, 'memEnabledStatus'))));
  assert.strictEqual(box.checked, true, 'reverted');
});

test('server truth: a broadcast of a changed value re-renders the control, highlighted', opts, () => {
  const t = openMemory();
  const box = el(t, 'memEnabled');
  assert.ok(!box.classList.contains('setup-changed-remote'));
  t.send({ type: 'app:settings', settings: { ...SETTINGS, memoryMaintenanceEnabled: false } });   // another browser, no ack
  assert.strictEqual(box.checked, false);
  assert.ok(box.classList.contains('setup-changed-remote'), 'a value changed elsewhere highlights');
  assert.ok(!/Saved/.test(text(el(t, 'memEnabledStatus'))), 'and does not claim a save of ours');
  // A clean form group follows the server too.
  t.send({ type: 'app:settings', settings: { ...SETTINGS, memoryShortTtlDays: 30 } });
  assert.strictEqual(el(t, 'memShortTtlDays').value, '30');
  assert.ok(el(t, 'memShortTtlDays').classList.contains('setup-changed-remote'));
});

test('form group: Save disabled while clean, enabled on a change, ✓ Saved only after the ack, clean again', opts, () => {
  const t = openMemory();
  const save = el(t, 'memTuneSave');
  const st = el(t, 'memTuneStatus');
  assert.strictEqual(save.disabled, true, 'clean: Save is disabled');
  assert.ok(!/Unsaved/.test(text(st)));

  const field = el(t, 'memShortTtlDays');
  field.value = '20';
  field.dispatch('input');
  assert.strictEqual(save.disabled, false, 'a change enables Save');
  assert.ok(/Unsaved changes/.test(text(st)));

  save.click();
  const req = lastSet(t);
  assert.strictEqual(req.key, 'memoryShortTtlDays');
  assert.strictEqual(req.value, 20);
  assert.ok(/Saving/.test(text(st)));
  assert.strictEqual(save.disabled, true);
  assert.ok(!/Saved/.test(text(st)), 'not saved before the ack');

  t.send({ type: 'app:settings', settings: { ...SETTINGS, memoryShortTtlDays: 20 }, ack: { reqId: req.reqId, key: req.key } });
  assert.ok(/✓ Saved/.test(text(st)), '✓ Saved after the ack');
  assert.strictEqual(save.disabled, true, 'clean again');
  assert.strictEqual(field.value, '20');
  assert.ok(!/Unsaved/.test(text(st)));
});

test('form group: an error keeps the values dirty and the message at the group', opts, () => {
  const t = openMemory();
  const save = el(t, 'memTuneSave');
  const st = el(t, 'memTuneStatus');
  const field = el(t, 'memConsolidateBatch');
  field.value = '70';
  field.dispatch('input');
  save.click();
  const req = lastSet(t);
  t.send({ type: 'app:settings:error', reqId: req.reqId, key: req.key, error: 'refused' });
  assert.ok(/refused/.test(text(st)) && st.classList.contains('error'));
  assert.strictEqual(field.value, '70', 'the values stay');
  assert.strictEqual(save.disabled, false, 'still dirty: Save is open again');
  // Invalid input is refused in the group, nothing is sent.
  const n = t.sent.length;
  field.value = '99999';
  field.dispatch('input');
  save.click();
  assert.strictEqual(t.sent.length, n);
  assert.ok(/between/.test(text(st)));
});

test('form group (Telegram public URL): one field, one Save, ack = the typed result', opts, () => {
  const t = setup({ apps: [], header: true });
  t.mod.showSetup('telegram');
  t.send({ type: 'app:setup:telegramStatus', bots: [], publicUrl: 'https://a.example' });
  const input = el(t, 'tgPublicUrl');
  const save = el(t, 'tgPublicUrlBtn');
  const st = el(t, 'tgPublicUrlStatus');
  assert.strictEqual(input.value, 'https://a.example');
  assert.strictEqual(save.disabled, true);
  input.value = 'https://b.example';
  input.dispatch('input');
  assert.strictEqual(save.disabled, false);
  save.click();
  assert.ok(t.sent.some((m) => m.type === 'app:setup:telegramSetPublicUrl' && m.url === 'https://b.example'));
  assert.ok(/Saving/.test(text(st)) && !/Saved/.test(text(st)));
  t.send({ type: 'app:setup:telegramSetPublicUrlResult', ok: true, publicUrl: 'https://b.example' });
  assert.ok(/✓ Saved|Public URL saved/.test(text(st)));
  assert.strictEqual(save.disabled, true);
});

test('leaving a pane with unsaved form changes asks once, and discards on yes', opts, async () => {
  const t = openMemory();
  const field = el(t, 'memShortTtlDays');
  field.value = '99';
  field.dispatch('input');
  const nav = (tab) => t.d.body.querySelectorAll('.setup-nav-item').find((b) => b.dataset.tab === tab);

  t.confirmAnswer.value = false;
  nav('google').click();
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(t.confirms.length, 1, 'asked once');
  assert.ok(el(t, 'setupPane-memory').classList.contains('active'), 'declined: stays on the pane');
  assert.strictEqual(field.value, '99', 'and keeps the edit');

  t.confirmAnswer.value = true;
  nav('google').click();
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(t.confirms.length, 2);
  assert.ok(el(t, 'setupPane-google').classList.contains('active'));
  assert.strictEqual(field.value, '14', 'discarded back to the server value');

  // Clean panes switch without asking.
  nav('memory').click();
  assert.strictEqual(t.confirms.length, 2);
});

test('an action (Run maintenance) uses the same helper and colours', opts, () => {
  const t = openMemory();
  el(t, 'memRunNow').click();
  const st = el(t, 'memRunStatus');
  assert.ok(/Running maintenance/.test(text(st)));
  t.send({ type: 'app:memory:runDone', status: null });
  assert.ok(/✓ Maintenance complete/.test(text(st)) && st.classList.contains('success'));
  t.send({ type: 'app:memory:runDone', error: 'db down' });
  assert.ok(/db down/.test(text(st)) && st.classList.contains('error'));
});

// --- Setup → Sessions pane (public/sessions-pane.js through apps.js) ---
const SESSIONS = { settings: { orchRefreshAt: 80, doneNeedsVerified: true, sessionEffort: '' } };
function openSessions() {
  const t = setup({ apps: [{ name: 'alpha', running: true, runtime: 'in-process' }], header: true });
  t.window.sessionsPane = require('../public/sessions-pane.js'); // the script apps.js loads on first use
  t.mod.showSetup('sessions');
  t.window.dashboard; // eslint-disable-line no-unused-expressions
  return t;
}
const sessionsMsg = (t, m) => { /* routed like core.js handleMessage: prefix 'prefs:sessions' */ t.handlers['prefs:sessions'](m); };
const lastSessionsSet = (t) => t.sent.filter((m) => m.type === 'prefs:sessions:set').pop();

test('sessions pane: an edit is marked unsaved at once, Save sends it, ✓ Saved shows after the ack', opts, async () => {
  const t = openSessions();
  sessionsMsg(t, { type: 'prefs:sessions', ...SESSIONS });
  await new Promise((r) => setImmediate(r));
  const num = el(t, 'spc-orchRefreshAt');
  const fb = t.d.querySelector('[data-fb-key="sessions:orchRefreshAt"]');
  assert.ok(num && fb, 'row drawn with its feedback slot');

  num.value = '70';
  num.dispatch('input');
  assert.ok(/Unsaved/.test(text(fb)), 'dirty as soon as the field is edited');
  assert.strictEqual(t.sent.filter((m) => m.type === 'prefs:sessions:set').length, 0, 'typing alone sends nothing');
  const save = t.d.querySelector('[data-sp-save="orchRefreshAt"]');
  assert.ok(save && !save.disabled, 'a Save button for the row, enabled while dirty');

  save.click();
  const req = lastSessionsSet(t);
  assert.deepStrictEqual([req.key, req.value], ['orchRefreshAt', 70]);
  assert.ok(/Saving/.test(text(fb)));
  sessionsMsg(t, { type: 'prefs:sessions', settings: { ...SESSIONS.settings, orchRefreshAt: 70 }, ack: { reqId: req.reqId, key: req.key } });
  await new Promise((r) => setImmediate(r));
  const fb2 = t.d.querySelector('[data-fb-key="sessions:orchRefreshAt"]');
  assert.ok(/✓ Saved/.test(text(fb2)), 'Saved after the ack');
  assert.ok(t.d.querySelector('[data-sp-save="orchRefreshAt"]').disabled, 'clean again: Save disabled');
});

test('sessions pane: a refused value shows the server rule next to the field and stays marked', opts, async () => {
  const t = openSessions();
  sessionsMsg(t, { type: 'prefs:sessions', ...SESSIONS });
  await new Promise((r) => setImmediate(r));
  const num = el(t, 'spc-orchRefreshAt');
  num.value = '95';
  num.dispatch('input');
  num.dispatch('keydown', { key: 'Enter' }); // Enter saves
  const req = lastSessionsSet(t);
  assert.ok(req, 'Enter sends the value');
  sessionsMsg(t, { type: 'prefs:sessions:error', reqId: req.reqId, error: 'orchRefreshAt must be 50 to 90' });
  const fb = t.d.querySelector('[data-fb-key="sessions:orchRefreshAt"]');
  assert.ok(/must be 50 to 90/.test(text(fb)), 'the rule text is shown at the field');
  assert.ok(fb.classList.contains('error'));
  assert.strictEqual(num.value, '95', 'the refused value stays, so it can be corrected');
  assert.ok(!t.d.querySelector('[data-sp-save="orchRefreshAt"]').disabled, 'still dirty: Save stays enabled');
});

test('sessions pane: a toggle applies at once; a re-render keeps the unsaved edit and its mark', opts, async () => {
  const t = openSessions();
  sessionsMsg(t, { type: 'prefs:sessions', ...SESSIONS });
  await new Promise((r) => setImmediate(r));
  const num = el(t, 'spc-orchRefreshAt');
  num.value = '60';
  num.dispatch('input');
  // another browser changes a different setting: the broadcast re-renders the pane
  sessionsMsg(t, { type: 'prefs:sessions', settings: { ...SESSIONS.settings, doneNeedsVerified: false } });
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(el(t, 'spc-orchRefreshAt').value, '60', 'the edit survives the re-render');
  assert.ok(/Unsaved/.test(text(t.d.querySelector('[data-fb-key="sessions:orchRefreshAt"]'))));

  const box = el(t, 'spc-doneNeedsVerified');
  box.checked = true;
  box.dispatch('change');
  const req = lastSessionsSet(t);
  assert.deepStrictEqual([req.key, req.value], ['doneNeedsVerified', true]);
});

// --- one shared pattern on every pane ---
test('shared form group: Enter in a field saves on any pane (Memory tuning), same Saved / refused feedback as Sessions', opts, () => {
  const t = openMemory();
  const field = el(t, 'memShortTtlDays');
  const st = el(t, 'memTuneStatus');
  field.value = '21';
  field.dispatch('input');
  assert.ok(/Unsaved changes/.test(text(st)), 'dirty mark on the first edit');
  assert.strictEqual(lastSet(t), undefined, 'typing alone sends nothing');
  field.dispatch('keydown', { key: 'Enter' });
  const req = lastSet(t);
  assert.strictEqual(req.value, 21, 'Enter sends the value');
  t.send({ type: 'app:settings:error', reqId: req.reqId, key: req.key, error: 'must be 1 to 20' });
  assert.ok(/must be 1 to 20/.test(text(st)) && st.classList.contains('error'), "the server's rule text");
  field.dispatch('keydown', { key: 'Enter' });
  const req2 = lastSet(t);
  assert.notStrictEqual(req2.reqId, req.reqId);
  t.send({ type: 'app:settings', settings: { ...SETTINGS, memoryShortTtlDays: 21 }, ack: { reqId: req2.reqId, key: req2.key } });
  assert.ok(/✓ Saved/.test(text(st)));
});

test('shared save-buttons: every Save is a setup-btn-primary, disabled while clean (Sessions and Memory)', opts, async () => {
  const t = openSessions();
  sessionsMsg(t, { type: 'prefs:sessions', ...SESSIONS });
  await new Promise((r) => setImmediate(r));
  const sv = t.d.querySelector('[data-sp-save="orchRefreshAt"]');
  assert.ok(sv.classList.contains('setup-btn-primary') && sv.disabled);
  const t2 = openMemory();
  assert.ok(el(t2, 'memTuneSave').classList.contains('setup-btn-primary') && el(t2, 'memTuneSave').disabled);
});

test('shared guard: a removal with no reply turns into an error, an unanswered one turns into an error', opts, () => {
  const t = openMemory();
  const S = t.window.appsModule.setup;
  const slot = el(t, 'memTuneStatus');
  S.guard(slot, 'Removing…');
  assert.ok(/Removing/.test(text(slot)));
  t.runTimers(); // the 15 s timer
  assert.ok(/No confirmation/.test(text(slot)) && slot.classList.contains('error'));
});

// --- media defaults, Warn/Enforce, and the one Save placement ---
const CATALOG = {
  type: 'app:media:catalog',
  models: [{ method: 'ai.tts', modelId: 'tts-1', label: 'TTS 1', providerLabel: 'P', usable: true, price: '', params: { params: ['speed'], speed: [0.5, 2] } }],
  defaults: { 'ai.tts': { model: 'tts-1' } },
  configured: {},
};
function openMedia() {
  const t = openMemory();
  t.mod.showSetup('ai-config');
  t.send(CATALOG);
  return t;
}
// The media rows use one delegated listener on #mediaDefaultsRows and the fake DOM does not bubble.
const fire = (t, el, type, ev = {}) => t.d.getElementById('mediaDefaultsRows').dispatch(type, { ...ev, target: el });
const mediaSet = (t) => t.sent.filter((m) => m.type === 'app:settings:set' && m.key === 'mediaDefaults').pop();

test('media defaults: a typed field is dirty at once, Save / Enter sends the row, ✓ Saved after the ack', opts, () => {
  const t = openMedia();
  const speed = t.d.querySelector('input[data-field="speed"]');
  const slot = t.d.querySelector('[data-fb-key="media:ai.tts"]');
  const save = t.d.querySelector('[data-act="save-typed"]');
  assert.ok(speed && slot && save, 'typed field, shared status slot and Save row drawn');
  assert.notStrictEqual(save.attrs.disabled, undefined, 'clean: Save drawn disabled');
  speed.value = '1.5';
  fire(t, speed, 'input');
  assert.ok(/Unsaved changes/.test(text(slot)), 'dirty mark');
  assert.strictEqual(save.disabled, false);
  assert.strictEqual(mediaSet(t), undefined, 'typing alone sends nothing');
  fire(t, save, 'click');
  const req = mediaSet(t);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(req.value)), { 'ai.tts': { speed: 1.5 } });
  assert.ok(/Saving/.test(text(slot)));
  t.send({ type: 'app:settings', settings: { ...SETTINGS, mediaDefaults: req.value }, ack: { reqId: req.reqId, key: req.key } });
  assert.ok(/✓ Saved/.test(text(t.d.querySelector('[data-fb-key="media:ai.tts"]'))), 'Saved after the ack');
});

test('media defaults: a refused value shows the server text at the row and keeps the edit', opts, () => {
  const t = openMedia();
  const speed = t.d.querySelector('input[data-field="speed"]');
  speed.value = '9';
  fire(t, speed, 'input');
  fire(t, speed, 'keydown', { key: 'Enter' }); // Enter saves
  const req = mediaSet(t);
  assert.ok(req, 'Enter sent it');
  t.send({ type: 'app:settings:error', reqId: req.reqId, key: req.key, error: 'speed must be 0.5 to 2' });
  const slot = t.d.querySelector('[data-fb-key="media:ai.tts"]');
  assert.ok(/speed must be 0.5 to 2/.test(text(slot)) && slot.classList.contains('error'));
  assert.strictEqual(t.d.querySelector('input[data-field="speed"]').value, '9', 'the refused value stays for correction');
});

test('Warn/Enforce: Saving… on a click, ✓ Saved when the new mode arrives, an error when nothing answers', opts, () => {
  const t = setup({ apps: [], header: true });
  t.mod.showSetup('tools-access');
  t.send({ type: 'app:deps', mode: 'warn', edges: [], health: {}, agentGrants: [] });
  const btn = t.d.querySelector('[data-dep-mode="enforce"]');
  assert.ok(btn, 'the switch is drawn');
  btn.click();
  assert.ok(t.sent.some((m) => m.type === 'app:deps:setMode' && m.mode === 'enforce'));
  assert.ok(/Saving/.test(text(t.d.querySelector('[data-fb-key="depMode"]'))));
  t.send({ type: 'app:deps', mode: 'enforce', edges: [], health: {}, agentGrants: [] });
  assert.ok(/✓ Saved/.test(text(t.d.querySelector('[data-fb-key="depMode"]'))));
  // a second click that nobody answers
  t.d.querySelector('[data-dep-mode="warn"]').click();
  t.runTimers();
  const slot = t.d.querySelector('[data-fb-key="depMode"]');
  assert.ok(/No confirmation/.test(text(slot)) && slot.classList.contains('error'));
});

test('one placement: every saving form has its status slot directly above a right-aligned setup-btn-row with a setup-btn-primary Save', opts, async () => {
  const t = openMedia();
  t.send({ type: 'app:settings', settings: SETTINGS });
  // Sessions
  t.window.sessionsPane = require('../public/sessions-pane.js');
  t.mod.showSetup('sessions');
  t.handlers['prefs:sessions']({ type: 'prefs:sessions', ...SESSIONS });
  await new Promise((r) => setImmediate(r));
  const saves = t.d.body.querySelectorAll('button').filter((b) => b.classList.contains('setup-btn-primary')
    && (/Save/.test(String(b.textContent)) || b.dataset.spSave !== undefined));
  assert.ok(saves.length >= 8, `found ${saves.length} Save buttons in Memory, AI config, Telegram, WhatsApp, System, Google, Sessions…`);
  const bad = [];
  for (const b of saves) {
    const row = b.parentNode;
    if (!row || !row.classList.contains('setup-btn-row')) { bad.push((b.id || b.textContent) + ': not in a setup-btn-row'); continue; }
    const kids = row.children;
    const spacer = kids.find((c) => c.style && c.style.flex === '1');
    if (!spacer || kids.indexOf(spacer) > kids.indexOf(b)) bad.push((b.id || b.textContent) + ': not right-aligned (spacer before Save)');
    if (kids[kids.length - 1] !== b) bad.push((b.id || b.textContent) + ': Save is not the last in its row');
  }
  assert.deepStrictEqual(bad, []);
});

// Setup → Printer (printSetup): one form group. The fields come from a
// querySelectorAll, which in a browser is a NodeList, not an array: the fake DOM
// answers NodeList-likes here so the group really sees each field.
const PRINT_CUPS = [{ name: 'HP_LaserJet', state: 'idle', online: true, device: 'usb://HP/LaserJet' }];
function printState(settings) {
  return {
    host: 'master', cups: true, error: null, printers: PRINT_CUPS, defaultPrinter: 'HP_LaserJet', selectedListed: !!settings.printer,
    settings: { enabled: false, duplex: false, allowedApps: [], dailyPageCap: 20, queueKeepHours: 24, printer: null, printers: [], ...settings },
    fleet: [], usage: {}, jobs: [], queued: 0,
  };
}
const FRESH = printState({});
const MIGRATED = printState({ enabled: true, printer: 'HP_LaserJet', printers: [{ name: 'HP_LaserJet', shared: true }], allowedApps: ['alpha'] });
function openPrint(state) {
  const t = setup({ apps: [{ name: 'alpha', running: true, runtime: 'in-process' }], header: true });
  t.d.strictNodeLists = true;
  t.mod.showSetup('print');
  t.send({ type: 'app:print:state', state });
  const pane = el(t, 'setupPane-print');
  const q = (sel) => pane.querySelector(sel);
  return { t, pane, q, save: () => q('[data-print="save"]') };
}
const PRINT_EDITS = {
  'Registered': (q) => { const b = q('[data-print-reg]'); b.checked = !b.checked; b.dispatch('change'); },
  'Share with fleet': (q) => { const r = q('[data-print-reg]'); if (!r.checked) { r.checked = true; r.dispatch('change'); } const b = q('[data-print-shared]'); b.checked = !b.checked; b.dispatch('change'); },
  'Default': (q) => { const r = q('[data-print-reg]'); if (!r.checked) { r.checked = true; r.dispatch('change'); } const b = q('input[name="printPrinter"]'); b.checked = !b.checked; b.dispatch('change'); },
  'enabled': (q) => { const b = q('#printEnabled'); b.checked = !b.checked; b.dispatch('change'); },
  'duplex': (q) => { const b = q('#printDuplex'); b.checked = !b.checked; b.dispatch('change'); },
  'apps': (q) => { const b = q('#printApps'); b.value = 'alpha, beta'; b.dispatch('input'); },
  'cap': (q) => { const b = q('#printCap'); b.value = '7'; b.dispatch('input'); },
  'keep hours': (q) => { const b = q('#printKeep'); b.value = '48'; b.dispatch('input'); },
};

for (const [label, state] of [['fresh host', FRESH], ['migrated single printer', MIGRATED]]) {
  for (const [field, edit] of Object.entries(PRINT_EDITS)) {
    test(`printers pane (${label}): changing ${field} enables Save`, opts, () => {
      const { q, save } = openPrint(state);
      assert.strictEqual(save().disabled, true, 'clean: Save disabled');
      edit(q);
      assert.strictEqual(save().disabled, false, `${field} changed: Save enabled`);
    });
  }
}

test('printers pane: Save sends the settings, the ack settles the group', opts, () => {
  const { t, q, save } = openPrint(FRESH);
  PRINT_EDITS.Default(q);
  PRINT_EDITS.enabled(q);
  PRINT_EDITS.apps(q);
  save().click();
  const msg = t.sent.filter((m) => m.type === 'app:print:save').pop();
  assert.ok(msg, 'app:print:save sent');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(msg.settings)), {
    printers: [{ name: 'HP_LaserJet', shared: true }], printer: 'HP_LaserJet', enabled: true, duplex: false,
    allowedApps: ['alpha', 'beta'], dailyPageCap: 20, queueKeepHours: 24,
  });
  t.send({ type: 'app:print:state', state: printState(msg.settings) });
  assert.strictEqual(save().disabled, true, 'clean again after the ack');
  assert.ok(/Saved/.test(text(q('[data-print-status]'))));
});

test('printers pane: a server update keeps an edit in progress', opts, () => {
  const { t, q, save } = openPrint(MIGRATED);
  PRINT_EDITS.cap(q);
  t.send({ type: 'app:print:state', state: { ...MIGRATED, jobs: [] } });
  assert.strictEqual(q('#printCap').value, '7');
  assert.strictEqual(save().disabled, false);
});

// A host without a CUPS printer of its own (a remote): a fleet printer is its
// default — the fleet row's Default radio is in the same group and is saved.
const REMOTE = {
  ...printState({}), host: 'werkstatt', printers: [], defaultPrinter: null,
  fleet: [{ id: 'master:HP_LaserJet', host: 'master', name: 'HP_LaserJet', online: true, state: 'idle' }],
};
const fleetRadio = (pane, id) => [...pane.querySelectorAll('input[name="printPrinter"]')].find((r) => r.value === id);

test('printers pane (remote, fleet printer only): the fleet Default radio enables Save and is saved', opts, () => {
  const { t, pane, q, save } = openPrint(REMOTE);
  const radio = fleetRadio(pane, 'master:HP_LaserJet');
  assert.ok(radio, 'the fleet row has a Default radio');
  assert.ok(!radio.disabled, 'the fleet Default radio is usable');
  assert.strictEqual(save().disabled, true, 'clean: Save disabled');
  radio.checked = true; radio.dispatch('change');
  assert.strictEqual(save().disabled, false, 'fleet Default chosen: Save enabled');
  PRINT_EDITS.enabled(q);
  save().click();
  const msg = t.sent.filter((m) => m.type === 'app:print:save').pop();
  assert.ok(msg, 'app:print:save sent');
  assert.strictEqual(msg.settings.printer, 'master:HP_LaserJet');
  assert.strictEqual(msg.settings.enabled, true);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(msg.settings.printers)), []);
  t.send({ type: 'app:print:state', state: { ...REMOTE, selectedListed: true, defaultFleet: true, settings: { ...REMOTE.settings, ...msg.settings } } });
  assert.strictEqual(save().disabled, true, 'clean again after the ack');
  assert.strictEqual(fleetRadio(pane, 'master:HP_LaserJet').checked, true);
  assert.strictEqual(q('[data-print="test"]').disabled, true, 'test page: local default only');
});

test('printers pane (remote): a fleet default that left the list stays checked, marked not advertised', opts, () => {
  const settings = { ...REMOTE.settings, enabled: true, printer: 'master:HP_LaserJet' };
  const { pane } = openPrint({ ...REMOTE, fleet: [], selectedListed: false, defaultFleet: true, settings });
  const radio = fleetRadio(pane, 'master:HP_LaserJet');
  assert.ok(radio && radio.checked, 'still the default');
  assert.ok(/not advertised/.test(text(pane)) && /not in the fleet/.test(text(pane)));
});
