// The Sessions list (CliSessionManager.savedSessionsMessage) runs on the main
// thread for every dashboard connection and every orchestration refresh. With
// more saved sessions than the transcript-totals cache held (200) it re-read
// every transcript on every call — seconds of blocked event loop, which the
// supervisor read as a hung server. These tests pin the costs that must not
// come back: transcripts read once while unchanged, the history file parsed
// once while unchanged, one write for a shutdown save of every tab.
//
//   node --test test/

const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vc-listcost-')));
process.env.VISTACLAIR_HOME = HOME;
process.env.VISTACLAIR_APPS_DIR = path.join(HOME, 'vistaclair-apps');
delete process.env.VISTACLAIR_TOTALS_KEEP;

const test = require('node:test');
const assert = require('node:assert');
const CliSessionManager = require('../src/cli-sessions');
const sdk = require('../src/sdk-session');

test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const HISTORY = path.join(HOME, 'data', 'cli-history.json');
const N = 260;   // more than the old cache of 200

// Count calls of fs functions whose first argument ends with `suffix` (null: all).
function spy(name, suffix) {
  const orig = fs[name];
  const counter = { n: 0, restore() { fs[name] = orig; } };
  fs[name] = function (p, ...rest) {
    if (suffix === null || (typeof p === 'string' && p.endsWith(suffix))) counter.n++;
    return orig.call(this, p, ...rest);
  };
  return counter;
}

function seedHistory() {
  const list = [];
  for (let i = 0; i < N; i++) {
    const dir = path.join(HOME, 'sessions', `s${i}`);
    fs.mkdirSync(dir, { recursive: true });
    const env = (ev) => JSON.stringify({ sessId: `id${i}`, ev }) + '\n';
    fs.writeFileSync(path.join(dir, 'transcript.jsonl'),
      env({ sdk: { type: 'assistant' } }).repeat(50) + env({ sdk: { type: 'result', total_cost_usd: 0.5 + i } }));
    list.push({ id: `id${i}`, kind: 'sdk', cwd: HOME, title: null, settings: { engine: 'sdk', sessionDir: dir }, startedAt: 1, savedAt: 1 + i });
  }
  fs.mkdirSync(path.dirname(HISTORY), { recursive: true });
  fs.writeFileSync(HISTORY, JSON.stringify(list));
}

test('totals cache holds every saved session: a second list reads no transcript', () => {
  assert.ok(sdk.TOTALS_KEEP > N, `TOTALS_KEEP ${sdk.TOTALS_KEEP} must exceed the saved-session count`);
  seedHistory();
  const mgr = new CliSessionManager(0, { broadcast() {} }, {});
  // Every transcript is opened to be stat'ed; what matters is the bytes read.
  const opens = spy('readSync', null);
  try {
    const first = mgr.savedSessionsMessage();
    const coldOpens = opens.n;
    assert.ok(coldOpens >= N, 'the first list reads each transcript');
    assert.strictEqual(first.sessions.length, N);
    opens.n = 0;
    mgr.savedSessionsMessage();
    assert.strictEqual(opens.n, 0, 'the second list re-read transcripts');
  } finally { opens.restore(); }
});

test('history file: parsed once while unchanged, re-read after an outside change, writes keep the cache', () => {
  seedHistory();
  const mgr = new CliSessionManager(0, { broadcast() {} }, {});
  const reads = spy('readFileSync', 'cli-history.json');
  try {
    mgr.findSaved('id1'); mgr.listSaved(); mgr.findSaved('id2');
    assert.strictEqual(reads.n, 1, 'history re-read per call');
    // A caller's own fields never land in the cache.
    mgr.listSaved()[0].leaked = true;
    assert.strictEqual(mgr.listSaved()[0].leaked, undefined);
    // Our own write is seen without a re-read.
    mgr.saveToHistory({ sessId: 'fresh', cwd: HOME, settings: {} });
    assert.ok(mgr.findSaved('fresh'));
    assert.strictEqual(reads.n, 1, 'a write invalidated the cache');
    // Another writer (a different size) is picked up.
    const list = JSON.parse(fs.readFileSync(HISTORY, 'utf8'));
    list.push({ id: 'outside', kind: 'cli', cwd: HOME, settings: {}, savedAt: 5 });
    fs.writeFileSync(HISTORY, JSON.stringify(list));
    assert.ok(mgr.findSaved('outside'));
  } finally { reads.restore(); }
});

test('saveAllToHistory: one write for every open session', () => {
  seedHistory();
  const mgr = new CliSessionManager(0, { broadcast() {} }, {});
  for (let i = 0; i < 6; i++) {
    mgr.sessions.set(`t${i}`, { sessId: `id${i}`, cwd: HOME, title: `t${i}`, autoMemory: false, getSettings: () => ({ engine: 'sdk' }) });
  }
  const writes = spy('writeFileSync', '.tmp');   // the history is written to a temp file, then renamed
  try {
    mgr.saveAllToHistory();
    assert.strictEqual(writes.n, 1);
  } finally { writes.restore(); }
  const ids = mgr.listSaved().map(e => e.id);
  assert.strictEqual(ids.length, N);
  assert.deepStrictEqual(new Set(ids.slice(0, 6)), new Set(['id0', 'id1', 'id2', 'id3', 'id4', 'id5']));
});
