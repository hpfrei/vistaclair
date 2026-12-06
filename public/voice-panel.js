// The voice middleman's browser side: the 🎧 toggle on an Agent SDK session's
// toolbar and the panel beside (desktop) or over (phone) the session. The
// server (src/voice/*) decides and speaks; this file only shows what it sends
// (`voice:state`, `voice:lane`), plays `voice:say` chunks, and records the
// owner's utterances. Docs: docs/voice-middleman.md.
//
// UMD like tab-hooks.js. The pure parts are exported for test/voice-panel.test.js
// (nothing in them touches the DOM or the clock unless it is handed in); the
// browser part below them is window.VcVoice, wired by sdk-panel.js:
//   VcVoice.attach(panel) → { update(), destroy() }
(function (root) {
  // ---------------------------------------------------------------- pure ----

  // The toggle is for a session the middleman can sit in front of: an Agent
  // SDK tab that is not a worker's (a simple session or an orchestrator).
  // info = tab-hooks.js tabInfo().
  function toggleVisible(info) {
    return !!info && info.engine === 'sdk' && info.role !== 'worker';
  }

  // ---- the voice:state / voice:lane model ----

  function emptyModel() {
    return { answered: false, available: false, reason: '', settings: { heartbeatSec: 0, questionGapMin: 0 }, sessions: new Map() };
  }

  const LANE_MAX = 100;

  // voice:state replaces the whole picture (the server sends every session).
  function applyState(model, msg) {
    const sessions = new Map();
    for (const s of Array.isArray(msg?.sessions) ? msg.sessions : []) {
      if (!s || typeof s.sessId !== 'string') continue;
      sessions.set(s.sessId, {
        ...s,
        lane: Array.isArray(s.lane) ? s.lane.slice(-LANE_MAX) : [],
        ledger: Array.isArray(s.ledger) ? s.ledger : [],
        workers: Array.isArray(s.workers) ? s.workers : [],
      });
    }
    return {
      answered: true,
      available: msg?.available === true,
      reason: typeof msg?.reason === 'string' ? msg.reason : '',
      settings: { heartbeatSec: Number(msg?.settings?.heartbeatSec) || 0, questionGapMin: Number(msg?.settings?.questionGapMin) || 0 },
      sessions,
    };
  }

  // voice:lane adds one entry (once: a state that already holds it wins).
  function applyLane(model, msg) {
    const s = model.sessions.get(msg?.sessId);
    const e = msg?.entry;
    if (!s || !e || s.lane.some((x) => x.id === e.id)) return model;
    s.lane = [...s.lane, e].slice(-LANE_MAX);
    return model;
  }

  // What the toggle button shows for a session: hidden until the server has
  // answered voice:get (an older server never does), disabled with the
  // server's reason when voice is not available.
  function toggleView(model, sessId) {
    const s = model.sessions.get(sessId);
    const on = !!s?.on;
    return {
      hidden: !model.answered,
      disabled: !model.available,
      on,
      label: on ? '🎧 Voice on' : '🎧 Voice',
      title: !model.available ? (model.reason || 'Voice is not available')
        : on ? 'Voice middleman is on for this session (click to turn off)'
        : 'Talk to this session through a voice middleman',
    };
  }

  // The state of one session's panel:
  //   off         not on: the panel is closed
  //   unavailable the server says voice cannot run (text = its reason)
  //   resume      on, but this window is not the voice client (or its audio is
  //               locked): one click takes the audio here (sends voice:on)
  //   live        this window is the voice client
  function sessionMode(model, sess, { audioUnlocked = true } = {}) {
    if (!model.available) return { mode: 'unavailable', text: model.reason || 'Voice is not available' };
    if (!sess || !sess.on) return { mode: 'off', text: '' };
    if (sess.client === 'other') return { mode: 'resume', text: 'Audio is on in another window — take over' };
    if (sess.client === 'none') return { mode: 'resume', text: 'Tap to resume audio here' };
    if (!audioUnlocked) return { mode: 'resume', text: 'Tap to resume audio here' };
    return { mode: 'live', text: '' };
  }

  // ---- the mic (voice in) ----

  function mmss(ms) {
    const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  // The panel mic's state: idle → recording → transcribing → idle, paused
  // while the input-area mic records (window event vcinput:recording).
  class MicModel {
    constructor(unavailable = '') {
      this.unavailable = unavailable;
      this.phase = 'idle';       // idle | recording | transcribing
      this.inputMic = false;
      this.elapsed = 0;
      this.note = '';            // the last result or failure, shown under the button
    }
    onInputMic(detail) { this.inputMic = !!detail?.on; }
    start() { this.phase = 'recording'; this.elapsed = 0; this.note = ''; }
    tick(ms) { this.elapsed = ms; }
    transcribing() { this.phase = 'transcribing'; }
    done(note = '') { this.phase = 'idle'; this.elapsed = 0; this.note = note; }
    view() { return micView(this); }
  }

  function micView(m) {
    if (m.unavailable) return { kind: 'unavailable', label: `Mic unavailable — ${m.unavailable}`, disabled: true, cancel: false };
    if (m.inputMic) return { kind: 'paused', label: 'Paused — input mic in use', disabled: true, cancel: false };
    if (m.phase === 'recording') return { kind: 'recording', label: `● ${mmss(m.elapsed)} — tap to send`, disabled: false, cancel: true };
    if (m.phase === 'transcribing') return { kind: 'transcribing', label: 'Transcribing…', disabled: true, cancel: false };
    return { kind: 'idle', label: 'Tap to talk', disabled: false, cancel: false };
  }

  // The input-area mic (input-io.js) says when it records; the panel's mic
  // follows. `target` is window in the browser.
  function bindInputMic(target, model, onChange = () => {}) {
    const h = (e) => { model.onInputMic(e.detail); onChange(); };
    target.addEventListener('vcinput:recording', h);
    return () => target.removeEventListener('vcinput:recording', h);
  }

  // ---- voice out: the playback queue ----

  // player = { play(chunk) → Promise (resolves when it ended or was stopped),
  //            stop() }. Chunks play in (sayId arrival, seq) order. A chunk of
  // an older `gen` than the newest seen is dropped; flush and barge-in empty
  // the queue and stop what plays. Chunks pushed in the same tick are sorted
  // before the first one starts.
  function createPlayQueue(player, onChange = () => {}) {
    let gen = 0;          // the newest gen seen
    let floor = 0;        // after a barge-in: nothing below this plays
    let items = [];
    const sayOrder = new Map();
    let epoch = 0;        // bumped by flush / barge-in: a running loop ends
    let current = null;
    let loop = null;

    const genOf = (m) => (Number.isFinite(m?.gen) ? m.gen : 0);
    const sort = () => items.sort((a, b) => (a.ord - b.ord) || ((a.msg.seq || 0) - (b.msg.seq || 0)));

    async function run(my) {
      while (epoch === my && items.length) {
        sort();
        current = items.shift();
        onChange();
        try { await player.play(current.msg); } catch { /* a failed chunk is skipped */ }
        current = null;
      }
      if (epoch === my) onChange();
    }
    function schedule() {
      if (loop) return;
      const my = epoch;
      const p = Promise.resolve().then(() => run(my)).finally(() => { if (loop === p) loop = null; });
      loop = p;
    }
    function clear() {
      epoch++;
      items = [];
      loop = null;
      if (current) { current = null; try { player.stop(); } catch {} }
      onChange();
    }

    return {
      // → true when accepted
      push(msg) {
        const g = genOf(msg);
        if (g < gen || g < floor) return false;
        if (g > gen) {
          gen = g;
          items = items.filter((i) => genOf(i.msg) >= g);
          if (current && genOf(current.msg) < g) { epoch++; loop = null; current = null; try { player.stop(); } catch {} }
        }
        if (!sayOrder.has(msg.sayId)) sayOrder.set(msg.sayId, sayOrder.size);
        items.push({ msg, ord: sayOrder.get(msg.sayId) });
        schedule();
        onChange();
        return true;
      },
      // voice:flush { gen }: empty it; older speech stays ignored.
      flush(g) { if (Number.isFinite(g) && g > gen) gen = g; clear(); },
      // Pressing the mic or "Hush": empty it, and ignore the speech still in
      // flight from before until the server's newer gen arrives.
      bargeIn() { floor = gen + 1; clear(); },
      // voice:state carries the session's gen: keep up with it.
      setGen(g) { if (Number.isFinite(g) && g > gen) { gen = g; items = items.filter((i) => genOf(i.msg) >= g); } },
      reset() { gen = 0; floor = 0; sayOrder.clear(); clear(); },
      size: () => items.length,
      speaking: () => !!current,
      gen: () => gen,
      drain: () => loop || Promise.resolve(),
    };
  }

  function speakerText(q) {
    const n = q.size();
    if (q.speaking()) return n ? `Speaking (${n} queued)` : 'Speaking';
    return n ? `Speaking (${n} queued)` : 'Not speaking';
  }

  // ---- text for the lane, heartbeat, asks, requests ----

  const LANE_KINDS = {
    heard: { icon: '🎙', label: 'heard' },
    said: { icon: '🔊', label: 'said' },
    sent: { icon: '➜', label: 'sent' },
    asked: { icon: '❓', label: 'middleman asks' },
    answered: { icon: '✔', label: 'answered' },
    dropped: { icon: '⦸', label: 'dropped' },
    note: { icon: '•', label: 'note' },
  };

  // A typed utterance (`typed`) and a line given as text (`mode: 'text'`, no client connected) have their own mark.
  const LANE_TYPED = { icon: '⌨', label: 'typed' };
  const LANE_TEXT = { icon: '💬', label: 'said as text' };

  // → { id, kind, icon, label, text, ms: '' | 'stt 420 · decide 800 · tts 300 ms' }
  function laneItem(entry) {
    let k = LANE_KINDS[entry?.kind] || LANE_KINDS.note;
    if (entry?.kind === 'heard' && entry.typed) k = LANE_TYPED;
    else if (entry?.kind === 'said' && entry.mode === 'text') k = LANE_TEXT;
    const ms = entry?.ms && typeof entry.ms === 'object'
      ? ['stt', 'decide', 'tts'].filter((n) => Number.isFinite(entry.ms[n])).map((n) => `${n} ${Math.round(entry.ms[n])}`).join(' · ')
      : '';
    return {
      id: entry?.id,
      kind: LANE_KINDS[entry?.kind] ? entry.kind : 'note',
      icon: k.icon,
      label: k.label,
      text: String(entry?.text ?? ''),
      ms: ms ? `${ms} ms` : '',
    };
  }

  // Newest first (by time, then by the order the server sent them).
  function laneOrder(lane) {
    return (lane || []).map((e, i) => [e, i])
      .sort((a, b) => ((Number(b[0].at) || 0) - (Number(a[0].at) || 0)) || (b[1] - a[1]))
      .map((x) => x[0]);
  }

  function atMs(t) { return typeof t === 'number' ? t : Date.parse(t); }

  function heartbeatText(hb, now) {
    if (!hb || !hb.everySec) return 'Checks off';
    const at = atMs(hb.nextAt);
    if (!Number.isFinite(at)) return 'Idle — no checks';
    return `Next check in ${Math.max(0, Math.round((at - now) / 1000))} s`;
  }

  function ago(at, now) {
    const t = atMs(at);
    if (!Number.isFinite(t)) return '';
    const s = Math.max(0, Math.round((now - t) / 1000));
    if (s < 60) return `${s} s ago`;
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    return `${Math.round(s / 3600)} h ago`;
  }

  const LEDGER_KINDS = {
    send: 'sent · waiting for turn end',
    decide: 'asked the session · waiting',
    'ask-orch': 'asked orchestrator',
    clarify: 'asked you',
  };

  // → { id, text, status: 'sent · waiting for turn end' | 'asked orchestrator · 3 min ago' }
  function ledgerItem(item, now) {
    const base = LEDGER_KINDS[item?.kind] || String(item?.kind || 'open');
    const when = item?.kind === 'send' ? '' : ago(item?.at, now);
    return { id: item?.id, text: String(item?.text ?? ''), status: when ? `${base} · ${when}` : base };
  }

  // The pending question: who asks and what. The server's pendingAsk is
  // { askId, from?, questions: [{ id, question, options: [label], multiSelect }] }
  // for a session's (or a worker's) form, or { clarify: true | kind: 'clarify',
  // text, options? } for the middleman's own question; read loosely.
  function askView(ask) {
    if (!ask) return null;
    const mid = ask.clarify === true || ask.kind === 'clarify' || /^(voice )?middleman$/i.test(String(ask.from || ''));
    const from = String(ask.from || '');
    const generic = !from || /^(session|orchestrator|orch|main)$/i.test(from);
    const qs = Array.isArray(ask.questions) && ask.questions.length
      ? ask.questions.map((q) => ({ text: String(q.question ?? q.text ?? ''), options: (q.options || []).map((o) => String(o?.label ?? o)) }))
      : [{ text: String(ask.text ?? ask.question ?? ''), options: (ask.options || []).map((o) => String(o?.label ?? o)) }];
    return {
      title: mid ? 'Middleman asks' : generic ? 'Session asks' : from,
      middleman: mid,
      questions: qs,
      hint: 'answer by voice or in the form',
    };
  }

  // ---- audio helpers ----

  // The typed line: voice:text for a non-empty text of at most TEXT_MAX characters, else null.
  const TEXT_MAX = 4000;
  function textMessage(sessId, text) {
    const t = String(text ?? '').trim();
    if (!sessId || !t || t.length > TEXT_MAX) return null;
    return { type: 'voice:text', sessId, text: t };
  }

  // A silent mono 8 kHz 16-bit WAV of `ms` — unlocks an <audio> element.
  function silentWav(ms = 50) {
    const rate = 8000;
    const n = Math.max(1, Math.round(rate * ms / 1000));
    const buf = new Uint8Array(44 + n * 2);
    const dv = new DataView(buf.buffer);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) buf[o + i] = s.charCodeAt(i); };
    str(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    str(36, 'data'); dv.setUint32(40, n * 2, true);
    return buf;
  }

  const api = {
    toggleVisible, emptyModel, applyState, applyLane, toggleView, sessionMode,
    mmss, MicModel, micView, bindInputMic,
    createPlayQueue, speakerText,
    LANE_KINDS, LANE_MAX, laneItem, laneOrder, heartbeatText, ledgerItem, askView, ago,
    silentWav, TEXT_MAX, textMessage,
  };

  if (typeof module !== 'undefined' && module.exports) { module.exports = api; return; }
  root.VcVoicePure = api;

  // ------------------------------------------------------------- browser ----

  const D = root.dashboard;
  if (!D || typeof document === 'undefined') return;
  const P = api;

  // All the server's text goes in through textContent, never as HTML.
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  const send = (m) => D.sendWs?.(m);

  let model = P.emptyModel();
  let waited = false;                 // a voice:get was sent on this socket
  const views = new Map();            // tabId → View
  let activeSess = null;              // the session whose audio plays here

  // ---- the one AudioContext and the one <audio> element ----

  const audio = {
    ctx: null,
    el: null,
    unlocked: false,
    cancel: null,
    // From a click: create both once and play 50 ms of silence on each.
    unlock() {
      try {
        const AC = root.AudioContext || root.webkitAudioContext;
        if (!this.ctx && AC) this.ctx = new AC();
        if (this.ctx) {
          this.ctx.resume?.();
          const b = this.ctx.createBuffer(1, Math.ceil(this.ctx.sampleRate * 0.05), this.ctx.sampleRate);
          const s = this.ctx.createBufferSource();
          s.buffer = b; s.connect(this.ctx.destination); s.start();
        }
        if (!this.el) { this.el = new Audio(); this.el.preload = 'auto'; }
        const url = URL.createObjectURL(new Blob([P.silentWav(50)], { type: 'audio/wav' }));
        this.el.src = url;
        const done = () => URL.revokeObjectURL(url);
        this.el.onended = done; this.el.onerror = done;
        const p = this.el.play();
        if (p?.catch) p.catch(() => {});
        this.unlocked = true;
      } catch { /* a browser without audio: the panel says so when speech arrives */ }
    },
    async play(chunk) {
      if (!this.el) throw new Error('audio not unlocked');
      const bin = atob(String(chunk.audio || ''));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const url = URL.createObjectURL(new Blob([bytes], { type: chunk.mimeType || 'audio/mpeg' }));
      await new Promise((resolve) => {
        const done = () => { this.cancel = null; this.el.onended = this.el.onerror = null; URL.revokeObjectURL(url); resolve(); };
        this.cancel = done;
        this.el.onended = done; this.el.onerror = done;
        this.el.src = url;
        const p = this.el.play();
        if (p?.catch) p.catch((e) => { if (e?.name === 'NotAllowedError') { this.unlocked = false; renderAll(); } done(); });
      });
    },
    stop() { try { this.el?.pause(); } catch {} this.cancel?.(); },
    // 120 ms, 660 Hz, faded: voice:tick.
    tick() {
      if (!this.ctx) return;
      const c = this.ctx, t = c.currentTime;
      const o = c.createOscillator(), g = c.createGain();
      o.type = 'sine'; o.frequency.value = 660;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.15, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
      o.connect(g); g.connect(c.destination);
      o.start(t); o.stop(t + 0.13);
    },
  };

  const queue = P.createPlayQueue(audio, () => renderAll(true));

  // ---- one panel (per SDK tab) ----

  class View {
    constructor(panel) {
      this.panel = panel;
      this.panelEl = panel.panelEl;
      this.btn = this.panelEl.querySelector('[data-act="voice"]');
      this.slot = this.panelEl.querySelector('.vp-slot');
      this.collapsed = false;
      const rtn = root.VcInput?.micUnavailable?.() ?? 'This browser cannot record audio';
      this.mic = new P.MicModel(rtn);
      this.rec = null;
      this.unbindMic = P.bindInputMic(root, this.mic, () => { if (this.mic.inputMic && this.rec) this.discard(); this.renderMic(); });
      this.btn.addEventListener('click', () => this.toggle());
      this.build();
      this.update();
    }
    sessId() { return this.panel.info?.sessId || null; }
    info() { return this.panel.tabInfo(); }
    sess() { return model.sessions.get(this.sessId()) || null; }

    build() {
      const slot = this.slot;
      slot.replaceChildren();
      this.head = el('div', 'vp-head');
      this.title = el('span', 'vp-title');
      this.fold = el('button', 'vp-fold', '▾');
      this.fold.type = 'button';
      this.fold.title = 'Collapse to a strip';
      this.fold.addEventListener('click', () => { this.collapsed = !this.collapsed; this.update(); });
      this.offBtn = el('button', 'vp-off', 'Off');
      this.offBtn.type = 'button';
      this.offBtn.addEventListener('click', () => this.turnOff());
      this.head.append(this.title, this.fold, this.offBtn);

      this.status = el('div', 'vp-status');
      this.resumeBtn = el('button', 'vp-resume');
      this.resumeBtn.type = 'button';
      this.resumeBtn.addEventListener('click', () => this.takeOver());

      this.micWrap = el('div', 'vp-mic-wrap');
      this.micBtn = el('button', 'vp-mic');
      this.micBtn.type = 'button';
      this.micBtn.addEventListener('click', () => this.micClick());
      this.micCancel = el('button', 'vp-mic-cancel', '✕');
      this.micCancel.type = 'button';
      this.micCancel.title = 'Discard the recording';
      this.micCancel.addEventListener('click', () => this.discard());
      this.micNote = el('div', 'vp-note');
      this.hbStrip = el('span', 'vp-hb-strip');
      this.micWrap.append(this.micBtn, this.micCancel, this.hbStrip);

      // The typed line: whenever voice is on, also when this window is not the audio client.
      this.textRow = el('form', 'vp-text');
      this.textIn = el('input', 'vp-text-in');
      this.textIn.type = 'text';
      this.textIn.maxLength = P.TEXT_MAX;
      this.textIn.placeholder = 'Type to the middleman…';
      this.textIn.setAttribute('aria-label', 'Type to the voice middleman');
      this.textSend = el('button', 'vp-text-send', 'Send');
      this.textSend.type = 'submit';
      this.textRow.append(this.textIn, this.textSend);
      this.textRow.addEventListener('submit', (e) => { e.preventDefault(); this.sendText(); });
      this.textNote = el('div', 'vp-note vp-text-note hidden');

      this.speaker = el('div', 'vp-speaker');
      this.speakText = el('span', 'vp-speak-text');
      this.hush = el('button', 'vp-hush', 'Hush');
      this.hush.type = 'button';
      this.hush.addEventListener('click', () => this.bargeIn());
      this.speaker.append(this.speakText, this.hush);

      this.hb = el('div', 'vp-hb');
      this.ask = el('div', 'vp-ask');
      this.reqs = el('div', 'vp-reqs');
      this.lane = el('div', 'vp-lane');
      this.workers = el('div', 'vp-workers');
      this.body = el('div', 'vp-body');
      this.body.append(this.status, this.resumeBtn, this.micWrap, this.micNote, this.textRow, this.textNote, this.speaker, this.hb, this.ask, this.reqs, this.workers, this.lane);
      slot.append(this.head, this.body);
    }

    // ---- actions ----
    toggle() {
      const s = this.sess();
      if (s?.on) { this.turnOff(); return; }
      if (!model.available) return;
      this.turnOn();
    }
    turnOn() {
      const id = this.sessId();
      if (!id) return;
      audio.unlock();               // the click is the gesture
      // One audio-on session per browser: the other one goes off first.
      for (const [other, s] of model.sessions) if (other !== id && s.on && s.client === 'you') send({ type: 'voice:off', sessId: other });
      if (activeSess !== id) { queue.reset(); activeSess = id; }
      send({ type: 'voice:on', sessId: id });
    }
    takeOver() { this.turnOn(); }
    turnOff() {
      const id = this.sessId();
      this.stopLocal();
      if (id) send({ type: 'voice:off', sessId: id });
    }
    // The mic, the playback and the panel stop; the session itself is untouched.
    stopLocal() {
      this.discard();
      queue.reset();
      audio.stop();
      if (activeSess === this.sessId()) activeSess = null;
      this.mic.done();
    }
    bargeIn() {
      queue.bargeIn();
      audio.stop();
      const id = this.sessId();
      if (id) send({ type: 'voice:bargein', sessId: id });
    }
    sendText() {
      const id = this.sessId();
      const m = P.textMessage(id, this.textIn.value);
      if (!m) return;
      send({ type: 'voice:text', sessId: id, text: m.text });
      this.textIn.value = '';
      this.textError('');
    }
    textError(text) {
      this.textNote.textContent = text || '';
      this.textNote.classList.toggle('hidden', !text);
    }
    async micClick() {
      const v = this.mic.view();
      if (v.disabled) return;
      if (this.rec) return this.finish();
      this.bargeIn();
      const R = root.VcInput?.Recorder;
      if (!R) return;
      try {
        this.rec = new R((ms) => { this.mic.tick(ms); this.renderMic(); });
        await this.rec.start();
        this.mic.start();
      } catch (e) {
        this.rec = null;
        this.mic.done(e?.name === 'NotAllowedError' ? 'Microphone access was denied' : `Could not start recording: ${e?.message || e}`);
      }
      this.renderMic();
    }
    discard() {
      if (!this.rec) return;
      try { this.rec.cancel(); } catch {}
      this.rec = null;
      this.mic.done('Recording discarded');
      this.renderMic();
    }
    async finish() {
      const r = this.rec;
      this.rec = null;
      this.mic.transcribing();
      this.renderMic();
      try {
        const blob = await r.stop();
        const type = String(blob.type || 'audio/webm').split(';')[0];
        const lang = (root.navigator?.language || '').slice(0, 2);
        const q = new URLSearchParams({ sessId: this.sessId() });
        if (/^[a-z]{2}$/.test(lang)) q.set('language', lang);
        const res = await fetch(`/api/voice/utterance?${q}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': type.startsWith('audio/') ? type : 'audio/webm' }, body: blob });
        let body = {};
        try { body = await res.json(); } catch {}
        if (!res.ok) this.mic.done(body.error || `Voice failed (${res.status})`);
        else this.mic.done(body.fast === 'stop' ? 'Stopped' : body.fast === 'pause' ? 'Paused the run' : '');
      } catch (e) {
        this.mic.done(`Voice failed: ${e?.message || e}`);
      }
      this.renderMic();
    }

    // ---- drawing ----
    update() {
      const info = this.info();
      const visible = P.toggleVisible(info);
      const sess = this.sess();
      const t = P.toggleView(model, this.sessId());
      this.btn.classList.toggle('hidden', !visible || t.hidden);
      this.btn.disabled = t.disabled;
      this.btn.title = t.title;
      this.btn.classList.toggle('on', t.on && !t.disabled);
      this.btn.setAttribute('aria-pressed', t.on ? 'true' : 'false');
      const ico = this.btn.querySelector('.sdk-tb-lbl');
      if (ico) ico.textContent = t.label.replace(/^🎧\s*/, '');
      const mode = P.sessionMode(model, sess, { audioUnlocked: audio.unlocked });
      const open = visible && !t.hidden && (mode.mode === 'resume' || mode.mode === 'live' || (mode.mode === 'unavailable' && sess?.on));
      const phone = !!D.isPhone?.();
      this.panelEl.classList.toggle('vp-open', open);
      this.panelEl.classList.toggle('vp-phone', open && phone);
      this.panelEl.classList.toggle('vp-collapsed', open && phone && this.collapsed);
      this.slot.classList.toggle('hidden', !open);
      this.fold.classList.toggle('hidden', !phone);
      this.fold.textContent = this.collapsed ? '▴' : '▾';
      if (!open) { if (this.rec) this.discard(); return; }
      this.title.textContent = `Voice · ${info.name || this.panel.info?.title || 'session'}`;
      this.mode = mode;
      this.status.textContent = mode.mode === 'unavailable' ? mode.text : '';
      this.status.classList.toggle('hidden', mode.mode !== 'unavailable');
      this.resumeBtn.textContent = mode.text;
      this.resumeBtn.classList.toggle('hidden', mode.mode !== 'resume');
      const typing = mode.mode === 'resume' || mode.mode === 'live';
      this.textRow.classList.toggle('hidden', !typing);
      this.textIn.disabled = !typing;
      this.textSend.disabled = !typing;
      if (!typing) this.textError('');
      this.renderMic();
      this.renderLive();
    }
    renderMic() {
      const v = this.mic.view();
      const live = this.mode?.mode === 'live';
      this.micBtn.textContent = v.label;
      this.micBtn.disabled = v.disabled || !live;
      this.micBtn.dataset.kind = v.kind;
      this.micBtn.classList.toggle('recording', v.kind === 'recording');
      this.micBtn.title = v.kind === 'idle' ? 'Tap to talk, tap again to send' : v.label;
      this.micCancel.classList.toggle('hidden', !v.cancel);
      this.micNote.textContent = this.mic.note || '';
      this.micNote.classList.toggle('hidden', !this.mic.note);
    }
    // Everything the server's state shows; redrawn on each voice:state / voice:lane and each second.
    renderLive() {
      const s = this.sess();
      if (!s) return;
      const now = Date.now();
      const sp = P.speakerText(queue);
      this.speakText.textContent = sp;
      this.hush.disabled = !(queue.speaking() || queue.size());
      this.speaker.classList.toggle('hidden', this.mode?.mode !== 'live');
      const hb = P.heartbeatText(s.heartbeat, now);
      this.hb.textContent = hb;
      this.hbStrip.textContent = hb;

      const ask = P.askView(s.pendingAsk);
      this.ask.classList.toggle('hidden', !ask);
      this.ask.classList.toggle('mid', !!ask?.middleman);
      if (ask) {
        const kids = [el('div', 'vp-ask-title', ask.title)];
        for (const q of ask.questions) {
          if (q.text) kids.push(el('div', 'vp-ask-q', q.text));
          if (q.options.length) {
            const ul = el('ul', 'vp-ask-opts');
            for (const o of q.options) ul.append(el('li', '', o));
            kids.push(ul);
          }
        }
        kids.push(el('div', 'vp-ask-hint', ask.hint));
        this.ask.replaceChildren(...kids);
      }

      const open = (s.ledger || []).filter((x) => x.state === 'open' || !x.state);
      this.reqs.classList.toggle('hidden', !open.length);
      this.reqs.replaceChildren(...(open.length ? [el('div', 'vp-sub', 'Open requests')] : []), ...open.map((x) => {
        const it = P.ledgerItem(x, now);
        const row = el('div', 'vp-req');
        row.append(el('span', 'vp-id', it.id), el('span', 'vp-req-text', it.text), el('span', 'vp-req-st', it.status));
        return row;
      }));

      const ws = s.workers || [];
      this.workers.classList.toggle('hidden', !(s.runId && ws.length));
      this.workers.replaceChildren(...(ws.length ? [el('div', 'vp-sub', 'Workers')] : []), ...ws.map((w) => {
        const row = el('div', 'vp-worker');
        const dot = el('span', `vp-dot st-${String(w.state || '').replace(/[^a-z-]/gi, '')}`);
        dot.title = String(w.state || '');
        row.append(dot, el('span', 'vp-w-name', w.name), el('span', 'vp-w-doing', w.doing || ''));
        if (w.remote) row.append(el('span', 'vp-chip', 'remote'));
        if (w.agy) row.append(el('span', 'vp-chip', 'agy'));
        return row;
      }));

      const lane = P.laneOrder(s.lane);
      this.lane.replaceChildren(...(lane.length ? [el('div', 'vp-sub', 'Lane')] : []), ...lane.map((e) => {
        const it = P.laneItem(e);
        const row = el('div', `vp-lane-row k-${it.kind}`);
        row.append(el('span', 'vp-ic', it.icon), el('span', 'vp-lane-text', it.text));
        row.title = it.label;
        if (it.ms) row.append(el('span', 'vp-ms', it.ms));
        return row;
      }));
    }
    destroy() {
      this.unbindMic();
      if (this.rec) { try { this.rec.cancel(); } catch {} this.rec = null; }
      this.panelEl.classList.remove('vp-open', 'vp-phone', 'vp-collapsed');
      this.slot.replaceChildren();
    }
  }

  function renderAll(liveOnly) {
    for (const v of views.values()) { if (liveOnly) { if (v.mode?.mode === 'live') v.renderLive(); } else v.update(); }
  }

  // ---- the socket ----

  function whoPlays() {
    for (const [id, s] of model.sessions) if (s.on && s.client === 'you') return id;
    return null;
  }

  function onState(msg) {
    const before = whoPlays();
    model = P.applyState(model, msg);
    const now = whoPlays();
    // Audio left this window (turned off anywhere, or taken by another): stop.
    if (before && now !== before) { queue.reset(); audio.stop(); }
    if (now) { activeSess = now; queue.setGen(model.sessions.get(now).gen); }
    else if (activeSess && !model.sessions.get(activeSess)?.on) activeSess = null;
    // A session turned off while its mic records: stop the mic.
    for (const v of views.values()) if (v.rec && !v.sess()?.on) v.discard();
    renderAll();
  }

  function handleMessage(msg) {
    switch (msg.type) {
      case 'voice:state': onState(msg); break;
      case 'voice:lane': P.applyLane(model, msg); renderAll(true); break;
      case 'voice:say':
        if (msg.sessId === activeSess) queue.push(msg);
        break;
      case 'voice:tick': if (msg.sessId === activeSess) audio.tick(); break;
      case 'voice:flush': if (msg.sessId === activeSess) queue.flush(msg.gen); break;
      case 'voice:error':
        for (const v of views.values()) if (v.sessId() === msg.sessId) v.textError(String(msg.error || 'Voice failed'));
        break;
    }
  }
  D.registerModule?.('voice:', handleMessage);

  // The state is asked for on every new socket (core.js does not announce
  // one): a cheap check once a second also redraws the countdown.
  let lastWs = null;
  setInterval(() => {
    const ws = D.state?.ws;
    if (ws && ws.readyState === 1 && ws !== lastWs) { lastWs = ws; waited = true; send({ type: 'voice:get' }); }
    if (!ws || ws.readyState !== 1) lastWs = null;
    for (const v of views.values()) if (v.mode?.mode === 'live' || v.mode?.mode === 'resume') v.renderLive();
  }, 1000);
  root.addEventListener('resize', () => renderAll());

  function attach(panel) {
    const v = new View(panel);
    views.set(panel.tabId, v);
    if (!waited && D.state?.ws?.readyState === 1) { waited = true; lastWs = D.state.ws; send({ type: 'voice:get' }); }
    return { update: () => v.update(), destroy: () => { v.destroy(); views.delete(panel.tabId); } };
  }

  root.VcVoice = { attach, _model: () => model, _queue: queue, _views: views };
})(typeof window !== 'undefined' ? window : globalThis);
