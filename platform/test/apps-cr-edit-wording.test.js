// Change-request wording for a record of kind 'edit' (public/apps.js,
// "Cross-app change requests"): the app's own code asked for an edit of itself
// (cli.edit). Its modal, card chip and wording; a cross-app record keeps today's text.
// Runs in the fake DOM of core's test/desks-fake-dom.js.
//
//   node --test test/apps-cr-edit-wording.test.js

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
if (!CORE) console.warn('\n*** apps-cr-edit-wording SKIPPED: no core with public/tab-host.js (set VISTACLAIR_CORE_DIR) ***\n');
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




const text = (e) => String(e.textContent);
const headerOf = (m) => decode(text(m.querySelector('.app-tools-modal-header').querySelector('span')));
// The fake DOM keeps entities as typed; a browser decodes them in a textarea.
const decode = (s) => s.replace(/&ldquo;/g, '“').replace(/&rdquo;/g, '”').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const modalOf = (t) => t.d.body.querySelector('.app-change-request-modal');
const taText = (m) => decode(text(m.querySelector('.app-cr-prompt')));
const buttons = (m) => m.querySelector('.app-cr-footer').querySelectorAll('button').map(text);

const edit = (over = {}) => ({
  id: 'cr1', kind: 'edit', from: 'alpha', to: 'alpha', state: 'pending', mode: 'edit',
  interface: { kind: 'edit', name: 'cli.edit' }, reason: 'the app asked for an edit of itself (cli.edit)',
  prompt: 'add a chart', targetBusy: false, canInject: false, ...over,
});
const FRESH = 'The prompt the change session on “alpha” will start with (editable):';
const IFACE = 'The app’s own code asked for an edit of “alpha” (cli.edit). Nothing opens until you decide.';

function start(requests) {
  const t = setup({ apps: [{ name: 'alpha', running: true, runtime: 'in-process' }, { name: 'beta', running: true, runtime: 'in-process' }] });
  t.send({ type: 'app:changeRequests', requests });
  return t;
}

test('edit record: the modal says the app asks to edit itself, Open sends the decision', opts, () => {
  const t = start([edit()]);
  const m = modalOf(t);
  assert.ok(m, 'a pending request opens its modal');
  assert.strictEqual(headerOf(m), '“alpha” asks to edit itself');
  assert.strictEqual(text(m.querySelector('.app-cr-iface')), IFACE);
  assert.strictEqual(text(m.querySelector('.app-cr-label')), FRESH);
  assert.strictEqual(taText(m), 'add a chart');
  assert.deepStrictEqual(buttons(m), ['Deny', 'Open change on “alpha”']);
  assert.strictEqual(m.querySelector('.app-cr-reason'), null);
  assert.strictEqual(m.querySelector('.app-cr-adds'), null);
  assert.strictEqual(m.querySelector('.app-cr-deny-reason').placeholder, 'e.g. not now, or not this way');
  m.querySelector('.app-cr-prompt').value = 'add a chart';   // what a browser's textarea holds
  m.querySelector('.app-cr-open').onclick();   // apps.js assigns el.onclick
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.sent.filter((s) => s.type === 'app:changeRequest:decide'))), [{ type: 'app:changeRequest:decide', id: 'cr1', ok: true, prompt: 'add a chart' }]);
  assert.strictEqual(modalOf(t), null, 'closed after the click');
});

test('edit record, target busy and injectable: the open-session label and buttons', opts, () => {
  const t = start([edit({ targetBusy: true, canInject: true, targetTab: 'tab-1' })]);
  const m = modalOf(t);
  assert.strictEqual(text(m.querySelector('.app-cr-label')), 'The prompt that will be written into the open session on “alpha” (editable):');
  assert.deepStrictEqual(buttons(m), ['Deny', 'Queue until it closes', 'Inject into the open session']);
  assert.strictEqual(headerOf(m), '“alpha” asks to edit itself');
});

test('a cross-app record keeps today’s wording', opts, () => {
  const t = start([{ id: 'cr2', from: 'alpha', to: 'beta', state: 'pending', mode: 'add', interface: { kind: 'tool', name: 'getx' }, prompt: 'make getx', targetBusy: false }]);
  const m = modalOf(t);
  assert.strictEqual(headerOf(m), '“alpha” asks to change “beta”');
  // The fake DOM's textContent puts a node's own text before its children, so compare the parts:
  // 'It needs a new <b>tool</b> <code>getx</code> from “beta”.' reads exactly that in a browser.
  const iface = m.querySelector('.app-cr-iface');
  assert.strictEqual(iface._text, 'It needs a new  from “beta”.');   // the fake parser drops the blank text between tags
  assert.deepStrictEqual(iface.children.map((c) => [c.tagName, text(c)]), [['B', 'tool'], ['CODE', 'getx']]);
  assert.strictEqual(text(m.querySelector('.app-cr-label')), 'The request that will be sent to the change session on “beta” (editable):');
  assert.deepStrictEqual(buttons(m), ['Deny', 'Open change on “beta”']);
});

test('an edit prompt written by the app’s code is shown as text, never as markup', opts, () => {
  const evil = '<img src=x onerror="alert(1)">';
  const t = start([edit({ prompt: evil })]);
  const m = modalOf(t);
  assert.strictEqual(taText(m), evil);
  assert.strictEqual(m.querySelectorAll('img').length, 0);
  assert.ok(!/onerror/.test(m.querySelector('.app-cr-iface').innerHTML));
});

test('crEditWording: chip label and tip per state, toast title', opts, () => {
  const t = setup({ apps: [] });
  const w = (state, o) => t.mod.crEditWording({ to: 'alpha', from: 'alpha', state }, o);
  assert.strictEqual(w('pending').chipLabel, 'edit asked by its code');
  assert.strictEqual(w('queued').chipLabel, 'edit waiting for its open session');
  assert.strictEqual(w('opening').chipLabel, 'edit opening');
  assert.strictEqual(w('pending').chipTip, 'This app’s own code asked for an edit of itself (cli.edit) — click to decide');
  assert.strictEqual(w('queued').chipTip, 'This app’s own code asked for an edit of itself (cli.edit); it waits for the app’s open change session to close — click to inject it now or cancel');
  assert.strictEqual(w('opening').chipTip, 'You approved this app’s own edit; its change session is opening');
  assert.strictEqual(w('pending').header, '“alpha” asks to edit itself');
  assert.strictEqual(w('pending').iface, IFACE);
  assert.strictEqual(w('pending').label, FRESH);
  assert.strictEqual(w('pending', { busy: true, canInject: true }).label, 'The prompt that will be written into the open session on “alpha” (editable):');
  assert.strictEqual(w('pending', { busy: true }).label, FRESH);
  assert.strictEqual(w('pending').denyPlaceholder, 'e.g. not now, or not this way');
  assert.strictEqual(w('done').toastTitle('done'), 'The edit “alpha” asked for itself was opened');
  assert.strictEqual(w('done').toastTitle('denied'), 'The edit “alpha” asked for itself was denied');
  assert.strictEqual(w('done').toastTitle('cancelled'), 'The edit “alpha” asked for itself was cancelled');
  assert.strictEqual(w('done').toastTitle('ended'), 'The edit “alpha” asked for itself was ended');
});

test('the card chip of a pending edit record reads “edit asked by its code”', opts, () => {
  const t = start([edit()]);
  modalOf(t)?.remove();
  const chips = t.d.body.querySelectorAll('.vc-chip').filter((c) => text(c) === 'edit asked by its code');
  assert.ok(chips.length >= 1, 'the chip is on the app card');
  assert.ok(chips.every((c) => c.classList.contains('warn') && c.classList.contains('click')));
  assert.strictEqual(chips[0].title || chips[0].attrs.title, 'This app’s own code asked for an edit of itself (cli.edit) — click to decide');
  assert.strictEqual(t.d.body.querySelectorAll('.vc-chip').filter((c) => /asks|requested by|waiting for/.test(text(c))).length, 0);
});
