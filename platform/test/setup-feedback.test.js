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
        else { el.attrs[a[1]] = v; el[a[1]] = v; }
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
    innerWidth: 1600, innerHeight: 900, addEventListener() {}, removeEventListener() {},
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
    window, document: d, console, CSS: { escape: (s) => String(s) },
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
  return { confirms, confirmAnswer, window, switchView: ctx.switchView, d, dom, sent, send, runTimers: () => { while (timers.length) timers.shift()(); }, strip, content, host: window.tabHosts.get('apps'), mod: window.appsModule, tabButtons, mk };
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
