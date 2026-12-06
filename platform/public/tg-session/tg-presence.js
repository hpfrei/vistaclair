/* The Mini App's sign of life (docs/miniapp-voice.md "Presence"). Every page of
   the Mini App (hub, session view, launch view) says POST api/presence {} right
   after boot and every 10 s while it is in the foreground, and ONE
   POST presence { away: true } when it hides, so the server knows whether the
   owner is looking at the Mini App (then the chat is not messaged about agent
   sessions, tg-hub.js).

   "In the foreground" = document.visibilityState is 'visible' and Telegram's
   WebApp.isActive is not false. Hidden / pagehide / Telegram's `deactivated` →
   one away post, the timer stops; visible / `activated` → a post at once, the
   timer restarts.

   UMD: window.VcTgPresence.create({ post(body) -> Promise, doc, win, tg,
   setInterval, clearInterval }) -> { start(), stop() }. */
(function (root) {
  'use strict';

  var EVERY_MS = 10000;

  function create(env) {
    var doc = env.doc || {}, win = env.win || null, tg = env.tg || null;
    var every = env.setInterval || setInterval, stopEvery = env.clearInterval || clearInterval;
    var timer = null;
    var started = false;
    var away = true;             // the server believes the page is away (nothing sent yet counts as away)

    function post(body) {
      try {
        var p = env.post(body);
        if (p && p.catch) p.catch(function () { /* the next tick tries again */ });
      } catch (e) { /* a presence post never breaks the page */ }
    }

    function visible() {
      return doc.visibilityState ? doc.visibilityState === 'visible' : !doc.hidden;
    }
    function active() { return !(tg && tg.isActive === false); }

    function beat() {
      if (!visible() || !active()) return;
      away = false;
      post({});
    }

    function stopTimer() {
      if (timer != null) { stopEvery(timer); timer = null; }
    }

    // Foreground again (or first start): a post at once, then every 10 s.
    function foreground(trustTg) {
      if (!started) return;
      if (!visible() || (!trustTg && !active())) return;
      stopTimer();
      away = false;
      post({});
      timer = every(beat, EVERY_MS);
    }

    // Background: one away post (not again for pagehide after hidden), no timer.
    function background() {
      if (!started) return;
      stopTimer();
      if (away) return;
      away = true;
      post({ away: true });
    }

    function onVisibility() { if (visible()) foreground(false); else background(); }
    function onActivated() { foreground(true); }

    function start() {
      if (started) return;
      started = true;
      if (doc.addEventListener) doc.addEventListener('visibilitychange', onVisibility);
      if (win && win.addEventListener) win.addEventListener('pagehide', background);
      if (tg && tg.onEvent) {
        try { tg.onEvent('deactivated', background); tg.onEvent('activated', onActivated); } catch (e) { /* an older Telegram client */ }
      }
      foreground(false);
    }

    function stop() {
      if (!started) return;
      stopTimer();
      if (doc.removeEventListener) doc.removeEventListener('visibilitychange', onVisibility);
      if (win && win.removeEventListener) win.removeEventListener('pagehide', background);
      if (tg && tg.offEvent) {
        try { tg.offEvent('deactivated', background); tg.offEvent('activated', onActivated); } catch (e) { /* optional */ }
      }
      started = false;
    }

    return { start: start, stop: stop };
  }

  var api = { create: create, EVERY_MS: EVERY_MS };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; return; }
  root.VcTgPresence = api;
})(typeof window !== 'undefined' ? window : globalThis);
