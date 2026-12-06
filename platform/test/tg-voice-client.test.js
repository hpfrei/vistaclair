// The Mini App's voice views (public/tg-session/tg-voice.js,
// docs/miniapp-voice.md) with a tiny fake DOM and mocked app.api / EventSource
// / getUserMedia / wakeLock / AudioContext. The panel logic itself is core's
// public/voice-panel.js (VcVoicePure), loaded as it is.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const V = require('../public/tg-session/tg-voice.js');
const P = require('../../public/voice-panel.js');
const { pickRecorderMime } = require('../../public/attach-files.js');

// ---- a fake DOM: just what tg-voice.js touches ----
function makeDoc() {
  class El {
    constructor(tag) {
      this.tagName = tag.toUpperCase(); this.children = []; this.parentNode = null; this._text = '';
      this.className = ''; this.hidden = false; this.disabled = false; this.dataset = {}; this.attrs = {}; this.listeners = {};
      this.plays = 0; this.paused = true;
    }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) { this.children.forEach((c) => { c.parentNode = null; }); this.children = []; this._text = String(v); }
    append(...ns) { for (const n of ns) { if (n.parentNode) n.remove(); n.parentNode = this; this.children.push(n); } }
    appendChild(n) { this.append(n); return n; }
    replaceChildren(...ns) { this.children.forEach((c) => { c.parentNode = null; }); this.children = []; this._text = ''; this.append(...ns); }
    remove() { if (this.parentNode) { this.parentNode.children = this.parentNode.children.filter((c) => c !== this); this.parentNode = null; } }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
    dispatch(t, ev = {}) { ev.preventDefault ||= () => { ev.defaultPrevented = true; }; for (const fn of this.listeners[t] || []) fn(ev); return ev; }
    click() { if (!this.disabled) this.dispatch('click'); }
    play() { this.plays++; this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    all() { return [this, ...this.children.flatMap((c) => c.all())]; }
  }
  const doc = {
    hidden: false, listeners: {}, created: [],
    createElement: (t) => { const e = new El(t); doc.created.push(e); return e; },
    addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); },
    fire(t) { for (const fn of this.listeners[t] || []) fn({}); },
  };
  doc.body = new El('body');
  return doc;
}

const tick = () => new Promise((r) => setImmediate(r));
const until = async (fn, n = 200) => { for (let i = 0; i < n; i++) { if (fn()) return; await tick(); } throw new Error('timed out'); };

// env + recorders. launches: the successive GET launch/:id answers (the last repeats).
function harness({ launches = [], wakeLock = 'ok', mic = 'ok', approve = { ok: true, status: 'executed' } } = {}) {
  const log = { api: [], raw: [], gum: 0, wake: 0, released: 0, audioCtx: 0, es: [], tg: [], urls: [] };
  const doc = makeDoc();
  const mount = doc.createElement('section');
  doc.body.append(mount);
  class AudioContext {
    constructor() { log.audioCtx++; this.sampleRate = 8000; this.currentTime = 0; this.destination = {}; }
    resume() { return Promise.resolve(); }
    createBuffer() { return {}; }
    createBufferSource() { return { connect() {}, start() {} }; }
  }
  class MediaRecorder {
    static isTypeSupported(m) { return m === 'audio/mp4'; }
    constructor(stream, opts) { this.mimeType = opts?.mimeType || ''; this.state = 'inactive'; }
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; this.ondataavailable?.({ data: { size: 3, type: 'audio/mp4' } }); this.onstop?.(); }
  }
  const win = {
    AudioContext, MediaRecorder, isSecureContext: true, listeners: {},
    URL: { createObjectURL: () => `blob:${log.urls.push(1)}`, revokeObjectURL() {} },
    Blob, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); },
  };
  const stream = { getTracks: () => [{ stop() {} }] };
  const nav = {
    language: 'de-DE',
    mediaDevices: { getUserMedia: () => { log.gum++; return mic === 'ok' ? Promise.resolve(stream) : Promise.reject(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' })); } },
  };
  if (wakeLock) {
    nav.wakeLock = { request: () => {
      log.wake++;
      return wakeLock === 'ok' ? Promise.resolve({ release() { log.released++; return Promise.resolve(); }, addEventListener() {} })
        : Promise.reject(Object.assign(new Error('not allowed'), { name: 'NotAllowedError' }));
    } };
  }
  const tg = new Proxy({}, { get: (_, k) => () => { log.tg.push(k); } });
  let li = 0;
  const app = {
    api: async (p, opts = {}) => {
      log.api.push([p, opts.method || 'GET', opts.body]);
      if (p.startsWith('launch/') && p.endsWith('/approve')) {
        if (approve instanceof Error) throw approve;
        return approve;
      }
      if (p.startsWith('launch/')) return launches[Math.min(li++, launches.length - 1)];
      if (p === 'voice/ticket') return { k: `K${log.api.length}`, exp: 1 };
      return { ok: true };
    },
    raw: async (p, body, type) => { log.raw.push([p, type, body]); return { id: 'u', text: 'hi', fast: null }; },
  };
  class EventSource {
    constructor(url) { this.url = url; this.readyState = 0; this.closed = false; log.es.push(this); }
    close() { this.closed = true; this.readyState = 2; }
    open() { this.readyState = 1; this.onopen?.(); }
    emit(msg) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  }
  const c = V.create({
    doc, win, nav, tg, app, EventSource, P, pickMime: pickRecorderMime, mount, videoSrc: 'keep-awake.mp4',
    setUrl: (q) => { log.url = q; }, title: (t) => { log.title = t; },
    setTimeout: (fn) => setImmediate(fn), clearTimeout: (h) => clearImmediate(h), setInterval: () => 0, clearInterval: () => {},
  });
  return { c, log, doc, mount, nav };
}

const pending = { id: 'p1', version: 'v7', status: 'pending', payload: { app: 'demo', mode: 'simple', model: null, request: '<b>please</b> fix it' }, result: null };
const approved = { ...pending, status: 'approved' };
const started = { ...pending, status: 'executed', result: { tabId: 'app-demo', sessId: 'S1' } };
const liveState = (extra = {}) => ({
  type: 'voice:state', available: true, settings: { heartbeatSec: 60 },
  sessions: [{ sessId: 'S1', on: true, client: 'you', mode: 'audio', gen: 1, lane: [{ id: 'l1', at: 1, kind: 'heard', text: '<i>typed</i>', typed: true }], ledger: [], heartbeat: { everySec: 60 }, ...extra }],
});

test('pure helpers: keep-awake plan, diagnostics, launch phases, recordings', () => {
  assert.equal(V.keepAwakePlan({ wakeLock: { request() {} } }), 'api');
  assert.equal(V.keepAwakePlan({}), 'video');
  assert.equal(V.keepAwakePlan(null), 'video');
  assert.equal(V.diagText({ mic: 'denied', micWhy: 'Permission denied', audio: 'unlocked', wake: 'video', wakeWhy: 'no Wake Lock API', stream: 'connected', mode: 'audio' }),
    'mic denied (Permission denied) · audio unlocked · wake lock video fallback (no Wake Lock API) · stream connected · audio mode');
  assert.equal(V.micSupport({}, {}), 'no getUserMedia in this webview');
  assert.equal(V.micSupport({}, { isSecureContext: false }), 'not a secure (https) page');
  assert.equal(V.micSupport({ mediaDevices: { getUserMedia() {} } }, {}), 'no MediaRecorder in this webview');
  assert.equal(V.micFailure({ name: 'NotAllowedError', message: 'x' }).state, 'denied');
  assert.equal(V.micFailure({ name: 'NotFoundError' }).state, 'unsupported');
  assert.equal(V.launchPhase(pending).phase, 'start');
  assert.equal(V.launchPhase(approved).phase, 'waiting');
  assert.deepEqual(V.launchPhase(started), { phase: 'started', text: 'The voice session is running.', sessId: 'S1' });
  assert.match(V.launchPhase({ ...pending, status: 'denied' }).text, /was denied/);
  assert.match(V.launchPhase({ ...pending, status: 'failed', error: 'no APP.md' }).text, /did not start: no APP\.md/);
  assert.match(V.approveError({ status: 409 }), /changed/);
  assert.equal(V.recordingType('', 'audio/mp4;codecs=mp4a'), 'audio/mp4');
  assert.equal(V.recordingType('', ''), 'audio/webm');
  assert.equal(V.utterancePath('S 1', 'de-DE'), 'voice/utterance?sessId=S%201&language=de');
});

test('launch: one tap unlocks audio, asks for the mic and keeps awake in the gesture, approves with the version, then opens the session', async () => {
  const { c, log, doc } = harness({ launches: [pending, approved, started] });
  await c.openLaunch('p1');
  const { L } = c._views();
  assert.equal(L.request.textContent, '<b>please</b> fix it', 'the request verbatim, as text');
  assert.equal(L.start.hidden, false);
  assert.match(L.meta.textContent, /demo/);

  L.start.click();
  // Synchronously, inside the gesture:
  assert.equal(log.audioCtx, 1, 'one AudioContext');
  const audioEl = doc.created.find((e) => e.tagName === 'AUDIO');
  assert.ok(audioEl && audioEl.plays === 1 && /^blob:/.test(audioEl.src), 'one <audio> unlocked with silence in the tap');
  assert.equal(log.gum, 1, 'getUserMedia called in the tap');
  assert.equal(log.wake, 1, 'wake lock requested in the tap');
  assert.ok(log.tg.includes('expand') && log.tg.includes('enableClosingConfirmation') && log.tg.includes('disableVerticalSwipes'));
  assert.equal(log.api.some((a) => a[0].endsWith('/approve')), false, 'approve only after the mic prompt');

  await until(() => log.es.length === 1);
  const approve = log.api.find((a) => a[0] === 'launch/p1/approve');
  assert.deepEqual(approve, ['launch/p1/approve', 'POST', { version: 'v7' }]);
  assert.equal(log.url, 'voice=S1&app=demo');
  const ticket = log.api.find((a) => a[0] === 'voice/ticket');
  assert.deepEqual(ticket[2], { sessId: 'S1' });
  assert.match(log.es[0].url, /^api\/voice\/stream\?sessId=S1&k=K\d+$/);
  assert.equal(c._diag.mic, 'granted');
  assert.equal(c._diag.audio, 'unlocked');

  const es = log.es[0];
  es.open();
  assert.equal(c._diag.stream, 'connected');
  es.emit(liveState({ pendingAsk: { askId: 'a1', questions: [{ id: 'q', question: 'Deploy now?', options: ['Yes', 'No'] }] } }));
  const { V: view } = c._views();
  assert.equal(view.micWrap.hidden, false, 'live: the big mic shows');
  assert.equal(view.form.hidden, false, 'the text input shows');
  assert.match(view.lane.textContent, /<i>typed<\/i>/, 'lane text as text');
  assert.match(view.ask.textContent, /Deploy now\?/);

  // An option button answers as the owner's typed words.
  const yes = view.ask.all().find((e) => e.tagName === 'BUTTON' && e.textContent === 'Yes');
  yes.click();
  await tick();
  assert.deepEqual(log.api.at(-1), ['voice/text', 'POST', { sessId: 'S1', text: 'Yes' }]);

  // The text input: Enter / Send submits the form.
  view.input.value = '  continue please ';
  const ev = view.form.dispatch('submit');
  assert.equal(ev.defaultPrevented, true);
  await tick();
  assert.deepEqual(log.api.at(-1), ['voice/text', 'POST', { sessId: 'S1', text: 'continue please' }]);
  assert.equal(view.input.value, '');

  // voice:say plays through the one <audio>.
  const before = log.urls.length;
  es.emit({ type: 'voice:say', sessId: 'S1', sayId: 's1', gen: 1, seq: 0, last: true, text: 'Hi', mimeType: 'audio/mpeg', audio: Buffer.from('ID3').toString('base64') });
  await until(() => audioEl.plays === 2);
  assert.ok(log.urls.length > before && audioEl.src === `blob:${log.urls.length}`, 'the chunk plays as a blob: URL');
  assert.equal(doc.created.filter((e) => e.tagName === 'AUDIO').length, 1, 'still the one <audio>');

  // Tap to talk: a recording in its own tap, posted as audio/mp4 with the language.
  view.mic.click();
  await until(() => log.gum === 2);
  await tick();
  view.mic.click();
  await until(() => log.raw.length === 1);
  assert.equal(log.raw[0][0], 'voice/utterance?sessId=S1&language=de');
  assert.equal(log.raw[0][1], 'audio/mp4');

  // Hidden → the stream closes (text mode server-side); visible → a new ticket and stream.
  doc.hidden = true; doc.fire('visibilitychange');
  assert.equal(es.closed, true);
  doc.hidden = false; doc.fire('visibilitychange');
  await until(() => log.es.length === 2);
  assert.equal(log.wake, 2, 'the wake lock is asked for again when visible');

  // Off: voice/off, the wake lock released, closing confirmation off.
  log.es[1].emit(liveState());
  view.off.click();
  await tick();
  assert.deepEqual(log.api.at(-1), ['voice/off', 'POST', { sessId: 'S1' }]);
  assert.ok(log.released >= 1);
  assert.ok(log.tg.includes('disableClosingConfirmation'));
  assert.equal(c._diag.wake, 'off');
});

test('launch: a stale version (409) says so, re-enables Start and releases the keep-awake', async () => {
  const stale = Object.assign(new Error('This proposal changed after it was shown to you'), { status: 409 });
  const { c, log } = harness({ launches: [pending], approve: stale });
  await c.openLaunch('p1');
  const { L } = c._views();
  L.start.click();
  await until(() => /changed/.test(L.msg.textContent));
  assert.equal(L.start.disabled, false);
  assert.equal(L.start.hidden, false);
  assert.equal(log.es.length, 0, 'no stream');
  assert.ok(log.released >= 1, 'wake lock released');
  assert.ok(log.tg.includes('disableClosingConfirmation'));
});

test('launch: denied or already decided → a clear line, no button', async () => {
  const { c } = harness({ launches: [{ ...pending, status: 'denied' }] });
  await c.openLaunch('p1');
  const { L } = c._views();
  assert.equal(L.start.hidden, true);
  assert.match(L.msg.textContent, /was denied/);
});

test('launch: a denied microphone still starts the session (text and audio out), the diagnostics say why', async () => {
  const { c, log } = harness({ launches: [pending, started], mic: 'denied' });
  await c.openLaunch('p1');
  c._views().L.start.click();
  await until(() => log.es.length === 1);
  assert.equal(c._diag.mic, 'denied');
  assert.equal(c._diag.micWhy, 'Permission denied');
});

test('keep-awake: no Wake Lock API → the muted inline looping video, started in the tap', async () => {
  const { c, log, doc } = harness({ launches: [pending, started], wakeLock: null });
  await c.openLaunch('p1');
  c._views().L.start.click();
  const v = doc.body.all().find((e) => e.tagName === 'VIDEO');
  assert.ok(v, 'a <video> in the page');
  assert.equal(v.plays, 1, 'played inside the tap');
  assert.equal(v.muted, true);
  assert.equal(v.loop, true);
  assert.equal(v.getAttribute('playsinline'), '');
  assert.equal(v.src, 'keep-awake.mp4', 'self-hosted, no third-party URL');
  assert.equal(c._diag.wake, 'video');
  assert.equal(log.wake, 0);
  await until(() => log.es.length === 1);
  log.es[0].emit(liveState());
  c._views().V.off.click();
  assert.equal(v.parentNode, null, 'Off removes the video');
});

test('keep-awake: the API refuses (a webview policy) → the video fallback', async () => {
  const { c, doc } = harness({ launches: [pending, started], wakeLock: 'refuse' });
  await c.openLaunch('p1');
  c._views().L.start.click();
  await until(() => c._diag.wake === 'video');
  assert.ok(doc.body.all().some((e) => e.tagName === 'VIDEO'));
  assert.match(c._diag.wakeWhy, /api refused/);
});

test('voice view opened by URL: audio locked until a tap, which turns voice on with this stream', async () => {
  const { c, log } = harness();
  c.openVoice('S1', 'demo');
  await until(() => log.es.length === 1);
  log.es[0].emit(liveState());
  const { V: view } = c._views();
  assert.equal(view.micWrap.hidden, true, 'no mic before the audio is unlocked');
  assert.equal(view.action.hidden, false);
  view.action.click();
  assert.equal(log.audioCtx, 1);
  await tick();
  assert.deepEqual(log.api.find((a) => a[0] === 'voice/on'), ['voice/on', 'POST', { sessId: 'S1' }]);
  log.es[0].emit(liveState());
  assert.equal(view.micWrap.hidden, false);
});

const offState = (sessId = 'S1', extra = {}) => ({
  type: 'voice:state', available: true, settings: { heartbeatSec: 60 },
  sessions: [{ sessId, on: false, client: 'none', mode: 'off', gen: 0, lane: [], ledger: [], ...extra }],
});

test('session view whose voice is off: voice/on is posted after the stream opens, with no tap', async () => {
  const { c, log } = harness();
  c.openVoice('S1', 'demo');
  await until(() => log.es.length === 1);
  log.es[0].open();
  assert.equal(log.api.some((a) => a[0] === 'voice/on'), false, 'nothing before the stream says the voice is off');
  log.es[0].emit(offState());
  await until(() => log.api.some((a) => a[0] === 'voice/on'));
  assert.deepEqual(log.api.find((a) => a[0] === 'voice/on'), ['voice/on', 'POST', { sessId: 'S1' }]);
  assert.ok(log.api.findIndex((a) => a[0] === 'voice/ticket') < log.api.findIndex((a) => a[0] === 'voice/on'));
  // Once per view: the next state (still off) does not ask again.
  log.es[0].emit(offState());
  await tick();
  assert.equal(log.api.filter((a) => a[0] === 'voice/on').length, 1);
  // The owner's Off stays off.
  log.es[0].emit(liveState());
  c._views().V.off.click();
  await tick();
  log.es[0].emit(offState());
  await tick();
  assert.equal(log.api.filter((a) => a[0] === 'voice/on').length, 1);
  assert.deepEqual(log.api.at(-1), ['voice/off', 'POST', { sessId: 'S1' }]);
});

test('session view: voice not available → the reason, no automatic voice/on; a refused voice/on leaves the button', async () => {
  const a = harness();
  a.c.openVoice('S1', 'demo');
  await until(() => a.log.es.length === 1);
  a.log.es[0].emit({ type: 'voice:state', available: false, reason: 'No speech key', settings: {}, sessions: [] });
  await tick();
  assert.match(a.c._views().V.status.textContent, /No speech key/);
  assert.equal(a.log.api.some((x) => x[0] === 'voice/on'), false);

  const b = harness();
  const api = b.log.api;
  b.c.openVoice('S2', 'demo');
  await until(() => b.log.es.length === 1);
  const origPush = api.push.bind(api);
  api.push = (e) => { if (e[0] === 'voice/on') throw Object.assign(new Error('Voice is busy'), { status: 409 }); return origPush(e); };
  b.log.es[0].emit(offState('S2'));
  await until(() => /Voice is busy/.test(b.c._views().V.note.textContent));
  assert.equal(b.c._views().V.action.hidden, false, 'the Turn voice on button is the fallback');
});

test('close() closes the stream and never posts voice/off; the queue is emptied and a recording discarded', async () => {
  const { c, log } = harness();
  c.openVoice('S1', 'demo');
  await until(() => log.es.length === 1);
  const es = log.es[0];
  es.open();
  es.emit(liveState());
  es.emit({ type: 'voice:say', sessId: 'S1', sayId: 's1', gen: 1, seq: 0, last: true, text: 'Hi', mimeType: 'audio/mpeg', audio: Buffer.from('ID3').toString('base64') });
  c._views().V.action.hidden === false && c._views().V.action.click();
  await tick();
  c.close();
  assert.equal(es.closed, true);
  assert.equal(c._stream(), null);
  assert.equal(log.api.some((a) => a[0] === 'voice/off'), false, 'leaving never turns the session off');
  assert.equal(c._queue.size(), 0);
  assert.equal(c._diag.stream, 'closed');
  // Nothing reconnects when the page comes back to the foreground.
  const n = log.es.length;
  c._hidden(); c._visible();
  await tick();
  assert.equal(log.es.length, n);
});

test('openVoice of another session closes the first stream and asks a ticket for the new one', async () => {
  const { c, log } = harness();
  c.openVoice('A', 'demo');
  await until(() => log.es.length === 1);
  log.es[0].open();
  c.openVoice('B', 'other');
  assert.equal(log.es[0].closed, true, "A's stream is closed");
  await until(() => log.es.length === 2);
  assert.deepEqual(log.api.filter((a) => a[0] === 'voice/ticket').map((a) => a[2]), [{ sessId: 'A' }, { sessId: 'B' }]);
  assert.match(log.es[1].url, /sessId=B&k=/);
  assert.equal(log.api.some((a) => a[0] === 'voice/off'), false);
  // A state about A no longer touches the view of B.
  log.es[1].emit(liveState());
  assert.equal(c._model().sessions.has('S1'), true);
  assert.equal(c._views().V.micWrap.hidden, true, 'B has no state of its own yet');
});

test('openVoice while the ticket for the previous session is still in flight drops the old ticket', async () => {
  const { c, log } = harness();
  c.openVoice('A', 'demo');
  c.openVoice('B', 'demo');          // A's ticket answer arrives after this
  await until(() => log.es.length >= 1);
  await tick(); await tick();
  assert.equal(log.es.length, 1, 'one stream only');
  assert.match(log.es[0].url, /sessId=B&k=/);
});

test('a card tap: unlock() does the audio part without asking the microphone', () => {
  const { c, log, doc } = harness();
  c.unlock();
  assert.equal(log.audioCtx, 1);
  const audioEl = doc.created.find((e) => e.tagName === 'AUDIO');
  assert.ok(audioEl && audioEl.plays === 1, 'the <audio> unlocked with silence');
  assert.equal(log.gum, 0, 'no microphone prompt');
  assert.equal(c._diag.audio, 'unlocked');
});

test('a run: workers strip, follow toggle through bind / unbind, a run without a session shows Resume', async () => {
  const { c, log } = harness();
  const item = { key: 'r:R1', kind: 'run', sessId: 'S1', runId: 'R1', app: null, title: 'Big refactor', state: 'busy', followed: false };
  c.openRun(item);
  await until(() => log.es.length === 1);
  const { V: view } = c._views();
  assert.equal(view.run.hidden, false);
  assert.equal(view.follow.textContent, '📌 Follow in chat');
  log.es[0].emit(liveState({ workers: [{ name: 'w1', sessId: 'W1', state: 'busy', doing: 'edits <b>x</b>', remote: true, agy: true }] }));
  assert.match(view.workers.textContent, /w1/);
  assert.match(view.workers.textContent, /edits <b>x<\/b>/, 'server text as text');
  assert.match(view.workers.textContent, /remote/);
  assert.match(view.workers.textContent, /agy/);
  view.follow.click();
  await tick(); await tick();
  assert.deepEqual(log.api.find((a) => a[0] === 'run/R1/bind'), ['run/R1/bind', 'POST', {}]);
  assert.equal(view.follow.textContent, 'Unfollow');
  view.follow.click();
  await tick(); await tick();
  assert.ok(log.api.some((a) => a[0] === 'run/R1/unbind'));

  // The run paused: no session → its state and Resume; the hub item getting a sessId opens the session.
  c.setItem({ ...item, sessId: null, state: 'paused' });
  assert.equal(log.es[0].closed, true);
  const paused = c._views();
  assert.equal(paused.V.mic, undefined);
  const resume = doc_all(c).find((e) => e.tagName === 'BUTTON');
  assert.match(doc_text(c), /This run is paused\./);
  resume.click();
  await tick(); await tick();
  assert.deepEqual(log.api.find((a) => a[0] === 'run/R1/resume'), ['run/R1/resume', 'POST', {}]);
  c.setItem({ ...item, sessId: 'S2', state: 'busy' });
  await until(() => log.es.length === 2);
  assert.match(log.es[1].url, /sessId=S2&k=/);
});
function doc_all(c) { return c._mount().all(); }
function doc_text(c) { return c._mount().textContent; }

test('tg-voice.js and the page: text only, self-hosted keep-awake, scripts in order', () => {
  const dir = path.join(__dirname, '..', 'public', 'tg-session');
  const js = fs.readFileSync(path.join(dir, 'tg-voice.js'), 'utf8');
  assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|outerHTML/, 'server text only through textContent');
  assert.doesNotMatch(js, /https?:\/\//, 'no third-party URL');
  const mp4 = fs.statSync(path.join(dir, 'keep-awake.mp4'));
  assert.ok(mp4.size > 0 && mp4.size < 16 * 1024, 'a tiny self-hosted video');
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const order = ['/pro/tg-common/miniapp.js', 'core/voice-panel.js', 'core/attach-files.js', 'tg-voice.js', 'tg-presence.js', 'tg-session.js'].map((s) => html.indexOf(`src="${s}"`));
  assert.ok(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1])), 'script order');
  assert.match(html, /<section id="voice" class="view" hidden><\/section>/);
});
