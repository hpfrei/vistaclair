// The boot warm-up of the transcript totals cache (src/sdk-session.js
// warmTranscriptTotals, started by server.js after listen): async reads give
// the same totals as the synchronous read, a sync read of the same file
// meanwhile is not counted twice, and the Sessions list (run-summary costOf)
// reads nothing while a warm-up runs.
//
//   node --test test/transcript-totals-warm.test.js

const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vc-warm-')));
process.env.VISTACLAIR_HOME = HOME;
process.env.HOME = HOME;

const test = require('node:test');
const assert = require('node:assert');
const SdkSession = require('../src/sdk-session');
const { costOf } = require('../src/run-summary');

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg || ''} ${a} vs ${b}`);
const result = (sessId, usd) => JSON.stringify({ sessId, ts: 1, ev: { sdk: { type: 'result', total_cost_usd: usd } } });
const compact = (sessId) => JSON.stringify({ sessId, ts: 1, ev: { sdk: { type: 'system', subtype: 'compact_boundary' } } });
let n = 0;
function folder(lines, tail = '\n') {
  const dir = path.join(HOME, `s${n++}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(SdkSession.transcriptFile(dir), lines.join('\n') + tail);
  return dir;
}

test('the warm-up fills the cache with the totals the sync read gives', async () => {
  const lines = [];
  for (let i = 0; i < 3000; i++) lines.push(result(`id${i % 3}`, i / 1000), JSON.stringify({ sessId: 'x', ev: { sdk: { type: 'assistant', pad: 'p'.repeat(400) } } }));
  lines.push(compact('id0'), compact('id1'));
  const a = folder(lines);
  const b = folder(lines);
  const warm = SdkSession.warmTranscriptTotals([a, a, path.join(HOME, 'missing')]);
  assert.strictEqual(SdkSession.totalsWarming(), true);
  await warm;
  assert.strictEqual(SdkSession.totalsWarming(), false);
  const cached = SdkSession.transcriptTotals(a, { cachedOnly: true });
  const sync = SdkSession.transcriptTotals(b);
  near(cached.costUsd, sync.costUsd, 'cost');
  assert.strictEqual(cached.compactions, 2);
  assert.strictEqual(sync.compactions, 2);
  // Nothing left to read: the next sync read gives the same.
  near(SdkSession.transcriptTotals(a).costUsd, sync.costUsd);
});

test('cachedOnly reads nothing: zeros for an uncached file, the full total after a sync read', () => {
  const dir = folder([result('a', 1.5)]);
  assert.strictEqual(SdkSession.transcriptTotals(dir, { cachedOnly: true }).costUsd, 0);
  near(SdkSession.transcriptTotals(dir).costUsd, 1.5);
  near(SdkSession.transcriptTotals(dir, { cachedOnly: true }).costUsd, 1.5);
});

test('a line longer than a read chunk, and an unfinished last line', async () => {
  const big = JSON.stringify({ sessId: 'a', ev: { sdk: { type: 'assistant', pad: 'q'.repeat(2.5 * 1024 * 1024) } } });
  const dir = folder([result('a', 1), big, result('a', 2), compact('a')], '\n' + compact('a').slice(0, 20));
  await SdkSession.warmTranscriptTotals([dir]);
  const t = SdkSession.transcriptTotals(dir, { cachedOnly: true });
  near(t.costUsd, 2);
  assert.strictEqual(t.compactions, 1, 'the unfinished line waits');
  fs.appendFileSync(SdkSession.transcriptFile(dir), compact('a').slice(20) + '\n');
  assert.strictEqual(SdkSession.transcriptTotals(dir).compactions, 2, 'and counts once finished');
});

test('a sync read during the warm-up is not counted twice', async () => {
  const lines = [];
  for (let i = 0; i < 4000; i++) lines.push(compact('a'), JSON.stringify({ sessId: 'a', ev: { sdk: { type: 'assistant', pad: 'r'.repeat(600) } } }));
  const dir = folder(lines);
  const warm = SdkSession.warmTranscriptTotals([dir]);
  await new Promise(r => setImmediate(r));
  assert.strictEqual(SdkSession.transcriptTotals(dir).compactions, 4000);
  await warm;
  assert.strictEqual(SdkSession.transcriptTotals(dir, { cachedOnly: true }).compactions, 4000);
  assert.strictEqual(SdkSession.transcriptTotals(dir).compactions, 4000);
});

test('the Sessions list (costOf) reads no transcript while a warm-up runs', async () => {
  const slow = [];
  for (let i = 0; i < 2000; i++) slow.push(JSON.stringify({ sessId: 'a', ev: { sdk: { type: 'assistant', pad: 's'.repeat(800) } } }));
  const warmDir = folder(slow);
  const other = folder([result('a', 3)]);
  const warm = SdkSession.warmTranscriptTotals([warmDir]);
  assert.strictEqual(costOf(null, null, other), null, 'not read: not yet cached');
  near(costOf(null, 0.5, other), 0.5, 'the stored cost stands in');
  await warm;
  near(costOf(null, null, other), 3, 'read once the warm-up is over');
});
