// The Horst Map's live player (public/horst/horst-map-play.js, wired by
// horst-map.js `player`): `horst:hop` signals in, particles along the right
// edges out, in the server's order per trace, traces side by side, bursts
// folded with a count (never dropped), nothing while paused and a compressed
// catch-up after. The real horst-map.js runs in a vm with a tiny fake DOM and
// a fake clock; the particles it creates name the edge they travel.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const DIR = path.join(__dirname, '..', 'public', 'horst');
const { createPlayer } = require('../public/horst/horst-map-play.js');

// --- a fake clock -------------------------------------------------------------
function clock() {
  let t = 1000;
  const timers = [];
  return {
    now: () => t,
    setTimeout: (fn, ms) => { timers.push({ at: t + Math.max(0, ms || 0), fn }); return timers.length; },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > end) break;
        timers.shift();
        t = next.at;
        next.fn();
      }
      t = end;
    },
  };
}

// --- the real horst-map.js in a vm ---------------------------------------------
function loadMap() {
  const c = clock();
  const made = []; // particles: { edge, reverse, count, at }
  class El {
    constructor(tag) { this.tag = tag; this.attrs = {}; this.children = []; this.classList = { add() {}, remove() {}, toggle() {} }; }
    setAttribute(k, v) { this.attrs[k] = v; }
    appendChild(n) { this.children.push(n); n.parent = this; if (n.tag === 'mpath') made.push({ edge: n.attrs.href.slice(1), reverse: n.parent.attrs.keyPoints === '1;0', at: c.now(), count: Number(((n.parent.parent.children.find((x) => x.tag === 'text') || {}).textContent || '×1').slice(1)) }); return n; }
    addEventListener() {}
    remove() {}
    getBoundingClientRect() { return {}; }
  }
  const document = { createElementNS: (ns, tag) => new El(tag), createElement: (tag) => new El(tag) };
  const window = {};
  const ctx = vm.createContext({ window, document, setTimeout: c.setTimeout, clearTimeout() {}, Date: { now: c.now }, CSS: { escape: (s) => s }, console });
  for (const f of ['horst-map-data.js', 'horst-map-play.js', 'horst-map.js']) vm.runInContext(fs.readFileSync(path.join(DIR, f), 'utf8'), ctx, { filename: f });
  const M = window.HorstMap;
  // the rendered map's edges: one path element per edge, id = from>to
  const paths = new Map(M.EDGES.map((e) => [`${e.from}>${e.to}`, { id: `${e.from}>${e.to}` }]));
  const pulsed = [];
  const host = { querySelector: (sel) => { pulsed.push({ node: /data-id="([^"]+)"/.exec(sel)[1], at: c.now() }); return null; } };
  const mapCtx = { paths, gFlow: new El('g'), host };
  let folded = 0;
  const player = M.player(mapCtx, { onBacklog: (n) => { folded = n; } });
  return { M, c, made, pulsed, player, folded: () => folded };
}

let seq = 0;
const hop = (trace, from, to, kind = 'step') => ({ seq: ++seq, trace, from, to, kind, at: 0 });

test('a Telegram turn into platform_call plays its edges one after another, in the server\'s order', () => {
  const { c, made, player } = loadMap();
  const pathOf = [
    ['in:telegram', 'tg:router'], ['tg:router', 'chat'], ['prompt', 'chat'], ['chat', 't:call'],
    ['t:call', 'quote'], ['quote', 'approvals'], ['approvals', 'tg:out'],
  ];
  for (const [f, t] of pathOf) player.push(hop('tg42', f, t));
  c.advance(60_000);
  assert.deepEqual(made.map((m) => m.edge), pathOf.map(([f, t]) => `${f}>${t}`));
  const starts = made.map((m) => m.at);
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i] > starts[i - 1], 'each hop of a trace waits for the one before');
});

test('two traces play side by side; a two-way edge played backwards walks its own line in reverse', () => {
  const { c, made, player } = loadMap();
  player.push(hop('A', 'done', 'session'));
  player.push(hop('B', 'miniapp', 'middleman', 'voice.heard'));
  player.push(hop('B', 'middleman', 'session', 'voice.sent'));
  player.push(hop('B', 'middleman', 'miniapp', 'voice.said'));
  c.advance(60_000);
  const a = made.find((m) => m.edge === 'done>session');
  const heard = made.find((m) => m.edge === 'miniapp>middleman' && !m.reverse);
  assert.equal(a.at, heard.at, 'A and B start together');
  const sentBack = made.find((m) => m.edge === 'session>middleman');
  assert.ok(sentBack && sentBack.reverse, 'middleman → session travels the session ↔ middleman line backwards');
  const said = made.filter((m) => m.edge === 'miniapp>middleman');
  assert.equal(said.length, 2);
  assert.equal(said[1].reverse, true, 'middleman → Mini App: the same line, reversed');
});

test('a hop with no line, or no from, lights its box up', () => {
  const { c, made, pulsed, player } = loadMap();
  player.push(hop('h', null, 'miniapp', 'presence'));
  c.advance(5000);
  assert.equal(made.length, 0);
  assert.ok(pulsed.some((p) => p.node === 'miniapp'));
});

test('a burst is folded per edge with its count, never dropped', () => {
  const { c, made, player, folded } = loadMap();
  for (let i = 0; i < 400; i++) player.push(hop(`t${i}`, 'run:reminders', 'tg:out', 'reminder'));
  assert.ok(folded() > 0, 'the badge counts what is folded');
  assert.equal(player.pending + folded(), 400);
  c.advance(120_000);
  const total = made.filter((m) => m.edge === 'run:reminders>tg:out').reduce((n, m) => n + m.count, 0);
  assert.equal(total, 400, 'every hop is played: singly or inside a ×n');
  assert.ok(made.length < 400, 'fewer animations than hops');
  assert.equal(folded(), 0, 'the badge clears once the fold has played');
});

test('paused (hidden tab): nothing animates; back: what happened plays compressed, each edge once with ×n', () => {
  const { c, made, player } = loadMap();
  player.push(hop('x', 'in:ui', 'chat'));
  c.advance(5000);
  assert.equal(made.length, 1);
  const before = player.lastSeq;
  player.pause();
  // the socket still delivers a few; the rest only the server's ring has
  player.push(hop('x', 'chat', 'parse'));
  player.push(hop('x', 'chat', 'parse'));
  const ring = [hop('y', 'run:reminders', 'tg:out'), hop('y', 'run:reminders', 'tg:out'), hop('y', 'run:reminders', 'tg:out')];
  c.advance(5000);
  assert.equal(made.length, 1, 'no animation while paused');
  assert.equal(player.lastSeq, before, 'resume asks the server for everything after the pause');
  const r = player.resume(ring);
  c.advance(5000);
  assert.equal(r.hops, 5);
  assert.equal(r.edges, 2);
  const after = made.slice(1);
  assert.deepEqual(after.map((m) => [m.edge, m.count]).sort(), [['chat>parse', 2], ['run:reminders>tg:out', 3]]);
  // a hop seen in the catch-up and then again live is not played twice
  player.push(ring[2]);
  c.advance(5000);
  assert.equal(made.length, 3);
});

test('the pure player: ordering per trace is by arrival, a seq seen twice is ignored', () => {
  const c = clock();
  const played = [];
  const p = createPlayer({
    animate: ({ from, to }) => played.push(`${from}>${to}@${c.now()}`),
    pulse() {}, edgeOf: () => 'fwd', now: c.now, setTimer: c.setTimeout, stepMs: 100,
  });
  p.push({ seq: 1, trace: 'a', from: 'x', to: 'y' });
  p.push({ seq: 1, trace: 'a', from: 'x', to: 'y' });
  p.push({ seq: 2, trace: 'a', from: 'y', to: 'z' });
  c.advance(1000);
  assert.deepEqual(played, ['x>y@1000', 'y>z@1100']);
});
