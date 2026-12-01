// Notes for a domain and the index of domains in the new session method: the library ops dnote.put /
// dnote.remove and the gate on closing a row (records.js), the board tool's tell_domain / domain_note
// (tool.js), the owner's remove_domain_note and the run view / panes (view.js), the Domains section of
// BOARD.md and the notes section of a domain file (render.js), the worker's first message (prompt.js).
// Temp dirs only.
//   node --test test/method-new-domains.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openRecords, LIMITS, notesGateText } = require('../src/method-new/records');
const { renderBoard, renderDomain, writeRendered, checkMe } = require('../src/method-new/render');
const { workerPrompt } = require('../src/method-new/prompt');
const { runView, ownerAction, panes } = require('../src/method-new/view');
const { callTool, opOf, BOARD_TOOL } = require('../src/method-new/tool');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const T0 = Date.parse('2026-11-29T10:00:00.000Z');

// A launch dir with domains build, ui, docs; rows b1 (build), u1 (ui, touches docs), d1 (docs). A clock the tests move.
function setup() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vc-domains-')));
  dirs.push(base);
  const dir = path.join(base, 'launch');
  fs.mkdirSync(dir, { recursive: true });
  let clock = T0;
  const now = () => new Date(clock);
  const lib = openRecords(dir, { now });
  const orch = { role: 'orchestrator', roots: [base] };
  const put = (op, caller = orch) => { const r = lib.apply(op, caller); assert.strictEqual(r.ok, true, JSON.stringify(r)); return r; };
  const refuse = (op, caller = orch) => { const r = lib.apply(op, caller); assert.strictEqual(r.ok, false, JSON.stringify(r)); return r; };
  put({ op: 'domain.put', name: 'build', area: 'building the thing\nsecond line of the area' });
  clock += 1000;
  put({ op: 'domain.put', name: 'ui', area: 'the ui' });
  clock += 1000;
  put({ op: 'domain.put', name: 'docs', area: 'the docs' });
  put({ op: 'row.put', key: 'b1', title: 'Build it', owner: 'build', check: 'it builds', task: 'Build the thing now.' });
  put({ op: 'row.put', key: 'u1', title: 'Style it', owner: 'ui', touches: ['docs'], task: 'Style the thing.' });
  put({ op: 'row.put', key: 'd1', title: 'Document it', owner: 'docs', task: 'Write the docs.' });
  const api = { launchDirOf: () => dir, excludeFromGit() {}, now, addOwnerItems() {} };
  const run = { root: dir, orchestrator: 'orch-x', workers: [] };
  const w = (domain, row) => ({ role: 'worker', domain, row });
  const worker = (domain, row, name = 'orch-x-w1') => ({ name, task: 'launch task', method: { domain, row } });
  return {
    base, dir, api, run, lib, put, refuse, w, worker, orch, now,
    at: (iso) => { clock = Date.parse(iso); },
    tick: (ms = 60000) => { clock += ms; },
    rec: () => lib.read(),
    recFile: path.join(dir, '.cli_sessions', 'records.json'),
  };
}

const block = (text, head) => {
  const part = text.split('\n\n').find((p) => p.startsWith(head));
  assert.ok(part, `missing "${head}" in:\n${text}`);
  return part;
};
const OTHER = '## Other domains (before you work in one\'s area, read it: board { action: "read", domain: "<name>" })';
const NOTES_HEAD = '## Notes left for your domain (settle each before you close your row)';

// --- the index of domains: BOARD.md ---

test('BOARD.md: a Domains section after the open rows with counts, used day and open rows; (none) without a domain', () => {
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-domains-empty-'));
  dirs.push(fresh);
  assert.match(renderBoard(openRecords(fresh).read(), { name: 'x' }), /## Open rows\n\(none\)\n\n## Domains\n\(none\)\n\n## Decisions in force/);

  const s = setup();
  s.put({ op: 'entry.put', domain: 'build', key: 'e1', text: 'one' });
  s.put({ op: 'entry.put', domain: 'build', key: 'e2', text: 'two' });
  s.put({ op: 'row.put', key: 'b2', title: 'Second', owner: 'build' });
  s.put({ op: 'tool.put', domain: 'ui', key: 'lint', what: 'lints', kind: 'command', run: 'npm run lint' });
  s.put({ op: 'dnote.put', domain: 'ui', text: 'build changed the css loader' }, s.w('build', 'b1'));
  const text = renderBoard(s.rec(), { name: 'launch' });
  const sec = text.split('## Domains\n')[1].split('\n\n')[0];
  assert.deepStrictEqual(sec.split('\n'), [
    '| domain | area | entries | tools | notes | used | open rows |',
    '| build | building the thing | 2 | 0 | 0 | 2026-11-29 | b1, b2 |',
    '| docs | the docs | 0 | 0 | 0 | 2026-11-29 | d1 |',
    '| ui | the ui | 0 | 1 | 1 | 2026-11-29 | u1 |',
  ]);
  assert.ok(text.indexOf('## Open rows') < text.indexOf('## Domains') && text.indexOf('## Domains') < text.indexOf('## Decisions in force'));
});

test('BOARD.md: the area is the first line cut to 80 characters with …; a domain without open rows reads -', () => {
  const s = setup();
  s.put({ op: 'domain.put', name: 'long', area: `${'a'.repeat(100)}\nsecond` });
  s.put({ op: 'domain.put', name: 'exact', area: 'b'.repeat(80) });
  const text = renderBoard(s.rec(), { name: 'launch' });
  assert.ok(text.includes(`| long | ${'a'.repeat(79)}… | 0 | 0 | 0 | 2026-11-29 | - |`), text);
  assert.ok(text.includes(`| exact | ${'b'.repeat(80)} | 0 |`), 'exactly 80 is not cut');
});

// --- the notes section of a domain file ---

test('a domain file: the notes section sits between Tools and Entries; none for an empty list (file unchanged)', () => {
  const s = setup();
  const before = renderDomain(s.rec(), 'ui', { launchDir: s.dir });
  assert.ok(!before.includes('Notes left'));
  s.put({ op: 'tool.put', domain: 'ui', key: 'lint', what: 'lints', kind: 'command', run: 'npm run lint' });
  s.put({ op: 'entry.put', domain: 'ui', key: 'e1', text: 'one' });
  s.put({ op: 'dnote.put', domain: 'ui', text: 'build changed the | css loader' }, s.w('build', 'b1'));
  s.tick(86400000);
  s.put({ op: 'dnote.put', domain: 'ui', text: 'orchestrator says hi' });
  s.put({ op: 'dnote.put', domain: 'ui', text: 'owner says hi' }, { role: 'owner' });
  const text = renderDomain(s.rec(), 'ui', { launchDir: s.dir });
  assert.ok(text.includes('## Notes left by other domains (3 of 10)\n'
    + '| key | note | from | written |\n'
    + '| n1 | build changed the \\| css loader | build, row b1 | 2026-11-29 |\n'
    + '| n2 | orchestrator says hi | the orchestrator | 2026-11-30 |\n'
    + '| n3 | owner says hi | the owner | 2026-11-30 |\n'), text);
  assert.ok(text.indexOf('## Tools (') < text.indexOf('## Notes left') && text.indexOf('## Notes left') < text.indexOf('## Entries'));
  for (const k of ['n1', 'n2', 'n3']) s.put({ op: 'dnote.remove', domain: 'ui', key: k });
  const after = renderDomain(s.rec(), 'ui', { launchDir: s.dir });
  assert.ok(!after.includes('Notes left'));
  writeRendered(s.dir);
  assert.ok(fs.readFileSync(path.join(s.dir, '.cli_sessions', 'domains', 'ui.md'), 'utf8').includes('## Entries (1 of 30)'));
});

// --- the library: dnote.put / dnote.remove ---

test('dnote.put: the server keys the note and sets from by the caller; noteSeq only on a domain that had a note', () => {
  const s = setup();
  for (const d of Object.values(s.rec().domains)) {
    assert.deepStrictEqual(d.notes, []);
    assert.ok(!('noteSeq' in d), 'a domain that never had a note has no noteSeq');
  }
  const a = s.put({ op: 'dnote.put', domain: 'ui', text: '  built the loader  ' }, s.w('build', 'b1'));
  assert.strictEqual(a.collection, 'notes');
  assert.deepStrictEqual(a.keys, ['n1']);
  assert.deepStrictEqual(a.note, { key: 'n1', text: 'built the loader', from: { role: 'worker', domain: 'build', row: 'b1' }, at: '2026-11-29T10:00:02.000Z' });
  s.put({ op: 'dnote.put', domain: 'ui', text: 'two' });
  s.put({ op: 'dnote.put', domain: 'ui', text: 'three' }, { role: 'owner' });
  const ui = s.rec().domains.ui;
  assert.deepStrictEqual(ui.notes.map((n) => [n.key, n.from]), [
    ['n1', { role: 'worker', domain: 'build', row: 'b1' }], ['n2', { role: 'orchestrator' }], ['n3', { role: 'owner' }],
  ]);
  assert.strictEqual(ui.noteSeq, 3);
  assert.ok(!('noteSeq' in s.rec().domains.docs));
  assert.strictEqual(ui.usedAt, '2026-11-29T10:00:02.000Z', 'a note counts as use of the domain');
  // a removed key is never reused
  s.put({ op: 'dnote.remove', domain: 'ui', key: 'n3' });
  assert.strictEqual(s.put({ op: 'dnote.put', domain: 'ui', text: 'four' }).note.key, 'n4');
  // the text: required, sized
  assert.match(s.refuse({ op: 'dnote.put', domain: 'ui', text: '   ' }).error, /note: must not be empty/);
  assert.match(s.refuse({ op: 'dnote.put', domain: 'ui', text: 'x'.repeat(601) }).error, /note: shorten or replace \(601 of 600\)/);
  assert.match(s.refuse({ op: 'dnote.put', domain: 'ui' }).error, /note: must be a string/);
  // an unknown domain
  assert.match(s.refuse({ op: 'dnote.put', domain: 'nope', text: 'x' }).error, /no such domain: nope/);
});

test('dnote.put: from and key are the server\'s; a worker never writes its own domain or without one', () => {
  const s = setup();
  const before = fs.readFileSync(s.recFile, 'utf8');
  assert.match(s.refuse({ op: 'dnote.put', domain: 'ui', text: 'x', from: { role: 'owner' } }).error, /from: set by the server from the caller/);
  assert.match(s.refuse({ op: 'dnote.put', domain: 'ui', text: 'x', from: { role: 'owner' } }, s.w('build', 'b1')).error, /from: set by the server from the caller/);
  assert.match(s.refuse({ op: 'dnote.put', domain: 'ui', text: 'x', key: 'n9' }).error, /key: set by the server/);
  const own = s.refuse({ op: 'dnote.put', domain: 'build', text: 'x' }, s.w('build', 'b1'));
  assert.strictEqual(own.error, 'for your own domain (build) write an entry (board action entry), not a note');
  assert.match(s.refuse({ op: 'dnote.put', domain: 'ui', text: 'x' }, { role: 'worker', row: 'b1' }).error, /without a domain/);
  assert.strictEqual(fs.readFileSync(s.recFile, 'utf8'), before, 'nothing written');
});

test('dnote.put: the tenth note is the last; the eleventh is refused with the keys and the way out', () => {
  const s = setup();
  for (let i = 1; i <= LIMITS.notesPerDomain; i++) s.put({ op: 'dnote.put', domain: 'ui', text: `note ${i}` }, s.w('build', 'b1'));
  const r = s.refuse({ op: 'dnote.put', domain: 'ui', text: 'one too many' }, s.w('build', 'b1'));
  assert.strictEqual(r.error, 'domain ui has 10 unsettled notes: tell the orchestrator (one message: what, where, what you found)');
  assert.strictEqual(r.keys.length, 10);
  assert.strictEqual(r.collection, 'notes');
  assert.strictEqual(LIMITS.notesPerDomain, 10);
  s.put({ op: 'dnote.remove', domain: 'ui', key: 'n4' });
  assert.strictEqual(s.put({ op: 'dnote.put', domain: 'ui', text: 'fits again' }).note.key, 'n11');
});

test('dnote.remove: the worker of that domain, the orchestrator and the owner; not a worker of another domain', () => {
  const s = setup();
  for (let i = 0; i < 4; i++) s.put({ op: 'dnote.put', domain: 'ui', text: `note ${i}` }, s.w('build', 'b1'));
  const other = s.refuse({ op: 'dnote.remove', domain: 'ui', key: 'n1' }, s.w('docs', 'd1'));
  assert.strictEqual(other.error, 'a worker removes only the notes left for its own domain (docs)');
  assert.strictEqual(s.rec().domains.ui.notes.length, 4);
  const own = s.put({ op: 'dnote.remove', domain: 'ui', key: 'n1' }, s.w('ui', 'u1'));
  assert.deepStrictEqual([own.collection, own.removed, own.keys], ['notes', 'n1', ['n2', 'n3', 'n4']]);
  assert.strictEqual(s.put({ op: 'dnote.remove', domain: 'ui', key: 'n2' }).removed, 'n2');
  assert.strictEqual(s.put({ op: 'dnote.remove', domain: 'ui', key: 'n3' }, { role: 'owner' }).removed, 'n3');
  assert.strictEqual(s.refuse({ op: 'dnote.remove', domain: 'ui', key: 'n3' }).error, 'no such note: n3 in ui');
  assert.match(s.refuse({ op: 'dnote.remove', domain: 'nope', key: 'n1' }).error, /no such domain: nope/);
  assert.match(s.refuse({ op: 'dnote.remove', domain: 'ui', key: '../x' }).error, /note key/);
});

// --- the gate on closing a row ---

test('row.close by a worker is refused while its domain has notes, nothing removed; after removing it passes', () => {
  const s = setup();
  const long = `${'long text '.repeat(12)}end`;
  s.put({ op: 'dnote.put', domain: 'build', text: 'ui changed the build flag' }, s.w('ui', 'u1'));
  s.put({ op: 'dnote.put', domain: 'build', text: long });
  s.put({ op: 'dnote.put', domain: 'build', text: 'owner asks' }, { role: 'owner' });
  const before = fs.readFileSync(s.recFile, 'utf8');
  const r = s.refuse({ op: 'row.close', key: 'b1', look: 'check it' }, s.w('build', 'b1'));
  const clipped = `${[...long].slice(0, 79).join('').trimEnd()}…`;
  assert.strictEqual([...clipped].length <= 80, true);
  const expected = 'your domain build has 3 note(s) left by other sessions: settle each before you close your row. '
    + `n1 (from ui, row u1): ui changed the build flag; n2 (from the orchestrator): ${clipped}; n3 (from the owner): owner asks. `
    + 'Settle a note: write it as an entry (board action entry), fix what it reports, or drop it; work beyond your row goes to the orchestrator in one message. '
    + 'Then remove it: board { action: "remove", kind: "domain_note", domain: "build", key: "<key>" }.';
  assert.strictEqual(r.error, expected);
  assert.strictEqual(r.error, notesGateText('build', s.rec().domains.build.notes));
  assert.strictEqual(r.collection, 'notes');
  assert.deepStrictEqual(r.keys, ['n1', 'n2', 'n3']);
  assert.strictEqual(fs.readFileSync(s.recFile, 'utf8'), before, 'the row, the notes and the look list are untouched');
  assert.ok(s.rec().rows.some((x) => x.key === 'b1'));
  // a worker of another domain closes its own row as before; a refusal of "own row" comes first
  assert.strictEqual(s.put({ op: 'row.close', key: 'd1' }, s.w('docs', 'd1')).ok, true);
  assert.match(s.refuse({ op: 'row.close', key: 'u1' }, s.w('build', 'b1')).error, /closes only its own row/);
  for (const k of ['n1', 'n2']) s.put({ op: 'dnote.remove', domain: 'build', key: k }, s.w('build', 'b1'));
  assert.strictEqual(s.refuse({ op: 'row.close', key: 'b1' }, s.w('build', 'b1')).keys.length, 1);
  s.put({ op: 'dnote.remove', domain: 'build', key: 'n3' }, s.w('build', 'b1'));
  const ok = s.put({ op: 'row.close', key: 'b1', look: 'check it' }, s.w('build', 'b1'));
  assert.strictEqual(ok.closed, 'b1');
  assert.deepStrictEqual(s.rec().look.map((l) => l.row), ['b1']);
});

test('row.close by the orchestrator or the owner is never gated by notes', () => {
  const s = setup();
  s.put({ op: 'dnote.put', domain: 'build', text: 'x' }, s.w('ui', 'u1'));
  assert.strictEqual(s.put({ op: 'row.close', key: 'b1' }).closed, 'b1');
  s.put({ op: 'row.put', key: 'b2', title: 'again', owner: 'build' });
  assert.strictEqual(s.put({ op: 'row.close', key: 'b2' }, { role: 'owner' }).closed, 'b2');
  assert.strictEqual(s.rec().domains.build.notes.length, 1);
});

// --- rename, merge, remove ---

test('domain.rename: the notes move with the domain and from.domain follows in every domain', () => {
  const s = setup();
  s.put({ op: 'dnote.put', domain: 'build', text: 'from ui' }, s.w('ui', 'u1'));
  s.put({ op: 'dnote.put', domain: 'docs', text: 'also from ui' }, s.w('ui', 'u1'));
  s.put({ op: 'dnote.put', domain: 'ui', text: 'from build' }, s.w('build', 'b1'));
  s.put({ op: 'domain.rename', name: 'ui', to: 'front' });
  const r = s.rec();
  assert.deepStrictEqual(r.domains.build.notes.map((n) => n.from), [{ role: 'worker', domain: 'front', row: 'u1' }]);
  assert.deepStrictEqual(r.domains.docs.notes.map((n) => n.from.domain), ['front']);
  assert.deepStrictEqual(r.domains.front.notes.map((n) => [n.key, n.from.domain]), [['n1', 'build']]);
  assert.strictEqual(r.domains.front.noteSeq, 1);
  assert.ok(!('ui' in r.domains));
});

test('domain.merge: the notes join the target re-keyed with its counter; the cap is checked first; from.domain follows', () => {
  const s = setup();
  s.put({ op: 'domain.put', name: 'api', area: 'the api' });
  s.put({ op: 'dnote.put', domain: 'docs', text: 'docs one' }, s.w('build', 'b1'));
  s.put({ op: 'dnote.put', domain: 'ui', text: 'ui one' }, s.w('docs', 'd1'));
  s.put({ op: 'dnote.put', domain: 'ui', text: 'ui two' }, s.w('api', 'a1'));
  s.put({ op: 'dnote.put', domain: 'build', text: 'build one, from docs' }, s.w('docs', 'd1'));
  s.put({ op: 'dnote.put', domain: 'docs', text: 'docs two' });
  s.put({ op: 'dnote.remove', domain: 'docs', key: 'n2' });
  // docs: n1, noteSeq 2. ui: n1, n2 (from docs row d1, from api row a1)
  s.put({ op: 'domain.merge', name: 'ui', into: 'docs' });
  const r = s.rec();
  assert.ok(!('ui' in r.domains));
  assert.deepStrictEqual(r.domains.docs.notes.map((n) => [n.key, n.text]), [['n1', 'docs one'], ['n3', 'ui one'], ['n4', 'ui two']]);
  assert.strictEqual(r.domains.docs.noteSeq, 4);
  assert.strictEqual(s.put({ op: 'dnote.put', domain: 'docs', text: 'next' }).note.key, 'n5', 'the counter is carried');
  assert.deepStrictEqual(r.domains.docs.notes[1].from, { role: 'worker', domain: 'docs', row: 'd1' });
  // the notes of the merged-away domain's sessions now name the target
  s.put({ op: 'domain.merge', name: 'api', into: 'build' });
  assert.deepStrictEqual(s.rec().domains.docs.notes[2].from, { role: 'worker', domain: 'build', row: 'a1' });
  // a merge that would pass 10 notes changes nothing
  s.put({ op: 'domain.put', name: 'full' });
  for (let i = 0; i < 6; i++) s.put({ op: 'dnote.put', domain: 'full', text: `f${i}` });
  for (let i = 0; i < 6; i++) s.put({ op: 'dnote.put', domain: 'build', text: `b${i}` });
  const before = fs.readFileSync(s.recFile, 'utf8');
  const e = s.refuse({ op: 'domain.merge', name: 'full', into: 'build' });
  assert.match(e.error, /notes in build: merge or remove one first \(13 of 10\)/);
  assert.strictEqual(fs.readFileSync(s.recFile, 'utf8'), before);
});

test('domain.remove: the notes go with the domain; notes it left elsewhere stay', () => {
  const s = setup();
  s.put({ op: 'dnote.put', domain: 'ui', text: 'to ui' }, s.w('build', 'b1'));
  s.put({ op: 'dnote.put', domain: 'build', text: 'to build' }, s.w('ui', 'u1'));
  s.put({ op: 'domain.remove', name: 'ui' });
  const r = s.rec();
  assert.ok(!('ui' in r.domains));
  assert.deepStrictEqual(r.domains.build.notes.map((n) => [n.key, n.from.domain]), [['n1', 'ui']]);
});

// --- an entry written again is not "check me" ---

test('entry.put on an existing key re-dates it: a source file newer than the old entry reads [check me] until it is rewritten', () => {
  const s = setup();
  const file = path.join(s.dir, 'src.js');
  fs.writeFileSync(file, 'x');
  s.put({ op: 'entry.put', domain: 'ui', key: 'e1', text: 'src.js does a thing', source: 'src.js' });
  const entryAt = Date.parse(s.rec().domains.ui.entries[0].at);
  const later = new Date(entryAt + 3600000);
  fs.utimesSync(file, later, later);
  assert.ok(renderDomain(s.rec(), 'ui', { launchDir: s.dir }).includes('src.js does a thing [check me]'));
  assert.strictEqual(checkMe(s.rec().domains.ui.entries[0], s.dir), true);
  s.at(new Date(entryAt + 7200000).toISOString());
  s.put({ op: 'entry.put', domain: 'ui', key: 'e1', text: 'src.js does a thing, rechecked' });
  const text = renderDomain(s.rec(), 'ui', { launchDir: s.dir });
  assert.ok(!text.includes('[check me]'), text);
  assert.strictEqual(checkMe(s.rec().domains.ui.entries[0], s.dir), false);
});

// --- a board written before notes existed ---

test('a records.json written without notes loads, renders and takes a first note as n1', () => {
  const s = setup();
  const raw = JSON.parse(fs.readFileSync(s.recFile, 'utf8'));
  for (const d of Object.values(raw.domains)) { delete d.notes; delete d.noteSeq; }
  fs.writeFileSync(s.recFile, JSON.stringify(raw));
  const r = s.rec();
  for (const d of Object.values(r.domains)) { assert.deepStrictEqual(d.notes, []); assert.ok(!('noteSeq' in d)); }
  assert.ok(renderBoard(r, { name: 'x' }).includes('| ui | the ui | 0 | 0 | 0 |'));
  assert.ok(!renderDomain(r, 'ui', { launchDir: s.dir }).includes('Notes left'));
  assert.ok(!workerPrompt(s.run, s.worker('ui', 'u1'), {}, s.api).includes(NOTES_HEAD));
  assert.strictEqual(runView(s.run, s.api).domains.find((d) => d.name === 'ui').notes.length, 0);
  assert.strictEqual(s.put({ op: 'dnote.put', domain: 'ui', text: 'first' }).note.key, 'n1');
  // a hand-made noteSeq that is not a non-negative integer is dropped
  const bad = JSON.parse(fs.readFileSync(s.recFile, 'utf8'));
  bad.domains.docs.noteSeq = -3; bad.domains.build.noteSeq = 'x'; bad.domains.ui.noteSeq = 7;
  fs.writeFileSync(s.recFile, JSON.stringify(bad));
  const n = s.rec().domains;
  assert.ok(!('noteSeq' in n.docs) && !('noteSeq' in n.build));
  assert.strictEqual(n.ui.noteSeq, 7);
});

// --- the tool ---

function toolSetup() {
  const s = setup();
  const call = (args, caller) => callTool(s.run, caller || { role: 'orchestrator' }, 'board', args, s.api);
  const wk = (domain, row) => ({ role: 'worker', worker: { id: 'w1', cwd: s.base, method: { domain, row } } });
  return { ...s, call, wk };
}

test('board tell_domain: a worker leaves a note for a foreign domain; from is the caller, never a field', () => {
  const s = toolSetup();
  const r = s.call({ action: 'tell_domain', domain: 'ui', text: 'I changed the loader in build.js' }, s.wk('build', 'b1'));
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.collection, 'notes');
  assert.deepStrictEqual(r.note.from, { role: 'worker', domain: 'build', row: 'b1' });
  assert.deepStrictEqual(r.keys, ['n1']);
  assert.ok(r.rendered.some((f) => f.endsWith('domains/ui.md')));
  assert.ok(fs.readFileSync(path.join(s.dir, '.cli_sessions', 'domains', 'ui.md'), 'utf8').includes('| n1 | I changed the loader in build.js | build, row b1 |'));
  assert.ok(fs.readFileSync(path.join(s.dir, '.cli_sessions', 'BOARD.md'), 'utf8').includes('| ui | the ui | 0 | 0 | 1 |'));
  // the orchestrator may also leave one
  assert.deepStrictEqual(s.call({ action: 'tell_domain', domain: 'ui', text: 'orchestrator here' }).note.from, { role: 'orchestrator' });
  // its own domain: an entry, not a note
  const own = s.call({ action: 'tell_domain', domain: 'build', text: 'x' }, s.wk('build', 'b1'));
  assert.strictEqual(own.error, 'for your own domain (build) write an entry (board action entry), not a note');
  // a worker without a method
  assert.match(s.call({ action: 'tell_domain', domain: 'ui', text: 'x' }, { role: 'worker', worker: { id: 'w9' } }).error, /without a domain/);
});

test('board tell_domain: a from or key field is an unknown field; ten notes is the limit', () => {
  const s = toolSetup();
  const before = fs.readFileSync(s.recFile, 'utf8');
  const f = s.call({ action: 'tell_domain', domain: 'ui', text: 'x', from: { role: 'owner' } }, s.wk('build', 'b1'));
  assert.match(f.error, /unknown field "from" for tell_domain — tell_domain takes: domain, text/);
  assert.match(s.call({ action: 'tell_domain', domain: 'ui', text: 'x', key: 'n9' }, s.wk('build', 'b1')).error, /unknown field "key" for tell_domain/);
  assert.deepStrictEqual(opOf({ action: 'tell_domain', domain: 'ui', text: 't' }), { op: 'dnote.put', domain: 'ui', text: 't' });
  assert.strictEqual(fs.readFileSync(s.recFile, 'utf8'), before);
  for (let i = 0; i < 10; i++) assert.strictEqual(s.call({ action: 'tell_domain', domain: 'ui', text: `n${i}` }, s.wk('build', 'b1')).ok, true);
  const over = s.call({ action: 'tell_domain', domain: 'ui', text: 'eleven' }, s.wk('build', 'b1'));
  assert.match(over.error, /^domain ui has 10 unsettled notes: tell the orchestrator \(one message: what, where, what you found\)$/);
  assert.strictEqual(over.keys.length, 10);
});

test('board remove kind domain_note: the worker of the domain, the orchestrator; a worker of another domain cannot', () => {
  const s = toolSetup();
  for (let i = 0; i < 3; i++) s.call({ action: 'tell_domain', domain: 'ui', text: `n${i}` }, s.wk('build', 'b1'));
  assert.deepStrictEqual(opOf({ action: 'remove', kind: 'domain_note', domain: 'ui', key: 'n1' }), { op: 'dnote.remove', domain: 'ui', key: 'n1' });
  const no = s.call({ action: 'remove', kind: 'domain_note', domain: 'ui', key: 'n1' }, s.wk('build', 'b1'));
  assert.strictEqual(no.error, 'a worker removes only the notes left for its own domain (build)');
  assert.strictEqual(no.collection, 'notes');
  const mine = s.call({ action: 'remove', kind: 'domain_note', domain: 'ui', key: 'n1' }, s.wk('ui', 'u1'));
  assert.deepStrictEqual([mine.ok, mine.removed, mine.keys], [true, 'n1', ['n2', 'n3']]);
  const orch = s.call({ action: 'remove', kind: 'domain_note', domain: 'ui', key: 'n2' });
  assert.deepStrictEqual([orch.ok, orch.keys], [true, ['n3']]);
  assert.match(s.call({ action: 'remove', kind: 'domain_note', domain: 'ui', key: 'n2' }).error, /no such note: n2 in ui/);
});

test('board tool: the schema and description name tell_domain and domain_note', () => {
  const props = BOARD_TOOL.inputSchema.properties;
  assert.ok(props.action.enum.includes('tell_domain') && props.action.description.includes('tell_domain'));
  assert.ok(props.kind.enum.includes('domain_note') && props.kind.description.includes('domain_note'));
  assert.ok(props.domain.description.includes('tell_domain') && props.domain.description.includes('domain_note'));
  assert.ok(props.text.description.includes('tell_domain'));
  assert.ok(props.key.description.includes('domain_note'));
  assert.ok(BOARD_TOOL.description.includes('A note for another domain (action tell_domain: domain, text): what you changed there and why, or what you learned there; that domain\'s worker settles it. Your own domain gets entries.'));
});

test('the gate through the tool: close_row names the keys; remove, then close_row passes', () => {
  const s = toolSetup();
  s.call({ action: 'tell_domain', domain: 'build', text: 'ui changed your flag' }, s.wk('ui', 'u1'));
  const r = s.call({ action: 'close_row', key: 'b1' }, s.wk('build', 'b1'));
  assert.match(r.error, /^your domain build has 1 note\(s\) left by other sessions: settle each before you close your row\. n1 \(from ui, row u1\): ui changed your flag\. Settle a note: write it as an entry \(board action entry\)/);
  assert.deepStrictEqual([r.collection, r.keys], ['notes', ['n1']]);
  assert.ok(s.rec().rows.some((x) => x.key === 'b1'));
  assert.strictEqual(s.call({ action: 'remove', kind: 'domain_note', domain: 'build', key: 'n1' }, s.wk('build', 'b1')).ok, true);
  assert.strictEqual(s.call({ action: 'close_row', key: 'b1' }, s.wk('build', 'b1')).closed, 'b1');
});

// --- the owner ---

test('ownerAction remove_domain_note removes a note; an unknown field is refused', () => {
  const s = setup();
  s.put({ op: 'dnote.put', domain: 'ui', text: 'one' }, s.w('build', 'b1'));
  s.put({ op: 'dnote.put', domain: 'ui', text: 'two' }, s.w('build', 'b1'));
  const bad = ownerAction(s.run, { action: 'remove_domain_note', domain: 'ui', key: 'n1', text: 'x' }, s.api);
  assert.match(bad.error, /unknown field "text" for remove_domain_note — remove_domain_note takes: domain, key/);
  const r = ownerAction(s.run, { action: 'remove_domain_note', domain: 'ui', key: 'n1' }, s.api);
  assert.deepStrictEqual([r.ok, r.removed, r.keys], [true, 'n1', ['n2']]);
  assert.ok(r.rendered.some((f) => f.endsWith('BOARD.md')));
  assert.match(ownerAction(s.run, { action: 'remove_domain_note', domain: 'ui', key: 'n1' }, s.api).error, /no such note: n1 in ui/);
});

test('runView: each domain carries its notes with a from text, domain and row; panes: the worker sees its notes', () => {
  const s = setup();
  s.put({ op: 'dnote.put', domain: 'ui', text: 'from build' }, s.w('build', 'b1'));
  s.tick(86400000);
  s.put({ op: 'dnote.put', domain: 'ui', text: 'from the orchestrator' });
  s.put({ op: 'dnote.put', domain: 'ui', text: 'from the owner' }, { role: 'owner' });
  const v = runView(s.run, s.api);
  assert.deepStrictEqual(v.domains.find((d) => d.name === 'ui').notes, [
    { key: 'n1', text: 'from build', from: 'build, row b1', fromDomain: 'build', fromRow: 'b1', at: '2026-11-29T10:00:02.000Z' },
    { key: 'n2', text: 'from the orchestrator', from: 'the orchestrator', fromDomain: '', fromRow: '', at: '2026-11-30T10:00:02.000Z' },
    { key: 'n3', text: 'from the owner', from: 'the owner', fromDomain: '', fromRow: '', at: '2026-11-30T10:00:02.000Z' },
  ]);
  assert.deepStrictEqual(v.domains.find((d) => d.name === 'build').notes, []);

  const w = panes(s.run, { role: 'worker', worker: s.worker('ui', 'u1') }, s.api).notes;
  const want = '## Domain ui\n\nthe ui\n\n'
    + `${NOTES_HEAD.replace('## ', '### ')}\n\n`
    + '- **n1** from build (from build, row b1, 2026-11-29)\n'
    + '- **n2** from the orchestrator (from the orchestrator, 2026-11-30)\n'
    + '- **n3** from the owner (from the owner, 2026-11-30)';
  assert.ok(w.includes(want), w);
  // a worker of a domain without notes, and the orchestrator, see none
  assert.ok(!panes(s.run, { role: 'worker', worker: s.worker('build', 'b1') }, s.api).notes.includes('Notes left'));
  assert.ok(!panes(s.run, { role: 'orchestrator' }, s.api).notes.includes('Notes left'));
});

// --- the worker's first message ---

test('worker prompt: the notes left for its domain follow Your domain; Other domains list the rest, the touched one first', () => {
  const s = setup();
  s.put({ op: 'entry.put', domain: 'docs', key: 'e', text: 'x' });
  s.put({ op: 'tool.put', domain: 'docs', key: 't', what: 'w', kind: 'command', run: 'npm test' });
  s.tick();
  s.put({ op: 'dnote.put', domain: 'ui', text: 'build changed the loader' }, s.w('build', 'b1'));
  s.put({ op: 'dnote.put', domain: 'ui', text: 'owner note' }, { role: 'owner' });
  for (const opts of [{}, { restart: true }]) {
    const text = workerPrompt(s.run, s.worker('ui', 'u1'), opts, s.api);
    const nb = block(text, NOTES_HEAD);
    assert.strictEqual(nb, `${NOTES_HEAD}\n- n1 from build, row b1 (2026-11-29): build changed the loader\n- n2 from the owner (2026-11-29): owner note\n`
      + 'Settle each: write it as an entry, fix what it reports, or drop it; work beyond your row goes to the orchestrator in one message. Then remove it: board { action: "remove", kind: "domain_note", domain: "ui", key }.');
    assert.ok(text.indexOf('## Your domain') < text.indexOf(NOTES_HEAD) && text.indexOf(NOTES_HEAD) < text.indexOf(OTHER) && text.indexOf(OTHER) < text.indexOf('## Decisions in force'));
    assert.ok(!text.includes('## Notes left by other domains'), 'the domain render does not repeat the notes');
    // u1 touches docs: docs first and marked, build (used earlier than docs) after
    assert.strictEqual(block(text, OTHER), `${OTHER}\n- docs — read first: the docs · 1 entries, 1 tools, 0 notes\n- build: building the thing · 0 entries, 0 tools, 0 notes`);
  }
  // no notes: no notes block; own notes never show for another domain
  const b = workerPrompt(s.run, s.worker('build', 'b1'), {}, s.api);
  assert.ok(!b.includes(NOTES_HEAD));
  // by usedAt descending for the untouched ones: ui was written last
  assert.strictEqual(block(b, OTHER), `${OTHER}\n- ui: the ui · 0 entries, 0 tools, 2 notes\n- docs: the docs · 1 entries, 1 tools, 0 notes`);
});

test('worker prompt: a running worker of another domain is named; none without api.runningWorkers or when stopped', () => {
  const s = setup();
  s.run.workers = [
    { name: 'orch-x-w1', method: { domain: 'build', row: 'b1' } },
    { name: 'orch-x-w2', method: { domain: 'ui', row: 'u1' } },
    { name: 'orch-x-w3', method: { domain: 'docs', row: 'd1' } },
    { name: 'orch-x-w4', method: { domain: 'docs', row: 'd2' } },
  ];
  const without = block(workerPrompt(s.run, s.worker('build', 'b1'), {}, s.api), OTHER);
  assert.ok(!without.includes('now:'));
  const api = { ...s.api, runningWorkers: () => ['orch-x-w1', 'orch-x-w2', 'orch-x-w3'] };
  const text = block(workerPrompt(s.run, s.worker('build', 'b1'), {}, api), OTHER);
  assert.ok(text.includes('- ui: the ui · 0 entries, 0 tools, 0 notes · now: row u1 by `orch-x-w2`'), text);
  assert.ok(text.includes('- docs: the docs · 0 entries, 0 tools, 0 notes · now: row d1 by `orch-x-w3`'), text);
  assert.ok(!text.includes('orch-x-w4') && !text.includes('orch-x-w1'), 'a stopped worker and the worker itself are not named');
  // an api that throws costs only the "now" part
  const boom = { ...s.api, runningWorkers: () => { throw new Error('x'); } };
  assert.ok(!block(workerPrompt(s.run, s.worker('build', 'b1'), {}, boom), OTHER).includes('now:'));
});

test('worker prompt: a board whose only domain is the worker\'s own adds no Other domains block', () => {
  const s = setup();
  s.put({ op: 'domain.remove', name: 'ui' });
  s.put({ op: 'domain.remove', name: 'docs' });
  const text = workerPrompt(s.run, s.worker('build', 'b1'), {}, s.api);
  assert.ok(!text.includes('Other domains'));
  assert.ok(!text.includes(NOTES_HEAD));
  assert.ok(text.includes('## Your domain\n# Domain: build'));
  assert.ok(text.includes('\n\n## Decisions in force\nnone'));
});

test('worker prompt: 40 domains with 600-character areas stay within 1,600 characters and end with the more line', () => {
  const s = setup();
  for (let i = 0; i < 40; i++) s.put({ op: 'domain.put', name: `domain-number-${String(i).padStart(2, '0')}`, area: `${'z'.repeat(600)}` });
  s.put({ op: 'row.put', key: 'b1', touches: ['domain-number-39', 'ui'] });
  s.run.workers = Array.from({ length: 40 }, (_, i) => ({ name: `orch-x-worker-${i}`, method: { domain: `domain-number-${String(i).padStart(2, '0')}`, row: `r${i}` } }));
  const api = { ...s.api, runningWorkers: (run) => run.workers.map((w) => w.name) };
  for (const a of [s.api, api]) {
    const text = workerPrompt(s.run, s.worker('build', 'b1'), {}, a);
    const b = block(text, OTHER);
    assert.ok(b.length <= 1600, `${b.length} characters`);
    const lines = b.split('\n');
    assert.ok(lines.length <= 14, `${lines.length} lines`); // the heading, 12 domains at most, the more line
    assert.match(lines[lines.length - 1], /^- \d+ more: board \{ action: "read" \} lists them all \(## Domains\)$/);
    const shown = lines.length - 2;
    const more = Number(lines[lines.length - 1].match(/^- (\d+) more/)[1]);
    assert.strictEqual(shown + more, 42, 'every other domain is shown or counted'); // 40 + ui + docs
    assert.ok(lines[1].startsWith('- ui — read first: ') || lines[1].startsWith('- domain-number-39 — read first: '), lines[1]);
    assert.ok(lines[1].includes(`${'z'.repeat(59)}… ·`), 'the area is cut to 60 characters');
  }
});

test('worker prompt: a touched domain that does not exist is skipped, a long area is cut to 60 characters', () => {
  const s = setup();
  s.put({ op: 'domain.put', name: 'wide', area: `${'q'.repeat(70)}\nsecond line` });
  const w = { ...s.worker('build', 'b1'), method: { domain: 'build', row: 'b1', touches: ['ghost', 'wide'] } };
  s.put({ op: 'row.put', key: 'b1', touches: ['ghost', 'wide'] });
  const b = block(workerPrompt(s.run, w, {}, s.api), OTHER);
  assert.strictEqual(b.split('\n')[1], `- wide — read first: ${'q'.repeat(59)}… · 0 entries, 0 tools, 0 notes`);
  assert.ok(!b.includes('ghost'));
});
