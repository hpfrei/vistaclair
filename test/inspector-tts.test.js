// The Inspector's speech log store (src/inspector-tts.js, docs/inspector-tts.md): record, list, audio, pruning, caps.
//   node --test test/inspector-tts.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createInspectorTts, audioSeconds } = require('../src/inspector-tts');

const H = 3600 * 1000;
function setup(t, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'insp-tts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'data', 'inspector-tts');
  const clock = { t: 1_700_000_000_000 };
  const keep = { h: 24 };
  const changes = [];
  const store = createInspectorTts({ dir, keepHours: () => keep.h, now: () => clock.t, onChange: () => changes.push(1), ...opts });
  t.after(() => store.stop());
  return { dir, clock, keep, store, changes };
}
const entry = (extra = {}) => ({ app: 'demo', provider: 'openai', model: 'tts-1', voice: 'alloy', format: 'mp3', mimeType: 'audio/mpeg', text: 'Hello there', chars: 11, requestMs: 420, cost: 0.000165, ok: true, ...extra });
const settle = async (store) => { await store.flush(); await store.flush(); };

test('record → list → audio readable; files are private', async (t) => {
  const { store, dir, clock } = setup(t);
  const audio = Buffer.from('ID3-fake-mp3-bytes');
  const id = store.record(entry({ at: clock.t }), audio);
  assert.match(id, /^[0-9a-f]{24}$/);
  // Readable at once (still pending), and after the write.
  assert.deepStrictEqual((await store.readAudio(id)).buffer, audio);
  await settle(store);
  const [e] = store.list();
  assert.strictEqual(e.id, id);
  assert.strictEqual(e.text, 'Hello there');
  assert.strictEqual(e.model, 'tts-1');
  assert.strictEqual(e.cost, 0.000165);
  assert.strictEqual(e.audio, true);
  assert.strictEqual(e.audioBytes, audio.length);
  const r = await store.readAudio(id);
  assert.strictEqual(r.mimeType, 'audio/mpeg');
  assert.deepStrictEqual(r.buffer, audio);
  assert.strictEqual(fs.statSync(path.join(dir, `${id}.audio`)).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(path.join(dir, 'index.json')).mode & 0o777, 0o600);
  // A new store on the same folder sees the entry.
  const again = createInspectorTts({ dir, keepHours: () => 24, now: () => clock.t });
  assert.strictEqual(again.list()[0].id, id);
  assert.ok(await again.readAudio(id));
});

test('list is newest first and carries no audio bytes', async (t) => {
  const { store, clock } = setup(t);
  store.record(entry({ at: clock.t - 2000, text: 'a' }), Buffer.from('x'));
  store.record(entry({ at: clock.t - 1000, text: 'b' }), Buffer.from('y'));
  const l = store.list();
  assert.deepStrictEqual(l.map((e) => e.text), ['b', 'a']);
  assert.ok(l.every((e) => !('buffer' in e) && !('audioData' in e)));
});

test('a failed call is logged with its error and no audio', async (t) => {
  const { store } = setup(t);
  const id = store.record(entry({ ok: false, error: 'TTS failed (500): boom', cost: null }), Buffer.from('ignored'));
  const [e] = store.list();
  assert.strictEqual(e.ok, false);
  assert.strictEqual(e.error, 'TTS failed (500): boom');
  assert.strictEqual(e.audio, false);
  assert.strictEqual(await store.readAudio(id), null);
});

test('prune by age under a fake clock removes the entry and its file', async (t) => {
  const { store, clock, dir } = setup(t);
  const old = store.record(entry({ at: clock.t }), Buffer.from('old'));
  await settle(store);
  clock.t += 23 * H;
  const fresh = store.record(entry({ at: clock.t }), Buffer.from('fresh'));
  await settle(store);
  assert.strictEqual(store.list().length, 2);
  clock.t += 2 * H;                       // old is 25 h, fresh 2 h
  assert.strictEqual(store.prune(), 1);
  await settle(store);
  assert.deepStrictEqual(store.list().map((e) => e.id), [fresh]);
  assert.strictEqual(fs.existsSync(path.join(dir, `${old}.audio`)), false);
  assert.strictEqual(fs.existsSync(path.join(dir, `${fresh}.audio`)), true);
  assert.strictEqual(await store.readAudio(old), null);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8')).map((e) => e.id), [fresh]);
});

test('recording prunes too', async (t) => {
  const { store, clock } = setup(t);
  store.record(entry({ at: clock.t }), Buffer.from('a'));
  clock.t += 30 * H;
  store.record(entry({ at: clock.t }), Buffer.from('b'));
  assert.strictEqual(store.list().length, 1);
});

test('keep time 0 logs nothing and deletes what exists', async (t) => {
  const { store, keep, dir } = setup(t);
  const id = store.record(entry(), Buffer.from('a'));
  await settle(store);
  assert.ok(fs.existsSync(path.join(dir, `${id}.audio`)));
  keep.h = 0;
  store.changed();
  await settle(store);
  assert.deepStrictEqual(store.list(), []);
  assert.strictEqual(fs.existsSync(path.join(dir, `${id}.audio`)), false);
  assert.strictEqual(store.record(entry(), Buffer.from('b')), null);
  assert.deepStrictEqual(store.list(), []);
});

test('lowering the keep time prunes at once', async (t) => {
  const { store, keep, clock } = setup(t);
  store.record(entry({ at: clock.t - 5 * H }), Buffer.from('a'));
  store.record(entry({ at: clock.t - 1 * H }), Buffer.from('b'));
  keep.h = 3;
  store.changed();
  assert.strictEqual(store.list().length, 1);
});

test('entry cap keeps the newest', async (t) => {
  const { store, clock, dir } = setup(t, { maxEntries: 3 });
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(store.record(entry({ at: clock.t + i, text: `t${i}` }), Buffer.from(`a${i}`)));
  await settle(store);
  assert.deepStrictEqual(store.list().map((e) => e.text), ['t4', 't3', 't2']);
  assert.deepStrictEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.audio')).sort(), ids.slice(2).map((i) => `${i}.audio`).sort());
});

test('audio above the cap is not stored and the entry says so', async (t) => {
  const { store, dir } = setup(t, { maxAudioBytes: 10 });
  const id = store.record(entry(), Buffer.alloc(11, 1));
  await settle(store);
  const [e] = store.list();
  assert.strictEqual(e.audio, false);
  assert.match(e.audioNote, /not stored/);
  assert.strictEqual(e.audioBytes, 11);
  assert.strictEqual(await store.readAudio(id), null);
  assert.ok(!fs.existsSync(path.join(dir, `${id}.audio`)));
});

test('texts are clipped; unknown fields are dropped', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'insp-tts-'));
  const store = createInspectorTts({ dir: path.join(root, 'd'), keepHours: () => 24 });
  store.record({ ...entry(), text: 'x'.repeat(9000), evil: 'field', error: 'nope' }, null);
  const [e] = store.list();
  assert.strictEqual(e.text.length, 4000);
  assert.strictEqual(e.textCut, true);
  assert.strictEqual(e.evil, undefined);
  store.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

test('ids cannot escape the folder', async (t) => {
  const { store, dir } = setup(t);
  const id = store.record(entry(), Buffer.from('a'));
  await settle(store);
  fs.writeFileSync(path.join(path.dirname(dir), 'secret.audio'), 'secret');
  for (const bad of ['../secret', '../inspector-tts/' + id, id + '/../' + id, '', null, undefined, {}, ['x'], 'A'.repeat(24), id + 'x', '..%2Fsecret']) {
    assert.strictEqual(await store.readAudio(bad), null, String(bad));
  }
  assert.ok(await store.readAudio(id));
});

test('a planted index entry with a bad id is ignored; orphan audio files are swept at start', async (t) => {
  const { dir, clock } = setup(t);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify([{ id: '../../x', at: clock.t, audio: true }]));
  fs.writeFileSync(path.join(dir, 'a'.repeat(24) + '.audio'), 'orphan');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep me');
  const s = createInspectorTts({ dir, keepHours: () => 24, now: () => clock.t });
  t.after(() => s.stop());
  assert.deepStrictEqual(s.list(), []);
  s.start();
  await settle(s);
  assert.ok(!fs.existsSync(path.join(dir, 'a'.repeat(24) + '.audio')));
  assert.ok(fs.existsSync(path.join(dir, 'notes.txt')));
});

test('clear removes everything and notifies', async (t) => {
  const { store, dir, changes } = setup(t);
  store.record(entry(), Buffer.from('a'));
  store.record(entry(), Buffer.from('b'));
  await settle(store);
  assert.strictEqual(store.clear(), 2);
  await settle(store);
  assert.deepStrictEqual(store.list(), []);
  assert.deepStrictEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.audio')), []);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(changes.length >= 1);
});

test('changes are throttled into one notification', async (t) => {
  const { store, changes } = setup(t);
  for (let i = 0; i < 10; i++) store.record(entry(), Buffer.from('a'));
  await new Promise((r) => setTimeout(r, 400));
  assert.strictEqual(changes.length, 1);
});

test('a throwing keepHours or onChange never breaks record', async (t) => {
  const { dir } = setup(t);
  const s = createInspectorTts({ dir: dir + '2', keepHours: () => { throw new Error('x'); }, onChange: () => { throw new Error('y'); } });
  t.after(() => { s.stop(); fs.rmSync(dir + '2', { recursive: true, force: true }); });
  assert.ok(s.record(entry(), Buffer.from('a')));
  await new Promise((r) => setTimeout(r, 300));
});

test('audioSeconds: wav, cbr mp3, Xing mp3, unknown', () => {
  // WAV: 16-bit mono 8000 Hz, 16000 data bytes = 1 s.
  const wav = Buffer.alloc(44 + 16000);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + 16000, 4); wav.write('WAVE', 8); wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(16000, 40);
  assert.ok(Math.abs(audioSeconds(wav, 'wav') - 1) < 1e-9);
  // MPEG-1 layer III, 128 kbps, 44100 Hz: header FF FB 90 00; 16000 bytes/s of CBR.
  const mp3 = Buffer.alloc(32000); mp3[0] = 0xff; mp3[1] = 0xfb; mp3[2] = 0x90; mp3[3] = 0x00;
  assert.ok(Math.abs(audioSeconds(mp3, 'mp3') - 2) < 1e-9);
  // With an ID3v2 header of 10 + 100 bytes in front.
  const id3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 100]), Buffer.alloc(100), mp3]);
  assert.ok(Math.abs(audioSeconds(id3, 'mp3') - 2) < 1e-9);
  // Xing: 100 frames x 1152 / 44100 s; tag after 4 header + 32 side-info bytes (stereo).
  const x = Buffer.alloc(2000); x[0] = 0xff; x[1] = 0xfb; x[2] = 0x90; x[3] = 0x00;
  x.write('Xing', 36); x.writeUInt32BE(1, 40); x.writeUInt32BE(100, 44);
  assert.ok(Math.abs(audioSeconds(x, 'mp3') - 100 * 1152 / 44100) < 1e-9);
  assert.strictEqual(audioSeconds(Buffer.from('not audio at all, really'), 'mp3'), null);
  assert.strictEqual(audioSeconds(Buffer.alloc(100), 'opus'), null);
  assert.strictEqual(audioSeconds(null, 'mp3'), null);
});
