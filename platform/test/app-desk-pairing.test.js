// An app's tab and the CLI session that changes it go onto one desk
// (platform/public/app-desk-pairing.js), end to end through core's real
// TabHost registry, Desks view and desks store (src/desks.js), in a fake DOM:
//   - the pair triggers a desk named after the app, both moves and a tile;
//   - an existing desk of that name is reused;
//   - a pair already placed is not pulled again after Return here / a move;
//   - a temporary `tab:` key waits for its rekey;
//   - a phone (desks disabled) does nothing;
//   - two dashboards open at once make one desk;
//   - the view switches to Desks only for this browser's own open action.
// Core is found by path like apps-tabs.test.js (VISTACLAIR_CORE_DIR).
//
//   node --test platform/test/

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

function findCore() {
  const has = (d) => fs.existsSync(path.join(d, 'public', 'tab-host.js')) && fs.existsSync(path.join(d, 'src', 'desks.js')) && fs.existsSync(path.join(d, 'test', 'desks-fake-dom.js'));
  if (process.env.VISTACLAIR_CORE_DIR) return has(process.env.VISTACLAIR_CORE_DIR) ? path.resolve(process.env.VISTACLAIR_CORE_DIR) : null;
  for (let d = path.resolve(__dirname, '..', '..'); ; d = path.dirname(d)) {
    if (has(d)) return d;
    if (path.dirname(d) === d) break;
  }
  const home = path.join(os.homedir(), 'vistaclair');
  return has(home) ? home : null;
}
const CORE = findCore();
if (!CORE) console.warn('\n*** app-desk-pairing SKIPPED: no core with src/desks.js (set VISTACLAIR_CORE_DIR) ***\n');
const opts = { skip: CORE ? false : 'no core with src/desks.js' };
const { makeDom, loadPublic } = CORE ? require(path.join(CORE, 'test', 'desks-fake-dom')) : {};
const desksHandler = CORE ? require(path.join(CORE, 'src', 'ws', 'desks-handler')) : null;
const layout = CORE ? require(path.join(CORE, 'public', 'desk-layout')) : null;
const PAIRING_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'app-desk-pairing.js'), 'utf8');

const settle = () => new Promise((r) => setTimeout(r, 15));

// A server (the real desks handler) and the dashboards connected to it.
function makeServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-pair-'));
  const clients = [];
  const broadcaster = { broadcast: (m) => { for (const c of clients) c.desks.handleMessage(JSON.parse(JSON.stringify(m))); } };
  const handler = desksHandler.create(broadcaster, { file: path.join(dir, 'desks.json') });
  return { handler, clients, store: handler.store, file: path.join(dir, 'desks.json') };
}

// One dashboard: core's TabHost + Desks + the platform pairing, a `cli` and an
// `apps` TabHost, wired to the server over a synchronous fake socket.
function makeClient(server, { phone = false } = {}) {
  const dom = makeDom();
  const d = dom.doc;
  const { window, ctx } = loadPublic(['tab-context-menu.js', 'desk-layout.js', 'tab-host.js', 'desks.js'], { doc: d });
  const mkEl = (cls) => { const e = d.createElement('div'); e.className = cls; d.body.appendChild(e); return e; };
  const els = { headerTab: mkEl('header-tab'), strip: mkEl('desks-strip'), area: mkEl('desks-area'), taskbar: mkEl('desks-taskbar'), empty: mkEl('desks-empty') };
  const views = [], sent = [];
  const ws = { send: (j) => { const m = JSON.parse(j); sent.push(m); client.desks.handleMessage(m); } };
  const client = { window, views, sent, phone, ws };
  client.setPhone = (v) => { client.phone = v; client.desks.render(); window.tabHosts.emit({ type: 'desks' }); };
  client.desks = window.createDesks({
    send: (m) => { sent.push(m); server.handler.handleMessage(ws, JSON.parse(JSON.stringify(m))); },
    isPhone: () => client.phone, switchView: (v) => views.push(v), elements: els,
  });
  const mkHost = (kind, canMove) => window.createTabHost({ kind, label: kind, icon: '*', homeView: kind, stripEl: mkEl('strip'), contentEl: mkEl('content'), canMove, reopen: async () => false });
  client.cli = mkHost('cli', (k) => !k.startsWith('tab:'));
  client.apps = mkHost('apps', (k) => !k.startsWith('_'));
  vm.runInContext(PAIRING_SRC, ctx, { filename: 'app-desk-pairing.js' });
  client.pairing = window.appDeskPairing;
  client.openApp = (name) => client.apps.add({ key: name, title: name, root: d.createElement('div'), setShown() {}, destroy() {} });
  client.openCli = (key, settings = {}) => {
    const tab = { settings };
    client.cli.add({ key, title: key, root: d.createElement('div'), setShown() {}, destroy() {}, meta: () => ({ settings: tab.settings }) });
    return tab;
  };
  server.clients.push(client);
  server.handler.onConnect(ws);
  return client;
}
const stateOf = (s) => s.store.get();
const keys = (desk) => desk.windows.map((w) => `${w.kind}:${w.key}`).sort();

test('both open: a desk named after the app gets both tabs, tiled', opts, async () => {
  const s = makeServer(), c = makeClient(s);
  c.openApp('shop');
  c.openCli('app-shop', { changeApp: 'shop' });
  await settle();
  const st = stateOf(s);
  assert.strictEqual(st.desks.length, 1);
  assert.strictEqual(st.desks[0].name, 'shop');
  assert.deepStrictEqual(keys(st.desks[0]), ['apps:shop', 'cli:app-shop']);
  const tiles = layout.tile(2);
  st.desks[0].windows.slice().sort((a, b) => a.z - b.z).forEach((w, i) => assert.deepStrictEqual(w.geom, tiles[i]));
  assert.ok(c.apps.isOnDesk('shop') && c.cli.isOnDesk('app-shop'), 'both mounted on the desk');
});

test('a CLI that is not the change session of that app (or of no app) is left alone', opts, async () => {
  const s = makeServer(), c = makeClient(s);
  c.openApp('shop');
  c.openCli('plain');
  c.openCli('app-other', { changeApp: 'other' });
  await settle();
  assert.strictEqual(stateOf(s).desks.length, 0);
});

test('an existing desk with the app name is reused', opts, async () => {
  const s = makeServer(), c = makeClient(s);
  s.store.createDesk({ id: 'mine', name: 'shop' });
  c.openApp('shop');
  c.openCli('app-shop', { changeApp: 'shop' });
  await settle();
  const st = stateOf(s);
  assert.strictEqual(st.desks.length, 1);
  assert.strictEqual(st.desks[0].id, 'mine');
  assert.deepStrictEqual(keys(st.desks[0]), ['apps:shop', 'cli:app-shop']);
});

test('after Return here, or a move to another desk, the pair is not pulled back', opts, async () => {
  const s = makeServer(), c = makeClient(s);
  c.openApp('shop');
  c.openCli('app-shop', { changeApp: 'shop' });
  await settle();
  c.desks.returnHome('cli', 'app-shop');
  s.store.createDesk({ id: 'other', name: 'Other' });
  c.desks.moveTo('apps', 'shop', 'other', 'shop');
  await settle();
  c.pairing.evaluate();
  // a reload: a fresh dashboard with both tabs open meets the recorded pair
  const c2 = makeClient(s);
  c2.openApp('shop');
  c2.openCli('app-shop', { changeApp: 'shop' });
  await settle();
  const st = stateOf(s);
  assert.strictEqual(st.desks.find((d) => d.name === 'shop'), undefined, 'its last window left, so the desk went; nothing pulled back');
  assert.deepStrictEqual(keys(st.desks.find((d) => d.id === 'other')), ['apps:shop']);
  assert.ok(!c2.sent.some((m) => m.type === 'desks:autoPlace'), 'no ask for a recorded pair');
  assert.strictEqual(st.placed.length, 1);
});

test('a temporary tab: key waits for its rekey', opts, async () => {
  const s = makeServer(), c = makeClient(s);
  c.openApp('shop');
  const tab = c.openCli('tab:t1', { changeApp: 'shop' });
  await settle();
  assert.strictEqual(stateOf(s).desks.length, 0, 'not while the key is temporary');
  assert.ok(!c.sent.some((m) => m.type === 'desks:autoPlace'));
  c.cli.rekey('tab:t1', 'app-shop');
  await settle();
  const st = stateOf(s);
  assert.deepStrictEqual(keys(st.desks[0]), ['apps:shop', 'cli:app-shop']);
  assert.ok(tab);
});

test('a phone (desks disabled) does nothing', opts, async () => {
  const s = makeServer(), c = makeClient(s, { phone: true });
  c.openApp('shop');
  c.openCli('app-shop', { changeApp: 'shop' });
  await settle();
  assert.strictEqual(stateOf(s).desks.length, 0);
  assert.ok(!c.sent.some((m) => m.type === 'desks:autoPlace'));
  assert.ok(!c.views.includes('desks'));
});

test('two dashboards open at once: one desk, one record', opts, async () => {
  const s = makeServer();
  const a = makeClient(s), b = makeClient(s);
  for (const c of [a, b]) { c.openApp('shop'); c.openCli('app-shop', { changeApp: 'shop' }); }
  await settle();
  const st = stateOf(s);
  assert.strictEqual(st.desks.length, 1);
  assert.strictEqual(st.desks[0].windows.length, 2);
  assert.strictEqual(st.placed.length, 1);
});

test('the view switches to Desks only for this browser\'s own open action', opts, async () => {
  // The user opened it here: switch.
  let s = makeServer(), c = makeClient(s);
  c.pairing.userOpened('shop');
  c.openApp('shop');
  c.openCli('app-shop', { changeApp: 'shop' });
  await settle();
  assert.deepStrictEqual(c.views, ['desks']);
  assert.strictEqual(c.desks.activeDesk(), stateOf(s).desks[0].id);
  // Both already open on page load: placed, no switch.
  s = makeServer(); c = makeClient(s);
  c.openApp('shop');
  c.openCli('app-shop', { changeApp: 'shop' });
  await settle();
  assert.strictEqual(stateOf(s).desks.length, 1);
  assert.deepStrictEqual(c.views, []);
  // Another client's launch: the second dashboard places nothing new and does not switch.
  s = makeServer();
  const a = makeClient(s), b = makeClient(s);
  a.pairing.userOpened('shop');
  for (const x of [a, b]) { x.openApp('shop'); x.openCli('app-shop', { changeApp: 'shop' }); }
  await settle();
  assert.deepStrictEqual(a.views, ['desks']);
  assert.deepStrictEqual(b.views, []);
});

test('several change CLIs of one app all go to that app\'s desk, tiled', opts, async () => {
  const s = makeServer(), c = makeClient(s);
  c.openApp('shop');
  c.openCli('app-shop', { changeApp: 'shop' });
  c.openCli('app-shop-2', { changeApp: 'shop' });
  await settle();
  const st = stateOf(s);
  assert.strictEqual(st.desks.length, 1);
  assert.deepStrictEqual(keys(st.desks[0]), ['apps:shop', 'cli:app-shop', 'cli:app-shop-2']);
  const tiles = layout.tile(3);
  st.desks[0].windows.slice().sort((a, b) => a.z - b.z).forEach((w, i) => assert.deepStrictEqual(w.geom, tiles[i]));
});
