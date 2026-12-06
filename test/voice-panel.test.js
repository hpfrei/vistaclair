// The voice middleman's browser panel (public/voice-panel.js): the pure parts —
// who gets the toggle, the playback queue, the voice:state reducer, the panel
// mic, the lane — and how sdk-panel.js, input-io.js and index.html wire it.
//
//   node --test test/voice-panel.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const V = require('../public/voice-panel.js');
const { tabInfo } = require('../public/tab-hooks.js');

const read = (f) => fs.readFileSync(path.join(__dirname, '../public', f), 'utf8');

// A player that records what it plays and ends each chunk at once.
function fakePlayer() {
  const p = { played: [], stops: 0, play: async (c) => { p.played.push(`${c.sayId}:${c.seq}`); }, stop: () => { p.stops++; } };
  return p;
}
const say = (sayId, seq, gen = 1, extra = {}) => ({ type: 'voice:say', sessId: 's1', sayId, gen, seq, last: false, text: 't', mimeType: 'audio/mpeg', audio: 'AAAA', ...extra });

test('toggle: sdk simple sessions and orchestrators only', () => {
  const t = (kind, role) => V.toggleVisible(tabInfo('t', { kind, settings: role ? { orchestration: { role, runId: 'r' } } : {} }));
  assert.strictEqual(t('sdk', null), true);
  assert.strictEqual(t('sdk', 'orchestrator'), true);
  assert.strictEqual(t('sdk', 'worker'), false);
  assert.strictEqual(t('cli', null), false);
  assert.strictEqual(t('cli', 'orchestrator'), false);
  assert.strictEqual(V.toggleVisible({ engine: 'sdk', role: null }), true);
  assert.strictEqual(V.toggleVisible({ engine: 'cli', role: null }), false);
});

test('toggle: hidden until the server answers, disabled with its reason when unavailable', () => {
  let m = V.emptyModel();
  assert.strictEqual(V.toggleView(m, 's1').hidden, true);
  m = V.applyState(m, { type: 'voice:state', available: false, reason: 'No TTS model configured', settings: {}, sessions: [] });
  const t = V.toggleView(m, 's1');
  assert.deepStrictEqual([t.hidden, t.disabled, t.title], [false, true, 'No TTS model configured']);
  m = V.applyState(m, { available: true, settings: { heartbeatSec: 60, questionGapMin: 5 }, sessions: [{ sessId: 's1', on: true }] });
  const on = V.toggleView(m, 's1');
  assert.deepStrictEqual([on.disabled, on.on, on.label], [false, true, '🎧 Voice on']);
  assert.strictEqual(V.toggleView(m, 'other').label, '🎧 Voice');
});

test('voice:state reducer: resume here, unavailable with the reason, live, off', () => {
  const st = (client, on = true) => V.applyState(V.emptyModel(), { available: true, sessions: [{ sessId: 's1', on, client, gen: 3 }] });
  const mode = (m, o) => V.sessionMode(m, m.sessions.get('s1'), o);
  assert.strictEqual(mode(st('other')).mode, 'resume');
  assert.match(mode(st('other')).text, /another window — take over/);
  assert.strictEqual(mode(st('none')).mode, 'resume');
  assert.strictEqual(mode(st('none')).text, 'Tap to resume audio here');
  assert.strictEqual(mode(st('you')).mode, 'live');
  assert.strictEqual(mode(st('you'), { audioUnlocked: false }).mode, 'resume');
  assert.strictEqual(mode(st('none', false)).mode, 'off');
  const un = V.applyState(V.emptyModel(), { available: false, reason: 'Voice budget reached', sessions: [] });
  assert.deepStrictEqual(V.sessionMode(un, null), { mode: 'unavailable', text: 'Voice budget reached' });
});

test('voice:lane adds an entry once, keeps the last 100', () => {
  let m = V.applyState(V.emptyModel(), { available: true, sessions: [{ sessId: 's1', on: true, lane: [{ id: 'a', at: 1, kind: 'heard', text: 'x' }] }] });
  V.applyLane(m, { sessId: 's1', entry: { id: 'a', at: 1, kind: 'heard', text: 'x' } });
  V.applyLane(m, { sessId: 's1', entry: { id: 'b', at: 2, kind: 'said', text: 'y' } });
  assert.deepStrictEqual(m.sessions.get('s1').lane.map((e) => e.id), ['a', 'b']);
  for (let i = 0; i < 150; i++) V.applyLane(m, { sessId: 's1', entry: { id: `n${i}`, at: 3 + i, kind: 'note', text: '' } });
  assert.strictEqual(m.sessions.get('s1').lane.length, V.LANE_MAX);
  assert.strictEqual(V.applyLane(m, { sessId: 'nope', entry: { id: 'z' } }), m);
});

test('playback queue: plays chunks in seq order', async () => {
  const p = fakePlayer();
  const q = V.createPlayQueue(p);
  q.push(say('a', 2)); q.push(say('a', 0)); q.push(say('a', 1));
  q.push(say('b', 0));
  await q.drain();
  assert.deepStrictEqual(p.played, ['a:0', 'a:1', 'a:2', 'b:0']);
  assert.strictEqual(q.size(), 0);
});

test('playback queue: a voice:say of an older gen is ignored', async () => {
  const p = fakePlayer();
  const q = V.createPlayQueue(p);
  assert.strictEqual(q.push(say('a', 0, 5)), true);
  assert.strictEqual(q.push(say('b', 0, 4)), false);
  await q.drain();
  assert.deepStrictEqual(p.played, ['a:0']);
  // A newer gen drops what is still waiting of the older one.
  q.push(say('c', 0, 5)); q.push(say('c', 1, 5));
  q.push(say('d', 0, 6));
  await q.drain();
  assert.deepStrictEqual(p.played.slice(1), ['d:0']);
});

test('playback queue: flush and barge-in empty it and stop playback', async () => {
  const p = fakePlayer();
  const q = V.createPlayQueue(p);
  q.push(say('a', 0)); q.push(say('a', 1));
  assert.strictEqual(q.size(), 2);
  q.flush(1);
  assert.strictEqual(q.size(), 0);
  await q.drain();
  assert.deepStrictEqual(p.played, []);

  q.push(say('b', 0, 2)); q.push(say('b', 1, 2));
  q.bargeIn();
  assert.strictEqual(q.size(), 0);
  // Speech of the old gen still in flight is ignored; the server's newer gen plays.
  assert.strictEqual(q.push(say('b', 2, 2)), false);
  assert.strictEqual(q.push(say('c', 0, 3)), true);
  await q.drain();
  assert.deepStrictEqual(p.played, ['c:0']);
});

test('playback queue: barge-in while a chunk plays stops it', async () => {
  let release; const p = { stops: 0, play: () => new Promise((r) => { release = r; }), stop() { p.stops++; release?.(); } };
  const q = V.createPlayQueue(p);
  q.push(say('a', 0)); q.push(say('a', 1));
  await Promise.resolve(); await Promise.resolve();
  assert.strictEqual(q.speaking(), true);
  assert.strictEqual(V.speakerText(q), 'Speaking (1 queued)');
  q.bargeIn();
  assert.strictEqual(p.stops, 1);
  assert.strictEqual(q.speaking(), false);
  assert.strictEqual(V.speakerText(q), 'Not speaking');
});

test('mic: idle, recording, transcribing, unavailable', () => {
  const m = new V.MicModel();
  assert.deepStrictEqual(m.view(), { kind: 'idle', label: 'Tap to talk', disabled: false, cancel: false });
  m.start(); m.tick(7000);
  assert.deepStrictEqual(m.view(), { kind: 'recording', label: '● 0:07 — tap to send', disabled: false, cancel: true });
  m.transcribing();
  assert.strictEqual(m.view().label, 'Transcribing…');
  m.done();
  assert.strictEqual(m.view().kind, 'idle');
  assert.strictEqual(new V.MicModel('This browser cannot record audio').view().label, 'Mic unavailable — This browser cannot record audio');
});

test('mic: vcinput:recording { on: true } pauses it, { on: false } frees it', () => {
  const m = new V.MicModel();
  const target = new EventTarget();
  let n = 0;
  const off = V.bindInputMic(target, m, () => n++);
  target.dispatchEvent(new CustomEvent('vcinput:recording', { detail: { on: true } }));
  assert.deepStrictEqual([m.view().kind, m.view().label, m.view().disabled], ['paused', 'Paused — input mic in use', true]);
  target.dispatchEvent(new CustomEvent('vcinput:recording', { detail: { on: false } }));
  assert.strictEqual(m.view().kind, 'idle');
  off();
  target.dispatchEvent(new CustomEvent('vcinput:recording', { detail: { on: true } }));
  assert.strictEqual(m.view().kind, 'idle');
  assert.strictEqual(n, 2);
});

test('lane: every kind of the contract renders, newest first, with the ms per step', () => {
  const kinds = ['heard', 'said', 'sent', 'asked', 'answered', 'dropped', 'note'];
  for (const kind of kinds) {
    const it = V.laneItem({ id: kind, at: 1, kind, text: `<b>${kind}</b>`, ms: { stt: 420, decide: 800.4, tts: 300 } });
    assert.strictEqual(it.kind, kind);
    assert.ok(it.icon && it.label);
    assert.strictEqual(it.text, `<b>${kind}</b>`);   // text, never markup
    assert.strictEqual(it.ms, 'stt 420 · decide 800 · tts 300 ms');
  }
  assert.strictEqual(V.laneItem({ kind: 'asked', text: 'q' }).label, 'middleman asks');
  assert.strictEqual(V.laneItem({ kind: 'heard', text: 'x' }).ms, '');
  assert.strictEqual(V.laneItem({ kind: 'weird', text: 'x' }).kind, 'note');
  // a typed utterance and a line given as text (no audio client) have their own mark
  assert.deepStrictEqual([V.laneItem({ kind: 'heard', typed: true, text: 'x' }).icon, V.laneItem({ kind: 'heard', typed: true, text: 'x' }).kind], ['⌨', 'heard']);
  assert.strictEqual(V.laneItem({ kind: 'heard', text: 'x' }).icon, '🎙');
  assert.strictEqual(V.laneItem({ kind: 'said', mode: 'text', text: 'x' }).icon, '💬');
  assert.strictEqual(V.laneItem({ kind: 'said', text: 'x' }).icon, '🔊');
  const order = V.laneOrder([{ id: 1, at: 10 }, { id: 2, at: 30 }, { id: 3, at: 30 }, { id: 4, at: 20 }]).map((e) => e.id);
  assert.deepStrictEqual(order, [3, 2, 4, 1]);
});

test('typed line: voice:text for a trimmed text of 1 to 4000 characters, else nothing', () => {
  assert.deepStrictEqual(V.textMessage('S1', '  hello  '), { type: 'voice:text', sessId: 'S1', text: 'hello' });
  assert.strictEqual(V.textMessage('S1', '   '), null);
  assert.strictEqual(V.textMessage('', 'hi'), null);
  assert.strictEqual(V.textMessage('S1', 'x'.repeat(4001)), null);
  assert.strictEqual(V.textMessage('S1', 'x'.repeat(4000)).text.length, 4000);
  assert.strictEqual(V.TEXT_MAX, 4000);
});

test('heartbeat, requests and pending question texts', () => {
  assert.strictEqual(V.heartbeatText({ everySec: 60, nextAt: 142000 }, 100000), 'Next check in 42 s');
  assert.strictEqual(V.heartbeatText({ everySec: 0, nextAt: null }, 0), 'Checks off');
  assert.strictEqual(V.heartbeatText({ everySec: 60, nextAt: null }, 0), 'Idle — no checks');
  assert.strictEqual(V.ledgerItem({ id: 'r1', kind: 'send', text: 'x', at: 0 }, 1e6).status, 'sent · waiting for turn end');
  assert.strictEqual(V.ledgerItem({ id: 'r2', kind: 'ask-orch', text: 'x', at: 0 }, 180000).status, 'asked orchestrator · 3 min ago');
  assert.strictEqual(V.askView({ askId: 'a', questions: [{ question: 'Which?', options: ['A', 'B'] }] }).title, 'Session asks');
  assert.strictEqual(V.askView({ askId: 'a', from: 'orch-1-w2', questions: [{ question: 'Which?' }] }).title, 'orch-1-w2');
  assert.strictEqual(V.askView({ kind: 'clarify', text: 'Which file?' }).title, 'Middleman asks');
  assert.strictEqual(V.askView(null), null);
});

test('silent wav is a valid 50 ms RIFF', () => {
  const w = V.silentWav(50);
  assert.strictEqual(Buffer.from(w.slice(0, 4)).toString(), 'RIFF');
  assert.strictEqual(w.length, 44 + 400 * 2);
});

test('wiring: the toggle and slot in the SDK panel, the event, the tags', () => {
  const sdk = read('sdk-panel.js');
  assert.match(sdk, /data-act="voice"/);
  assert.match(sdk, /class="vp-slot hidden"/);
  assert.match(sdk, /VcVoice\?\.attach\(this\)/);
  const io = read('input-io.js');
  assert.match(io, /vcinput:recording/);
  assert.match(io, /window\.VcInput = \{[^}]*\bRecorder\b/);
  const html = read('index.html');
  assert.ok(html.indexOf('input-io.js') < html.indexOf('voice-panel.js'));
  assert.ok(html.indexOf('voice-panel.js') < html.indexOf('sdk-panel.js'));
  assert.match(html, /href="voice-panel\.css"/);
  assert.ok(!/\sstyle=|innerHTML|insertAdjacentHTML/.test(read('voice-panel.js').replace(/\/\/.*$/gm, '')));
});
