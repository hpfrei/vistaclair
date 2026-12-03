// Live ways in (ways-in-watch.js): with a subscribed client, an app's own server
// starting or stopping, or a site changing state, produces ONE change event
// naming that app; nothing changed → no event; nobody watching → no scan.
// Offline: a temp apps dir, a throwaway listener process, a fake socket.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const { makeAppsDir } = require('./helpers');
const appManager = require('../src/apps/app-manager');
const watch = require('../src/apps/ways-in-watch');

let appsDir;
const events = [];
let broadcastObservers = [];
test.before(() => {
  appsDir = makeAppsDir({ plain: {}, other: {} });
  appManager.setAppsDir(appsDir);
  require('../src/apps/sites').init({ broadcast() {}, dashboardPort: 3457, proxyPort: 3456 });
});
test.beforeEach(() => {
  events.length = 0; broadcastObservers = [];
  watch.init({ broadcast: (m) => events.push(m), onBroadcast: (fn) => broadcastObservers.push(fn), interval: 60, card: (a) => ({ app: a }) });
});
test.afterEach(() => { watch.init({}); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const client = () => Object.assign(new EventEmitter(), { send() {} });
function listener(cwd) {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['-e', "const s=require('net').createServer().listen(0,'127.0.0.1',()=>console.log(s.address().port));setInterval(()=>{},1000)"], { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
    c.stdout.once('data', (d) => resolve({ child: c, port: Number(String(d).trim()) }));
    c.once('error', reject);
  });
}
const killed = (c) => new Promise((r) => { c.once('exit', r); c.kill(); });

test('an own server starting and stopping each broadcast one change naming the app, with its card', { skip: process.platform !== 'linux' }, async () => {
  const ws = client();
  watch.watch(ws);
  await sleep(200);
  assert.deepEqual(events, [], 'nothing changed: no event');
  const { child, port } = await listener(path.join(appsDir, 'plain'));
  await sleep(250);
  assert.equal(events.length, 1, JSON.stringify(events));
  assert.equal(events[0].type, 'app:waysin:changed');
  assert.deepEqual(events[0].apps, ['plain']);
  assert.deepEqual(events[0].cards, { plain: { app: 'plain' } });
  await killed(child);
  await sleep(250);
  assert.equal(events.length, 2, 'stopping is a change too');
  assert.deepEqual(events[1].apps, ['plain']);
  assert.ok(port > 0);
  await sleep(200);
  assert.equal(events.length, 2, 'no event while nothing changes');
});

test('no scanning without a watcher; the last client closing stops the timer', async () => {
  let scans = 0;
  watch.init({ broadcast: (m) => events.push(m), interval: 30, snapshot: () => { scans += 1; return new Map(); } });
  await sleep(150);
  assert.equal(scans, 0, 'no client: no scan');
  const ws = client();
  watch.watch(ws);
  await sleep(150);
  assert.ok(scans >= 3, `scans ${scans}`);
  ws.emit('close');
  assert.equal(watch.watching(), 0);
  const n = scans;
  await sleep(150);
  assert.equal(scans, n, 'closed: scanning stops');
});

test('a site state change (app:site broadcast) is looked at at once, not at the next interval', async () => {
  let state = 'stopped';
  watch.init({ broadcast: (m) => events.push(m), onBroadcast: (fn) => broadcastObservers.push(fn), interval: 60000, snapshot: () => new Map([['plain', state]]), card: () => ({}) });
  watch.watch(client());
  state = 'running';
  for (const fn of broadcastObservers) fn({ type: 'app:site', appName: 'plain', event: 'state' });
  await sleep(700);
  assert.deepEqual(events.map((e) => e.apps), [['plain']]);
  for (const fn of broadcastObservers) fn({ type: 'app:site:log', appName: 'plain' });
  await sleep(600);
  assert.equal(events.length, 1, 'other broadcasts do not trigger a look');
});

test('wiring: the server answers app:waysin:watch and the client watches, re-draws the card and the ports on the event', () => {
  const idx = fs.readFileSync(path.join(__dirname, '../src/apps/index.js'), 'utf8');
  assert.match(idx, /case 'app:waysin:watch'/);
  assert.match(idx, /require\('\.\/ways-in-watch'\)\.init\(/);
  const ui = fs.readFileSync(path.join(__dirname, '../public/apps.js'), 'utf8');
  assert.match(ui, /type: 'app:waysin:watch'/);
  assert.match(ui, /case 'app:waysin:changed'/);
  assert.match(ui, /apps\._onWaysIn = \(msg\)/);
  assert.match(ui, /renderCard\(\)/);
});
