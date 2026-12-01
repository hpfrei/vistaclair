// The tools of a domain where they are used in the new session method: the worker's first message
// and restart text (prompt.js), the owner's view and remove_tool action (view.js runView / ownerAction)
// and the session panel's notes (view.js panes).
//   node --test test/method-new-tools-use.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openRecords } = require('../src/method-new/records');
const { workerPrompt } = require('../src/method-new/prompt');
const { runView, ownerAction, panes } = require('../src/method-new/view');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const RUN_LINE = 'sh /tmp/some dir/x.sh --flag "a|b" $HOME `id`';

// A launch dir with a domain `build` (two tools: a script and a command), a domain `ui` without
// tools, the orchestrator's own tool, and rows b1 (build) and u1 (ui).
function setup() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vc-tools-use-')));
  dirs.push(base);
  const dir = path.join(base, 'launch');
  const src = path.join(base, 'src');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'hello.sh'), '#!/bin/sh\necho hi\n');
  const lib = openRecords(dir);
  const orch = { role: 'orchestrator', roots: [src] };
  const put = (op, caller = orch) => { const r = lib.apply(op, caller); assert.strictEqual(r.ok, true, JSON.stringify(r)); return r; };
  put({ op: 'domain.put', name: 'build', area: 'building the thing' });
  put({ op: 'domain.put', name: 'ui', area: 'the ui' });
  put({ op: 'row.put', key: 'b1', title: 'Build it', owner: 'build', check: 'it builds', task: 'Build the thing now.' });
  put({ op: 'row.put', key: 'u1', title: 'Style it', owner: 'ui', task: 'Style the thing.' });
  const script = put({ op: 'tool.put', domain: 'build', key: 'hello', what: 'prints a greeting', kind: 'script', file: 'hello.sh' }).tool;
  put({ op: 'tool.put', domain: 'build', key: 'lint', what: 'lints the repo', kind: 'command', run: RUN_LINE });
  put({ op: 'tool.put', key: 'deploy', what: 'ships it', kind: 'app', where: 'ship-app', run: 'ship-app { go: true }' });
  const api = { launchDirOf: () => dir, excludeFromGit() {} };
  const run = { root: dir, orchestrator: 'orch-x' };
  const worker = (domain, row) => ({ name: 'orch-x-w1', task: 'launch task', method: { domain, row } });
  return { base, dir, api, run, lib, put, script, worker, recFile: path.join(dir, '.cli_sessions', 'records.json') };
}

const idx = (text, s) => { const i = text.indexOf(s); assert.ok(i >= 0, `missing ${JSON.stringify(s)} in:\n${text}`); return i; };

test('worker prompt: the tools of its domain sit between Task and Your domain, run lines verbatim, no duplicate table', () => {
  const s = setup();
  for (const opts of [{}, { restart: true }]) {
    const text = workerPrompt(s.run, s.worker('build', 'b1'), opts, s.api);
    const h = '## Tools of your domain (use one before doing its steps by hand)';
    assert.ok(idx(text, '## Task') < idx(text, h) && idx(text, h) < idx(text, '## Your domain'), 'order');
    assert.ok(text.includes(`- hello (script): prints a greeting\n  run: ${s.script.run}\n`), text);
    assert.ok(text.includes(`- lint (command): lints the repo\n  run: ${RUN_LINE}\n`), text);
    assert.ok(idx(text, '- hello (script)') < idx(text, '- lint (command)'), 'record order');
    assert.ok(!text.includes('## Tools ('), 'no tools table in the domain render');
    assert.ok(!text.includes('[check me]'));
    assert.ok(text.includes('## Your domain\n# Domain: build'), 'the domain render stays');
    assert.ok(!text.includes('ship-app'), 'the orchestrator\'s tools are not the worker\'s');
  }
  // The board itself still renders its tools table for the domain file.
  assert.ok(openRecords(s.dir).read().domains.build.tools.length === 2);
});

test('worker prompt: a script whose stored file is gone reads [check me]', () => {
  const s = setup();
  fs.rmSync(s.script.where);
  const text = workerPrompt(s.run, s.worker('build', 'b1'), {}, s.api);
  assert.ok(text.includes(`- hello (script): prints a greeting [check me]\n  run: ${s.script.run}`), text);
  assert.ok(text.includes('- lint (command): lints the repo\n  run:'), 'a command is never check me');
  // A directory in place of the file reads the same.
  fs.mkdirSync(s.script.where);
  assert.ok(workerPrompt(s.run, s.worker('build', 'b1'), {}, s.api).includes('prints a greeting [check me]'));
});

test('worker prompt: a domain without tools (or an unknown one) adds nothing; byte-identical to records without the field', () => {
  const s = setup();
  for (const opts of [{}, { restart: true }]) {
    const withField = workerPrompt(s.run, s.worker('ui', 'u1'), opts, s.api);
    assert.ok(!withField.includes('Tools of your domain'));
    assert.ok(!withField.includes('## Tools ('));
    const rec = JSON.parse(fs.readFileSync(s.recFile, 'utf8'));
    const had = JSON.stringify(rec);
    delete rec.tools;
    delete rec.domains.ui.tools; // the other domain's tools still show in the index of domains
    fs.writeFileSync(s.recFile, JSON.stringify(rec));
    assert.strictEqual(workerPrompt(s.run, s.worker('ui', 'u1'), opts, s.api), withField);
    fs.writeFileSync(s.recFile, had);
  }
  const ghost = workerPrompt(s.run, s.worker('nope', 'u1'), {}, s.api);
  assert.ok(!ghost.includes('Tools of your domain'));
  assert.ok(ghost.includes('Domain nope is not on the board (any more)'));
});

test('runView: each domain and the board carry their tools with checkMe', () => {
  const s = setup();
  let v = runView(s.run, s.api);
  const build = v.domains.find((d) => d.name === 'build');
  assert.deepStrictEqual(build.tools.map((t) => [t.key, t.kind, t.what, t.run, t.checkMe]), [
    ['hello', 'script', 'prints a greeting', s.script.run, false],
    ['lint', 'command', 'lints the repo', RUN_LINE, false],
  ]);
  assert.strictEqual(build.tools[0].where, s.script.where);
  assert.ok(build.tools[0].at);
  assert.strictEqual(build.tools[1].where, '');
  assert.deepStrictEqual(v.domains.find((d) => d.name === 'ui').tools, []);
  assert.deepStrictEqual(Object.keys(build.tools[0]).sort(), ['at', 'checkMe', 'key', 'kind', 'run', 'what', 'where']);
  assert.deepStrictEqual(v.board.tools.map((t) => [t.key, t.kind, t.where, t.checkMe]), [['deploy', 'app', 'ship-app', false]]);
  fs.rmSync(s.script.where);
  v = runView(s.run, s.api);
  assert.deepStrictEqual(v.domains.find((d) => d.name === 'build').tools.map((t) => t.checkMe), [true, false]);
});

test('ownerAction remove_tool: a domain tool, the orchestrator\'s tool without a domain, an unknown field refused', () => {
  const s = setup();
  let r = ownerAction(s.run, { action: 'remove_tool', domain: 'build', key: 'lint' }, s.api);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.deepStrictEqual(openRecords(s.dir).read().domains.build.tools.map((t) => t.key), ['hello']);
  assert.strictEqual(openRecords(s.dir).read().tools.length, 1);
  r = ownerAction(s.run, { action: 'remove_tool', key: 'deploy' }, s.api);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.deepStrictEqual(openRecords(s.dir).read().tools, []);
  assert.strictEqual(openRecords(s.dir).read().domains.build.tools.length, 1, 'the domain tool stays');
  r = ownerAction(s.run, { action: 'remove_tool', key: 'hello', domain: 'ui' }, s.api);
  assert.ok(r.error, 'a tool of another domain is not found');
  const before = fs.readFileSync(s.recFile, 'utf8');
  r = ownerAction(s.run, { action: 'remove_tool', key: 'hello', domain: 'build', what: 'x' }, s.api);
  assert.match(r.error, /unknown field "what" for remove_tool — remove_tool takes: domain, key/);
  assert.strictEqual(fs.readFileSync(s.recFile, 'utf8'), before);
  assert.match(ownerAction(s.run, { action: 'nope' }, s.api).error, /remove_tool/);
});

const noTools = (s) => {
  const rec = JSON.parse(fs.readFileSync(s.recFile, 'utf8'));
  rec.tools = [];
  for (const d of Object.values(rec.domains)) d.tools = [];
  fs.writeFileSync(s.recFile, JSON.stringify(rec));
};

test('panes: the worker notes list its domain\'s tools, the orchestrator notes have Your tools; without tools nothing changes', () => {
  const s = setup();
  s.put({ op: 'note.put', text: 'The orchestrator note.' });
  const w = { role: 'worker', worker: s.worker('build', 'b1') };
  const wNotes = panes(s.run, w, s.api).notes;
  assert.ok(wNotes.includes(`## Domain build\n\nbuilding the thing\n\n### Tools\n\n- **hello** prints a greeting — \`${s.script.run}\`\n- **lint** lints the repo — \`${RUN_LINE}\``), wNotes);
  assert.ok(!wNotes.includes('check me'));
  const oNotes = panes(s.run, { role: 'orchestrator' }, s.api).notes;
  assert.ok(oNotes.includes('## Your tools\n\n- **deploy** ships it — `ship-app { go: true }`'), oNotes);
  assert.ok(idx(oNotes, '## Orchestrator note') < idx(oNotes, '## Your tools'));
  fs.rmSync(s.script.where);
  assert.ok(panes(s.run, w, s.api).notes.includes(`- **hello** prints a greeting — \`${s.script.run}\` — check me\n- **lint**`));

  // Without tools: the answers carry no tools text at all and equal those of a board that never had tools.
  noTools(s);
  const a = panes(s.run, w, s.api);
  const b = panes(s.run, { role: 'orchestrator' }, s.api);
  assert.ok(!a.notes.includes('Tools') && !b.notes.includes('tools'));
  const rec = JSON.parse(fs.readFileSync(s.recFile, 'utf8'));
  delete rec.tools;
  for (const d of Object.values(rec.domains)) delete d.tools;
  fs.writeFileSync(s.recFile, JSON.stringify(rec));
  assert.deepStrictEqual(panes(s.run, w, s.api), a);
  assert.deepStrictEqual(panes(s.run, { role: 'orchestrator' }, s.api), b);
  assert.strictEqual(a.notes, '## Row b1: Build it\n\nCheck: it builds\n\n### Task\n\nBuild the thing now.\n\n## Domain build\n\nbuilding the thing');
});

test('panes: a row with a note shows it in the status and in the worker notes', () => {
  const s = setup();
  s.put({ op: 'row.put', key: 'b1', state: 'doing', note: 'half way,\nnext: the linker' });
  const w = panes(s.run, { role: 'worker', worker: s.worker('build', 'b1') }, s.api);
  assert.strictEqual(w.rows[0].status, 'doing — half way, next: the linker');
  assert.ok(w.notes.includes('### Note\n\nhalf way,\nnext: the linker'), w.notes);
  const o = panes(s.run, { role: 'orchestrator' }, s.api);
  assert.strictEqual(o.rows.find((r) => r.id === 'b1').status, 'doing — half way, next: the linker');
});

// --- the cards: the tool rules and the progress note (T2) ---

const cards = require('../src/method-new/cards');
const CARD_RUN = { runId: 'abc123', orchestrator: 'orch-abc123', root: '/work/project' };
const has1 = (text, needle) => assert.strictEqual(text.split(needle).length - 1, 1, `once: "${needle}"`);

test('the worker card: use, make, fix tools of the domain; one progress line per milestone', () => {
  for (const engine of [undefined, 'agy']) {
    const card = cards.workerCard(CARD_RUN, { name: 'orch-abc123-w1-x', cwd: '/work/project', ...(engine ? { engine } : {}) });
    has1(card, 'Tools of your domain are in your first message: use one before doing its steps by hand.');
    has1(card, 'A procedure you run a second time, or that the next session of your domain will clearly repeat (a build, a check, a harness, a data pull), becomes a tool of your domain: write the script, try it, record it');
    has1(card, 'A tool that fails or is outdated is fixed or removed in the same row, its record with it.');
    has1(card, 'A tool takes its paths from the working directory or its arguments, never a fixed worktree path; long output goes to a file, the tool prints a short result.');
    has1(card, 'At each milestone write ONE short line as your row\'s note (board action note), replacing the line before');
    has1(card, 'Not at every step, never a log.');
    has1(card, 'first write your resume note as your row\'s note (board action note: done, open, next, changed files); it replaces your progress line.');
    if (engine === 'agy') has1(card, 'on agy: call_mcp_tool, server "orchestrator", tool "board"');
  }
});

test('the orchestrator card: its own tools, a missing tool, haiku for tool rows, app tools; short', () => {
  const card = cards.orchestratorCard(CARD_RUN, {});
  has1(card, 'Tools: repetitive work becomes a tool of its domain; its workers get it first, keep it working.');
  has1(card, 'Yours (status reads, landing checks): board tool, no domain; end of BOARD.md.');
  has1(card, 'A row needing a missing tool makes it, or its own row does.');
  has1(card, 'haiku for mechanical rows and rows that only run tools');
  has1(card, 'A domain\'s app tools reach its workers without `tools` (the launch names any not granted).');
  has1(card, 'A script others (sessions, apps, the assistant) should call becomes an app tool the app\'s way; record kind "app".');
  has1(card, 'Never ask a worker how it is going: read the board.');
  has1(card, 'Read .cli_sessions/BOARD.md and the domains its open rows name first');
  assert.ok(card.split('\n').length <= 40, `${card.split('\n').length} lines`);
});
