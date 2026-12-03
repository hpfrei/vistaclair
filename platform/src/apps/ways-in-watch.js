// Live "ways in" for the dashboard: tells open clients when an app's ports change
// (its own server starts or stops, a site starts, stops, crashes or is edited),
// so the cogwheel's summary card and the Ports column / view follow without a
// page reload. One mechanism for both (docs/apps-view.md "Live ways in").
//
//   client  WS `app:waysin:watch { on }`  → watch(ws) / unwatch(ws)
//   server  every INTERVAL_MS while at least one client watches, and shortly
//           after an `app:site` broadcast: a fresh scan (ports-overview rows per
//           app) compared with the last one; a difference broadcasts
//           `app:waysin:changed { apps: [name], cards: { name: card }, at }`.
//
// Nothing is scanned with no watcher; the timer stops with the last client
// (its socket closing counts). State is server-side: a reloaded page watches
// again and asks for its data as it always did. The first scan after a watcher
// appears is the baseline and sends nothing.
const INTERVAL_MS = 5000;
const KICK_MS = 400;

let opts = { broadcast: () => {}, interval: INTERVAL_MS, snapshot: null, card: null };
const watchers = new Set();
let timer = null;
let kickTimer = null;
let last = null; // Map(app → signature)

// → Map(app → signature) of the rows the Ports overview lists, with nothing cached.
function takeSnapshot() {
  if (opts.snapshot) return opts.snapshot();
  try { require('./app-listeners').invalidate(); } catch { /* none */ }
  const rows = require('./ports-overview').overview().rows;
  const per = new Map();
  for (const r of rows) {
    if (!per.has(r.app)) per.set(r.app, []);
    per.get(r.app).push([r.kind, r.site, r.port, r.bind, r.domain, r.state, r.gate]);
  }
  return new Map([...per].map(([app, list]) => [app, JSON.stringify(list)]));
}

function cardFor(app) {
  if (opts.card) return opts.card(app);
  try { return require('./spend-admin').cardFor(app); } catch { return null; }
}

// One comparison; returns the changed app names (and broadcasts them).
function check() {
  if (!watchers.size) return [];
  let snap;
  try { snap = takeSnapshot(); } catch { return []; }
  const prev = last;
  last = snap;
  if (!prev) return [];
  const changed = [];
  for (const app of new Set([...prev.keys(), ...snap.keys()])) {
    if (prev.get(app) !== snap.get(app)) changed.push(app);
  }
  if (!changed.length) return [];
  const cards = {};
  for (const app of changed) { const c = cardFor(app); if (c) cards[app] = c; }
  try { opts.broadcast({ type: 'app:waysin:changed', apps: changed, cards, at: Date.now() }); } catch { /* no dashboard */ }
  return changed;
}

function start() {
  if (timer) return;
  try { last = takeSnapshot(); } catch { last = null; }
  timer = setInterval(check, opts.interval);
  if (timer.unref) timer.unref();
}

function stop() {
  if (timer) clearInterval(timer);
  if (kickTimer) clearTimeout(kickTimer);
  timer = null; kickTimer = null; last = null;
}

function watch(ws) {
  if (!ws || watchers.has(ws)) return;
  watchers.add(ws);
  if (typeof ws.once === 'function') ws.once('close', () => unwatch(ws));
  start();
}

function unwatch(ws) {
  watchers.delete(ws);
  if (!watchers.size) stop();
}

// A site changed state: look soon instead of waiting for the next interval.
function kick() {
  if (!watchers.size || kickTimer) return;
  kickTimer = setTimeout(() => { kickTimer = null; check(); }, KICK_MS);
  if (kickTimer.unref) kickTimer.unref();
}

// init({ broadcast, onBroadcast }): onBroadcast(fn) observes outbound broadcasts.
function init(o = {}) {
  stop();
  watchers.clear();
  opts = { broadcast: o.broadcast || (() => {}), interval: o.interval || INTERVAL_MS, snapshot: o.snapshot || null, card: o.card || null };
  if (typeof o.onBroadcast === 'function') {
    o.onBroadcast((msg) => { if (msg && msg.type === 'app:site') kick(); });
  }
}

const watching = () => watchers.size;

module.exports = { init, watch, unwatch, kick, check, watching, INTERVAL_MS };
