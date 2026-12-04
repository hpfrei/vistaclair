const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSessionPrefs, SESSION_PREF_KEYS } = require('../src/session-prefs');

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-prefs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const file = (dir) => path.join(dir, 'data', 'app-prefs.json');
const readFile = (dir) => JSON.parse(fs.readFileSync(file(dir), 'utf8'));
const write = (dir, text) => { fs.mkdirSync(path.join(dir, 'data'), { recursive: true }); fs.writeFileSync(file(dir), text); };

test('defaults', (t) => {
  const p = createSessionPrefs(tmp(t));
  assert.strictEqual(p.get('workerRestartAt'), 0);
  assert.strictEqual(p.get('doneNeedsVerified'), false);
  assert.strictEqual(p.get('geminiWorkers'), true);
  assert.strictEqual(p.get('secondStartAsk'), true);
  assert.strictEqual(p.get('pruneImagesDays'), 0);
  assert.strictEqual(p.get('pruneFolderDays'), 0);
  assert.strictEqual(p.get('agyWorkerContext'), 200000);
  assert.strictEqual(p.get('agyWorkerRestartTurns'), 30);
  assert.ok(Object.keys(SESSION_PREF_KEYS).length === 16);
  assert.strictEqual(p.get('orchRefreshAt'), 80);
  assert.strictEqual(p.get('contextWindowCap'), 0);
  assert.strictEqual(p.get('depthGuard'), true);
  assert.strictEqual(p.get('apiTimeoutMs'), 1800000);
  assert.strictEqual(p.get('sessionEffort'), '');
  assert.strictEqual(p.get('voiceHeartbeatSec'), 60);
  assert.strictEqual(p.get('voiceQuestionGapMin'), 5);
  assert.strictEqual(p.get('inspectorTtsKeepHours'), 24);
});

test('get: an unknown key throws', (t) => {
  const p = createSessionPrefs(tmp(t));
  assert.throws(() => p.get('nope'), /unknown session setting: nope/);
  assert.throws(() => p.get('toString'), /unknown session setting: toString/);
});

// The owner's saved values of workerRestartAt, doneNeedsVerified and geminiWorkers sit at sessions.<key>.current
// in data/app-prefs.json; they are read from there, and a set writes there.
test('the saved values under sessions.<key>.current are read', (t) => {
  const dir = tmp(t);
  write(dir, JSON.stringify({ sessions: {
    workerRestartAt: { current: 0.7, new: 0.5 }, doneNeedsVerified: { current: true, new: false }, geminiWorkers: { current: false },
  } }));
  const p = createSessionPrefs(dir);
  assert.strictEqual(p.get('workerRestartAt'), 0.7);
  assert.strictEqual(p.get('doneNeedsVerified'), true);
  assert.strictEqual(p.get('geminiWorkers'), false);
  assert.deepStrictEqual(p.all().settings, { ...createSessionPrefs(tmp(t)).all().settings, workerRestartAt: 0.7, doneNeedsVerified: true, geminiWorkers: false });
});

test('set writes sessions.<key>.current; values stored under another name are kept and not read', (t) => {
  const dir = tmp(t);
  write(dir, JSON.stringify({ sessions: { doneNeedsVerified: { new: true }, workerRestartAt: { new: 0.5 } } }));
  const p = createSessionPrefs(dir);
  assert.strictEqual(p.get('doneNeedsVerified'), false);
  assert.strictEqual(p.get('workerRestartAt'), 0);
  assert.strictEqual(p.set('doneNeedsVerified', true), true);
  assert.strictEqual(p.get('doneNeedsVerified'), true);
  p.set('workerRestartAt', 0.25);
  assert.strictEqual(p.get('workerRestartAt'), 0.25);
  assert.deepStrictEqual(readFile(dir).sessions, {
    doneNeedsVerified: { new: true, current: true },
    workerRestartAt: { new: 0.5, current: 0.25 },
  });
  assert.strictEqual(p.set('workerRestartAt', 0), 0);
});

test('the other keys are stored flat', (t) => {
  const dir = tmp(t);
  const p = createSessionPrefs(dir);
  p.set('secondStartAsk', false);
  p.set('pruneImagesDays', 7);
  p.set('pruneFolderDays', 14);
  p.set('agyWorkerContext', 100000);
  p.set('agyWorkerRestartTurns', 10);
  assert.strictEqual(p.get('secondStartAsk'), false);
  assert.strictEqual(p.get('pruneImagesDays'), 7);
  assert.strictEqual(p.get('pruneFolderDays'), 14);
  assert.strictEqual(p.get('agyWorkerContext'), 100000);
  assert.strictEqual(p.get('agyWorkerRestartTurns'), 10);
  assert.deepStrictEqual(readFile(dir).sessions, {
    secondStartAsk: false, pruneImagesDays: 7, pruneFolderDays: 14, agyWorkerContext: 100000, agyWorkerRestartTurns: 10,
  });
});

test('invalid sets throw and store nothing', (t) => {
  const dir = tmp(t);
  const p = createSessionPrefs(dir);
  const bad = [
    ['workerRestartAt', 1], ['workerRestartAt', -0.1], ['workerRestartAt', '0.5'],
    ['workerRestartAt', NaN], ['workerRestartAt', Infinity], ['workerRestartAt', null],
    ['doneNeedsVerified', 'true'], ['doneNeedsVerified', 1], ['geminiWorkers', 'yes'],
    ['secondStartAsk', 'false'], ['secondStartAsk', 0],
    ['pruneImagesDays', -1], ['pruneImagesDays', 1.5], ['pruneImagesDays', '3'],
    ['pruneFolderDays', NaN],
    ['agyWorkerContext', 0], ['agyWorkerContext', 2.5], ['agyWorkerContext', '5'],
    ['agyWorkerRestartTurns', -3], ['agyWorkerRestartTurns', 0],
    ['orchRefreshAt', 100], ['orchRefreshAt', 91], ['orchRefreshAt', 101], ['orchRefreshAt', 49], ['orchRefreshAt', 0],
    ['orchRefreshAt', 80.5], ['orchRefreshAt', '80'], ['orchRefreshAt', 0.8], ['orchRefreshAt', NaN], ['orchRefreshAt', Infinity],
    ['nope', 1],
  ];
  for (const [k, v] of bad) assert.throws(() => p.set(k, v), Error, `${k} ${String(v)}`);
  assert.throws(() => p.set('pruneImagesDays', -1), /pruneImagesDays/);
  assert.throws(() => p.set('nope', 1), /unknown session setting: nope/);
  assert.strictEqual(fs.existsSync(file(dir)), false);
});

test('other app-prefs keys stay unchanged', (t) => {
  const dir = tmp(t);
  const original = { claudeAuth: 'apikey', fallbackEngine: 'terminal', x: { y: 1 } };
  write(dir, JSON.stringify(original));
  const p = createSessionPrefs(dir);
  p.set('doneNeedsVerified', true);
  p.set('pruneImagesDays', 5);
  p.set('workerRestartAt', 0.6);
  const after = readFile(dir);
  const { sessions, ...rest } = after;
  assert.deepStrictEqual(rest, original);
  assert.deepStrictEqual(sessions, { doneNeedsVerified: { current: true }, pruneImagesDays: 5, workerRestartAt: { current: 0.6 } });
});

test('a stored invalid value reads as the default', (t) => {
  const dir = tmp(t);
  write(dir, JSON.stringify({ sessions: {
    workerRestartAt: { current: 5, new: 'x' }, doneNeedsVerified: 'yes', geminiWorkers: false, secondStartAsk: 'no',
    pruneImagesDays: -2, pruneFolderDays: 1.5, agyWorkerContext: 0, agyWorkerRestartTurns: null,
  } }));
  const p = createSessionPrefs(dir);
  assert.deepStrictEqual(p.all(), createSessionPrefs(tmp(t)).all());
  assert.strictEqual(p.get('workerRestartAt'), 0);
  assert.strictEqual(p.get('doneNeedsVerified'), false);
  assert.strictEqual(p.get('geminiWorkers'), true, 'a flat value of a key stored under current is not read');
});

test('corrupt or non-object file reads as defaults', (t) => {
  const defaults = createSessionPrefs(tmp(t)).all();
  for (const text of ['{ not json', '[1,2]', 'null', '{"sessions":[1]}']) {
    const dir = tmp(t);
    write(dir, text);
    assert.deepStrictEqual(createSessionPrefs(dir).all(), defaults, text);
  }
});

test('reads on every call (no cache)', (t) => {
  const dir = tmp(t);
  const p = createSessionPrefs(dir);
  assert.strictEqual(p.get('pruneImagesDays'), 0);
  write(dir, JSON.stringify({ sessions: { pruneImagesDays: 9 } }));
  assert.strictEqual(p.get('pruneImagesDays'), 9);
});

test('all() has the exact shape', (t) => {
  const dir = tmp(t);
  const p = createSessionPrefs(dir);
  assert.deepStrictEqual(p.all(), {
    settings: {
      workerRestartAt: 0, doneNeedsVerified: false, geminiWorkers: true,
      secondStartAsk: true, pruneImagesDays: 0, pruneFolderDays: 0, agyWorkerContext: 200000, agyWorkerRestartTurns: 30, orchRefreshAt: 80,
      contextWindowCap: 0, depthGuard: true, apiTimeoutMs: 1800000, sessionEffort: '',
      voiceHeartbeatSec: 60, voiceQuestionGapMin: 5, inspectorTtsKeepHours: 24,
    },
  });
  p.set('doneNeedsVerified', true);
  p.set('agyWorkerRestartTurns', 12);
  const a = p.all();
  assert.strictEqual(a.settings.doneNeedsVerified, true);
  assert.strictEqual(a.settings.agyWorkerRestartTurns, 12);
});

test('orchRefreshAt: 50 to 90 is accepted and stored, 100 and above are refused', (t) => {
  const dir = tmp(t);
  const p = createSessionPrefs(dir);
  for (const v of [50, 75, 90]) assert.strictEqual(p.set('orchRefreshAt', v), v);
  assert.strictEqual(p.get('orchRefreshAt'), 90);
  assert.throws(() => p.set('orchRefreshAt', 100), /orchRefreshAt: must be an integer from 50 to 90/);
  assert.strictEqual(p.get('orchRefreshAt'), 90, 'a refused value changes nothing');
  assert.deepStrictEqual(readFile(dir).sessions, { orchRefreshAt: 90 });
  // A stored value out of range (edited by hand) reads as the default.
  write(dir, JSON.stringify({ sessions: { orchRefreshAt: 100 } }));
  assert.strictEqual(createSessionPrefs(dir).get('orchRefreshAt'), 80);
});

test('voiceHeartbeatSec: 0 (off) and 15 to 3600 are stored, 1 to 14 and the rest are refused', (t) => {
  const p = createSessionPrefs(tmp(t));
  for (const v of [0, 15, 60, 3600]) { assert.strictEqual(p.set('voiceHeartbeatSec', v), v); assert.strictEqual(p.get('voiceHeartbeatSec'), v); }
  for (const v of [1, 10, 14, 3601, -1, 60.5, '60', null, NaN]) {
    assert.throws(() => p.set('voiceHeartbeatSec', v), /voiceHeartbeatSec: must be 0 \(off\) or an integer from 15 to 3600/, String(v));
  }
  assert.strictEqual(p.get('voiceHeartbeatSec'), 3600, 'a refused value changes nothing');
});

test('voiceQuestionGapMin: 1 to 120 is stored, the rest refused', (t) => {
  const p = createSessionPrefs(tmp(t));
  for (const v of [1, 5, 120]) { assert.strictEqual(p.set('voiceQuestionGapMin', v), v); assert.strictEqual(p.get('voiceQuestionGapMin'), v); }
  for (const v of [0, 121, -3, 2.5, '5', null]) assert.throws(() => p.set('voiceQuestionGapMin', v), /voiceQuestionGapMin: must be an integer from 1 to 120/, String(v));
});

test('inspectorTtsKeepHours: 0 to 720 is stored, the rest refused', (t) => {
  const p = createSessionPrefs(tmp(t));
  for (const v of [0, 1, 24, 720]) { assert.strictEqual(p.set('inspectorTtsKeepHours', v), v); assert.strictEqual(p.get('inspectorTtsKeepHours'), v); }
  for (const v of [-1, 721, 1.5, '24', null, NaN]) assert.throws(() => p.set('inspectorTtsKeepHours', v), /inspectorTtsKeepHours: must be/, String(v));
  assert.strictEqual(p.get('inspectorTtsKeepHours'), 720);
});
