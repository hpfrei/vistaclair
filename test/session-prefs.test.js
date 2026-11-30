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

test('defaults per method and global', (t) => {
  const p = createSessionPrefs(tmp(t));
  assert.strictEqual(p.get('workerRestartAt', 'current'), 0);
  assert.strictEqual(p.get('workerRestartAt', 'new'), 0.8);
  assert.strictEqual(p.get('doneNeedsVerified', 'current'), false);
  assert.strictEqual(p.get('doneNeedsVerified', 'new'), true);
  assert.strictEqual(p.get('geminiWorkers', 'current'), true);
  assert.strictEqual(p.get('geminiWorkers', 'new'), false);
  assert.strictEqual(p.get('secondStartAsk'), true);
  assert.strictEqual(p.get('pruneImagesDays'), 0);
  assert.strictEqual(p.get('pruneFolderDays'), 0);
  assert.strictEqual(p.get('agyWorkerContext'), 200000);
  assert.strictEqual(p.get('agyWorkerRestartTurns'), 30);
  assert.ok(Object.keys(SESSION_PREF_KEYS).length === 8);
});

test('get: unknown key throws, unknown method returns null', (t) => {
  const p = createSessionPrefs(tmp(t));
  assert.throws(() => p.get('nope', 'current'), /unknown session setting: nope/);
  assert.strictEqual(p.get('workerRestartAt', 'other'), null);
  assert.strictEqual(p.get('workerRestartAt'), null);
  assert.strictEqual(p.get('workerRestartAt', 'toString'), null);
});

test('per-method set/get are independent', (t) => {
  const dir = tmp(t);
  const p = createSessionPrefs(dir);
  assert.strictEqual(p.set('doneNeedsVerified', 'current', true), true);
  assert.strictEqual(p.get('doneNeedsVerified', 'current'), true);
  assert.strictEqual(p.get('doneNeedsVerified', 'new'), true);
  p.set('workerRestartAt', 'new', 0.5);
  p.set('workerRestartAt', 'current', 0.25);
  assert.strictEqual(p.get('workerRestartAt', 'new'), 0.5);
  assert.strictEqual(p.get('workerRestartAt', 'current'), 0.25);
  p.set('doneNeedsVerified', 'new', false);
  assert.strictEqual(p.get('doneNeedsVerified', 'current'), true);
  assert.strictEqual(p.get('doneNeedsVerified', 'new'), false);
  assert.deepStrictEqual(readFile(dir).sessions, {
    doneNeedsVerified: { current: true, new: false },
    workerRestartAt: { new: 0.5, current: 0.25 },
  });
  assert.strictEqual(p.set('workerRestartAt', 'current', 0), 0);
});

test('global keys ignore the method', (t) => {
  const dir = tmp(t);
  const p = createSessionPrefs(dir);
  p.set('secondStartAsk', 'current', false);
  assert.strictEqual(p.get('secondStartAsk', 'new'), false);
  assert.strictEqual(p.get('secondStartAsk'), false);
  p.set('pruneImagesDays', null, 7);
  p.set('pruneFolderDays', 'bogus', 14);
  p.set('agyWorkerContext', 'new', 100000);
  p.set('agyWorkerRestartTurns', undefined, 10);
  assert.strictEqual(p.get('pruneImagesDays', 'current'), 7);
  assert.strictEqual(p.get('pruneFolderDays', 'new'), 14);
  assert.strictEqual(p.get('agyWorkerContext'), 100000);
  assert.strictEqual(p.get('agyWorkerRestartTurns', 'x'), 10);
  assert.deepStrictEqual(readFile(dir).sessions, {
    secondStartAsk: false, pruneImagesDays: 7, pruneFolderDays: 14, agyWorkerContext: 100000, agyWorkerRestartTurns: 10,
  });
});

test('invalid sets throw and store nothing', (t) => {
  const dir = tmp(t);
  const p = createSessionPrefs(dir);
  const bad = [
    ['workerRestartAt', 'new', 1], ['workerRestartAt', 'new', -0.1], ['workerRestartAt', 'new', '0.5'],
    ['workerRestartAt', 'new', NaN], ['workerRestartAt', 'new', Infinity], ['workerRestartAt', 'new', null],
    ['doneNeedsVerified', 'new', 'true'], ['doneNeedsVerified', 'new', 1],
    ['secondStartAsk', null, 'false'], ['secondStartAsk', null, 0],
    ['pruneImagesDays', null, -1], ['pruneImagesDays', null, 1.5], ['pruneImagesDays', null, '3'],
    ['pruneFolderDays', null, NaN],
    ['agyWorkerContext', null, 0], ['agyWorkerContext', null, 2.5], ['agyWorkerContext', null, '5'],
    ['agyWorkerRestartTurns', null, -3], ['agyWorkerRestartTurns', null, 0],
    ['nope', 'new', 1],
    ['workerRestartAt', 'other', 0.5], ['workerRestartAt', null, 0.5], ['doneNeedsVerified', 'other', true],
  ];
  for (const [k, m, v] of bad) assert.throws(() => p.set(k, m, v), Error, `${k} ${m} ${String(v)}`);
  assert.throws(() => p.set('pruneImagesDays', null, -1), /pruneImagesDays/);
  assert.throws(() => p.set('nope', null, 1), /unknown session setting: nope/);
  assert.strictEqual(fs.existsSync(file(dir)), false);
});

test('other app-prefs keys stay unchanged', (t) => {
  const dir = tmp(t);
  const original = { claudeAuth: 'apikey', fallbackEngine: 'terminal', x: { y: 1 } };
  write(dir, JSON.stringify(original));
  const p = createSessionPrefs(dir);
  p.set('doneNeedsVerified', 'current', true);
  p.set('pruneImagesDays', null, 5);
  p.set('workerRestartAt', 'new', 0.6);
  const after = readFile(dir);
  const { sessions, ...rest } = after;
  assert.deepStrictEqual(rest, original);
  assert.deepStrictEqual(sessions, { doneNeedsVerified: { current: true }, pruneImagesDays: 5, workerRestartAt: { new: 0.6 } });
});

test('a stored invalid value reads as the default', (t) => {
  const dir = tmp(t);
  write(dir, JSON.stringify({ sessions: {
    workerRestartAt: { current: 5, new: 'x' }, doneNeedsVerified: 'yes', secondStartAsk: 'no',
    pruneImagesDays: -2, pruneFolderDays: 1.5, agyWorkerContext: 0, agyWorkerRestartTurns: null,
  } }));
  const p = createSessionPrefs(dir);
  assert.deepStrictEqual(p.all(), createSessionPrefs(tmp(t)).all());
  assert.strictEqual(p.get('workerRestartAt', 'new'), 0.8);
  assert.strictEqual(p.get('doneNeedsVerified', 'current'), false);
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
    methods: ['current', 'new'],
    perMethod: {
      workerRestartAt: { current: 0, new: 0.8 },
      doneNeedsVerified: { current: false, new: true },
      geminiWorkers: { current: true, new: false },
    },
    global: { secondStartAsk: true, pruneImagesDays: 0, pruneFolderDays: 0, agyWorkerContext: 200000, agyWorkerRestartTurns: 30 },
  });
  p.set('doneNeedsVerified', 'current', true);
  p.set('agyWorkerRestartTurns', null, 12);
  const a = p.all();
  assert.strictEqual(a.perMethod.doneNeedsVerified.current, true);
  assert.strictEqual(a.global.agyWorkerRestartTurns, 12);
});
