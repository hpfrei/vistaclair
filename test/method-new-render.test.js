// Rendering of the record file (src/method-new/render.js): the board and a domain against the samples of
// the design (chapter 4), "check me", the written files, stale files removed, unused domains. Temp dirs only.
//
//   node --test test/method-new-render.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openRecords } = require('../src/method-new/records');
const { renderBoard, renderDomain, writeRendered, unusedDomains, checkMe } = require('../src/method-new/render');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const ORCH = { role: 'orchestrator' };

function setup() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vc-render-')));
  dirs.push(dir);
  const app = path.join(dir, 'vr-moritz');
  fs.mkdirSync(app);
  let clock = Date.parse('2026-11-29T10:00:00.000Z');
  const rec = openRecords(app, { now: () => new Date(clock) });
  const put = (op, caller = ORCH) => { const a = rec.apply(op, caller); assert.strictEqual(a.ok, true, JSON.stringify(a)); return a; };
  return { app, rec, put, at: (iso) => { clock = Date.parse(iso); } };
}

// the design's samples (chapter 4)
const BOARD_SAMPLE = `# Board: vr-moritz (rendered; write through the board tool)

## Open rows
| key | title | owner domain | touches | check | state |
| r12 | Avalanche layer in every mode | explore | ux | node scripts/check-explore.mjs | doing |
| r13 | Quest APK with the avalanche layer | run | explore | quest-build ends with an APK; your look on the headset | waits on r12 |
| r14 | Powder E with daily real snow | data | - | tracker item powder-e | on hold: owner log o501 |

## Domains
| domain | area | entries | tools | notes | used | open rows |
| explore | The desktop explore mode. | 4 | 0 | 0 | 2026-11-29 | r12 |
| run | Builds, checks and gates. Tools: check-explore, quest-build (app tools; Tools t… | 2 | 0 | 0 | 2026-11-30 | r13 |

## Decisions in force
| key | decision | source | written |
| d7 | Layers and live avalanche data in every mode; no new mode | owner log o537 | 2026-11-28 |
| d8 | check-explore runs before every Quest build | explore and run | 2026-11-29 |

## Owner items
| key | question | blocks |
| q4 | May the Quest build start while you are away? | r13 |

## To look at
| row | what to look at | closed |
| r11 | The layer legend in plan mode, on the desktop | 2026-11-29 |
`;

const EXPLORE_SAMPLE = `# Domain: explore (rendered; write through the domain tool)

## Area
The desktop explore mode.
Files: client/src/explore.js, drone.js, modemenu.js, search.js, plan.js, planui.js

## Entries (4 of 30)
| key | true now | source | written |
| entry | modemenu.js switches into explore mode; explore.js sets it up | client/src/modemenu.js | 2026-11-29 |
| camera | Only drone.js moves the view; a second mover makes the two fight | client/src/drone.js | 2026-11-28 |
| layers | A layer registers in explore.js; what layers show: APP_VIEW.md | APP_VIEW.md | 2026-11-29 |
| check | node scripts/check-explore.mjs, about 20 s | scripts/check-explore.mjs | 2026-11-29 |
`;

const RUN_SAMPLE = `# Domain: run (rendered; write through the domain tool)

## Area
Builds, checks and gates. Tools: check-explore, quest-build (app tools; Tools tab)

## Entries (2 of 30)
| key | true now | source | written |
| quest-build | Builds the Quest APK, about 10 min; one at a time, under the machine lock | app tool quest-build | 2026-11-30 |
| quest-one | A Quest build starts only after check-explore passes | board d8 | 2026-11-29 |
`;

function buildSamples(s) {
  const { put, at } = s;
  at('2026-11-20T09:00:00Z');
  put({ op: 'domain.put', name: 'explore', area: 'The desktop explore mode.', files: ['client/src/explore.js', 'drone.js', 'modemenu.js', 'search.js', 'plan.js', 'planui.js'] });
  put({ op: 'domain.put', name: 'run', area: 'Builds, checks and gates. Tools: check-explore, quest-build (app tools; Tools tab)' });
  put({ op: 'row.put', key: 'r12', title: 'Avalanche layer in every mode', owner: 'explore', touches: ['ux'], check: 'node scripts/check-explore.mjs', state: 'doing', task: 'a task text that is never rendered' });
  put({ op: 'row.put', key: 'r13', title: 'Quest APK with the avalanche layer', owner: 'run', touches: ['explore'], check: 'quest-build ends with an APK; your look on the headset', state: 'waits on r12' });
  put({ op: 'row.put', key: 'r14', title: 'Powder E with daily real snow', owner: 'data', check: 'tracker item powder-e', state: 'on hold: owner log o501' });
  put({ op: 'row.put', key: 'r11', title: 'Legend', owner: 'explore' });
  at('2026-11-28T09:00:00Z');
  put({ op: 'decision.put', key: 'd7', text: 'Layers and live avalanche data in every mode; no new mode', source: 'owner log o537' });
  put({ op: 'entry.put', domain: 'explore', key: 'camera', text: 'Only drone.js moves the view; a second mover makes the two fight', source: 'client/src/drone.js' });
  at('2026-11-29T09:00:00Z');
  put({ op: 'decision.put', key: 'd8', text: 'check-explore runs before every Quest build', source: 'explore and run' });
  put({ op: 'item.put', key: 'q4', question: 'May the Quest build start while you are away?', blocks: ['r13'] });
  put({ op: 'row.close', key: 'r11', look: 'The layer legend in plan mode, on the desktop' });
  put({ op: 'entry.put', domain: 'explore', key: 'entry', text: 'modemenu.js switches into explore mode; explore.js sets it up', source: 'client/src/modemenu.js' });
  put({ op: 'entry.put', domain: 'explore', key: 'layers', text: 'A layer registers in explore.js; what layers show: APP_VIEW.md', source: 'APP_VIEW.md' });
  put({ op: 'entry.put', domain: 'explore', key: 'check', text: 'node scripts/check-explore.mjs, about 20 s', source: 'scripts/check-explore.mjs' });
  put({ op: 'entry.put', domain: 'run', key: 'quest-one', text: 'A Quest build starts only after check-explore passes', source: 'board d8' });
  at('2026-11-30T09:00:00Z');
  put({ op: 'entry.put', domain: 'run', key: 'quest-build', text: 'Builds the Quest APK, about 10 min; one at a time, under the machine lock', source: 'app tool quest-build' });
}

// the sample's entries are listed in its order: camera is written first here, so list in the sample's order for the compare
function sampleOrder(records) {
  const r = JSON.parse(JSON.stringify(records));
  const order = ['entry', 'camera', 'layers', 'check'];
  r.domains.explore.entries.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
  r.domains.run.entries.sort((a, b) => ['quest-build', 'quest-one'].indexOf(a.key) - ['quest-build', 'quest-one'].indexOf(b.key));
  return r;
}

test('the board renders as the design sample', () => {
  const s = setup();
  buildSamples(s);
  assert.strictEqual(renderBoard(s.rec.read(), { name: 'vr-moritz' }), BOARD_SAMPLE);
});

test('a domain renders as the design samples (with a file list, and without)', () => {
  const s = setup();
  buildSamples(s);
  const r = sampleOrder(s.rec.read());
  assert.strictEqual(renderDomain(r, 'explore', { launchDir: s.app }), EXPLORE_SAMPLE);
  assert.strictEqual(renderDomain(r, 'run', { launchDir: s.app }), RUN_SAMPLE);
  assert.strictEqual(renderDomain(r, 'nope', { launchDir: s.app }), null);
});

test('an empty record renders empty sections; cells are kept to one line', () => {
  const s = setup();
  assert.match(renderBoard(s.rec.read(), { name: 'x' }), /## Open rows\n\(none\)\n\n## Domains\n\(none\)\n\n## Decisions in force\n\(none\)\n\n## Owner items\n\(none\)\n\n## To look at\n\(none\)\n$/);
  s.put({ op: 'row.put', key: 'a', title: 'one | two\nthree' });
  assert.match(renderBoard(s.rec.read(), { name: 'x' }), /\| a \| one \\\| two three \| - \| - \| - \| open \|/);
  s.put({ op: 'domain.put', name: 'bare' });
  assert.match(renderDomain(s.rec.read(), 'bare', { launchDir: s.app }), /## Area\n\(none\)\n\n## Entries \(0 of 30\)\n\(none\)\n$/);
});

test('"check me": the entry\'s source file changed after the entry\'s date', () => {
  const s = setup();
  s.at('2026-11-29T10:00:00Z');
  s.put({ op: 'domain.put', name: 'explore' });
  fs.mkdirSync(path.join(s.app, 'client'), { recursive: true });
  const changed = path.join(s.app, 'client', 'drone.js');
  const same = path.join(s.app, 'client', 'modemenu.js');
  fs.writeFileSync(changed, 'x'); fs.writeFileSync(same, 'x');
  fs.utimesSync(changed, new Date('2026-11-29T12:00:00Z'), new Date('2026-11-29T12:00:00Z')); // after the entry
  fs.utimesSync(same, new Date('2026-11-29T08:00:00Z'), new Date('2026-11-29T08:00:00Z'));    // before it
  s.put({ op: 'entry.put', domain: 'explore', key: 'camera', text: 'Only drone.js moves the view', source: 'client/drone.js' });
  s.put({ op: 'entry.put', domain: 'explore', key: 'entry', text: 'modemenu switches', source: 'client/modemenu.js' });
  s.put({ op: 'entry.put', domain: 'explore', key: 'gone', text: 'file is gone', source: 'client/missing.js' });
  s.put({ op: 'entry.put', domain: 'explore', key: 'board', text: 'not a file', source: 'board d8' });
  s.put({ op: 'entry.put', domain: 'explore', key: 'none', text: 'no source' });
  s.put({ op: 'entry.put', domain: 'explore', key: 'out', text: 'outside', source: '../../../etc/hostname' });
  const text = renderDomain(s.rec.read(), 'explore', { launchDir: s.app });
  assert.match(text, /\| camera \| Only drone.js moves the view \[check me\] \|/);
  assert.doesNotMatch(text, /modemenu switches \[check me\]/);
  assert.strictEqual((text.match(/\[check me\]/g) || []).length, 1);
  // replacing the entry re-dates it: it is no longer "check me"
  s.at('2026-11-30T10:00:00Z');
  s.put({ op: 'entry.put', domain: 'explore', key: 'camera', text: 'Only drone.js moves the view (rechecked)' });
  assert.doesNotMatch(renderDomain(s.rec.read(), 'explore', { launchDir: s.app }), /check me/);
  // the stat is injectable
  assert.strictEqual(checkMe({ source: 'a.js', at: '2026-01-01T00:00:00Z' }, s.app, () => ({ isFile: () => true, mtimeMs: Date.parse('2026-02-01') })), true);
});

test('writeRendered writes BOARD.md and domains/<name>.md, and removes stale files', () => {
  const s = setup();
  buildSamples(s);
  const a = writeRendered(s.app);
  const dir = path.join(s.app, '.cli_sessions');
  assert.deepStrictEqual(a.written.sort(), ['.cli_sessions/BOARD.md', '.cli_sessions/domains/explore.md', '.cli_sessions/domains/run.md']);
  assert.deepStrictEqual(a.removed, []);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'BOARD.md'), 'utf8'), BOARD_SAMPLE, 'the name is the launch directory');
  assert.match(fs.readFileSync(path.join(dir, 'domains', 'explore.md'), 'utf8'), /^# Domain: explore /);
  // stale: a domain removed, a stray rendered file, a non-md file stays
  fs.writeFileSync(path.join(dir, 'domains', 'old.md'), 'stale');
  fs.writeFileSync(path.join(dir, 'domains', 'keep.txt'), 'mine');
  s.put({ op: 'domain.remove', name: 'run' });
  const b = writeRendered(s.app);
  assert.deepStrictEqual(b.removed.sort(), ['.cli_sessions/domains/old.md', '.cli_sessions/domains/run.md']);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'domains')).sort(), ['explore.md', 'keep.txt']);
  assert.ok(fs.existsSync(path.join(dir, 'records.json')), 'the record is not touched');
  // a direct edit is overwritten at the next render; an unchanged file is not rewritten
  fs.writeFileSync(path.join(dir, 'BOARD.md'), 'edited by hand');
  const c = writeRendered(s.app);
  assert.deepStrictEqual(c.written, ['.cli_sessions/BOARD.md']);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'BOARD.md'), 'utf8').startsWith('# Board: vr-moritz'), true);
  assert.deepStrictEqual(writeRendered(s.app, { name: 'vr-moritz' }), { written: [], removed: [] });
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['BOARD.md', 'domains', 'records.json'], 'no temp file left');
});

test('writeRendered on a launch directory without records writes an empty board', () => {
  const s = setup();
  const r = writeRendered(s.app);
  assert.deepStrictEqual(r.written, ['.cli_sessions/BOARD.md']);
  assert.ok(!fs.existsSync(path.join(s.app, '.cli_sessions', 'records.json')));
});

test('unusedDomains offers a domain idle for N weeks', () => {
  const s = setup();
  s.at('2026-09-01T10:00:00Z');
  s.put({ op: 'domain.put', name: 'old' });
  s.at('2026-11-20T10:00:00Z');
  s.put({ op: 'domain.put', name: 'fresh' });
  const now = Date.parse('2026-11-30T10:00:00Z');
  const u = unusedDomains(s.rec.read(), 8, now);
  assert.deepStrictEqual(u.map((x) => x.name), ['old']);
  assert.strictEqual(u[0].idleWeeks, 12);
  assert.deepStrictEqual(unusedDomains(s.rec.read(), 20, now), []);
  assert.deepStrictEqual(unusedDomains(s.rec.read(), 1, now).map((x) => x.name), ['old', 'fresh']);
  // an entry written today makes it used again
  s.at('2026-11-29T10:00:00Z');
  s.put({ op: 'entry.put', domain: 'old', key: 'k', text: 't' });
  assert.deepStrictEqual(unusedDomains(s.rec.read(), 8, now), []);
});
