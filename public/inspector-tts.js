// The Inspector's "Speech (TTS)" section (docs/inspector-tts.md): every ai.tts call of the platform — text,
// price, request time, audio length — with a play button, below the session groups of the Sessions tab.
// The server holds the truth (src/inspector-tts.js): this page shows the `inspector:tts` message and plays
// GET /api/inspector/tts/:id/audio. The section stays hidden until that first message arrives, so a server
// that does not send it yet (an older one) leaves the page untouched.
//
// UMD like inspector-retention.js: the pure parts (row model, formats, state) are exported for
// test/inspector-tts.test.js; the browser part is `mount`, run by the page at load.
(function (root) {
  const TEXT_CLIP = 140;
  const KEY = 'inspectorTtsKeepHours';
  const AUDIO_URL = (id) => `/api/inspector/tts/${encodeURIComponent(id)}/audio`;

  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const pad = (n) => String(n).padStart(2, '0');
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  // ---------------------------------------------------------------- pure ----

  // "14:05:09" for today, "Dec 3 14:05" for an earlier day (local time).
  function formatTime(at, now = Date.now()) {
    if (typeof at !== 'number' || !Number.isFinite(at)) return '';
    const d = new Date(at); const n = new Date(now);
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) return `${hm}:${pad(d.getSeconds())}`;
    return `${MONTHS[d.getMonth()]} ${d.getDate()} ${hm}`;
  }

  function formatFullTime(at) {
    if (typeof at !== 'number' || !Number.isFinite(at)) return '';
    const d = new Date(at);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  // USD: the small prices of speech keep their digits.
  function formatCost(c) {
    if (typeof c !== 'number' || !Number.isFinite(c)) return '';
    if (c === 0) return '$0';
    if (c >= 1) return `$${c.toFixed(2)}`;
    if (c >= 0.01) return `$${c.toFixed(3)}`;
    return `$${(Math.round(c * 1e5 + 1e-7) / 1e5).toFixed(5)}`;
  }

  // The provider call: "420 ms", "2.3 s".
  function formatRequest(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
    return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
  }

  // The audio's length: "3.4 s", "1:05".
  function formatAudio(sec) {
    if (typeof sec !== 'number' || !Number.isFinite(sec)) return '';
    if (sec < 60) return `${sec.toFixed(1)} s`;
    const s = Math.round(sec);
    return `${Math.floor(s / 60)}:${pad(s % 60)}`;
  }

  const clip = (s, n) => (s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);

  // One entry of the message → what a row shows.
  function rowModel(e, { now = Date.now(), expanded = false, playing = false } = {}) {
    const text = typeof e.text === 'string' ? e.text : '';
    const sent = typeof e.sentText === 'string' && e.sentText && e.sentText !== text ? e.sentText : null;
    const ok = e.ok !== false;
    const unpriced = ok && (e.cost === null || e.cost === undefined);
    return {
      id: e.id,
      time: formatTime(e.at, now),
      fullTime: formatFullTime(e.at),
      who: e.source || e.app || '',
      whoTitle: e.source && e.app ? `${e.source} (app ${e.app})` : (e.app || ''),
      modelVoice: [e.model, e.voice].filter(Boolean).join(' · '),
      text: expanded ? text : clip(text, TEXT_CLIP),
      sent: sent === null ? null : (expanded ? sent : clip(sent, TEXT_CLIP)),
      expandable: text.length > TEXT_CLIP || (sent !== null && sent.length > TEXT_CLIP) || sent !== null,
      expanded,
      chars: typeof e.chars === 'number' ? `${e.chars.toLocaleString('en-US')} chars` : '',
      price: ok ? (unpriced ? 'unpriced' : formatCost(e.cost)) : '',
      request: formatRequest(e.requestMs),
      audio: formatAudio(e.audioSec),
      ok,
      error: ok ? '' : (e.error || 'failed'),
      canPlay: ok && e.audio === true,
      note: ok && e.audio !== true ? (e.audioNote || 'no audio stored') : '',
      playing,
    };
  }

  function rowHtml(m) {
    const lead = m.ok
      ? (m.canPlay
        ? `<button class="insp-tts-play${m.playing ? ' playing' : ''}" data-play="${esc(m.id)}" title="${m.playing ? 'Stop' : 'Play'}">${m.playing ? '■' : '▶'}</button>`
        : `<span class="insp-tts-play none" title="${esc(m.note)}">–</span>`)
      : '<span class="insp-tts-play fail" title="The call failed">⚠</span>';
    const nums = [m.chars, m.price, m.request, m.audio].filter(Boolean).map((s) => `<span>${esc(s)}</span>`).join('');
    return `<div class="insp-tts-row${m.ok ? '' : ' failed'}" data-id="${esc(m.id)}">${lead}`
      + '<div class="insp-tts-main">'
      + `<div class="insp-tts-meta"><span class="insp-tts-time" title="${esc(m.fullTime)}">${esc(m.time)}</span>`
      + `<span class="insp-tts-who" title="${esc(m.whoTitle)}">${esc(m.who)}</span>`
      + `<span class="insp-tts-mv">${esc(m.modelVoice)}</span></div>`
      + `<div class="insp-tts-text${m.expandable ? ' expandable' : ''}${m.expanded ? ' open' : ''}" data-toggle="${esc(m.id)}">${esc(m.text)}</div>`
      + (m.sent !== null ? `<div class="insp-tts-sent" data-toggle="${esc(m.id)}"><b>sent:</b> ${esc(m.sent)}</div>` : '')
      + (m.ok ? (m.note ? `<div class="insp-tts-note">${esc(m.note)}</div>` : '') : `<div class="insp-tts-err">${esc(m.error)}</div>`)
      + '</div>'
      + `<div class="insp-tts-nums">${nums}</div></div>`;
  }

  // The page's picture of the log. `answered` stays false until the server's first message.
  function createState() {
    return { answered: false, entries: [], keepHours: null, expanded: new Set(), playingId: null };
  }

  function applyMessage(state, msg) {
    if (!msg || msg.type !== 'inspector:tts' || !Array.isArray(msg.entries)) return false;
    state.answered = true;
    state.entries = msg.entries.filter((e) => e && typeof e.id === 'string');
    if (typeof msg.keepHours === 'number') state.keepHours = msg.keepHours;
    const ids = new Set(state.entries.map((e) => e.id));
    for (const id of [...state.expanded]) if (!ids.has(id)) state.expanded.delete(id);
    if (state.playingId && !ids.has(state.playingId)) state.playingId = null;   // pruned while playing
    return true;
  }

  function rowsHtml(state, now = Date.now()) {
    if (!state.entries.length) return '<p class="insp-empty">No speech calls logged yet.</p>';
    return state.entries.map((e) => rowHtml(rowModel(e, { now, expanded: state.expanded.has(e.id), playing: state.playingId === e.id }))).join('');
  }

  // The keep-time field's value → what to send, or null when it is not an integer from 0 to 720.
  function keepValue(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (!/^\d{1,3}$/.test(s)) return null;
    const n = Number(s);
    return n >= 0 && n <= 720 ? n : null;
  }

  // ------------------------------------------------------------- browser ----

  // Fills `el` (the section) and wires it. Hidden (no content, no sends, no audio element) until the first message.
  // opts: { send(msg), Audio (constructor), now() } — handed in by the test.
  function mount(el, opts = {}) {
    if (!el) return null;
    const send = opts.send || ((m) => { const D = root.dashboard; if (D && typeof D.sendWs === 'function') D.sendWs(m); });
    const AudioCtor = opts.Audio || root.Audio;
    const now = opts.now || Date.now;
    const state = createState();
    let built = false;
    let audio = null;
    let q = null;

    function build() {
      el.innerHTML = '<header class="insp-group-head"><h3>Speech (TTS)</h3>'
        + '<span class="insp-group-count insp-tts-count"></span>'
        + '<label class="insp-tts-keep">keep for <input type="number" class="insp-tts-keep-input" min="0" max="720" step="1"> hours</label>'
        + '<button class="insp-tts-clear" title="Delete every logged speech call and its audio">Clear</button></header>'
        + '<div class="insp-tts-rows"></div>';
      q = {
        count: el.querySelector('.insp-tts-count'), input: el.querySelector('.insp-tts-keep-input'),
        clear: el.querySelector('.insp-tts-clear'), rows: el.querySelector('.insp-tts-rows'),
      };
      built = true;
    }

    function stop() {
      if (audio) { try { audio.pause(); } catch { /* not playing */ } }
      state.playingId = null;
    }

    function render() {
      if (!state.answered) return;
      if (!built) build();
      el.hidden = false;
      el.classList.remove('hidden');
      const n = state.entries.length;
      q.count.textContent = `${n} ${n === 1 ? 'call' : 'calls'}`;
      q.clear.disabled = n === 0;
      const focused = el.ownerDocument && el.ownerDocument.activeElement === q.input;
      if (!focused && state.keepHours !== null) q.input.value = String(state.keepHours);
      const html = rowsHtml(state, now());
      if (q.rows._html !== html) { q.rows._html = html; q.rows.innerHTML = html; }
    }

    function play(id) {
      if (state.playingId === id) { stop(); render(); return; }
      stop();
      if (typeof AudioCtor !== 'function') return;
      if (!audio) {
        audio = new AudioCtor();
        const done = () => { state.playingId = null; render(); };
        audio.addEventListener('ended', done);
        audio.addEventListener('error', done);
      }
      audio.src = AUDIO_URL(id);
      state.playingId = id;
      const p = audio.play();
      if (p && typeof p.catch === 'function') p.catch(() => { if (state.playingId === id) { state.playingId = null; render(); } });
      render();
    }

    el.addEventListener('click', (e) => {
      const t = e.target;
      const pb = t.closest && t.closest('[data-play]');
      if (pb) { play(pb.dataset.play); return; }
      const tg = t.closest && t.closest('[data-toggle]');
      if (tg) {
        const id = tg.dataset.toggle;
        if (state.expanded.has(id)) state.expanded.delete(id); else state.expanded.add(id);
        render();
        return;
      }
      if (t.closest && t.closest('.insp-tts-clear') && !t.closest('.insp-tts-clear').disabled) send({ type: 'inspector:tts:clear' });
    });
    el.addEventListener('change', (e) => {
      if (!e.target || !e.target.classList || !e.target.classList.contains('insp-tts-keep-input')) return;
      const v = keepValue(e.target.value);
      if (v === null) { if (state.keepHours !== null) e.target.value = String(state.keepHours); return; }
      send({ type: 'prefs:sessions:set', key: KEY, value: v, reqId: `tts-keep-${Date.now()}` });
    });

    function handleMessage(msg) {
      if (!applyMessage(state, msg)) return;
      if (!state.playingId && audio && !audio.paused) { try { audio.pause(); } catch { /* gone */ } }
      render();
    }

    return { state, handleMessage, render, play, stop };
  }

  const api = { formatTime, formatFullTime, formatCost, formatRequest, formatAudio, rowModel, rowHtml, rowsHtml, createState, applyMessage, keepValue, mount, AUDIO_URL, TEXT_CLIP };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; return; }
  root.inspectorTts = api;
  // In the page: wire the section when the DOM is there and take the server's `inspector:tts` messages.
  const start = () => {
    const doc = root.document;
    const el = doc && doc.getElementById('inspectorTts');
    if (!el || !root.dashboard || typeof root.dashboard.registerModule !== 'function') return;
    const view = mount(el);
    root.dashboard.registerModule('inspector:tts', (msg) => view.handleMessage(msg));
  };
  try { start(); } catch (err) { if (root.console) root.console.warn('inspector-tts:', err && err.message); }
})(typeof window !== 'undefined' ? window : globalThis);
