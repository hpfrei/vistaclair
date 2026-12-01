// The handover points of the session methods (B10-B15 of src/session-methods.js) in the new
// method: the refresh, the re-ask, the seed, the fresh prompt, the warm-up, the recap, the
// events text, the pause texts of a worker, the restart of a worker, the session flags
// (folderNotes: false), the folders, the pause plumbing and the carry-over question; and the current
// method's texts, byte for byte, against test/fixtures/method-new-handover-current.json.
// A fake session manager stands in for the PTYs and the real session control drives the pauses
// — nothing here spawns `claude`.
//
//   node --test test/method-new-handover.test.js

const fs = require('fs');
const os = require('os');
const path = require('path');

// Before anything reads them: a throwaway data home and $HOME.
const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vc-mn-handover-')));
process.env.VISTACLAIR_HOME = HOME;
process.env.HOME = HOME;

const test = require('node:test');
const assert = require('node:assert');
const { waitFor } = require('./wait-for');
const { needs } = require('./session-methods-present');
const { capture, fakeMgr, bus, idleStatus } = require('./fixtures/method-new-handover-capture');

const CORE = path.join(__dirname, '..');
const FIXTURE = path.join(__dirname, 'fixtures', 'method-new-handover-current.json');

// The run's push debounce and quiet valve (600000 ms, so that they never fire in a test) must not keep the process alive.
const realSetTimeout = global.setTimeout;
global.setTimeout = (fn, ms, ...a) => { const t = realSetTimeout(fn, ms, ...a); if (ms >= 600000) t.unref?.(); return t; };

const dirs = [HOME];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function tmpDir(prefix = 'vistaclair-mn-handover-') {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const hook = (orch, session, input) => orch.handleHook(session.instanceId, input);
const ctxOf = (r) => JSON.parse(r.stdout || '{}').hookSpecificOutput?.additionalContext || '';
const blockOf = (r) => { const o = JSON.parse((r && r.stdout) || '{}'); return o.decision === 'block' ? o.reason : null; };
const typedInto = (mgr, tabId) => mgr.writes.filter((x) => x.tabId === tabId).map((x) => x.data).join('\n');
const read = (file) => fs.readFileSync(file, 'utf8');
const TODO = (rows) => `# TODO\n\n| id | description | depends on | status |\n|----|-------------|------------|--------|\n${rows.map((r) => `| ${r.join(' | ')} |`).join('\n')}\n`;
const NOT_FOLDER_NOTES = (text, what = 'text') => assert.ok(!/TODO\.md|NOTES\.md/.test(text), `${what} names TODO.md or NOTES.md:\n${text}`);

// --- a world: the real orchestration and session control over a fake manager ---

function world(extra = {}) {
  const mgr = fakeMgr();
  const b = bus();
  const { createOrchestration } = require('../src/orchestration');
  const { createSessionControl } = require('../src/session-control');
  const control = createSessionControl({ mgr, broadcaster: b, finalizeDelayMs: 5, interruptSettleMs: 5 });
  const orch = createOrchestration({
    mgr, pendingQuestions: new Map(), coreRoot: CORE, dataHome: tmpDir('vistaclair-mn-handover-home-'), broadcaster: b, control,
    credentials: () => ({ apiKey: true, subscription: false }), models: () => [],
    pushDebounceMs: 600000, relayFallbackMs: 40, quietValveMs: 600000, ...extra,
  });
  return { mgr, b, control, orch };
}

// A run of `method` ('new' or 'current') in `cwd`, its orchestrator session already idle, and a domain "core" for a new run.
async function openRun(w, { method = 'new', cwd = tmpDir('vistaclair-mn-handover-proj-'), engine = 'cli' } = {}) {
  const { mgr, orch } = w;
  const r = await orch.openCli({ cwd, mode: 'orchestrator', engine, isolation: 'none', ...(method === 'new' ? { method: 'new' } : {}) });
  const session = mgr.sessions.get(r.tabId);
  const runId = session.settings.orchestration.runId;
  const iid = session.instanceId;
  const c = {
    ...w, cwd, session, iid, runId, method, tabId: r.tabId,
    run: () => orch.getRun(runId),
    runJson: () => JSON.parse(read(path.join(session.settings.orchestration.runDir, 'run.json'))),
    recordsFile: path.join(cwd, '.cli_sessions', 'records.json'),
    boardFile: path.join(cwd, '.cli_sessions', 'BOARD.md'),
    records: () => JSON.parse(read(path.join(cwd, '.cli_sessions', 'records.json'))),
    board: (args, from = iid) => orch.methodTool(from, { name: 'board', args }),
    note: (text, from = iid) => { const r2 = orch.methodTool(from, { name: 'board', args: { action: 'note', text } }); assert.strictEqual(r2.ok, true, JSON.stringify(r2)); },
    launch: (args) => orch.launchWorker(iid, method === 'new' ? { domain: 'core', check: 'it works', ...args } : args),
    typed: (tabId = r.tabId) => typedInto(mgr, tabId),
    // The idle orchestrator has had its first turn.
    idle: () => { hook(orch, session, { hook_event_name: 'UserPromptSubmit', prompt: 'Build the importer and keep the owner posted' }); hook(orch, session, { hook_event_name: 'Stop' }); },
    // The orchestrator's fresh successor after a refresh or a pause "fresh".
    freshOf: () => [...mgr.sessions.values()].find((s) => s.settings.orchestration?.role === 'orchestrator' && s !== session && s.running),
  };
  if (method === 'new') {
    const d = c.board({ action: 'domain', domain: 'core', area: 'The core', files: ['src/core.js'] });
    assert.strictEqual(d.ok, true, JSON.stringify(d));
  }
  return c;
}

// A refresh of the orchestrator: asked, its note (when given) written, the Stop that closes it, the fresh one up.
async function refresh(c, { note = 'Promised the owner a summary at the end.', mid } = {}) {
  c.idle();
  const mark = c.mgr.writes.length;
  c.orch.refreshOrchestrator(c.runId);
  const typed = c.mgr.writes.slice(mark).filter((x) => x.tabId === c.tabId).map((x) => x.data).join('\n');
  if (mid) mid();
  if (note) c.note(note);
  hook(c.orch, c.session, { hook_event_name: 'Stop' });
  const fresh = await waitFor(() => c.freshOf(), { what: 'the fresh orchestrator' });
  return { typed, fresh, seedFile: path.join(c.session.settings.sessionDir, 'RESTART.md') };
}

// A run pause driven to its end: the workers pause (each with its note), the orchestrator with its note.
async function pauseThrough(c, { note = 'Run note: the owner expects a summary.', workerNote = 'Done: x. Open: y. Next: z.' } = {}) {
  const { orch, mgr } = c;
  c.idle();
  const workers = c.run().workers.map((w) => mgr.sessions.get(w.tabId) || [...mgr.sessions.values()].find((s) => s.settings.orchestration?.workerId === w.id));
  orch.pauseRun(c.runId);
  for (const s of workers) {
    await waitFor(() => s.pausing, { what: 'the worker is pausing' });
    if (c.method === 'new') c.note(workerNote, s.instanceId);
    hook(orch, s, { hook_event_name: 'Stop' });
  }
  if (workers.length) {
    await waitFor(() => c.run().workers.every((w) => w.paused), { what: 'the workers are paused' });
    await waitFor(() => /Every worker of run/.test(c.typed()), { what: 'the final text' });
  }
  c.note(note);
  hook(orch, c.session, { hook_event_name: 'Stop' });
  await waitFor(() => c.run().paused && !mgr.sessions.has(c.tabId), { what: 'the run is paused' });
}

// --- 1, 2: the refresh text and the gaps ---

test('the refresh of a new run asks for the note through the board tool, names 4,000, and no TODO.md or NOTES.md', { skip: needs('new') }, async () => {
  const c = await openRun(world());
  c.idle();
  const mark = c.mgr.writes.length;
  c.orch.refreshOrchestrator(c.runId);
  const text = c.mgr.writes.slice(mark).filter((x) => x.tabId === c.tabId).map((x) => x.data).join('\n');
  assert.match(text, /\[vistaclair pause\]/);
  assert.ok(text.includes('board { action: "note"'), text);
  assert.ok(text.includes('4,000'), text);
  assert.match(text, /Reply PAUSED/);
  NOT_FOLDER_NOTES(text, 'the refresh text');
  assert.ok(!/TODO/.test(text), 'no TODO at all');
});

test('the refresh of a new run asks for the note through the board tool, names 4,000, and no TODO.md or NOTES.md (current part)', { skip: needs('current') }, async () => {
  // A current run asks for its NOTES.md, as today.
  const cur = await openRun(world(), { method: 'current' });
  cur.idle();
  const m2 = cur.mgr.writes.length;
  cur.orch.refreshOrchestrator(cur.runId);
  const curText = cur.mgr.writes.slice(m2).filter((x) => x.tabId === cur.tabId).map((x) => x.data).join('\n');
  assert.match(curText, /NOTES\.md/);
  assert.ok(!curText.includes('board { action: "note"'));
});

test('the refresh\'s pause entry reports a missing note and an empty one; once the orchestrator wrote a note it returns null', async () => {
  const c = await openRun(world());
  c.idle();
  c.orch.refreshOrchestrator(c.runId);
  const entry = c.control.pauseEntry(c.session);
  assert.ok(entry && typeof entry.checkNote === 'function', 'the refresh pause has a checkNote');
  const missing = entry.checkNote();
  assert.match(missing, /resume note is not written/);
  assert.ok(missing.includes('board { action: "note"') && missing.includes('4,000'), missing);
  NOT_FOLDER_NOTES(missing, 'the gap text');

  // An empty note (a note written, then cleared) is still missing; so is a blank one.
  c.note('A note.');
  assert.strictEqual(entry.checkNote(), null);
  c.note('');
  assert.match(entry.checkNote(), /resume note is not written/);
  const blank = c.board({ action: 'note', text: '   \n ' });
  if (blank.ok) assert.match(entry.checkNote(), /resume note is not written/, 'a blank note is no note');

  c.note('Promised the owner a summary at the end.');
  assert.strictEqual(entry.checkNote(), null);
  assert.strictEqual(c.records().orchestratorNote, 'Promised the owner a summary at the end.');
});

// --- 3: the seed ---

test('the seed of a new run names the board, holds the note, has no TODO.md section; the swap clears the note', async () => {
  const c = await openRun(world());
  c.idle();
  c.launch({ title: 'alpha', task: 'Build alpha: parse the files.' });
  c.note('Promised the owner a summary at the end.');
  const seedFile = path.join(c.session.settings.sessionDir, 'RESTART.md');
  c.orch.writeSeed(c.run(), { reason: 'paused' });
  const seed = read(seedFile);
  assert.ok(seed.includes(`Read next: ${c.boardFile}`), seed.slice(0, 800));
  assert.ok(seed.includes('Promised the owner a summary at the end.'));
  assert.ok(!seed.includes('## Your TODO.md'), 'no TODO.md section');
  NOT_FOLDER_NOTES(seed, 'the seed');
  assert.match(seed, /- Row: r1, domain core/, 'the worker\'s row is on its line');
  assert.ok(!seed.includes('**No resume note was written'), 'the board\'s note counts as written');
  assert.strictEqual(c.records().orchestratorNote, 'Promised the owner a summary at the end.', 'writing a seed does not clear the note');

  // The swap's RESTART.md, and the note is cleared once it was handed over.
  const { fresh, seedFile: swapSeed } = await refresh(c, { note: 'Second note: ask about the date format.' });
  const swap = read(swapSeed);
  assert.ok(swap.includes(`Read next: ${c.boardFile}`));
  assert.ok(swap.includes('Second note: ask about the date format.'));
  assert.ok(!swap.includes('## Your TODO.md'));
  NOT_FOLDER_NOTES(swap, 'the swap seed');
  assert.ok(fresh.running);
  assert.ok(!c.records().orchestratorNote, `the note is cleared after the fresh start: ${JSON.stringify(c.records().orchestratorNote)}`);
});

test('a new run\'s seed written without a note says so, still names the board; a current run\'s seed keeps its TODO.md section', { skip: needs('new') }, async () => {
  const c = await openRun(world());
  c.idle();
  c.orch.writeSeed(c.run(), { reason: 'paused' });
  const seed = read(path.join(c.session.settings.sessionDir, 'RESTART.md'));
  assert.ok(seed.includes('**No resume note was written for this restart**'), 'no note on the board');
  assert.match(seed, /## Your predecessor's resume note\n\n\(none written\)/);
  assert.ok(seed.includes(`Read next: ${c.boardFile}`) && !seed.includes('## Your TODO.md'), 'the board, not the folder notes');
});

test('a new run\'s seed written without a note says so, still names the board; a current run\'s seed keeps its TODO.md section (current part)', { skip: needs('current') }, async () => {
  const cur = await openRun(world(), { method: 'current' });
  cur.idle();
  cur.orch.writeSeed(cur.run(), { reason: 'paused' });
  const curSeed = read(path.join(cur.session.settings.sessionDir, 'RESTART.md'));
  assert.ok(curSeed.includes('## Your TODO.md'));
  assert.ok(!curSeed.includes('Read next:'));
});

// --- 4: the fresh prompt and the warm-up ---

test('the fresh prompt after a refresh names the seed, the board and the domains of its open rows', async () => {
  const c = await openRun(world());
  c.launch({ title: 'alpha', task: 'Build alpha.' });
  const { fresh, seedFile } = await refresh(c);
  const prompt = c.typed(fresh.tabId);
  assert.ok(prompt.includes(seedFile), prompt);
  assert.ok(prompt.includes(c.boardFile), prompt);
  assert.match(prompt, /domains its open rows name/);
  assert.match(prompt, /after refresh #1/);
  NOT_FOLDER_NOTES(prompt, 'the fresh prompt');
  assert.strictEqual(fresh.settings.folderNotes, false, 'the fresh orchestrator carries the flag too');
});

test('the fresh prompt after a pause "fresh" names the seed, the board and the domains of its open rows', async () => {
  const c = await openRun(world());
  await pauseThrough(c);
  const back = c.orch.resumeRun(c.runId, { fresh: true });
  const prompt = c.typed(back.tabId);
  const seedFile = path.join(c.session.settings.sessionDir, 'RESTART.md');
  assert.ok(prompt.includes(seedFile), prompt);
  assert.ok(prompt.includes(c.boardFile), prompt);
  assert.match(prompt, /domains its open rows name/);
  assert.match(prompt, /a fresh orchestrator session continuing orchestration run/);
  NOT_FOLDER_NOTES(prompt, 'the fresh prompt');
  assert.ok(read(seedFile).includes('Run note: the owner expects a summary.'), 'the seed holds the note');
  assert.ok(!c.records().orchestratorNote, 'the note was handed over');
});

test('the warm-up of a continued resume reads the board and the domains, holds the note and names the paused workers', async () => {
  const c = await openRun(world());
  const w = c.launch({ title: 'alpha', task: 'Build alpha.' });
  await pauseThrough(c, { note: 'Warm-up note: ask the owner about dates.' });
  assert.ok(c.records().orchestratorNote, 'the note is on the board before the resume');
  const r = c.orch.resumeRun(c.runId);
  const text = c.typed(r.tabId);
  assert.ok(text.includes('[vistaclair resume]'));
  assert.ok(text.includes(c.boardFile), text);
  assert.match(text, /the domains its open rows name/);
  assert.ok(text.includes('Warm-up note: ask the owner about dates.'), text);
  assert.ok(text.includes(`\`${w.worker}\``), 'the paused worker is named');
  assert.match(text, /resume_worker/);
  NOT_FOLDER_NOTES(text, 'the warm-up');
  assert.ok(!c.records().orchestratorNote, 'the note is cleared once handed over');
});

// --- 5: the recap ---

test('the recap of a new orchestrator shows the board; a board over 5,000 characters is clipped', async () => {
  const c = await openRun(world());
  c.idle();
  c.board({ action: 'decision', key: 'd1', text: 'All list endpoints take limit and cursor.' });
  c.launch({ title: 'alpha', task: 'Build alpha.' });
  const small = ctxOf(hook(c.orch, c.session, { hook_event_name: 'SessionStart', source: 'resume' }));
  assert.match(small, /Context restored\. You are the ORCHESTRATOR/);
  assert.ok(small.includes(`Board (${c.boardFile}):`), small);
  assert.ok(small.includes('All list endpoints take limit and cursor.'));
  assert.ok(!small.includes('[clipped'), 'a small board is whole');
  assert.ok(!/TODO \(/.test(small), 'no TODO line');
  assert.match(small, /Workers:/);

  for (let i = 1; i <= 30; i++) {
    const r = c.board({ action: 'row', key: `x${i}`, title: `Row ${i} ${'t'.repeat(280)}`, owner: 'core' });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
  }
  const rendered = read(c.boardFile);
  assert.ok(rendered.length > 5000, `the board is ${rendered.length} characters`);
  const big = ctxOf(hook(c.orch, c.session, { hook_event_name: 'SessionStart', source: 'resume' }));
  const marker = `… [clipped: read ${c.boardFile}]`;
  const body = big.slice(big.indexOf(`Board (${c.boardFile}):`));
  assert.ok(body.includes(marker), 'the clipped marker');
  const before = body.slice(body.indexOf('\n') + 1, body.indexOf(marker));
  assert.strictEqual(before.length, 5000 + 1, 'the board part is the first 5,000 characters, then a newline');
  assert.ok(big.indexOf(marker) < big.indexOf('Workers:'), 'the marker ends the board, the workers follow');
});

// --- 6: the events text ---

test('the events text says "update the board", plain and after a refresh', { skip: needs('new') }, async () => {
  const c = await openRun(world());
  c.idle();
  const w = c.launch({ title: 'alpha', task: 'Build alpha.' });
  const ws = c.mgr.sessions.get(w.tabId);
  c.orch.report(ws.instanceId, { status: 'update', summary: 'parser half done', open: 'which format for dates?' });
  const plain = ctxOf(hook(c.orch, c.session, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {} }));
  assert.match(plain, /1 worker event\(s\) — act on them and update the board:/);
  assert.ok(!plain.includes('TODO.md'));

  // An event during the refresh waits for the successor, whose first hook delivers it with the handover wording.
  const { fresh } = await refresh(c, { mid: () => c.orch.report(ws.instanceId, { status: 'update', summary: 'tests started' }) });
  const handover = ctxOf(hook(c.orch, fresh, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {} }));
  assert.match(handover, /since your predecessor's notes — some may already be in them; act on those not yet handled and update the board:/);
  assert.ok(!handover.includes('TODO.md'));
});

test('the events text says "update the board", plain and after a refresh (current part)', { skip: needs('current') }, async () => {
  const cur = await openRun(world(), { method: 'current' });
  cur.idle();
  const cw = cur.launch({ title: 'alpha', task: 'Build alpha.' });
  cur.orch.report(cur.mgr.sessions.get(cw.tabId).instanceId, { status: 'update', summary: 'half done' });
  assert.match(ctxOf(hook(cur.orch, cur.session, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {} })), /act on them and update TODO\.md:/);
});

// --- 7: the worker's pause text ---

test('a worker\'s pause text in a run pause asks for its row\'s note through the tool, not NOTES.md', async () => {
  const c = await openRun(world());
  c.idle();
  const w = c.launch({ title: 'alpha', task: 'Build alpha.' });
  const ws = c.mgr.sessions.get(w.tabId);
  const mark = c.mgr.writes.length;
  c.orch.pauseRun(c.runId);
  // The orchestrator runs: the worker waits for its relay; the fallback types the pause text to it.
  await waitFor(() => c.mgr.writes.slice(mark).some((x) => x.tabId === ws.tabId), { what: 'the relay fallback' });
  const typed = c.mgr.writes.slice(mark).filter((x) => x.tabId === ws.tabId).map((x) => x.data).join('\n');
  assert.match(typed, /\[vistaclair pause\] The owner is pausing this session/);
  assert.ok(typed.includes('board { action: "note"'), typed);
  assert.ok(typed.includes('4,000'));
  assert.match(typed, /report status "paused"/);
  NOT_FOLDER_NOTES(typed, 'the worker pause text');
  // The orchestrator's relay names the board tool too.
  const orchTyped = c.mgr.writes.slice(mark).filter((x) => x.tabId === c.tabId).map((x) => x.data).join('\n');
  assert.ok(orchTyped.includes('board { action: "note"'), orchTyped);
  NOT_FOLDER_NOTES(orchTyped, 'the relay text');
});

test('a worker\'s pause text with no orchestrator running is typed at once and asks for the row\'s note through the tool', async () => {
  const c = await openRun(world());
  c.idle();
  const w = c.launch({ title: 'alpha', task: 'Build alpha.' });
  const ws = c.mgr.sessions.get(w.tabId);
  c.session.running = false;   // the orchestrator is gone: nobody relays
  const mark = c.mgr.writes.length;
  c.orch.pauseRun(c.runId);
  const typed = c.mgr.writes.slice(mark).filter((x) => x.tabId === ws.tabId).map((x) => x.data).join('\n');
  assert.ok(typed.includes('board { action: "note"'), typed);
  NOT_FOLDER_NOTES(typed, 'the worker pause text');
  const entry = c.control.pauseEntry(ws);
  assert.match(entry.checkNote(), /Your row r1's resume note is not written since the pause began/, 'the worker\'s gap is its row\'s note');
  c.note('Done: a. Open: b. Next: c.', ws.instanceId);
  assert.strictEqual(entry.checkNote(), null);
});

test('at a context restart a worker is asked for its row\'s note through the tool, not NOTES.md', async () => {
  const w = world({ sessionPrefs: { get: (key) => (key === 'workerRestartAt' ? 0.8 : undefined) } });
  const c = await openRun(w);
  c.idle();
  const launched = c.launch({ title: 'alpha', task: 'Build alpha.' });
  const ws = c.mgr.sessions.get(launched.tabId);
  ws.context = { tokens: 170000, window: 1000000, compactAt: 200000 };
  const mark = c.mgr.writes.length;
  idleStatus(c.b, ws);
  const typed = c.mgr.writes.slice(mark).filter((x) => x.tabId === ws.tabId).map((x) => x.data).join('\n');
  assert.match(typed, /\[vistaclair pause\]/);
  assert.match(typed, /\[vistaclair restart\] Your context is at 85 % of its limit/);
  assert.ok(typed.includes('board { action: "note"'), typed);
  assert.ok(typed.includes('your row, its resume note and your domain\'s entries'), typed);
  NOT_FOLDER_NOTES(typed, 'the restart text');
  assert.ok(!/your brief and notes/.test(typed));
});

// --- 8: the restarted worker's prompt ---

test('after a restart the fresh worker holds its row, its note, the domain\'s entries and a follow-up it got after its row was written', async () => {
  const w = world({ sessionPrefs: { get: (key) => (key === 'workerRestartAt' ? 0.8 : undefined) } });
  const c = await openRun(w);
  c.idle();
  c.board({ action: 'entry', domain: 'core', key: 'paging-style', text: 'Lists page by cursor, never by offset.', source: 'board d1' });
  const launched = c.launch({ title: 'Add paging', task: 'Add paging to GET /items: limit and cursor.', check: 'npm test -- paging passes' });
  const ws = c.mgr.sessions.get(launched.tabId);
  // Told something before it wrote its row: the row's note is later than this, it is in the note.
  c.orch.sendMessage(c.iid, { to: launched.worker, message: 'EARLY: use limit 50 by default.' });
  await wait(5);
  ws.context = { tokens: 170000, window: 1000000, compactAt: 200000 };
  idleStatus(c.b, ws);
  assert.ok(c.control.isPausing(ws), 'the restart pause began');
  c.note('Done: the cursor. Open: the limit. Next: tests.', ws.instanceId);
  await wait(5);
  // Told something after its note, while it winds down.
  const sent = c.orch.sendMessage(c.iid, { to: launched.worker, message: 'LATE: also add a total count.' });
  assert.strictEqual(sent.ok, true);
  await wait(5);
  const before = c.mgr.launches.length;
  hook(c.orch, ws, { hook_event_name: 'Stop' });
  await waitFor(() => c.mgr.launches.length > before, { what: 'the worker restarted' });
  const launch = c.mgr.launches.at(-1);
  const prompt = launch.opts.prompt;
  assert.match(prompt, /Row: r1 — Add paging/);
  assert.ok(prompt.includes('Add paging to GET /items: limit and cursor.'));
  assert.ok(prompt.includes('Check: npm test -- paging passes'));
  assert.match(prompt, /## Resume note\nDone: the cursor\. Open: the limit\. Next: tests\./);
  assert.ok(prompt.includes('Lists page by cursor, never by offset.'), 'the domain\'s entries');
  assert.ok(prompt.includes('LATE: also add a total count.'), 'the follow-up after the row was written is not lost');
  assert.match(prompt, /## Follow-ups since your row was last written/);
  assert.ok(!prompt.includes('EARLY: use limit 50'), 'an older follow-up is covered by the note');
  assert.strictEqual(launch.opts.settings.folderNotes, false);
  assert.ok(prompt.indexOf('## Resume note') < prompt.indexOf('LATE:'));
  NOT_FOLDER_NOTES(prompt, 'the fresh worker prompt');
});

test('a follow-up recorded on run.json after the row was written reaches the fresh worker; one before it does not', async () => {
  const c = await openRun(world());
  c.idle();
  const launched = c.launch({ title: 'Add paging', task: 'Add paging.', check: 'it works' });
  const ws = c.mgr.sessions.get(launched.tabId);
  c.note('Done: a. Open: b. Next: c.', ws.instanceId);
  const rowAt = c.records().rows[0].at;
  const runFile = path.join(c.session.settings.orchestration.runDir, 'run.json');
  const run = JSON.parse(read(runFile));
  run.workers[0].followUps = [
    { at: new Date(Date.parse(rowAt) - 60000).toISOString(), text: 'OLDER ONE' },
    { at: new Date(Date.parse(rowAt) + 60000).toISOString(), text: 'NEWER ONE', from: 'owner' },
  ];
  fs.writeFileSync(runFile, JSON.stringify(run, null, 2));
  ws.running = false;
  const back = c.orch.resumeWorker(c.iid, { worker: launched.worker, mode: 'fresh' });
  const prompt = c.mgr.launches.filter((l) => l.tabId === back.tabId).at(-1).opts.prompt;
  assert.ok(prompt.includes('NEWER ONE') && /from the owner: NEWER ONE/.test(prompt), prompt);
  assert.ok(!prompt.includes('OLDER ONE'));
});

// --- 9: the session flags ---

test('a new run\'s orchestrator and worker launches carry folderNotes false; a current run\'s do not carry the key', { skip: needs('new') }, async () => {
  const n = await openRun(world());
  const nw = n.launch({ title: 'alpha', task: 'Build alpha.' });
  assert.strictEqual(n.mgr.launches[0].opts.settings.folderNotes, false, 'orchestrator');
  assert.strictEqual(n.mgr.launches[1].opts.settings.folderNotes, false, 'worker');
  assert.strictEqual(n.mgr.sessions.get(nw.tabId).settings.folderNotes, false);
});

test('a new run\'s orchestrator and worker launches carry folderNotes false; a current run\'s do not carry the key (current part)', { skip: needs('current') }, async () => {
  const cur = await openRun(world(), { method: 'current' });
  cur.launch({ title: 'alpha', task: 'Build alpha.' });
  assert.ok(!('folderNotes' in cur.mgr.launches[0].opts.settings), 'orchestrator');
  assert.ok(!('folderNotes' in cur.mgr.launches[1].opts.settings), 'worker');
});

test('buildAppendSystemPrompt: folderNotes false has no TODO.md convention and keeps the control trust line', () => {
  const { buildAppendSystemPrompt } = require('../src/cli-session');
  const { conventionNote, CONTROL_TRUST } = require('../src/session-folders');
  const flagged = buildAppendSystemPrompt({ sessionDir: '/some/dir', folderNotes: false });
  assert.ok(!flagged.includes('TODO.md'), flagged);
  assert.ok(!flagged.includes('NOTES.md'));
  assert.ok(flagged.includes(CONTROL_TRUST));
  assert.match(flagged, /Never restart, stop, kill, or interfere with this server process/);
  const plain = buildAppendSystemPrompt({ sessionDir: '/some/dir' });
  assert.ok(plain.includes(conventionNote('/some/dir')));
  assert.ok(plain.includes('TODO.md') && plain.includes(CONTROL_TRUST));
  // Without a folder neither is added.
  assert.ok(!buildAppendSystemPrompt({ folderNotes: false }).includes(CONTROL_TRUST));
});

// A plain session over a fake manager, the real session control (as test/session-pause.test.js).
function controlSetup({ flags = {}, notesText = '# Notes\n' } = {}) {
  const { createSessionControl } = require('../src/session-control');
  const folder = tmpDir('vc-mn-handover-sc-');
  fs.writeFileSync(path.join(folder, 'TODO.md'), '| id | description | depends on | status |\n|--|--|--|--|\n');
  fs.writeFileSync(path.join(folder, 'NOTES.md'), notesText);
  const writes = []; const history = []; const closed = []; const sessions = new Map();
  const mk = (tabId, sessId) => ({
    tabId, sessId, instanceId: `cli-${tabId}`, running: true, busy: false, cwd: folder, title: 'demo', settings: { sessionDir: folder, ...flags },
    getSettings() { return { ...this.settings }; },
    updateSettings(s) { Object.assign(this.settings, s); },
    writeWhenReady(d) { writes.push({ tabId, d }); },
    write(d) { writes.push({ tabId, d }); },
    submit(d) { writes.push({ tabId, d }); writes.push({ tabId, d: '\r' }); },
  });
  const mgr = {
    sessions,
    get: (id) => sessions.get(id) || null,
    getByInstanceId(id) { for (const s of sessions.values()) if (s.instanceId === id) return s; return null; },
    saveToHistory(e) { history.unshift({ id: e.sessId, cwd: e.cwd, settings: e.settings, ...(e.flags?.paused ? { paused: true } : {}) }); },
    findSaved: (id) => history.find((h) => h.id === id) || null,
    transcriptExists: () => true,
    forgetSaved() {},
    closeQuiet(tabId) { sessions.get(tabId).running = false; sessions.delete(tabId); closed.push(tabId); },
    nextTabId: () => 'tab-x',
    broadcastTabs() {},
  };
  const s = mk('tab-1', '11111111-1111-1111-1111-111111111111');
  sessions.set('tab-1', s);
  const control = createSessionControl({ mgr, broadcaster: { broadcast() {} }, finalizeDelayMs: 5, interruptSettleMs: 5 });
  return {
    control, s, folder, history, closed, writes,
    hook: (input) => control.reply(s.instanceId, input),
    typed: () => writes.filter((x) => x.tabId === 'tab-1').map((x) => x.d).join(''),
    notesNote: () => {
      const file = path.join(folder, 'NOTES.md');
      fs.writeFileSync(file, '# Notes\n\n## Resume\n\nstep 2 is next\n');
      const later = new Date(Date.now() + 1000);
      fs.utimesSync(file, later, later);
    },
  };
}

test('session control: the TODO reminder after 30 tool calls is skipped for a flagged session and kept without the flag', () => {
  const count = (k) => {
    let reminders = 0;
    for (let i = 0; i < 40; i++) if (/without a TODO\.md update/.test(ctxOf(k.hook({ hook_event_name: 'PostToolUse', tool_name: 'Read' })))) reminders++;
    return reminders;
  };
  assert.strictEqual(count(controlSetup()), 1, 'without the flag: one reminder');
  assert.strictEqual(count(controlSetup({ flags: { folderNotes: false } })), 0, 'with the flag: none');
});

// --- 10: the folders ---

test('a new run\'s orchestrator and worker folders exist without TODO.md and NOTES.md; a current run\'s have both', { skip: needs('new') }, async () => {
  const n = await openRun(world());
  const nw = n.launch({ title: 'alpha', task: 'Build alpha.' });
  const odir = n.session.settings.sessionDir;
  const wdir = n.mgr.sessions.get(nw.tabId).settings.sessionDir;
  for (const d of [odir, wdir]) {
    assert.ok(fs.statSync(d).isDirectory(), d);
    assert.ok(!fs.existsSync(path.join(d, 'TODO.md')), `${d} has TODO.md`);
    assert.ok(!fs.existsSync(path.join(d, 'NOTES.md')), `${d} has NOTES.md`);
  }
  // A fresh worker start (spawnWorker again) leaves the folder as it is.
  n.mgr.sessions.get(nw.tabId).running = false;
  const back = n.orch.resumeWorker(n.iid, { worker: nw.worker, mode: 'fresh' });
  assert.ok(back.tabId);
  assert.ok(!fs.existsSync(path.join(wdir, 'TODO.md')) && !fs.existsSync(path.join(wdir, 'NOTES.md')));
});

test('a new run\'s orchestrator and worker folders exist without TODO.md and NOTES.md; a current run\'s have both (current part)', { skip: needs('current') }, async () => {
  const cur = await openRun(world(), { method: 'current' });
  const cw = cur.launch({ title: 'alpha', task: 'Build alpha.' });
  for (const d of [cur.session.settings.sessionDir, cur.mgr.sessions.get(cw.tabId).settings.sessionDir]) {
    assert.ok(fs.existsSync(path.join(d, 'TODO.md')), `${d} has no TODO.md`);
    assert.ok(fs.existsSync(path.join(d, 'NOTES.md')), `${d} has no NOTES.md`);
  }
});

test('CliSessionManager: a folderNotes false launch gets its folder without TODO.md and NOTES.md, a plain one gets both', async () => {
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
  try {
    const CliSessionManager = require('../src/cli-sessions');
    // A fake query() that never yields: the session sits there, nothing is spawned.
    const sdk = {
      query() {
        return {
          [Symbol.asyncIterator]() { return this; },
          next: () => new Promise(() => {}),
          return: async () => ({ value: undefined, done: true }),
          interrupt: async () => {}, setModel: async () => {}, setMaxThinkingTokens: async () => {}, getContextUsage: async () => null,
          close() {},
        };
      },
      getSessionMessages: async () => [],
    };
    const store = { registerSession() {}, unregisterSession() {}, loadSessionIntoMemory: () => [], deleteSessionData() {} };
    const mgr = new CliSessionManager(9999, { broadcast() {} }, store, { sdk, claudeBin: '/opt/claude' });
    const cwd = tmpDir('vc-mn-handover-cwd-');
    const flaggedDir = path.join(tmpDir('vc-mn-handover-f-'), 'flagged');
    const plainDir = path.join(tmpDir('vc-mn-handover-f-'), 'plain');
    const a = mgr.nextTabId();
    mgr.launchSession(a, { cwd, settings: { engine: 'sdk', model: 'sonnet', sessionDir: flaggedDir, folderNotes: false } });
    const b = mgr.nextTabId();
    mgr.launchSession(b, { cwd, settings: { engine: 'sdk', model: 'sonnet', sessionDir: plainDir } });
    assert.ok(fs.statSync(flaggedDir).isDirectory());
    assert.ok(!fs.existsSync(path.join(flaggedDir, 'TODO.md')), 'flagged: no TODO.md');
    assert.ok(!fs.existsSync(path.join(flaggedDir, 'NOTES.md')), 'flagged: no NOTES.md');
    assert.ok(fs.existsSync(path.join(plainDir, 'TODO.md')), 'plain: TODO.md');
    assert.ok(fs.existsSync(path.join(plainDir, 'NOTES.md')), 'plain: NOTES.md');
    for (const t of [a, b]) { try { mgr.get(t)?.kill?.(); } catch { /* the fake query has nothing to stop */ } }
  } finally {
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey;
  }
});

// --- 11: the pause plumbing ---

// A real launch directory with the new method's handover over it: the checkNote of a pause.
function boardGaps() {
  const method = require('../src/method-new');
  const { callTool } = require('../src/method-new/tool');
  const root = tmpDir('vc-mn-handover-board-');
  const api = { launchDirOf: (d) => d, excludeFromGit() {}, addOwnerItems: () => ({}), earlierRuns: () => [] };
  const run = { runId: 'abc123', root, orchestrator: 'orch', workers: [] };
  return {
    checkNote: () => method.handover.gaps(run, api),
    write: (text) => { const r = callTool(run, { role: 'orchestrator', worker: null }, 'board', { action: 'note', text }, api); assert.strictEqual(r.ok, true, JSON.stringify(r)); },
  };
}

test('a current-style session still waits for a fresh ## Resume in NOTES.md: the Stop is blocked with the pause text', async () => {
  const k = controlSetup();
  k.control.pause('tab-1');
  assert.match(k.typed(), /\[vistaclair pause\]/);
  const blocked = blockOf(k.hook({ hook_event_name: 'Stop' }));
  assert.match(blocked, /## Resume/, 'no note: blocked with the pause text');
  assert.deepStrictEqual(k.closed, []);
  k.notesNote();
  assert.deepStrictEqual(k.hook({ hook_event_name: 'Stop', stop_hook_active: true }), {});
  await wait(20);
  assert.deepStrictEqual(k.closed, ['tab-1']);
});

test('a flagged session without a board note is re-asked once by the method\'s text, the next Stop closes', async () => {
  const k = controlSetup({ flags: { folderNotes: false } });
  const g = boardGaps();
  k.control.pause('tab-1', { text: 'PAUSE-TEXT', checkNote: g.checkNote });
  assert.strictEqual(k.typed(), 'PAUSE-TEXT\r', 'the pause text was typed');
  const asked = blockOf(k.hook({ hook_event_name: 'Stop' }));
  assert.match(asked, /Your resume note is not written: call board \{ action: "note"/);
  assert.ok(!/## Resume|NOTES\.md/.test(asked), 'not the NOTES.md text');
  assert.deepStrictEqual(k.closed, []);
  assert.deepStrictEqual(k.hook({ hook_event_name: 'Stop' }), {}, 'asked once: the next Stop closes');
  await wait(20);
  assert.deepStrictEqual(k.closed, ['tab-1']);
  assert.strictEqual(k.history[0].paused, true);
});

test('a flagged session with the note on the board closes at the first Stop', async () => {
  const k = controlSetup({ flags: { folderNotes: false } });
  const g = boardGaps();
  k.control.pause('tab-1', { text: 'PAUSE-TEXT', checkNote: g.checkNote });
  g.write('Promised the owner a summary at the end.');
  assert.deepStrictEqual(k.hook({ hook_event_name: 'Stop' }), {});
  await wait(20);
  assert.deepStrictEqual(k.closed, ['tab-1']);
});

test('through the orchestration: a new run\'s refresh re-asks once by the method\'s text, then closes into the fresh orchestrator', { skip: needs('new') }, async () => {
  const c = await openRun(world());
  c.idle();
  c.orch.refreshOrchestrator(c.runId);
  const asked = blockOf(hook(c.orch, c.session, { hook_event_name: 'Stop' }));
  assert.match(asked, /Your resume note is not written: call board \{ action: "note"/);
  assert.ok(!/## Resume|NOTES\.md/.test(asked));
  assert.ok(!c.freshOf(), 'not yet replaced');
  hook(c.orch, c.session, { hook_event_name: 'Stop' });
  const fresh = await waitFor(() => c.freshOf(), { what: 'the fresh orchestrator after the second Stop' });
  assert.ok(fresh.running);

  // With the note written first, the first Stop closes.
  const d = await openRun(world());
  d.idle();
  d.orch.refreshOrchestrator(d.runId);
  d.note('Promised the owner a summary at the end.');
  assert.deepStrictEqual(hook(d.orch, d.session, { hook_event_name: 'Stop' }), {});
  await waitFor(() => d.freshOf(), { what: 'the fresh orchestrator after the first Stop' });
});

test('through the orchestration: a new run\'s refresh re-asks once by the method\'s text, then closes into the fresh orchestrator (current part)', { skip: needs('current') }, async () => {
  // A current run still blocks on NOTES.md.
  const cur = await openRun(world(), { method: 'current' });
  cur.idle();
  cur.orch.refreshOrchestrator(cur.runId);
  assert.match(blockOf(hook(cur.orch, cur.session, { hook_event_name: 'Stop' })), /NOTES\.md/);
});

// --- 12: the carry-over ---

// The carry-over is a question of the start modal, answered by the owner; nothing is typed in the owner's name.
// An earlier current run with an open TODO row, its session in a world of its own (so not alive in the next one).
async function earlierRun(cwd, w = world(), rows = [['t1', 'Parse the files', '', 'doing'], ['t2', 'Done one', '', 'done']]) {
  const old = await openRun(w, { method: 'current', cwd });
  fs.writeFileSync(path.join(old.session.settings.sessionDir, 'TODO.md'), TODO(rows));
  fs.writeFileSync(path.join(old.session.settings.sessionDir, 'NOTES.md'), '# Notes\n\n## Resume\n\nnext: tests\n');
  return old;
}
const CARRY = /\[vistaclair carry-over\]/g;
const carryMarker = (cwd) => path.join(cwd, '.cli_sessions', 'carry-over.json');
const asked = (w) => w.b.sent.filter((m) => m.type === 'ask:question');
// A manual start (the start modal): resolves with { p, q } once the form is pending; `q` is the form's newCli.
function manual(w, cwd, extra = {}) {
  const p = w.orch.openCli({ cwd, engine: 'cli', isolation: 'none', askMethod: true, ...extra });
  const q = asked(w).at(-1).forms[0].formData.newCli;
  return { p, q };
}
const answerForm = (w, entries) => { const [e] = w.pq.values(); assert.ok(e, 'a question is pending'); e.resolve(entries.map((x) => ({ question: 'x', ...x }))); };
const askWorld = (extra = {}) => { const pq = new Map(); return { ...world({ pendingQuestions: pq, ...extra }), pq }; };
const launchOf = (w, r) => w.mgr.launches.find((l) => l.tabId === r.tabId).opts;

test('carry-over (the owner\'s rule): a new-method start with no owner prompt submits nothing, and no marker is written', { skip: needs('current', 'new') }, async () => {
  const cwd = tmpDir('vc-mn-handover-carry-');
  await earlierRun(cwd);
  const w = world();
  const r = await w.orch.openCli({ cwd, mode: 'orchestrator', engine: 'cli', isolation: 'none', method: 'new' });
  const launch = launchOf(w, r);
  assert.ok(!launch.prompt && !launch.autoSubmit, `submitted: ${launch.prompt}`);
  assert.strictEqual(fs.existsSync(carryMarker(cwd)), false, 'no marker at the offer');
  assert.strictEqual(w.mgr.writes.length, 0);
});

test('carry-over: a change-request-like start (mode, engine, auth given, a prompt) gets no question and its prompt byte for byte', { skip: needs('current', 'new') }, async () => {
  const cwd = tmpDir('vc-mn-handover-carry-');
  await earlierRun(cwd);
  const w = askWorld();
  const r = await w.orch.openCli({ cwd, mode: 'orchestrator', engine: 'sdk', auth: 'apikey', isolation: 'none', method: 'new', prompt: 'CHANGE REQUEST\n\nbody ', autoSubmit: true });
  assert.strictEqual(asked(w).length, 0, 'no question');
  assert.strictEqual(w.pq.size, 0);
  const launch = launchOf(w, r);
  assert.strictEqual(launch.prompt, 'CHANGE REQUEST\n\nbody ');
  assert.strictEqual(launch.autoSubmit, true);
  assert.ok(!('promptFrom' in launch));
  assert.strictEqual(w.mgr.submits.length, 0);
  assert.strictEqual(fs.existsSync(carryMarker(cwd)), false);
});

test('carry-over: the start modal offers the question; nothing is launched, written or typed before the answer, and a reload gets the question again', { skip: needs('current', 'new') }, async () => {
  const cwd = tmpDir('vc-mn-handover-carry-');
  const old = await earlierRun(cwd);
  const w = askWorld();
  const { p, q } = manual(w, cwd);
  assert.strictEqual(q.carryOver.method, 'new');
  assert.strictEqual(q.carryOver.from, old.runId);
  assert.match(q.carryOver.question, new RegExp(`^This directory has open work from run ${old.runId} \\(1 open rows, started \\d{4}-\\d\\d-\\d\\d\\)\\. Carry it onto the board\\?$`));
  assert.strictEqual(w.mgr.launches.length, 0);
  assert.strictEqual(fs.existsSync(carryMarker(cwd)), false);
  // A reconnecting dashboard is sent the pending entry's message: it still carries the offer.
  const [entry] = w.pq.values();
  assert.deepStrictEqual(entry.message.forms[0].formData.newCli.carryOver, q.carryOver);
  assert.strictEqual(entry.formData.newCli.carryOver.from, old.runId);
  answerForm(w, [{ id: 'method', answer: 'new' }]);
  await p;
});

test('carry-over: Yes delivers the labelled platform message once, as vistaclair; the marker holds the answer', { skip: needs('current', 'new') }, async () => {
  const cwd = tmpDir('vc-mn-handover-carry-');
  const old = await earlierRun(cwd);
  const w = askWorld();
  const { p } = manual(w, cwd);
  answerForm(w, [{ id: 'carryOver', answer: 'yes' }, { id: 'method', answer: 'new' }]);
  const r = await p;
  const launch = launchOf(w, r);
  assert.match(launch.prompt, /^\[vistaclair carry-over\] The owner agreed to carry over the open work of the earlier run /);
  assert.ok(launch.prompt.includes(path.join(old.session.settings.sessionDir, 'TODO.md')));
  assert.ok(launch.prompt.includes(path.join(old.session.settings.sessionDir, 'NOTES.md')));
  assert.match(launch.prompt, /\(1 open row\(s\)\)/);
  assert.match(launch.prompt, /\(with a `## Resume` section\)/);
  assert.match(launch.prompt, /Then wait for the owner's first message\.$/);
  assert.strictEqual(launch.promptFrom, 'vistaclair');
  assert.strictEqual(launch.autoSubmit, true);
  assert.strictEqual(w.mgr.writes.map((x) => x.data).join('\n').match(CARRY).length, 1, 'delivered once');
  assert.strictEqual(w.mgr.submits.length, 0, 'no owner prompt: nothing else');
  const marker = JSON.parse(read(carryMarker(cwd)));
  assert.deepStrictEqual(Object.keys(marker), ['answers']);
  assert.strictEqual(marker.answers[old.runId].answer, 'yes');
  assert.strictEqual(marker.answers[old.runId].run, r.tabId && w.mgr.sessions.get(r.tabId).settings.orchestration.runId);
  assert.ok(marker.answers[old.runId].at);
});

test('carry-over: Yes with an owner prompt that auto-submits: the text first as vistaclair, the owner\'s prompt right after as the owner\'s', { skip: needs('current', 'new') }, async () => {
  const cwd = tmpDir('vc-mn-handover-carry-');
  await earlierRun(cwd);
  const w = askWorld();
  const { p } = manual(w, cwd, { prompt: 'Fix the parser', autoSubmit: true });
  answerForm(w, [{ id: 'carryOver', answer: 'yes' }, { id: 'method', answer: 'new' }]);
  const r = await p;
  const launch = launchOf(w, r);
  assert.match(launch.prompt, /^\[vistaclair carry-over\]/);
  assert.ok(!/Then wait for the owner/.test(launch.prompt), 'the owner has a prompt: no wait');
  assert.strictEqual(launch.promptFrom, 'vistaclair');
  assert.deepStrictEqual(w.mgr.submits.map((x) => [x.tabId, x.data, x.opts]), [[r.tabId, 'Fix the parser', undefined]]);
});

test('carry-over: Yes with an owner prompt that does not auto-submit: the prompt is left as it is and the text is submitted as vistaclair', { skip: needs('current', 'new') }, async () => {
  const cwd = tmpDir('vc-mn-handover-carry-');
  await earlierRun(cwd);
  const w = askWorld();
  const { p } = manual(w, cwd, { prompt: 'Fix the parser' });
  answerForm(w, [{ id: 'carryOver', answer: 'yes' }, { id: 'method', answer: 'new' }]);
  const r = await p;
  const launch = launchOf(w, r);
  assert.strictEqual(launch.prompt, 'Fix the parser');
  assert.ok(!launch.autoSubmit && !('promptFrom' in launch));
  assert.strictEqual(w.mgr.submits.length, 1);
  assert.match(w.mgr.submits[0].data, /^\[vistaclair carry-over\]/);
  assert.deepStrictEqual(w.mgr.submits[0].opts, { from: 'vistaclair' });
});

test('carry-over: No delivers nothing and is remembered per run; the next start offers nothing for it', { skip: needs('current', 'new') }, async () => {
  const cwd = tmpDir('vc-mn-handover-carry-');
  const old = await earlierRun(cwd);
  const w = askWorld();
  const { p } = manual(w, cwd);
  answerForm(w, [{ id: 'carryOver', answer: 'no' }, { id: 'method', answer: 'new' }]);
  const r = await p;
  const launch = launchOf(w, r);
  assert.ok(!launch.prompt && !launch.autoSubmit);
  assert.strictEqual(w.mgr.writes.length, 0);
  assert.strictEqual(JSON.parse(read(carryMarker(cwd))).answers[old.runId].answer, 'no');
  const w2 = askWorld();
  const again = manual(w2, cwd);
  assert.ok(!('carryOver' in again.q), 'nothing offered for that run again');
  answerForm(w2, [{ id: 'method', answer: 'new' }]);
  await again.p;
});

test('carry-over: no answer delivers nothing, writes no marker, and the next start offers again', { skip: needs('current', 'new') }, async () => {
  const cwd = tmpDir('vc-mn-handover-carry-');
  const old = await earlierRun(cwd);
  const w = askWorld();
  const { p } = manual(w, cwd);
  answerForm(w, [{ id: 'carryOver', answer: 'maybe' }, { id: 'method', answer: 'new' }]);
  const r = await p;
  assert.ok(!launchOf(w, r).prompt);
  assert.strictEqual(w.mgr.writes.length, 0);
  assert.strictEqual(fs.existsSync(carryMarker(cwd)), false);
  const w2 = askWorld();
  const again = manual(w2, cwd);
  assert.strictEqual(again.q.carryOver.from, old.runId);
  answerForm(w2, [{ id: 'method', answer: 'new' }]);
  await again.p;
});

test('carry-over: an earlier run whose orchestrator is alive is not offered', { skip: needs('current', 'new') }, async () => {
  const cwd = tmpDir('vc-mn-handover-carry-');
  const w = askWorld();
  const old = await earlierRun(cwd, w);
  assert.strictEqual(w.mgr.sessions.get(old.tabId).running, true);
  const first = manual(w, cwd);
  assert.ok(!('carryOver' in first.q), 'alive: no offer');
  answerForm(w, [{ id: 'carryOver', answer: 'yes' }, { id: 'method', answer: 'new' }]);
  const r = await first.p;
  assert.ok(!launchOf(w, r).prompt, 'a stray answer to no offer counts for nothing');
  assert.strictEqual(fs.existsSync(carryMarker(cwd)), false);
  // Its session gone (paused, left without end_run): offered.
  w.mgr.sessions.get(old.tabId).running = false;
  const second = manual(w, cwd);
  assert.strictEqual(second.q.carryOver.from, old.runId);
  answerForm(w, [{ id: 'method', answer: 'new' }]);
  await second.p;
});

test('carry-over: an old-shape marker ({ offeredAt, run, from }) means no offer there, ever', { skip: needs('current', 'new') }, async () => {
  const cwd = tmpDir('vc-mn-handover-carry-');
  const old = await earlierRun(cwd);
  fs.mkdirSync(path.join(cwd, '.cli_sessions'), { recursive: true });
  const text = JSON.stringify({ offeredAt: '2026-01-01T00:00:00.000Z', run: 'aaaaaa', from: old.runId });
  fs.writeFileSync(carryMarker(cwd), text);
  const w = askWorld();
  const { p, q } = manual(w, cwd);
  assert.ok(!('carryOver' in q));
  answerForm(w, [{ id: 'carryOver', answer: 'yes' }, { id: 'method', answer: 'new' }]);
  const r = await p;
  assert.ok(!launchOf(w, r).prompt);
  assert.strictEqual(read(carryMarker(cwd)), text, 'the old marker is left as it is');
});

test('carry-over: a board that already has a row is not offered a carry-over', { skip: needs('current', 'new') }, async () => {
  const cwd = tmpDir('vc-mn-handover-carry-');
  const base = await openRun(world(), { method: 'new', cwd });
  assert.strictEqual(base.board({ action: 'row', key: 'r1', title: 'A row', owner: 'core' }).ok, true);
  await earlierRun(cwd);
  const w = askWorld();
  const { p, q } = manual(w, cwd);
  assert.ok(!('carryOver' in q));
  answerForm(w, [{ id: 'method', answer: 'new' }]);
  await p;
});

test('carry-over: with the current method selected an answer counts for nothing; the current run is told nothing', { skip: needs('current', 'new') }, async () => {
  const cwd = tmpDir('vc-mn-handover-carry-');
  await earlierRun(cwd);
  const w = askWorld();
  const { p, q } = manual(w, cwd);
  assert.ok(q.carryOver);
  answerForm(w, [{ id: 'mode', answer: 'Orchestrator CLI' }, { id: 'carryOver', answer: 'yes' }, { id: 'method', answer: 'current' }]);
  const r = await p;
  assert.strictEqual(w.mgr.sessions.get(r.tabId).settings.orchestration.role, 'orchestrator');
  assert.ok(!launchOf(w, r).prompt && !launchOf(w, r).autoSubmit);
  assert.strictEqual(w.mgr.writes.length, 0);
  assert.strictEqual(fs.existsSync(carryMarker(cwd)), false);
});

test('carry-over: a current run never gets it (current part)', { skip: needs('current') }, async () => {
  // A current run never gets it.
  const cwd3 = tmpDir('vc-mn-handover-carry-');
  const o3 = await openRun(world(), { method: 'current', cwd: cwd3 });
  fs.writeFileSync(path.join(o3.session.settings.sessionDir, 'TODO.md'), TODO([['t1', 'Open work', '', 'todo']]));
  const c3 = await openRun(world(), { method: 'current', cwd: cwd3 });
  assert.ok(!c3.mgr.launches[0].opts.prompt);
});

// --- 13: the current method, byte for byte ---

test('current runs: every text and launch setting equals the fixture made before the handover points', { skip: needs('current') }, async () => {
  const want = JSON.parse(read(FIXTURE));
  const got = await capture(CORE);
  assert.deepStrictEqual(Object.keys(got), Object.keys(want));
  for (const k of Object.keys(want)) assert.deepStrictEqual(got[k], want[k], `${k} differs from the fixture`);
});

test('the fixture holds the current method\'s texts, and a new run gives other ones', { skip: needs('new') }, async () => {
  const want = JSON.parse(read(FIXTURE));
  const text = (k) => [].concat(want[k]).map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join('\n');
  assert.match(text('S1.refreshTyped'), /NOTES\.md/);
  assert.match(text('S1.seedPaused'), /## Your TODO\.md/);
  assert.match(text('S1.eventsPlain'), /update TODO\.md/);
  assert.match(text('S1.recapOrch'), /TODO \(/);
  assert.match(text('S2.warmup'), /Warm up the run/);
  assert.match(text('S2.finalTyped'), /Every worker of run/);
  assert.match(text('S3.restartTyped'), /\[vistaclair restart\]/);
  assert.ok(!('folderNotes' in want['S1.orchestratorLaunch'].settings), 'a current run carries no folderNotes key');
  assert.ok(!('folderNotes' in want['S1.workerLaunch'][0].settings));

  const fresh = await capture(CORE, { method: 'new' });
  for (const k of ['S1.refreshTyped', 'S1.refreshReask', 'S1.seedPaused', 'S1.freshSeed', 'S1.freshAfterRefresh', 'S1.eventsPlain', 'S1.eventsHandover', 'S1.recapOrch',
    'S2.pauseOrchTyped', 'S2.pauseWorkerTypedFallback', 'S2.finalTyped', 'S2.warmup', 'S2.freshAfterPause', 'S3.restartTyped', 'S3.restartedWorkerLaunch', 'S4.sdkOrchestratorLaunch']) {
    assert.notDeepStrictEqual(fresh[k], want[k], `${k}: a new run gives the same as the fixture`);
  }
  assert.strictEqual(fresh['S1.orchestratorLaunch'].settings.folderNotes, false);
});
