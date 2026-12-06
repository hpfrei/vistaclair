// Horst Map live player: plays the server's `horst:hop` signals on the Map in
// the order the server saw them (docs/horst-surfaces.md, "Map").
//
// A hop is { seq, trace, from, to, kind, at }: one step of a real path. Hops of
// one trace (a conversation, a job, a session) play one after another; different
// traces play side by side. When more than `maxQueue` hops are waiting, new ones
// are folded per edge (one animation with a ×n count) and the count is reported
// through onBacklog, so nothing is dropped silently. While paused (the tab is
// hidden or the Map is not on screen) nothing animates; hops are kept, and
// resume / catchUp plays what happened meanwhile compressed: each edge once,
// with its count.
//
// Pure logic: the DOM work is the injected animate / pulse, so this runs in node
// (platform/test/horst-map-play.test.js) as it runs in the page.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HorstMapPlay = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const AWAY_MAX = 1000;

  function createPlayer(opts) {
    const {
      animate,                    // ({ from, to, reverse, count, dur, trace, kind }) → void
      pulse,                      // (nodeId) → void
      edgeOf,                     // (from, to) → 'fwd' | 'rev' | null
      onBacklog = () => {},       // (foldedCount) → void: the badge
      now = () => Date.now(),
      setTimer = (fn, ms) => setTimeout(fn, ms),
      stepMs = 650,               // one hop's travel time
      maxQueue = 120,             // waiting animations before folding starts
    } = opts;

    let lastSeq = 0;
    let paused = false;
    let pending = 0;              // animations scheduled, not yet started
    const busyUntil = new Map();  // trace → time its chain is free again
    const folded = new Map();     // edgeKey → { hop, count }
    let foldedCount = 0;
    const away = [];              // hops that arrived while paused
    let awayExtra = 0;            // beyond AWAY_MAX: counted only

    function play(hop, count, dur) {
      const dir = hop.from ? edgeOf(hop.from, hop.to) : null;
      if (dir) {
        const fwd = dir === 'fwd';
        animate({ from: fwd ? hop.from : hop.to, to: fwd ? hop.to : hop.from, reverse: !fwd, count, dur, trace: hop.trace, kind: hop.kind });
      } else if (hop.from) {
        pulse(hop.from);
      }
      // the target lights up as the signal arrives
      setTimer(() => pulse(hop.to), dir ? dur : 0);
    }

    function flushFolded() {
      if (!folded.size || pending > maxQueue / 2) return;
      const all = [...folded.values()];
      folded.clear();
      foldedCount = 0;
      onBacklog(0);
      all.forEach(({ hop, count }, i) => schedule(hop, count, i * 40));
    }

    function schedule(hop, count, extraDelay = 0) {
      const t = now();
      const free = busyUntil.get(hop.trace) || 0;
      const start = Math.max(t + extraDelay, free);
      busyUntil.set(hop.trace, start + stepMs);
      pending++;
      setTimer(() => {
        pending--;
        if (busyUntil.get(hop.trace) <= now()) busyUntil.delete(hop.trace);
        if (!paused) play(hop, count, stepMs);
        flushFolded();
      }, start - t);
    }

    function fold(hop, count = 1) {
      const key = `${hop.from || ''}>${hop.to}`;
      const f = folded.get(key);
      if (f) f.count += count; else folded.set(key, { hop, count });
      foldedCount += count;
      onBacklog(foldedCount);
    }

    function push(hop) {
      if (!hop || typeof hop.to !== 'string') return;
      if (paused) {
        // lastSeq stays where the pause began, so resume can ask the server
        // for everything after it and merge this buffer in
        if (away.length < AWAY_MAX) away.push(hop); else awayExtra++;
        return;
      }
      if (Number.isFinite(hop.seq)) {
        if (hop.seq <= lastSeq) return; // already seen (a catch-up overlapping the live feed)
        lastSeq = hop.seq;
      }
      if (pending >= maxQueue) fold(hop);
      else schedule(hop, 1);
    }

    // Play a set of hops compressed: each edge once, with its count.
    function catchUp(hops) {
      const groups = new Map();
      let total = 0;
      for (const h of hops || []) {
        if (!h || typeof h.to !== 'string') continue;
        if (Number.isFinite(h.seq)) {
          if (h.seq <= lastSeq) continue;
          lastSeq = h.seq;
        }
        total++;
        const key = `${h.from || ''}>${h.to}`;
        const g = groups.get(key);
        if (g) g.count++; else groups.set(key, { hop: h, count: 1 });
      }
      let i = 0;
      for (const { hop, count } of groups.values()) {
        setTimer(() => { if (!paused) play(hop, count, stepMs); }, i++ * 50);
      }
      return { hops: total, edges: groups.size };
    }

    function pause() { paused = true; }

    // Back on screen: what arrived while away (plus `fetched`, the server's
    // ring after lastSeq) plays compressed, never as a long replay.
    function resume(fetched) {
      paused = false;
      const held = away.splice(0);
      const extra = awayExtra;
      awayExtra = 0;
      const merged = new Map();
      for (const h of [...(fetched || []), ...held]) {
        if (h && typeof h.to === 'string') merged.set(Number.isFinite(h.seq) ? h.seq : `x${merged.size}`, h);
      }
      const sorted = [...merged.values()].sort((a, b) => (a.seq || 0) - (b.seq || 0));
      const r = catchUp(sorted);
      return { hops: r.hops + extra, edges: r.edges };
    }

    return {
      push, catchUp, pause, resume,
      get lastSeq() { return lastSeq; },
      set lastSeq(v) { if (Number.isFinite(v) && v > lastSeq) lastSeq = v; },
      get paused() { return paused; },
      get pending() { return pending; },
      get folded() { return foldedCount; },
    };
  }

  return { createPlayer };
});
