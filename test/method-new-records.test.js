// The record library of the new session method (src/method-new/records.js): the file, the ops,
// every limit, replace by key, the caller rule, close, a replaced decision. Temp dirs only.
//
//   node --test test/method-new-records.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openRecords, LIMITS, OPS } = require('../src/method-new/records');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function setup() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vc-records-')));
  dirs.push(dir);
  let t = Date.parse('2026-11-29T10:00:00.000Z');
  const rec = openRecords(dir, { now: () => new Date(t) });
  return { dir, rec, tick: (ms = 60000) => { t += ms; } };
}
const ORCH = { role: 'orchestrator' };
const W = { role: 'worker', domain: 'explore', row: 'r12' };
const ok = (a) => { assert.strictEqual(a.ok, true, JSON.stringify(a)); return a; };
const refused = (a, re) => { assert.strictEqual(a.ok, false, JSON.stringify(a)); if (re) assert.match(a.error, re); return a; };
const str = (n) => 'x'.repeat(n);

function seeded() {
  const s = setup();
  ok(s.rec.apply({ op: 'domain.put', name: 'explore', area: 'The desktop explore mode.', files: ['client/src/explore.js'] }, ORCH));
  ok(s.rec.apply({ op: 'row.put', key: 'r12', title: 'Avalanche layer in every mode', owner: 'explore', touches: ['ux'], check: 'node scripts/check-explore.mjs', state: 'doing', task: 'Do it (d7).' }, ORCH));
  return s;
}

test('the limits object carries the design numbers', () => {
  assert.strictEqual(LIMITS.title, 300);
  assert.strictEqual(LIMITS.decision, 300);
  assert.strictEqual(LIMITS.entry, 600);
  assert.strictEqual(LIMITS.task, 4000);
  assert.strictEqual(LIMITS.note, 4000);
  assert.strictEqual(LIMITS.entriesPerDomain, 30);
  assert.strictEqual(LIMITS.openRows, 40);
  assert.ok(Object.isFrozen(LIMITS));
  assert.ok(OPS.includes('row.put') && OPS.includes('domain.merge') && OPS.includes('note.put'));
});

test('an empty directory reads as an empty record; the first write creates .cli_sessions/records.json atomically', () => {
  const { dir, rec } = setup();
  const r = rec.read();
  assert.deepStrictEqual([r.rows, r.decisions, r.look, r.domains, r.orchestratorNote], [[], [], [], {}, '']);
  assert.ok(!fs.existsSync(path.join(dir, '.cli_sessions')));
  ok(rec.apply({ op: 'decision.put', key: 'd7', text: 'Layers in every mode', source: 'owner log o537' }, ORCH));
  const file = path.join(dir, '.cli_sessions', 'records.json');
  assert.strictEqual(rec.file, file);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).decisions[0].key, 'd7');
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, '.cli_sessions')), ['records.json'], 'no temp file left');
  assert.strictEqual(openRecords(dir).read().decisions[0].at.slice(0, 4) >= '2026', true);
});

test('a corrupt records.json is reported, not overwritten', () => {
  const { dir, rec } = setup();
  fs.mkdirSync(path.join(dir, '.cli_sessions'));
  fs.writeFileSync(rec.file, '{not json');
  refused(rec.apply({ op: 'note.put', text: 'x' }, ORCH), /not valid JSON/);
  assert.strictEqual(fs.readFileSync(rec.file, 'utf8'), '{not json');
});

test('read returns a copy: changing it changes nothing', () => {
  const { rec } = seeded();
  const r = rec.read();
  r.rows[0].title = 'changed';
  assert.strictEqual(rec.read().rows[0].title, 'Avalanche layer in every mode');
});

test('replace by key: the same key replaces; every answer carries the existing keys', () => {
  const { rec, tick } = seeded();
  const a = ok(rec.apply({ op: 'row.put', key: 'r13', title: 'Quest APK', owner: 'run' }, ORCH));
  assert.deepStrictEqual(a.keys, ['r12', 'r13']);
  assert.strictEqual(a.collection, 'rows');
  tick();
  const b = ok(rec.apply({ op: 'row.put', key: 'r13', title: 'Quest APK with the layer' }, ORCH));
  assert.strictEqual(b.replaced, true);
  assert.deepStrictEqual(b.keys, ['r12', 'r13']);
  const row = rec.read().rows.find((r) => r.key === 'r13');
  assert.strictEqual(row.title, 'Quest APK with the layer');
  assert.strictEqual(row.owner, 'run', 'a field the op does not carry keeps its value');
  assert.notStrictEqual(row.at, a.row.at, 'the server stamps the write time');

  ok(rec.apply({ op: 'decision.put', key: 'd1', text: 'one' }, ORCH));
  const d = ok(rec.apply({ op: 'decision.put', key: 'd1', text: 'two' }, ORCH));
  assert.deepStrictEqual(d.keys, ['d1']);
  assert.deepStrictEqual(rec.read().decisions.map((x) => x.text), ['two']);

  ok(rec.apply({ op: 'entry.put', domain: 'explore', key: 'camera', text: 'a', source: 'drone.js' }, ORCH));
  const e = ok(rec.apply({ op: 'entry.put', domain: 'explore', key: 'camera', text: 'b' }, ORCH));
  assert.deepStrictEqual(e.keys, ['camera']);
  assert.strictEqual(e.collection, 'entries');
  const en = rec.read().domains.explore.entries;
  assert.deepStrictEqual(en.map((x) => [x.key, x.text, x.source]), [['camera', 'b', 'drone.js']]);
});

test('a refusal also carries the keys', () => {
  const { rec } = seeded();
  const a = refused(rec.apply({ op: 'row.put', key: 'r13', title: str(301) }, ORCH), /title: shorten or replace \(301 of 300\)/);
  assert.deepStrictEqual(a.keys, ['r12']);
});

test('limits, sizes: title, decision, entry, task text, note; "shorten or replace (n of max)"', () => {
  const { rec } = seeded();
  refused(rec.apply({ op: 'row.put', key: 'r20', title: str(301) }, ORCH), /^title: shorten or replace \(301 of 300\)$/);
  ok(rec.apply({ op: 'row.put', key: 'r20', title: str(300) }, ORCH));
  refused(rec.apply({ op: 'row.put', key: 'r20', title: 'ok', task: str(4001) }, ORCH), /^task: shorten or replace \(4001 of 4000\)$/);
  ok(rec.apply({ op: 'row.put', key: 'r20', title: 'ok', task: str(4000) }, ORCH));
  refused(rec.apply({ op: 'row.put', key: 'r20', note: str(4001) }, ORCH), /note: shorten or replace \(4001 of 4000\)/);
  ok(rec.apply({ op: 'row.put', key: 'r20', note: str(4000) }, ORCH));
  refused(rec.apply({ op: 'decision.put', key: 'd1', text: str(301) }, ORCH), /decision: shorten or replace \(301 of 300\)/);
  ok(rec.apply({ op: 'decision.put', key: 'd1', text: str(300) }, ORCH));
  refused(rec.apply({ op: 'entry.put', domain: 'explore', key: 'e1', text: str(601) }, ORCH), /entry: shorten or replace \(601 of 600\)/);
  ok(rec.apply({ op: 'entry.put', domain: 'explore', key: 'e1', text: str(600) }, ORCH));
  refused(rec.apply({ op: 'note.put', text: str(4001) }, ORCH), /note: shorten or replace \(4001 of 4000\)/);
  ok(rec.apply({ op: 'note.put', text: str(4000) }, ORCH));
  // the rest of the free fields are capped too, so no field dodges the limits
  refused(rec.apply({ op: 'row.put', key: 'r20', check: str(301) }, ORCH), /check: shorten or replace/);
  refused(rec.apply({ op: 'row.put', key: 'r20', touches: Array(LIMITS.list + 1).fill('a') }, ORCH), /touches: shorten or replace/);
  // a refusal wrote nothing
  assert.strictEqual(rec.read().rows.find((r) => r.key === 'r20').check, '');
});

test('limits, totals: 30 entries per domain, 40 open rows; a NEW key is refused, a replace is not', () => {
  const { rec } = seeded();
  for (let i = 0; i < LIMITS.entriesPerDomain; i++) ok(rec.apply({ op: 'entry.put', domain: 'explore', key: `e${i}`, text: 't' }, ORCH));
  const a = refused(rec.apply({ op: 'entry.put', domain: 'explore', key: 'extra', text: 't' }, ORCH), /merge or remove one first \(30 of 30\)/);
  assert.strictEqual(a.keys.length, 30);
  assert.ok(a.keys.includes('e0') && a.keys.includes('e29'));
  assert.match(a.error, /e0, e1/);
  ok(rec.apply({ op: 'entry.put', domain: 'explore', key: 'e3', text: 'replaced' }, ORCH));
  ok(rec.apply({ op: 'entry.remove', domain: 'explore', key: 'e3' }, ORCH));
  ok(rec.apply({ op: 'entry.put', domain: 'explore', key: 'extra', text: 't' }, ORCH));

  for (let i = 0; i < LIMITS.openRows - 1; i++) ok(rec.apply({ op: 'row.put', key: `x${i}`, title: 't' }, ORCH)); // r12 is the 1st
  assert.strictEqual(rec.read().rows.length, LIMITS.openRows);
  const b = refused(rec.apply({ op: 'row.put', key: 'one-more', title: 't' }, ORCH), /open rows: merge or remove one first \(40 of 40\)/);
  assert.strictEqual(b.keys.length, 40);
  ok(rec.apply({ op: 'row.put', key: 'x5', title: 'replaced' }, ORCH));
  ok(rec.apply({ op: 'row.close', key: 'x5' }, ORCH));
  ok(rec.apply({ op: 'row.put', key: 'one-more', title: 't' }, ORCH));
});

test('merging domains over the entry total is refused with the keys', () => {
  const { rec } = seeded();
  ok(rec.apply({ op: 'domain.put', name: 'run', area: 'Builds' }, ORCH));
  for (let i = 0; i < 20; i++) ok(rec.apply({ op: 'entry.put', domain: 'explore', key: `a${i}`, text: 't' }, ORCH));
  for (let i = 0; i < 20; i++) ok(rec.apply({ op: 'entry.put', domain: 'run', key: `b${i}`, text: 't' }, ORCH));
  const a = refused(rec.apply({ op: 'domain.merge', name: 'run', into: 'explore' }, ORCH), /merge or remove one first \(40 of 30\)/);
  assert.strictEqual(a.keys.length, 40);
  assert.deepStrictEqual(Object.keys(rec.read().domains).sort(), ['explore', 'run']);
});

test('keys and domain names are validated (no path or prototype tricks)', () => {
  const { rec } = seeded();
  refused(rec.apply({ op: 'row.put', key: '../x', title: 't' }, ORCH), /key/);
  refused(rec.apply({ op: 'row.put', key: '__proto__', title: 't' }, ORCH), /key/);
  refused(rec.apply({ op: 'domain.put', name: '../etc' }, ORCH), /domain name/);
  refused(rec.apply({ op: 'domain.put', name: 'Explore' }, ORCH), /domain name/);
  ok(rec.apply({ op: 'domain.put', name: 'constructor' }, ORCH));
  assert.deepStrictEqual(Object.keys(rec.read().domains), ['explore', 'constructor']);
  refused(rec.apply({ op: 'nope' }, ORCH), /unknown op/);
  refused(rec.apply(null, ORCH), /op/);
  refused(rec.apply({ op: 'row.put', key: 'a', title: 't' }, { role: 'visitor' }), /caller/);
  refused(rec.apply({ op: 'row.put', key: 'a', title: 't' }), /caller/);
  refused(rec.apply({ op: 'row.put', key: 'a' }, ORCH), /title/);
});

test('the caller rule: an orchestrator may do anything', () => {
  const { rec } = seeded();
  ok(rec.apply({ op: 'row.put', key: 'r99', title: 'Another', owner: 'run' }, ORCH));
  ok(rec.apply({ op: 'row.put', key: 'r12', owner: 'run' }, ORCH));
  ok(rec.apply({ op: 'entry.put', domain: 'explore', key: 'k', text: 't' }, ORCH));
  ok(rec.apply({ op: 'note.put', text: 'promises' }, ORCH));
  ok(rec.apply({ op: 'item.put', key: 'q4', question: 'May the build start?', blocks: ['r13'] }, ORCH));
  ok(rec.apply({ op: 'domain.rename', name: 'explore', to: 'view' }, ORCH));
  assert.strictEqual(rec.read().orchestratorNote, 'promises');
});

test('the caller rule: what a worker may write', () => {
  const { rec } = seeded();
  ok(rec.apply({ op: 'row.put', key: 'r12', state: 'waits on r11', task: 'corrected' }, W));
  assert.strictEqual(rec.read().rows[0].task, 'corrected');
  ok(rec.apply({ op: 'note.put', text: 'Done: ...\nNext: ...' }, W));
  assert.strictEqual(rec.read().rows[0].note, 'Done: ...\nNext: ...');
  ok(rec.apply({ op: 'note.put', row: 'r12', text: 'again' }, W));
  ok(rec.apply({ op: 'entry.put', domain: 'explore', key: 'camera', text: 'Only drone.js moves the view', source: 'client/src/drone.js' }, W));
  ok(rec.apply({ op: 'entry.remove', domain: 'explore', key: 'camera' }, W));
  ok(rec.apply({ op: 'decision.put', key: 'd8', text: 'check-explore before every build', source: 'explore and run' }, W));
  ok(rec.apply({ op: 'decision.remove', key: 'd8' }, W));
  ok(rec.apply({ op: 'row.close', key: 'r12', look: 'The layer in plan mode' }, W));
});

test('the caller rule: what a worker may not write', () => {
  const { rec } = seeded();
  ok(rec.apply({ op: 'row.put', key: 'r13', title: 'Other row', owner: 'run' }, ORCH));
  ok(rec.apply({ op: 'domain.put', name: 'run' }, ORCH));
  const before = JSON.stringify(rec.read());
  refused(rec.apply({ op: 'row.put', key: 'r13', state: 'done' }, W), /own row/);
  refused(rec.apply({ op: 'row.close', key: 'r13' }, W), /own row/);
  refused(rec.apply({ op: 'row.remove', key: 'r13' }, W), /own row/);
  refused(rec.apply({ op: 'row.put', key: 'r12', owner: 'run' }, W), /another domain/);
  refused(rec.apply({ op: 'row.put', key: 'r50', title: 'new' }, { ...W, row: 'r50' }), /does not create rows/);
  refused(rec.apply({ op: 'entry.put', domain: 'run', key: 'k', text: 't' }, W), /own domain/);
  refused(rec.apply({ op: 'entry.remove', domain: 'run', key: 'k' }, W), /own domain/);
  refused(rec.apply({ op: 'note.put', row: 'r13', text: 'x' }, W), /own row/);
  refused(rec.apply({ op: 'note.put', text: 'x' }, { role: 'worker', domain: 'explore' }), /no note/);
  for (const op of [
    { op: 'domain.put', name: 'new' }, { op: 'domain.rename', name: 'run', to: 'z' }, { op: 'domain.merge', name: 'run', into: 'explore' },
    { op: 'domain.remove', name: 'run' }, { op: 'item.put', key: 'q', question: 'q' }, { op: 'item.remove', key: 'q' }, { op: 'look.remove', row: 'r1' },
  ]) refused(rec.apply(op, W), /orchestrator only/);
  assert.strictEqual(JSON.stringify(rec.read()), before, 'no refusal changed the file');
  assert.strictEqual(rec.read().orchestratorNote, '', 'a worker never reaches the orchestrator note');
});

test('close: the task text and the note are gone; with a look text the row goes on the to-look-at list', () => {
  const { rec, dir } = seeded();
  ok(rec.apply({ op: 'note.put', row: 'r12', text: 'resume here' }, ORCH));
  ok(rec.apply({ op: 'row.put', key: 'r13', title: 'Other', task: 'secret task text' }, ORCH));
  const a = ok(rec.apply({ op: 'row.close', key: 'r12', look: 'The layer legend in plan mode, on the desktop' }, ORCH));
  assert.deepStrictEqual(a.keys, ['r13'], 'the answer carries the open rows left');
  const r = rec.read();
  assert.deepStrictEqual(r.rows.map((x) => x.key), ['r13']);
  assert.deepStrictEqual(r.look.map((l) => [l.row, l.what]), [['r12', 'The layer legend in plan mode, on the desktop']]);
  assert.match(r.look[0].closedAt, /^2026-11-29T/);
  const raw = fs.readFileSync(path.join(dir, '.cli_sessions', 'records.json'), 'utf8');
  assert.ok(!raw.includes('resume here') && !raw.includes('Do it (d7)'), 'task text and note are gone from the file');
  // a close without a look text puts nothing on the list
  ok(rec.apply({ op: 'row.close', key: 'r13' }, ORCH));
  assert.strictEqual(rec.read().look.length, 1);
  refused(rec.apply({ op: 'row.close', key: 'r13' }, ORCH), /no such row/);
  ok(rec.apply({ op: 'row.put', key: 'r5', title: 't' }, ORCH));
  refused(rec.apply({ op: 'row.close', key: 'r5', look: str(301) }, ORCH), /look: shorten or replace/);
  assert.ok(rec.read().rows.some((x) => x.key === 'r5'), 'a refused close leaves the row open');
  ok(rec.apply({ op: 'row.remove', key: 'r5' }, ORCH));
  // the owner has looked
  ok(rec.apply({ op: 'look.remove', row: 'r12' }, ORCH));
  assert.deepStrictEqual(rec.read().look, []);
});

test('a replaced decision returns the rows that name it', () => {
  const { rec } = seeded();
  ok(rec.apply({ op: 'row.put', key: 'r13', title: 'Quest APK', state: 'blocked by d7' }, ORCH));
  ok(rec.apply({ op: 'row.put', key: 'r14', title: 'Powder', task: 'see d70 only' }, ORCH));
  const first = ok(rec.apply({ op: 'decision.put', key: 'd7', text: 'Layers in every mode' }, ORCH));
  assert.deepStrictEqual(first.rows, [], 'a new decision flags nothing');
  const b = ok(rec.apply({ op: 'decision.put', key: 'd7', text: 'No layers after all', source: 'owner log o560' }, ORCH));
  assert.strictEqual(b.replaced, true);
  assert.deepStrictEqual(b.rows, ['r12', 'r13'], 'r12 names d7 in its task text, r13 in its state; d70 is another key');
  const c = ok(rec.apply({ op: 'decision.remove', key: 'd7' }, ORCH));
  assert.deepStrictEqual(c.rows, ['r12', 'r13']);
});

test('domains: put patches, rename and merge keep the rows true, remove', () => {
  const { rec } = seeded();
  ok(rec.apply({ op: 'domain.put', name: 'run', area: 'Builds', files: ['a'] }, ORCH));
  ok(rec.apply({ op: 'entry.put', domain: 'explore', key: 'x', text: 'from explore' }, ORCH));
  ok(rec.apply({ op: 'entry.put', domain: 'run', key: 'x', text: 'from run' }, ORCH));
  ok(rec.apply({ op: 'entry.put', domain: 'run', key: 'y', text: 'only run' }, ORCH));
  ok(rec.apply({ op: 'domain.put', name: 'explore', area: 'New area' }, ORCH));
  assert.deepStrictEqual(rec.read().domains.explore.files, ['client/src/explore.js'], 'put patches');
  refused(rec.apply({ op: 'domain.rename', name: 'explore', to: 'run' }, ORCH), /domain.merge/);
  refused(rec.apply({ op: 'domain.rename', name: 'nope', to: 'z' }, ORCH), /no such domain/);
  const a = ok(rec.apply({ op: 'domain.rename', name: 'explore', to: 'view' }, ORCH));
  assert.deepStrictEqual(a.keys, ['view', 'run']);
  assert.strictEqual(rec.read().rows[0].owner, 'view');
  ok(rec.apply({ op: 'domain.merge', name: 'run', into: 'view' }, ORCH));
  const r = rec.read();
  assert.deepStrictEqual(Object.keys(r.domains), ['view']);
  assert.deepStrictEqual(r.domains.view.entries.map((e) => [e.key, e.text]), [['x', 'from run'], ['y', 'only run']], 'the moved entry replaces the same key');
  assert.deepStrictEqual(r.domains.view.files, ['client/src/explore.js', 'a']);
  refused(rec.apply({ op: 'domain.merge', name: 'view', into: 'view' }, ORCH), /itself/);
  refused(rec.apply({ op: 'entry.put', domain: 'gone', key: 'k', text: 't' }, ORCH), /no such domain/);
  ok(rec.apply({ op: 'domain.remove', name: 'view' }, ORCH));
  assert.deepStrictEqual(rec.read().domains, {});
});

test('usedAt moves with a domain\'s entries and rows', () => {
  const { rec, tick } = seeded();
  const t0 = rec.read().domains.explore.usedAt;
  tick();
  ok(rec.apply({ op: 'entry.put', domain: 'explore', key: 'k', text: 't' }, W));
  const t1 = rec.read().domains.explore.usedAt;
  assert.ok(t1 > t0);
  tick();
  ok(rec.apply({ op: 'row.put', key: 'r12', state: 'doing' }, W));
  assert.ok(rec.read().domains.explore.usedAt > t1);
});

test('owner items: put, replace, remove', () => {
  const { rec } = setup();
  ok(rec.apply({ op: 'item.put', key: 'q4', question: 'May the Quest build start while you are away?', blocks: ['r13'] }, ORCH));
  refused(rec.apply({ op: 'item.put', key: 'q5', question: str(301) }, ORCH), /question: shorten or replace/);
  assert.deepStrictEqual(rec.read().items.map((i) => [i.key, i.blocks]), [['q4', ['r13']]]);
  ok(rec.apply({ op: 'item.remove', key: 'q4' }, ORCH));
  refused(rec.apply({ op: 'item.remove', key: 'q4' }, ORCH), /no such item/);
});
