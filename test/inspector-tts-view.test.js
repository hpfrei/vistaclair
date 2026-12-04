// The Inspector's Speech (TTS) section in the browser (public/inspector-tts.js, docs/inspector-tts.md): the row model,
// the formats, the state, and the section itself on the real Sessions-tab markup: hidden and silent until the
// server's first `inspector:tts` message, a play button that plays one clip at a time, the keep-time field, Clear.
//   node --test test/inspector-tts-view.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const T = require('../public/inspector-tts.js');
const { loadInspector } = require('./inspector-sandbox');

const PUB = path.join(__dirname, '..', 'public');
const NOW = new Date(2026, 11, 4, 15, 30, 0).getTime();          // local time: Dec 4 2026, 15:30
const at = (d, h, m, s = 0) => new Date(2026, 11, d, h, m, s).getTime();
const entry = (extra = {}) => ({
  id: 'a'.repeat(24), at: at(4, 14, 5, 9), app: 'demo', source: null, provider: 'openai', model: 'tts-1', voice: 'nova',
  format: 'mp3', mimeType: 'audio/mpeg', text: 'Hello there', textCut: false, sentText: null, chars: 11, requestMs: 420,
  audioBytes: 1000, audioSec: 3.44, cost: 0.000165, ok: true, error: null, audio: true, audioNote: null, ...extra,
});

test('formats: time (today vs older), cost, request, audio length', () => {
  assert.strictEqual(T.formatTime(at(4, 14, 5, 9), NOW), '14:05:09');
  assert.strictEqual(T.formatTime(at(3, 14, 5, 9), NOW), 'Dec 3 14:05');
  assert.strictEqual(T.formatTime(new Date(2025, 11, 4, 9, 0).getTime(), NOW), 'Dec 4 09:00');   // same day number, other year
  assert.strictEqual(T.formatTime(undefined, NOW), '');
  assert.strictEqual(T.formatFullTime(at(4, 14, 5, 9)), '2026-12-04 14:05:09');
  assert.strictEqual(T.formatCost(0.000165), '$0.00017');
  assert.strictEqual(T.formatCost(0.0123), '$0.012');
  assert.strictEqual(T.formatCost(1.5), '$1.50');
  assert.strictEqual(T.formatCost(0), '$0');
  assert.strictEqual(T.formatCost(null), '');
  assert.strictEqual(T.formatRequest(420), '420 ms');
  assert.strictEqual(T.formatRequest(2340), '2.3 s');
  assert.strictEqual(T.formatRequest(null), '');
  assert.strictEqual(T.formatAudio(3.44), '3.4 s');
  assert.strictEqual(T.formatAudio(65), '1:05');
  assert.strictEqual(T.formatAudio(null), '');
});

test('row model: a successful entry', () => {
  const m = T.rowModel(entry(), { now: NOW });
  assert.strictEqual(m.time, '14:05:09');
  assert.strictEqual(m.who, 'demo');
  assert.strictEqual(m.modelVoice, 'tts-1 · nova');
  assert.strictEqual(m.text, 'Hello there');
  assert.strictEqual(m.sent, null);
  assert.strictEqual(m.chars, '11 chars');
  assert.strictEqual(m.price, '$0.00017');
  assert.strictEqual(m.request, '420 ms');
  assert.strictEqual(m.audio, '3.4 s');
  assert.strictEqual(m.canPlay, true);
  assert.strictEqual(m.expandable, false);
});

test('row model: the voice middleman, clipped and expanded text, the sent text when it differs', () => {
  const long = 'word '.repeat(100).trim();
  const e = entry({ app: 'platform', source: 'voice middleman', text: long, sentText: 'sent version' });
  const m = T.rowModel(e, { now: NOW });
  assert.strictEqual(m.who, 'voice middleman');
  assert.match(m.whoTitle, /platform/);
  assert.ok(m.text.length <= T.TEXT_CLIP + 1 && m.text.endsWith('…'));
  assert.strictEqual(m.sent, 'sent version');
  assert.strictEqual(m.expandable, true);
  const open = T.rowModel(e, { now: NOW, expanded: true });
  assert.strictEqual(open.text, long);
  // The same sent text is not shown twice.
  assert.strictEqual(T.rowModel(entry({ sentText: 'Hello there' }), { now: NOW }).sent, null);
});

test('row model: an unpriced call, an older day, no audio length', () => {
  const m = T.rowModel(entry({ cost: null, audioSec: null, at: at(2, 8, 0, 0) }), { now: NOW });
  assert.strictEqual(m.price, 'unpriced');
  assert.strictEqual(m.audio, '');
  assert.strictEqual(m.time, 'Dec 2 08:00');
});

test('row model: a failed entry shows its error, no play, no price', () => {
  const m = T.rowModel(entry({ ok: false, error: 'TTS failed (500): boom', audio: false, cost: null, audioSec: null }), { now: NOW });
  assert.strictEqual(m.ok, false);
  assert.strictEqual(m.error, 'TTS failed (500): boom');
  assert.strictEqual(m.canPlay, false);
  assert.strictEqual(m.price, '');
  const html = T.rowHtml(m);
  assert.match(html, /insp-tts-err/);
  assert.match(html, /TTS failed \(500\): boom/);
  assert.doesNotMatch(html, /data-play=/);
});

test('row html: a play button for a stored audio; an oversized one says why; text is escaped', () => {
  assert.match(T.rowHtml(T.rowModel(entry(), { now: NOW })), /data-play="a{24}"/);
  const big = T.rowHtml(T.rowModel(entry({ audio: false, audioNote: 'not stored: 6.0 MB is over the 5 MB limit' }), { now: NOW }));
  assert.doesNotMatch(big, /data-play=/);
  assert.match(big, /not stored: 6\.0 MB/);
  const x = T.rowHtml(T.rowModel(entry({ text: '<img src=x onerror=alert(1)> & "q"' }), { now: NOW }));
  assert.doesNotMatch(x, /<img/);
  assert.match(x, /&lt;img src=x onerror=alert\(1\)&gt; &amp; &quot;q&quot;/);
});

test('state: hidden until the first message; entries replace; a pruned playing clip stops', () => {
  const s = T.createState();
  assert.strictEqual(s.answered, false);
  assert.strictEqual(T.applyMessage(s, { type: 'prefs:sessions' }), false);
  assert.strictEqual(T.applyMessage(s, { type: 'inspector:tts' }), false);      // no entries array: not the message
  assert.strictEqual(s.answered, false);
  s.playingId = 'b'.repeat(24); s.expanded.add('b'.repeat(24));
  assert.strictEqual(T.applyMessage(s, { type: 'inspector:tts', entries: [entry()], keepHours: 24 }), true);
  assert.strictEqual(s.answered, true);
  assert.strictEqual(s.keepHours, 24);
  assert.strictEqual(s.playingId, null);
  assert.strictEqual(s.expanded.size, 0);
  assert.strictEqual(T.rowsHtml(T.createState()), '<p class="insp-empty">No speech calls logged yet.</p>');
});

test('keep value: integers from 0 to 720 only', () => {
  for (const [v, want] of [['24', 24], [' 0 ', 0], ['720', 720], ['721', null], ['-1', null], ['1.5', null], ['', null], ['abc', null], [undefined, null]]) {
    assert.strictEqual(T.keepValue(v), want, String(v));
  }
});

// ---- the section on the real markup ----

class FakeAudio {
  constructor() { this.src = ''; this.paused = true; this.handlers = {}; FakeAudio.made.push(this); }
  addEventListener(t, f) { this.handlers[t] = f; }
  play() { this.paused = false; FakeAudio.plays.push(this.src); return Promise.resolve(); }
  pause() { this.paused = true; }
}
FakeAudio.made = []; FakeAudio.plays = [];

function loadPage() {
  FakeAudio.made = []; FakeAudio.plays = [];
  const page = loadInspector();
  const { window, document } = page;
  const modules = [];
  window.dashboard.registerModule = (prefix, handler) => modules.push({ prefix, handler });
  window.Audio = FakeAudio;
  const errors = [];
  window.console = { ...console, warn: (...a) => errors.push(a.join(' ')), error: (...a) => errors.push(a.join(' ')) };
  vm.runInContext(fs.readFileSync(path.join(PUB, 'inspector-tts.js'), 'utf8'), vm.createContext(window), { filename: 'inspector-tts.js' });
  const deliver = (msg) => { const m = modules.find((x) => msg.type.startsWith(x.prefix)); assert.ok(m, 'a module takes the message'); m.handler(msg); };
  return { ...page, modules, deliver, errors, section: document.getElementById('inspectorTts') };
}

test('page: the section registers for inspector:tts, stays hidden and silent before the first message', () => {
  const p = loadPage();
  assert.deepStrictEqual(p.modules.map((m) => m.prefix), ['inspector:tts']);
  assert.ok(p.section);
  assert.strictEqual(p.section.hidden, true);
  assert.strictEqual(p.section.innerHTML, '');
  assert.strictEqual(FakeAudio.made.length, 0);
  assert.deepStrictEqual(p.sent, []);
  assert.deepStrictEqual(p.errors, []);
  // The session groups still draw into their own body, beside the section.
  assert.ok(p.document.getElementById('inspectorSessionsGrid'));
  assert.strictEqual(p.section.parentNode, p.document.getElementById('inspectorSessions'));
});

test('page: a page without the section or without the dashboard object does nothing and does not throw', () => {
  const { loadInspector: load } = require('./inspector-sandbox');
  const page = load();
  const ctx = vm.createContext(page.window);
  page.window.dashboard.registerModule = undefined;
  assert.doesNotThrow(() => vm.runInContext(fs.readFileSync(path.join(PUB, 'inspector-tts.js'), 'utf8'), ctx, { filename: 'inspector-tts.js' }));
  assert.strictEqual(page.document.getElementById('inspectorTts').hidden, true);
  const p2 = load();
  p2.document.getElementById('inspectorTts').remove?.();
  p2.window.dashboard.registerModule = () => assert.fail('no section, nothing to register');
  assert.doesNotThrow(() => vm.runInContext(fs.readFileSync(path.join(PUB, 'inspector-tts.js'), 'utf8'), vm.createContext(p2.window), { filename: 'inspector-tts.js' }));
});

test('page: the first message shows the section with count, rows, keep time; the groups redraw without losing it', () => {
  const p = loadPage();
  const a = entry({ id: '1'.repeat(24), text: 'First' });
  const b = entry({ id: '2'.repeat(24), text: 'Second', ok: false, error: 'TTS failed (500): boom', audio: false });
  p.deliver({ type: 'inspector:tts', entries: [b, a], keepHours: 24 });
  assert.strictEqual(p.section.hidden, false);
  assert.match(p.section.querySelector('h3').textContent, /Speech \(TTS\)/);
  assert.strictEqual(p.section.querySelector('.insp-tts-count').textContent, '2 calls');
  assert.strictEqual(p.section.querySelector('.insp-tts-keep-input').value, '24');
  assert.strictEqual(p.section.querySelectorAll('.insp-tts-row').length, 2);
  assert.strictEqual(p.section.querySelectorAll('[data-play]').length, 1);
  // A session summary push redraws the groups only.
  p.mod.handleMessage({ type: 'inspector:sessions', sessions: [], removed: [] });
  assert.strictEqual(p.section.querySelectorAll('.insp-tts-row').length, 2);
  assert.strictEqual(p.section.hidden, false);
});

test('page: play starts one clip; another row stops the first; the same button stops it; pruned clip stops', () => {
  const p = loadPage();
  const a = entry({ id: '1'.repeat(24) }); const b = entry({ id: '2'.repeat(24) });
  p.deliver({ type: 'inspector:tts', entries: [b, a], keepHours: 24 });
  p.section.querySelector(`[data-play="${a.id}"]`).click();
  assert.strictEqual(FakeAudio.made.length, 1);
  assert.strictEqual(FakeAudio.plays[0], `/api/inspector/tts/${a.id}/audio`);
  assert.ok(p.section.querySelector(`[data-play="${a.id}"].playing`));
  p.section.querySelector(`[data-play="${b.id}"]`).click();
  assert.strictEqual(FakeAudio.made.length, 1, 'one audio element');
  assert.strictEqual(FakeAudio.plays[1], `/api/inspector/tts/${b.id}/audio`);
  assert.strictEqual(p.section.querySelectorAll('.playing').length, 1);
  assert.ok(p.section.querySelector(`[data-play="${b.id}"].playing`));
  p.section.querySelector(`[data-play="${b.id}"]`).click();                      // again: stop
  assert.strictEqual(FakeAudio.made[0].paused, true);
  assert.strictEqual(p.section.querySelectorAll('.playing').length, 0);
  p.section.querySelector(`[data-play="${a.id}"]`).click();
  FakeAudio.made[0].handlers.ended();                                            // played to the end
  assert.strictEqual(p.section.querySelectorAll('.playing').length, 0);
  p.section.querySelector(`[data-play="${a.id}"]`).click();
  p.deliver({ type: 'inspector:tts', entries: [b], keepHours: 24 });             // pruned while playing
  assert.strictEqual(FakeAudio.made[0].paused, true);
});

test('page: click on the text expands it; keep time saves through prefs:sessions:set; a bad value does not send; Clear sends', () => {
  const p = loadPage();
  const long = 'word '.repeat(100).trim();
  p.deliver({ type: 'inspector:tts', entries: [entry({ text: long })], keepHours: 24 });
  assert.ok(p.section.querySelector('.insp-tts-text').textContent.endsWith('…'));
  p.section.querySelector('.insp-tts-text').click();
  assert.strictEqual(p.section.querySelector('.insp-tts-text').textContent, long);
  p.section.querySelector('.insp-tts-text').click();
  assert.ok(p.section.querySelector('.insp-tts-text').textContent.endsWith('…'));

  const input = p.section.querySelector('.insp-tts-keep-input');
  input.value = '48';
  input.dispatchEvent(new p.window.Event('change', { bubbles: true }));
  assert.strictEqual(p.sent.length, 1);
  assert.strictEqual(p.sent[0].type, 'prefs:sessions:set');
  assert.strictEqual(p.sent[0].key, 'inspectorTtsKeepHours');
  assert.strictEqual(p.sent[0].value, 48);
  input.value = '9999';
  input.dispatchEvent(new p.window.Event('change', { bubbles: true }));
  assert.strictEqual(p.sent.length, 1, 'refused client-side');
  assert.strictEqual(input.value, '24', 'the field goes back to the saved value');

  p.section.querySelector('.insp-tts-clear').click();
  assert.strictEqual(JSON.stringify(p.sent[1]), '{"type":"inspector:tts:clear"}');
  // An empty log: Clear is disabled and sends nothing.
  p.deliver({ type: 'inspector:tts', entries: [], keepHours: 24 });
  assert.strictEqual(p.section.querySelector('.insp-tts-clear').disabled, true);
  p.section.querySelector('.insp-tts-clear').click();
  assert.strictEqual(p.sent.length, 2);
  assert.match(p.section.textContent, /No speech calls logged yet/);
});
