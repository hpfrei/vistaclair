// The Mini App's sign of life (public/tg-session/tg-presence.js,
// docs/miniapp-voice.md "Presence"), with fake timers, document and Telegram.
const test = require('node:test');
const assert = require('node:assert/strict');

const Presence = require('../public/tg-session/tg-presence.js');

function world({ visible = true, tg = {} } = {}) {
  const posts = [];
  const timers = new Map();
  let nextTimer = 1;
  const doc = { visibilityState: visible ? 'visible' : 'hidden', listeners: {}, addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }, removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); } };
  const win = { listeners: {}, addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }, removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); } };
  const tgm = { isActive: true, handlers: {}, onEvent(t, fn) { (this.handlers[t] ||= []).push(fn); }, offEvent(t, fn) { this.handlers[t] = (this.handlers[t] || []).filter((f) => f !== fn); }, ...tg };
  const p = Presence.create({
    post: (b) => { posts.push(b); return Promise.resolve({ ok: true }); },
    doc, win, tg: tgm,
    setInterval: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; },
    clearInterval: (id) => { timers.delete(id); },
  });
  const fire = (o, t) => { for (const fn of (o.listeners || o.handlers)[t] || []) fn({}); };
  const beat = () => { for (const t of [...timers.values()]) t.fn(); };
  return { p, posts, timers, doc, win, tg: tgm, fire, beat };
}

test('presence: a post at start, then every 10 s while visible', () => {
  const w = world();
  w.p.start();
  assert.deepEqual(w.posts, [{}]);
  assert.equal(w.timers.size, 1);
  assert.equal([...w.timers.values()][0].ms, 10000);
  w.beat(); w.beat();
  assert.deepEqual(w.posts, [{}, {}, {}]);
  w.p.start();
  assert.equal(w.timers.size, 1, 'a second start changes nothing');
});

test('presence: hidden sends { away: true } once and stops; visible posts at once and restarts', () => {
  const w = world();
  w.p.start();
  w.doc.visibilityState = 'hidden';
  w.fire(w.doc, 'visibilitychange');
  w.fire(w.win, 'pagehide');                   // pagehide after hidden: not again
  assert.deepEqual(w.posts, [{}, { away: true }]);
  assert.equal(w.timers.size, 0, 'the timer stopped');
  w.beat();
  assert.equal(w.posts.length, 2, 'nothing while hidden');
  w.doc.visibilityState = 'visible';
  w.fire(w.doc, 'visibilitychange');
  assert.deepEqual(w.posts, [{}, { away: true }, {}]);
  assert.equal(w.timers.size, 1, 'the timer restarted');
  w.beat();
  assert.equal(w.posts.length, 4);
});

test('presence: Telegram deactivated / activated, and nothing while it is not active', () => {
  const w = world({ tg: { isActive: false } });
  w.p.start();
  assert.deepEqual(w.posts, [], 'inactive at start: no post, no timer');
  assert.equal(w.timers.size, 0);
  w.fire(w.tg, 'activated');
  w.tg.isActive = true;
  assert.deepEqual(w.posts, [{}]);
  assert.equal(w.timers.size, 1);
  w.tg.isActive = false;
  w.beat();
  assert.equal(w.posts.length, 1, 'the tick posts nothing while isActive is false');
  w.fire(w.tg, 'deactivated');
  assert.deepEqual(w.posts, [{}, { away: true }]);
  assert.equal(w.timers.size, 0);
});

test('presence: a hidden page at start says nothing; pagehide says away; stop removes the listeners and the timer', () => {
  const hidden = world({ visible: false });
  hidden.p.start();
  assert.deepEqual(hidden.posts, []);
  const w = world();
  w.p.start();
  w.fire(w.win, 'pagehide');
  assert.deepEqual(w.posts, [{}, { away: true }]);
  const x = world();
  x.p.start();
  x.p.stop();
  assert.equal(x.timers.size, 0);
  x.doc.visibilityState = 'hidden';
  x.fire(x.doc, 'visibilitychange');
  assert.deepEqual(x.posts, [{}], 'stopped: no away post');
});

test('presence: a failing post never throws', async () => {
  const p = Presence.create({
    post: () => Promise.reject(new Error('offline')), doc: { visibilityState: 'visible', addEventListener() {} }, win: null, tg: null,
    setInterval: () => 1, clearInterval() {},
  });
  p.start();
  await new Promise((r) => setImmediate(r));
});
