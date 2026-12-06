/* The CLI-session Mini App as a live voice client of core's voice middleman
   (docs/miniapp-voice.md). Views inside #voice of index.html (the hub, the
   home page, is tg-session.js; a tap on its card opens a session view here):

   - launch  ?launch=<proposalId>: a `session.launch` card (app, mode, model,
             the request verbatim) and ONE big "Start with voice" button. Its
             tap is the user gesture that unlocks audio (one AudioContext, one
             <audio>), asks for the microphone, keeps the screen awake, and
             then approves the card with the version shown; the page polls the
             launch until it names the session, then opens the voice view.
   - voice   ?voice=<sessId>[&app=<name>] (or ?run=<runId>): the panel (mic,
             Hush, the speaking line, the pending question with option buttons,
             a text input, open requests, the lane newest first) over an SSE
             stream (api/voice/stream with a ticket from api/voice/ticket): the
             stream IS the voice client, ONE session per stream. It is opened
             when the view opens (voice off there -> voice/on at once, no tap)
             and closed when the webview hides or the view is left (close(),
             openVoice of another session): the session stays on in text mode,
             its lines land in its lane. Leaving never posts voice/off. A run
             adds a workers strip (from the voice state) and a follow toggle
             (run/:id/bind | unbind); a run without a session (paused, exited)
             shows its state and a Resume button until the hub item has one.

   The panel's logic is core's (public/voice-panel.js, VcVoicePure, served at
   core/voice-panel.js): the play queue, the mic model, the lane, the ask view,
   the session mode. Here: the transport, the audio / mic / keep-awake plumbing
   of a phone webview, and the DOM. All server text goes in as textContent.

   UMD: the pure helpers and create(env) are exported for
   test/tg-voice.test.js; in the page it is window.VcTgVoice. */
(function (root) {
  'use strict';

  // ---------------------------------------------------------------- pure ----

  var LAUNCH_POLL_MS = 1000;
  var LAUNCH_WAIT_MS = 3 * 60 * 1000;
  var RECONNECT_MAX_MS = 15000;

  // Why this webview cannot record, or ''.
  function micSupport(nav, win) {
    if (!nav || !nav.mediaDevices || typeof nav.mediaDevices.getUserMedia !== 'function') {
      return win && win.isSecureContext === false ? 'not a secure (https) page' : 'no getUserMedia in this webview';
    }
    if (!win || typeof win.MediaRecorder === 'undefined') return 'no MediaRecorder in this webview';
    return '';
  }

  // getUserMedia's rejection → { state: 'denied' | 'unsupported' | 'error', reason }.
  function micFailure(err) {
    var name = (err && err.name) || '';
    var msg = (err && err.message) || String(err || '');
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') return { state: 'denied', reason: msg || name };
    if (name === 'NotFoundError' || name === 'NotSupportedError' || name === 'TypeError') return { state: 'unsupported', reason: msg || name };
    return { state: 'error', reason: (name ? name + ': ' : '') + msg };
  }

  // The Screen Wake Lock API when the webview has it, else the muted inline video.
  function keepAwakePlan(nav) {
    return nav && nav.wakeLock && typeof nav.wakeLock.request === 'function' ? 'api' : 'video';
  }

  // The one diagnostics line the owner reads on the phone.
  function diagText(d) {
    var mic = 'mic ' + (d.mic || 'not asked') + (d.micWhy ? ' (' + d.micWhy + ')' : '');
    var audio = 'audio ' + (d.audio || 'locked');
    var wake = 'wake lock ' + ({ api: 'api', video: 'video fallback', none: 'none', off: 'off' }[d.wake] || 'off') + (d.wakeWhy ? ' (' + d.wakeWhy + ')' : '');
    var stream = 'stream ' + (d.stream || 'closed') + (d.mode ? ' · ' + d.mode + ' mode' : '');
    return [mic, audio, wake, stream].join(' · ');
  }

  // GET launch/:id → what the launch view shows.
  //   phase: start (the button) | waiting | started (result.sessId) | closed (decided otherwise)
  function launchPhase(v) {
    if (!v) return { phase: 'closed', text: 'This request is not available.' };
    if (v.result && v.result.sessId) return { phase: 'started', text: 'The voice session is running.', sessId: v.result.sessId };
    if (v.status === 'pending') return { phase: 'start', text: '' };
    if (v.status === 'approved' || v.status === 'executing') return { phase: 'waiting', text: 'Starting the session…' };
    if (v.status === 'failed') return { phase: 'closed', text: 'The session did not start' + (v.error ? ': ' + v.error : '.') };
    if (v.status === 'executed') return { phase: 'closed', text: 'Started, but no session id came back' + (v.error ? ': ' + v.error : '.') };
    return { phase: 'closed', text: 'This request was ' + String(v.status || 'closed') + (v.error ? ': ' + v.error : '.') };
  }

  // A refused approve → the line the owner reads.
  function approveError(err) {
    if (err && err.status === 409) return 'This request changed after it was shown here. The card below is the current version: check it and start again.';
    if (err && err.status === 404) return 'This request no longer exists.';
    return 'Could not start: ' + ((err && err.message) || 'unknown error');
  }

  // The utterance's Content-Type: the recording's own container (iOS: audio/mp4), never empty.
  function recordingType(blobType, recType) {
    var t = String(blobType || recType || '').split(';')[0].trim().toLowerCase();
    return /^(audio|video)\/[a-z0-9.+-]+$/.test(t) ? t : 'audio/webm';
  }

  function utterancePath(sessId, lang) {
    var q = 'sessId=' + encodeURIComponent(sessId);
    var l = String(lang || '').slice(0, 2).toLowerCase();
    if (/^[a-z]{2}$/.test(l)) q += '&language=' + l;
    return 'voice/utterance?' + q;
  }

  // ------------------------------------------------------------ controller ----

  // env: { doc, win, nav, tg, app ({ api, raw }), EventSource, P (VcVoicePure),
  //        pickMime?(isSupported), mount (element), videoSrc, setUrl?(query),
  //        setStatus?(cls, text), title?(text), onOpen?(sessId, appName), setTimeout?, setInterval?, clearTimeout?, now? }
  function create(env) {
    var doc = env.doc, win = env.win || {}, nav = env.nav || {}, tg = env.tg || null, app = env.app, P = env.P;
    var later = env.setTimeout || setTimeout, cancelLater = env.clearTimeout || clearTimeout;
    var every = env.setInterval || setInterval, stopEvery = env.clearInterval || clearInterval;
    var now = env.now || function () { return Date.now(); };
    var mount = env.mount;

    function el(tag, cls, text) {
      var e = doc.createElement(tag);
      if (cls) e.className = cls;
      if (text != null) e.textContent = String(text);
      return e;
    }
    function btn(cls, text, onClick) {
      var b = el('button', cls, text);
      b.type = 'button';
      b.addEventListener('click', onClick);
      return b;
    }
    function tgTry(fn) { try { if (tg) fn(tg); } catch (e) { /* an older Telegram client */ } }

    var diag = { mic: 'not asked', micWhy: '', audio: 'locked', wake: 'off', wakeWhy: '', stream: 'closed', mode: '' };
    var sessId = null;
    var appName = '';
    var live = false;            // the owner started voice here (a gesture ran): keep awake, closing confirmation
    var hidden = !!doc.hidden;
    var diagEl = null;
    var onDiag = function () { if (diagEl) diagEl.textContent = diagText(diag); };

    // ---- audio out: one AudioContext and one <audio>, unlocked by a tap ----
    var audio = {
      ctx: null, el: null, unlocked: false, cancel: null,
      unlock: function () {
        try {
          var AC = win.AudioContext || win.webkitAudioContext;
          if (!this.ctx && AC) this.ctx = new AC();
          if (this.ctx) {
            if (this.ctx.resume) { var r = this.ctx.resume(); if (r && r.catch) r.catch(function () {}); }
            var b = this.ctx.createBuffer(1, Math.ceil(this.ctx.sampleRate * 0.05), this.ctx.sampleRate);
            var s = this.ctx.createBufferSource();
            s.buffer = b; s.connect(this.ctx.destination); s.start();
          }
          if (!this.el) { this.el = doc.createElement('audio'); this.el.preload = 'auto'; this.el.setAttribute('playsinline', ''); }
          var url = win.URL.createObjectURL(new win.Blob([P.silentWav(50)], { type: 'audio/wav' }));
          var done = function () { try { win.URL.revokeObjectURL(url); } catch (e) { /* gone */ } };
          this.el.onended = done; this.el.onerror = done;
          this.el.src = url;
          var p = this.el.play();
          if (p && p.catch) p.catch(function () {});
          this.unlocked = true;
          diag.audio = 'unlocked';
        } catch (e) {
          diag.audio = 'failed (' + (e && e.message || e) + ')';
        }
        onDiag();
      },
      play: function (chunk) {
        var self = this;
        if (!self.el) return Promise.reject(new Error('audio not unlocked'));
        var bin = win.atob(String(chunk.audio || ''));
        var bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        var url = win.URL.createObjectURL(new win.Blob([bytes], { type: chunk.mimeType || 'audio/mpeg' }));
        return new Promise(function (resolve) {
          var done = function () { self.cancel = null; self.el.onended = self.el.onerror = null; try { win.URL.revokeObjectURL(url); } catch (e) { /* gone */ } resolve(); };
          self.cancel = done;
          self.el.onended = done; self.el.onerror = done;
          self.el.src = url;
          var p = self.el.play();
          if (p && p.catch) {
            p.catch(function (e) {
              if (e && e.name === 'NotAllowedError') { self.unlocked = false; diag.audio = 'locked (play refused)'; onDiag(); render(); }
              done();
            });
          }
        });
      },
      stop: function () { try { if (this.el) this.el.pause(); } catch (e) { /* gone */ } if (this.cancel) this.cancel(); },
      // voice:tick: 120 ms, 660 Hz, faded (as the dashboard panel).
      tick: function () {
        if (!this.ctx) return;
        try {
          var c = this.ctx, t = c.currentTime;
          var o = c.createOscillator(), g = c.createGain();
          o.type = 'sine'; o.frequency.value = 660;
          g.gain.setValueAtTime(0.0001, t);
          g.gain.exponentialRampToValueAtTime(0.15, t + 0.02);
          g.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
          o.connect(g); g.connect(c.destination);
          o.start(t); o.stop(t + 0.13);
        } catch (e) { /* no tick */ }
      },
    };
    var queue = P.createPlayQueue(audio, function () { renderLive(); });

    // ---- keep the phone awake while voice is live ----
    var wake = {
      wanted: false, lock: null, video: null,
      // In the Start tap: the API when there is one (a refusal falls back to the video), else the video now.
      start: function () {
        if (this.wanted && (this.lock || this.video)) return;
        this.wanted = true;
        if (keepAwakePlan(nav) === 'api') this.request();
        else this.startVideo('no Wake Lock API');
      },
      request: function () {
        var self = this;
        var p;
        try { p = nav.wakeLock.request('screen'); } catch (e) { return self.startVideo('request threw: ' + (e && e.message || e)); }
        Promise.resolve(p).then(function (lock) {
          if (!self.wanted) { try { lock.release(); } catch (e) { /* gone */ } return; }
          self.lock = lock;
          diag.wake = 'api'; diag.wakeWhy = '';
          onDiag();
          if (lock && lock.addEventListener) lock.addEventListener('release', function () { if (self.lock === lock) self.lock = null; });
        }, function (e) {
          self.startVideo('api refused: ' + (e && (e.name || e.message) || e));
        });
      },
      startVideo: function (why) {
        try {
          if (!this.video) {
            var v = doc.createElement('video');
            v.muted = true; v.loop = true; v.playsInline = true;
            v.setAttribute('muted', ''); v.setAttribute('playsinline', ''); v.setAttribute('webkit-playsinline', ''); v.setAttribute('loop', '');
            v.setAttribute('aria-hidden', 'true');
            v.className = 'keep-awake';
            v.src = env.videoSrc || 'keep-awake.mp4';
            doc.body.appendChild(v);
            this.video = v;
          }
          var p = this.video.play();
          diag.wake = 'video'; diag.wakeWhy = why || '';
          if (p && p.catch) p.catch(function (e) { diag.wake = 'none'; diag.wakeWhy = 'video refused: ' + (e && (e.name || e.message) || e); onDiag(); });
        } catch (e) {
          diag.wake = 'none'; diag.wakeWhy = 'video failed: ' + (e && e.message || e);
        }
        onDiag();
      },
      // Hidden: the browser drops a screen lock anyway; let go of it here too (not every webview fires 'release').
      pause: function () {
        if (this.lock) { try { this.lock.release(); } catch (e) { /* gone */ } this.lock = null; }
      },
      // Back in the foreground: ask again.
      resume: function () {
        if (!this.wanted) return;
        if (this.video) { var p = this.video.play(); if (p && p.catch) p.catch(function () {}); }
        else if (!this.lock && keepAwakePlan(nav) === 'api') this.request();
      },
      stop: function () {
        this.wanted = false;
        if (this.lock) { try { this.lock.release(); } catch (e) { /* gone */ } this.lock = null; }
        if (this.video) { try { this.video.pause(); this.video.remove(); } catch (e) { /* gone */ } this.video = null; }
        diag.wake = 'off'; diag.wakeWhy = '';
        onDiag();
      },
    };

    // ---- the gesture: everything a phone webview only allows inside a tap ----
    // Synchronous up to getUserMedia's call; → a Promise of the mic outcome.
    function gesture() {
      audio.unlock();
      var micP = askMic();
      goLive();
      return micP;
    }

    // Keep-awake and the closing confirmation, from a tap or the automatic voice/on.
    function goLive() {
      wake.start();
      live = true;
      tgTry(function (t) { t.expand(); });
      tgTry(function (t) { t.disableVerticalSwipes && t.disableVerticalSwipes(); });
      tgTry(function (t) { t.enableClosingConfirmation && t.enableClosingConfirmation(); });
    }

    // A tap that opens a session (a hub card): the audio unlock and keep-awake, no microphone prompt.
    function unlock() {
      audio.unlock();
      goLive();
    }

    // The permission prompt; the tracks are released at once (each tap to talk opens its own).
    function askMic() {
      var why = micSupport(nav, win);
      if (why) { diag.mic = 'unsupported'; diag.micWhy = why; onDiag(); return Promise.resolve(false); }
      var p;
      try { p = nav.mediaDevices.getUserMedia({ audio: true }); } catch (e) { p = Promise.reject(e); }
      return Promise.resolve(p).then(function (stream) {
        try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* none */ }
        diag.mic = 'granted'; diag.micWhy = '';
        onDiag();
        return true;
      }, function (e) {
        var f = micFailure(e);
        diag.mic = f.state; diag.micWhy = f.reason;
        onDiag();
        return false;
      });
    }

    function releaseLive() {
      live = false;
      wake.stop();
      tgTry(function (t) { t.disableClosingConfirmation && t.disableClosingConfirmation(); });
    }

    // ---- the stream (the voice client) ----
    var es = null, retryMs = 1000, retryTimer = null, connecting = false;
    var epoch = 0;               // bumped when a session view is left: a ticket asked for the old one is dropped

    function connect() {
      if (!sessId || hidden || es || connecting) return;
      connecting = true;
      var my = epoch, id = sessId;
      diag.stream = 'connecting'; onDiag();
      app.api('voice/ticket', { method: 'POST', body: { sessId: id } }).then(function (t) {
        if (my !== epoch) return;
        connecting = false;
        if (!sessId || hidden || es) return;
        var src = new env.EventSource('api/voice/stream?sessId=' + encodeURIComponent(id) + '&k=' + encodeURIComponent(t.k));
        es = src;
        src.onopen = function () { if (es !== src) return; retryMs = 1000; diag.stream = 'connected'; onDiag(); };
        src.onmessage = function (e) {
          if (es !== src) return;
          var msg;
          try { msg = JSON.parse(e.data); } catch (err) { return; }
          handle(msg);
        };
        src.onerror = function () {
          if (es !== src) return;
          // CLOSED (2): a 401 after the ticket expired, a 503, … → a new ticket. Else the browser retries.
          if (src.readyState === 2) { closeStream(); retry(); } else { diag.stream = 'reconnecting'; onDiag(); }
        };
      }, function (e) {
        if (my !== epoch) return;
        connecting = false;
        diag.stream = 'failed (' + (e && e.message || e) + ')';
        onDiag();
        if (!e || e.status !== 503) retry();
      });
    }
    function retry() {
      if (retryTimer || !sessId || hidden) return;
      retryTimer = later(function () { retryTimer = null; connect(); }, retryMs);
      retryMs = Math.min(RECONNECT_MAX_MS, retryMs * 2);
    }
    function closeStream() {
      if (retryTimer) { cancelLater(retryTimer); retryTimer = null; }
      if (es) { try { es.close(); } catch (e) { /* gone */ } es = null; }
      diag.stream = 'closed'; diag.mode = '';
      onDiag();
    }

    // ---- the model (core's) ----
    var model = P.emptyModel();
    var mic = new P.MicModel(micSupport(nav, win));
    var rec = null;
    var note = '';
    var sess = function () { return model.sessions.get(sessId) || null; };

    function handle(msg) {
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'voice:state') {
        var before = sess();
        model = P.applyState(model, msg);
        var s = sess();
        if (s) {
          diag.mode = s.mode || '';
          queue.setGen(s.gen);
          // The audio left this client (off, or taken by another window): stop.
          if (before && before.client === 'you' && s.client !== 'you') { queue.reset(); audio.stop(); }
          if (!s.on && rec) discard();
        }
        onDiag();
        render();
        if (!autoOnDone && es && model.available) autoOn();
      } else if (msg.type === 'voice:lane') {
        P.applyLane(model, msg);
        renderLive();
      } else if (msg.type === 'voice:say') {
        if (msg.sessId === sessId) queue.push(msg);
      } else if (msg.type === 'voice:tick') {
        if (msg.sessId === sessId) audio.tick();
      } else if (msg.type === 'voice:flush') {
        if (msg.sessId === sessId) queue.flush(msg.gen);
      } else if (msg.type === 'voice:error') {
        if (!msg.sessId || msg.sessId === sessId) setNote(String(msg.error || 'Voice failed'));
      }
    }

    // ---- actions ----
    function post(path, body) {
      return app.api(path, { method: 'POST', body: body });
    }
    function setNote(t) { note = t || ''; if (V.note) { V.note.textContent = note; V.note.hidden = !note; } }

    // Opening a session view turns its voice on at once (no tap): the stream is open, so it becomes the audio client.
    // Once per view: after an explicit Off the session stays off. A refusal leaves the "Turn voice on" button.
    var autoOnDone = false;
    function autoOn() {
      autoOnDone = true;
      var s = sess();
      if (s && s.on) return;
      goLive();
      post('voice/on', { sessId: sessId }).then(function () { setNote(''); }, function (e) { setNote((e && e.message) || 'Could not turn voice on'); });
    }

    function turnOn() {
      gesture();
      post('voice/on', { sessId: sessId }).then(function () { setNote(''); }, function (e) { setNote(e.message); });
      if (!es) connect();
    }
    function turnOff() {
      discard();
      queue.reset();
      audio.stop();
      releaseLive();
      post('voice/off', { sessId: sessId }).catch(function (e) { setNote(e.message); });
    }
    var followBusy = false;
    function followClick() {
      if (!item || item.kind !== 'run' || !item.runId || followBusy) return;
      var it = item, want = !it.followed;
      followBusy = true;
      renderRun();
      post('run/' + encodeURIComponent(it.runId) + (want ? '/bind' : '/unbind'), {}).then(function () {
        it.followed = want;
        setNote('');
      }, function (e) { setNote((e && e.message) || 'Could not change that'); }).then(function () { followBusy = false; renderRun(); });
    }
    function bargeIn() {
      queue.bargeIn();
      audio.stop();
      post('voice/bargein', { sessId: sessId }).catch(function () {});
    }
    function sendText(text) {
      var m = P.textMessage(sessId, text);
      if (!m) return false;
      post('voice/text', { sessId: sessId, text: m.text }).then(function () { setNote(''); }, function (e) { setNote(e.message); });
      return true;
    }

    // Tap to talk: each recording opens the mic in its own tap and releases it after.
    function micClick() {
      var v = mic.view();
      if (v.disabled) return;
      if (rec) { finish(); return; }
      bargeIn();
      var why = micSupport(nav, win);
      if (why) { mic.done('Mic unavailable: ' + why); renderMic(); return; }
      var r = { stream: null, mr: null, chunks: [], timer: null, t0: now(), cancelled: false };
      rec = r;
      mic.start();
      renderMic();
      var p;
      try { p = nav.mediaDevices.getUserMedia({ audio: true }); } catch (e) { p = Promise.reject(e); }
      Promise.resolve(p).then(function (stream) {
        r.stream = stream;
        diag.mic = 'granted'; diag.micWhy = ''; onDiag();
        if (r.cancelled || rec !== r) { stopTracks(r); return; }
        var mime = env.pickMime ? env.pickMime(function (m) { return win.MediaRecorder.isTypeSupported ? win.MediaRecorder.isTypeSupported(m) : false; }) : '';
        r.mr = new win.MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
        r.mr.ondataavailable = function (e) { if (e.data && e.data.size) r.chunks.push(e.data); };
        r.mr.start();
        r.timer = every(function () { mic.tick(now() - r.t0); renderMic(); }, 250);
      }, function (e) {
        var f = micFailure(e);
        diag.mic = f.state; diag.micWhy = f.reason; onDiag();
        if (rec === r) rec = null;
        mic.done(f.state === 'denied' ? 'Microphone access was denied' : 'Could not start recording: ' + f.reason);
        renderMic();
      });
    }
    function stopTracks(r) {
      if (r.timer) { stopEvery(r.timer); r.timer = null; }
      try { if (r.stream) r.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* gone */ }
    }
    function discard() {
      var r = rec;
      if (!r) return;
      rec = null;
      r.cancelled = true;
      try { if (r.mr && r.mr.state !== 'inactive') { r.mr.onstop = function () {}; r.mr.stop(); } } catch (e) { /* gone */ }
      stopTracks(r);
      mic.done('Recording discarded');
      renderMic();
    }
    function finish() {
      var r = rec;
      rec = null;
      if (!r.mr) { r.cancelled = true; stopTracks(r); mic.done(''); renderMic(); return; }
      mic.transcribing();
      renderMic();
      new Promise(function (resolve) {
        r.mr.onstop = function () { resolve(); };
        try { r.mr.stop(); } catch (e) { resolve(); }
      }).then(function () {
        stopTracks(r);
        var type = recordingType(r.chunks[0] && r.chunks[0].type, r.mr.mimeType);
        var blob = new win.Blob(r.chunks, { type: type });
        return app.raw(utterancePath(sessId, nav.language), blob, type);
      }).then(function (body) {
        mic.done(body && body.fast === 'stop' ? 'Stopped' : body && body.fast === 'pause' ? 'Paused the run' : body && body.text === '' ? 'Nothing heard' : '');
        renderMic();
      }, function (e) {
        mic.done('Voice failed: ' + (e && e.message || e));
        renderMic();
      });
    }

    // ---- the foreground ----
    function onHidden() {
      if (hidden) return;
      hidden = true;
      discard();
      queue.reset();
      audio.stop();
      closeStream();      // the server detaches → text mode while away
      wake.pause();
    }
    function onVisible() {
      if (!hidden) return;
      hidden = false;
      if (live) wake.resume();
      if (sessId) connect();
    }
    doc.addEventListener('visibilitychange', function () { if (doc.hidden) onHidden(); else onVisible(); });
    if (win.addEventListener) {
      win.addEventListener('pagehide', onHidden);
      win.addEventListener('pageshow', function () { if (!doc.hidden) onVisible(); });
    }

    // ---- DOM ----
    var V = {};
    function clear() { mount.replaceChildren(); V = {}; }

    function buildVoice() {
      clear();
      V.head = el('div', 'tv-head');
      V.title = el('span', 'tv-title');
      V.off = btn('tv-off small ghost', 'Off', turnOff);
      V.head.append(V.title, V.off);
      V.run = el('div', 'tv-run');
      V.follow = btn('tv-follow small ghost', '📌 Follow in chat', followClick);
      V.workers = el('div', 'tv-workers');
      V.run.append(V.follow, V.workers);
      V.run.hidden = true;
      diagEl = el('div', 'tv-diag');
      V.status = el('div', 'tv-status');
      V.action = btn('tv-action', '', turnOn);
      V.micWrap = el('div', 'tv-mic-wrap');
      V.mic = btn('tv-mic', 'Tap to talk', micClick);
      V.micCancel = btn('tv-mic-cancel', '✕', discard);
      V.micCancel.title = 'Discard the recording';
      V.micWrap.append(V.mic, V.micCancel);
      V.micNote = el('div', 'tv-note');
      V.speaker = el('div', 'tv-speaker');
      V.speakText = el('span', 'tv-speak-text');
      V.hush = btn('tv-hush', 'Hush', bargeIn);
      V.speaker.append(V.speakText, V.hush);
      V.ask = el('div', 'tv-ask');
      V.form = el('form', 'tv-text');
      V.input = el('input', 'tv-text-in');
      V.input.type = 'text';
      V.input.maxLength = P.TEXT_MAX;
      V.input.placeholder = 'Type to the middleman…';
      V.input.setAttribute('enterkeyhint', 'send');
      V.input.setAttribute('aria-label', 'Type to the voice middleman');
      V.send = el('button', 'tv-text-send', 'Send');
      V.send.type = 'submit';
      V.form.append(V.input, V.send);
      V.form.addEventListener('submit', function (e) {
        e.preventDefault();
        if (sendText(V.input.value)) V.input.value = '';
      });
      V.note = el('div', 'tv-note tv-err');
      V.hb = el('div', 'tv-hb');
      V.reqs = el('div', 'tv-reqs');
      V.lane = el('div', 'tv-lane');
      mount.append(V.head, V.run, diagEl, V.status, V.action, V.micWrap, V.micNote, V.speaker, V.ask, V.form, V.note, V.hb, V.reqs, V.lane);
      setNote(note);
      onDiag();
      render();
    }

    function render() {
      if (!V.mic) return;
      var s = sess();
      V.title.textContent = '🎧 Voice · ' + (appName || 'session');
      renderRun();
      var mode = !model.answered ? { mode: 'connecting', text: 'Connecting…' } : P.sessionMode(model, s, { audioUnlocked: audio.unlocked });
      var m = mode.mode;
      V.status.textContent = m === 'connecting' ? mode.text : m === 'unavailable' ? mode.text : m === 'off' ? 'Voice is off for this session.' : '';
      V.status.hidden = !V.status.textContent;
      V.action.textContent = m === 'off' ? '🎧 Turn voice on' : mode.text;
      V.action.hidden = !(m === 'off' || m === 'resume');
      V.off.hidden = !(s && s.on);
      V.micWrap.hidden = m !== 'live';
      var typing = !!(s && s.on);
      V.form.hidden = !typing;
      V.input.disabled = !typing; V.send.disabled = !typing;
      renderMic();
      renderLive();
    }

    // A run: the follow toggle and the workers strip (the voice state's `workers`).
    function renderRun() {
      if (!V.run) return;
      var it = item && item.kind === 'run' ? item : null;
      V.run.hidden = !it;
      if (!it) return;
      V.follow.textContent = it.followed ? 'Unfollow' : '📌 Follow in chat';
      V.follow.disabled = followBusy;
      var s = sess();
      var list = (s && s.workers) || [];
      var sig = JSON.stringify(list);
      if (sig === V.wSig) return;
      V.wSig = sig;
      V.workers.hidden = !list.length;
      V.workers.replaceChildren.apply(V.workers, list.map(function (w) {
        var row = el('div', 'tv-worker');
        var st = String((w && w.state) || 'unknown').toLowerCase().replace(/[^a-z-]/g, '');
        row.append(el('span', 'tv-dot st-' + (st || 'unknown')), el('span', 'tv-w-name', (w && w.name) || 'worker'));
        if (w && w.remote) row.append(el('span', 'tv-chip', 'remote'));
        if (w && w.agy) row.append(el('span', 'tv-chip', 'agy'));
        row.title = String((w && w.state) || '');
        if (w && w.doing) row.append(el('span', 'tv-w-doing', w.doing));
        return row;
      }));
    }

    function renderMic() {
      if (!V.mic) return;
      var v = mic.view();
      V.mic.textContent = v.kind === 'idle' ? '🎙 Tap to talk' : v.label;
      V.mic.disabled = v.disabled;
      V.mic.dataset.kind = v.kind;
      V.micCancel.hidden = !v.cancel;
      V.micNote.textContent = mic.note || '';
      V.micNote.hidden = !mic.note;
    }

    function renderLive() {
      if (!V.mic) return;
      var s = sess();
      var t = now();
      var isLive = !!(s && s.on && s.client === 'you');
      V.speaker.hidden = !isLive;
      V.speakText.textContent = P.speakerText(queue);
      V.hush.disabled = !(queue.speaking() || queue.size());
      V.hb.textContent = s && s.on ? P.heartbeatText(s.heartbeat, t) : '';
      V.hb.hidden = !V.hb.textContent;

      var ask = s ? P.askView(s.pendingAsk) : null;
      V.ask.hidden = !ask;
      // Rebuilt only when the question changes: a tap must not land on a replaced button.
      var sig = ask ? JSON.stringify(ask) : '';
      if (!ask) V.askSig = '';
      if (ask && sig !== V.askSig) {
        V.askSig = sig;
        var kids = [el('div', 'tv-ask-title', ask.title)];
        ask.questions.forEach(function (q) {
          if (q.text) kids.push(el('div', 'tv-ask-q', q.text));
          if (q.options.length) {
            var row = el('div', 'tv-ask-opts');
            // An option is answered as the owner's typed words: only an owner utterance answers (the middleman does).
            q.options.forEach(function (o) { row.append(btn('tv-opt', o, function () { sendText(o); })); });
            kids.push(row);
          }
        });
        kids.push(el('div', 'tv-ask-hint', 'tap an option, or answer by voice or text'));
        V.ask.replaceChildren.apply(V.ask, kids);
      }

      var open = ((s && s.ledger) || []).filter(function (x) { return x.state === 'open' || !x.state; });
      V.reqs.hidden = !open.length;
      V.reqs.replaceChildren.apply(V.reqs, (open.length ? [el('div', 'tv-sub', 'Open requests')] : []).concat(open.map(function (x) {
        var it = P.ledgerItem(x, t);
        var row = el('div', 'tv-req');
        row.append(el('span', 'tv-req-text', it.text), el('span', 'tv-req-st', it.status));
        return row;
      })));

      var lane = P.laneOrder(s ? s.lane : []);
      V.lane.replaceChildren.apply(V.lane, (lane.length ? [el('div', 'tv-sub', 'Lane')] : []).concat(lane.map(function (e) {
        var it = P.laneItem(e);
        var row = el('div', 'tv-lane-row k-' + it.kind);
        row.title = it.label;
        row.append(el('span', 'tv-ic', it.icon), el('span', 'tv-lane-text', it.text));
        if (it.ms) row.append(el('span', 'tv-ms', it.ms));
        return row;
      })));
    }

    // ---- views ----
    var item = null;             // the hub item in view (a run's follow state and workers), or null
    var pausedView = false;      // a run without a session: its state and Resume

    // Leaves the session in view: recording discarded, queue emptied, stream closed (the server detaches, so the
    // session stays on in text mode). NEVER voice/off: that is the Off button only.
    function leave() {
      discard();
      queue.reset();
      audio.stop();
      epoch++;
      connecting = false;
      closeStream();
      retryMs = 1000;
      model = P.emptyModel();
      mic.done('');
    }

    // Back to the hub, or away: leave() and let go of keep-awake. The audio element stays unlocked.
    function close() {
      leave();
      sessId = null;
      item = null;
      pausedView = false;
      releaseLive();
    }

    // opts: { noUrl (the page set the URL itself), item (the hub item) }. Another session in view is left first.
    function openVoice(id, name, opts) {
      opts = opts || {};
      leave();
      pausedView = false;
      sessId = String(id);
      appName = name || '';
      item = opts.item || null;
      autoOnDone = false;
      note = '';
      followBusy = false;
      if (env.setUrl && !opts.noUrl) env.setUrl('voice=' + encodeURIComponent(sessId) + (appName ? '&app=' + encodeURIComponent(appName) : ''));
      if (env.title) env.title('Voice · ' + (appName || 'session'));
      if (env.onOpen) env.onOpen(sessId, appName);
      buildVoice();
      connect();
    }

    // A hub item of kind run: its session view, or (no session: paused, exited) its state with Resume.
    function openRun(it) {
      if (it && it.sessId) openVoice(it.sessId, it.app || it.title || '', { noUrl: true, item: it });
      else openPaused(it);
    }

    var P_ = {};
    function openPaused(it) {
      leave();
      sessId = null;
      item = it;
      pausedView = true;
      clear();
      P_ = {};
      P_.box = el('div', 'tv-launch');
      P_.msg = el('div', 'tv-launch-msg');
      P_.resume = btn('tv-action', '▶ Resume', resumeClick);
      P_.note = el('div', 'tv-note tv-err');
      P_.note.hidden = true;
      P_.box.append(P_.msg, P_.resume, P_.note);
      mount.append(P_.box);
      renderPaused();
    }
    function renderPaused() {
      if (!P_.msg || !item) return;
      P_.msg.textContent = 'This run is ' + String(item.state || 'not running') + '.';
      P_.resume.hidden = item.state === 'pausing';
      P_.resume.disabled = !!P_.busy;
    }
    function resumeClick() {
      if (!item || !item.runId || P_.busy) return;
      P_.busy = true;
      P_.note.hidden = true;
      renderPaused();
      post('run/' + encodeURIComponent(item.runId) + '/resume', {}).then(function () {
        P_.msg.textContent = 'Resuming…';
      }, function (e) {
        P_.note.textContent = (e && e.message) || 'Could not resume';
        P_.note.hidden = false;
      }).then(function () { P_.busy = false; if (pausedView) renderPaused(); });
    }

    // The hub's current item for what is in view (every few seconds): follow state, state, and a run that
    // got (or changed) its session.
    function setItem(it) {
      if (!it) return;
      if (it.kind === 'run') {
        if (pausedView) { if (it.sessId) openRun(it); else { item = it; renderPaused(); } return; }
        if (!it.sessId && sessId) { openPaused(it); return; }
        if (it.sessId && sessId && it.sessId !== sessId) { openRun(it); return; }
      }
      item = it;
      renderRun();
    }

    var L = {};
    function buildLaunch() {
      clear();
      L = {};
      L.box = el('div', 'tv-launch');
      L.head = el('div', 'tv-title', '🎧 Voice session');
      L.meta = el('div', 'tv-meta');
      L.reqLabel = el('div', 'tv-sub', 'Your request');
      L.request = el('div', 'tv-request');
      L.start = btn('tv-start', '🎧 Start with voice', startClick);
      L.hint = el('div', 'tv-hint', 'One tap: unlocks the sound, asks for the microphone, keeps the screen awake and starts the session.');
      L.msg = el('div', 'tv-launch-msg');
      L.open = btn('tv-action', '🎧 Open the voice session', openStarted);
      diagEl = el('div', 'tv-diag');
      L.box.append(L.head, L.meta, L.reqLabel, L.request, L.start, L.hint, L.msg, L.open, diagEl);
      mount.append(L.box);
      onDiag();
    }

    var launchId = null, launchView = null, deadline = 0;
    function showLaunch(v) {
      launchView = v;
      var p = launchPhase(v);
      var pay = (v && v.payload) || {};
      appName = pay.app || appName;
      L.meta.replaceChildren(
        row('App', pay.app || '—'), row('Mode', pay.mode || '—'), row('Model', pay.model || 'default'),
        row('Status', String((v && v.status) || 'unknown')));
      L.request.textContent = String(pay.request || '');
      L.start.hidden = p.phase !== 'start';
      L.hint.hidden = p.phase !== 'start';
      L.open.hidden = p.phase !== 'started';
      if (p.text && !(p.phase === 'start')) L.msg.textContent = p.text;
      L.msg.hidden = !L.msg.textContent;
      return p;
    }
    function row(k, v) {
      var r = el('div', 'tv-kv');
      r.append(el('span', 'tv-k', k), el('span', 'tv-v', v));
      return r;
    }
    function launchMsg(t) { L.msg.textContent = t || ''; L.msg.hidden = !t; }

    function openLaunch(id) {
      launchId = String(id);
      if (env.title) env.title('Voice session');
      buildLaunch();
      return app.api('launch/' + encodeURIComponent(launchId)).then(function (v) { showLaunch(v); }, function (e) {
        launchMsg(e && e.status === 404 ? 'This request no longer exists.' : 'Could not load the request: ' + (e && e.message || e));
      });
    }

    // The Start tap. Everything before the first await runs inside the gesture.
    function startClick() {
      if (!launchView) return;
      var v = launchView;
      L.start.disabled = true;
      launchMsg('Starting…');
      var micP = gesture();
      return micP.then(function () {
        return post('launch/' + encodeURIComponent(launchId) + '/approve', { version: v.version });
      }).then(function (r) {
        if (r && r.ok === false && r.error) throw Object.assign(new Error(r.error), { status: 400 });
        deadline = now() + LAUNCH_WAIT_MS;
        return pollLaunch();
      }).catch(function (e) {
        releaseLive();
        L.start.disabled = false;
        var text = approveError(e);
        return app.api('launch/' + encodeURIComponent(launchId)).then(function (cur) { showLaunch(cur); launchMsg(text); }, function () { launchMsg(text); });
      });
    }

    function pollLaunch() {
      return app.api('launch/' + encodeURIComponent(launchId)).then(function (cur) {
        var p = showLaunch(cur);
        if (p.phase === 'started') { openVoice(p.sessId, (cur.payload || {}).app); return; }
        if (p.phase === 'closed' || p.phase === 'start') {
          releaseLive();
          L.start.disabled = false;
          launchMsg(p.phase === 'start' ? 'The request is still waiting: tap Start again.' : p.text);
          return;
        }
        if (now() > deadline) { releaseLive(); launchMsg('The session has not started after 3 minutes. Check the dashboard.'); return; }
        launchMsg('Starting the session…');
        return new Promise(function (resolve) { later(resolve, LAUNCH_POLL_MS); }).then(pollLaunch);
      });
    }

    // A launch that already started: one tap opens it with the gesture's unlocks.
    function openStarted() {
      var p = launchPhase(launchView);
      if (p.phase !== 'started') return;
      gesture();
      openVoice(p.sessId, ((launchView && launchView.payload) || {}).app);
    }

    // Redraws the countdowns once a second.
    function tick() { if (V.mic) renderLive(); }

    return {
      openLaunch: openLaunch, openVoice: openVoice, openRun: openRun, setItem: setItem, unlock: unlock, close: close, tick: tick, handle: handle,
      // tests
      _diag: diag, _queue: queue, _model: function () { return model; }, _views: function () { return { V: V, L: L }; },
      _mount: function () { return mount; }, _hidden: onHidden, _visible: onVisible, _wake: wake, _stream: function () { return es; },
    };
  }

  var api = {
    micSupport: micSupport, micFailure: micFailure, keepAwakePlan: keepAwakePlan, diagText: diagText,
    launchPhase: launchPhase, approveError: approveError, recordingType: recordingType, utterancePath: utterancePath,
    create: create,
  };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; return; }
  root.VcTgVoice = api;
})(typeof window !== 'undefined' ? window : globalThis);
