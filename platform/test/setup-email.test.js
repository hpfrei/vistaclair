// Setup → Email pane (public/apps.js, #setupPane-email): one accounts table, the
// add form in a modal. public/apps.js runs in the fake DOM of
// apps-tabs.test.js (core's test/desks-fake-dom.js, loaded read-only by path;
// skipped loudly when there is no core).
//
//   node --test test/setup-email.test.js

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
      showAlert() {}, showConfirm: async () => true, showToast() {},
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
  return { window, switchView: ctx.switchView, d, dom, sent, send, runTimers: () => { while (timers.length) timers.shift()(); }, strip, content, host: window.tabHosts.get('apps'), mod: window.appsModule, tabButtons, mk };
}


const APPS = [{ name: 'alpha', running: true, runtime: 'in-process' }];
const LIST = [{ email: 'a@example.com', provider: 'fastmail', imap: { host: 'imap.fastmail.com', port: 993 }, lastTestedAt: 1, lastTestOk: true }];
const ENGINE = {
  ready: true, vector: true,
  accounts: [
    { account: 'a@example.com', type: 'imap', enabled: true, status: 'watching', settings: {} },
    { account: 'g@gmail.example', type: 'gmail', enabled: false, status: 'disabled', settings: {} },
  ],
};

function openEmail() {
  const t = setup({ apps: APPS, header: true });
  t.mod.showSetup('email');
  t.send({ type: 'app:setup:emailList', accounts: LIST });
  t.send({ type: 'app:setup:emailEngineStatus', ...ENGINE });
  return t;
}
const pane = (t) => t.d.getElementById('setupPane-email');

test('the Email pane is one accounts table with a row per account, merged from both sources', opts, () => {
  const t = openEmail();
  const tables = pane(t).querySelectorAll('table');
  assert.strictEqual(tables.length, 1, 'exactly one table');
  const rows = tables[0].querySelectorAll('tr[data-email-row]');
  assert.deepStrictEqual(rows.map((r) => r.dataset.emailRow).sort(), ['a@example.com', 'g@gmail.example']);
  const a = rows.find((r) => r.dataset.emailRow === 'a@example.com');
  const g = rows.find((r) => r.dataset.emailRow === 'g@gmail.example');
  // The vault half (Test / Edit / Remove) and the engine half (Enable, Sync Now, depth) in one row.
  assert.ok(a.querySelector('[data-email-test]') && a.querySelector('[data-email-remove]'));
  assert.ok(a.querySelector('[data-engine-toggle]') && a.querySelector('[data-engine-sync]') && a.querySelector('[data-engine-depth]'));
  // The engine-only (Gmail) account has the engine actions, not the vault ones.
  assert.ok(g.querySelector('[data-engine-toggle]'));
  assert.strictEqual(g.querySelector('[data-email-remove]'), null);
  assert.ok(pane(t).querySelector('#emailEngineVector').innerHTML.includes('Semantic search'), 'the engine vector is a line above the table');
  assert.strictEqual(pane(t).querySelectorAll('#emailEngineList').length, 0, 'no Sync Engine section');
});

test('a vault-only account still gets a row when the engine reports nothing', opts, () => {
  const t = setup({ apps: APPS, header: true });
  t.mod.showSetup('email');
  t.send({ type: 'app:setup:emailList', accounts: LIST });
  t.send({ type: 'app:setup:emailEngineStatus', ready: false, error: 'no db', accounts: [] });
  const rows = pane(t).querySelectorAll('tr[data-email-row]');
  assert.strictEqual(rows.length, 1);
  assert.ok(rows[0].querySelector('[data-email-remove]'));
  assert.strictEqual(rows[0].querySelector('[data-engine-toggle]'), null);
});

test('no inline add form; Add account opens one modal (also when opened twice) and Escape closes it', opts, () => {
  const t = openEmail();
  assert.strictEqual(pane(t).querySelector('#emailAddr'), null, 'no inline form in the pane');
  assert.strictEqual(t.d.getElementById('emailAddr'), null);
  const btn = t.d.getElementById('emailAddOpenBtn');
  assert.ok(btn && /Add account/.test(btn.textContent || btn.innerHTML));
  btn.click();
  btn.click();
  const modals = t.d.body.querySelectorAll('.alert-modal-backdrop');
  assert.strictEqual(modals.length, 1, 'opening twice leaves one modal');
  assert.ok(modals[0].querySelector('#emailAddr'), 'the form is in the modal');
  assert.strictEqual(modals[0].querySelector('.email-modal-title').textContent, 'Add email account');
  assert.strictEqual(modals[0].querySelector('#emailSaveBtn').textContent, 'Save account');
  assert.ok(modals[0].querySelector('#emailProvider') && modals[0].querySelector('#emailTestBtn') && modals[0].querySelector('#emailSaveBtn'));
  assert.strictEqual(pane(t).querySelector('#emailAddr'), null);

  // Save with nothing filled in: validated in the modal, nothing sent.
  const before = t.sent.length;
  modals[0].querySelector('#emailSaveBtn').click();
  assert.strictEqual(t.sent.length, before);
  // A server error stays in the modal; success closes it.
  t.send({ type: 'app:setup:emailAddResult', ok: false, error: 'Connection failed: nope' });
  assert.strictEqual(t.d.body.querySelectorAll('.alert-modal-backdrop').length, 1);
  assert.ok(/nope/.test(t.d.getElementById('emailTestStatus').innerHTML));
  t.send({ type: 'app:setup:emailAddResult', ok: true });
  assert.ok(/Saved/.test(t.d.getElementById('emailTestStatus').innerHTML), 'the modal says Saved first');
  t.runTimers();
  assert.strictEqual(t.d.body.querySelectorAll('.alert-modal-backdrop').length, 0, 'success closes the modal');
  assert.strictEqual(t.d.getElementById('emailAddr'), null);

  // Reopen, close with the ×, reopen: still one.
  btn.click();
  t.d.body.querySelector('.email-modal-x').click();
  assert.strictEqual(t.d.body.querySelectorAll('.alert-modal-backdrop').length, 0);
  btn.click();
  assert.strictEqual(t.d.body.querySelectorAll('.alert-modal-backdrop').length, 1);

  // Escape closes it and leaves no document keydown listener behind.
  const keydowns = () => (t.d._listeners.keydown || []).length;
  const withModal = keydowns();
  for (const fn of (t.d._listeners.keydown || []).slice()) fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.strictEqual(t.d.body.querySelectorAll('.alert-modal-backdrop').length, 0, 'Escape closes');
  assert.strictEqual(keydowns(), withModal - 1, 'the modal removed its keydown listener');
});

test('Edit asks for the credentials and fills the same modal', opts, () => {
  const t = openEmail();
  t.send({ type: 'app:setup:emailCredentials', credentials: { email: 'a@example.com', username: 'a', password: 'pw', provider: 'fastmail', imap: { host: 'imap.fastmail.com', port: 993, tls: true }, smtp: { host: 'smtp.fastmail.com', port: 465, tls: true } } });
  assert.strictEqual(t.d.body.querySelectorAll('.alert-modal-backdrop').length, 1);
  assert.strictEqual(t.d.body.querySelector('.email-modal-title').textContent, 'Edit email account');
  assert.strictEqual(t.d.getElementById('emailSaveBtn').textContent, 'Save changes');
  assert.strictEqual(t.d.getElementById('emailAddr').value, 'a@example.com');
  assert.strictEqual(t.d.getElementById('emailImapHost').value, 'imap.fastmail.com');
});
