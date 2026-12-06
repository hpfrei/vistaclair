// The change-request store keeps the KEEP_TERMINAL most recently settled
// terminal records by TIME, whatever order the array or the file is in, and a
// pruned record is archived and still answers by id. The regression: save()
// kept the last 20 by position after moving open records to the front, so the
// array ran newest-first and the newest finished requests were the ones dropped.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const cr = require('../src/apps/app-change-requests');

const T0 = 1_790_000_000_000;
function rec(i, extra = {}) {
  return {
    id: `cr-test${String(i).padStart(2, '0')}-1`, chain: ['videomaker', 'platform'], from: 'videomaker', to: 'platform',
    capability: 'audio', prompt: `request ${i}`, interface: { kind: 'method', name: 'ai.tts', schema: null },
    mode: 'extend', adds: ['costUsd'], reason: 'r', state: 'done', createdAt: T0 + i * 1000,
    decidedAt: T0 + i * 1000 + 10, doneAt: T0 + i * 1000 + 500, summary: `summary ${i}`,
    verified: true, compatible: true, verifyDetail: '', outcome: 'verified', deliveryPending: false, deliveredVia: 'waiter',
    ...extra,
  };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vc-crstore-'));
const readStore = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'change-requests.json'), 'utf8')).requests;
const readArchive = (dir) => fs.readFileSync(path.join(dir, 'change-requests-archive.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
function boot(dir, records) {
  if (records) fs.writeFileSync(path.join(dir, 'change-requests.json'), JSON.stringify({ requests: records }));
  cr.init({ dataHome: dir });
}

for (const [label, order] of [['newest-first', (a) => a.reverse()], ['oldest-first', (a) => a], ['shuffled', (a) => a.sort((x, y) => (x.id.charCodeAt(9) * 7) % 5 - (y.id.charCodeAt(9) * 7) % 5 || x.id.localeCompare(y.id))]]) {
  test(`23 terminal records, ${label} on disk: the 20 most recent are kept`, () => {
    const dir = tmp();
    const all = Array.from({ length: 23 }, (_, i) => rec(i));
    boot(dir, order(all.slice()));
    // An `opening` record is put back to pending at load, which saves: the pruning must not depend on order.
    boot(dir, order(all.slice().concat(rec(50, { id: 'cr-open-1', state: 'opening', createdAt: T0 + 50_000, doneAt: undefined })).slice()));
    const kept = readStore(dir).filter((r) => r.state === 'done').map((r) => r.id).sort();
    assert.deepEqual(kept, all.slice(3).map((r) => r.id).sort());
    assert.ok(readStore(dir).some((r) => r.id === 'cr-open-1'), 'the open record stays');
    assert.deepEqual(readArchive(dir).map((r) => r.id).sort(), all.slice(0, 3).map((r) => r.id).sort());
  });
}

test('the array runs oldest-first after load, whatever the file order', () => {
  const dir = tmp();
  boot(dir, Array.from({ length: 5 }, (_, i) => rec(i)).reverse());
  assert.deepEqual(cr.list().map((r) => r.id), Array.from({ length: 5 }, (_, i) => rec(i).id));
});

test('a request that settles when 20 are stored is kept; the least recently settled one goes', () => {
  const dir = tmp();
  const all = Array.from({ length: 20 }, (_, i) => rec(i));
  // The old save() put the open record first, so its `done` sat at the front and was dropped at once.
  boot(dir, [rec(30, { id: 'cr-open-1', state: 'pending', createdAt: T0 + 30_000, doneAt: undefined })].concat(all));
  assert.equal(cr.cancel('cr-open-1', 'owner').error, undefined);   // settles it and saves
  const ids = readStore(dir).map((r) => r.id);
  assert.ok(ids.includes('cr-open-1'), 'the request that just settled is kept');
  assert.ok(!ids.includes('cr-test00-1'), 'the least recently settled one went');
  assert.equal(readArchive(dir)[0].id, 'cr-test00-1');
});

test('a pruned record is still found by id through the archive, read-only', async () => {
  const dir = tmp();
  const all = Array.from({ length: 22 }, (_, i) => rec(i));
  boot(dir, all.concat(rec(60, { id: 'cr-open-1', state: 'opening', createdAt: T0 + 60_000, doneAt: undefined })));
  assert.equal(cr._internals.byId('cr-test00-1'), null, 'gone from the store');
  const s = cr.status('cr-test00-1');
  assert.equal(s.state, 'done');
  assert.equal(s.id, 'cr-test00-1');
  assert.equal(s.summary, 'summary 0');
  assert.equal(s.outcome, 'verified');
  assert.equal((await cr.wait('cr-test01-1', 1000)).state, 'done');
  assert.equal(cr.status('cr-nothing-1').state, 'unknown');
  // read-only: nothing re-opens, cancels or delivers an archived record
  assert.match(cr.cancel('cr-test00-1').error, /unknown request/);
  assert.equal(cr.list().some((r) => r.id === 'cr-test00-1'), false);
  assert.equal(readArchive(dir).length, 2);
});

test('an archive seeded on disk answers by id after a load, and a bad line is skipped', () => {
  const dir = tmp();
  const restored = rec(7, { id: 'cr-restored-1', restored: true, restoredFrom: 'test' });
  fs.writeFileSync(path.join(dir, 'change-requests-archive.jsonl'), 'not json\n' + JSON.stringify(restored) + '\n');
  boot(dir, [rec(1)]);
  const s = cr.status('cr-restored-1');
  assert.equal(s.state, 'done');
  assert.equal(s.summary, 'summary 7');
  assert.equal(cr.status('cr-test01-1').state, 'done');
});

test('the archive is bounded to its newest records', () => {
  const dir = tmp();
  const many = Array.from({ length: 260 }, (_, i) => rec(i));
  // 260 terminal records at load: the first save prunes to 20 and the archive to 200.
  boot(dir, many.concat(rec(300, { id: 'cr-open-1', state: 'opening', createdAt: T0 + 300_000, doneAt: undefined })));
  const arch = readArchive(dir);
  assert.equal(arch.length, 200);
  assert.equal(readStore(dir).filter((r) => r.state === 'done').length, 20);
  assert.equal(arch.some((r) => r.id === rec(239).id), true);
  assert.equal(arch.some((r) => r.id === rec(0).id), false, 'the oldest archived record went');
  assert.equal(arch.some((r) => r.id === rec(240).id), false, 'kept in the store, not duplicated');
});

test('a record that cannot be archived is not dropped', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'change-requests-archive.jsonl'));   // a directory: appending fails
  const all = Array.from({ length: 22 }, (_, i) => rec(i));
  boot(dir, all.concat(rec(60, { id: 'cr-open-1', state: 'opening', createdAt: T0 + 60_000, doneAt: undefined })));
  assert.equal(cr.list().filter((r) => r.state === 'done').length, 22);
});
