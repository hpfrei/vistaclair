// The cards of the new session method (src/method-new/cards.js), and the proof that the
// current method's cards stay what they were (src/orchestration.js orchestratorCard,
// workerCard, agyOrchestratorNote). A fake session manager stands in for the PTYs.
//
//   node --test test/method-new-cards.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cards = require('../src/method-new/cards');
const { orchestratorCard, workerCard, agyOrchestratorNote } = cards;
const shared = require('../src/orchestration');
const { needs } = require('./session-methods-present');

const CORE = path.join(__dirname, '..');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function tmpDir(prefix = 'vistaclair-mn-cards-') {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

function fakeMgr() {
  const sessions = new Map();
  let seq = 0;
  const mk = (tabId) => ({
    tabId, instanceId: `cli-${tabId}`, running: false, busy: false, sessId: null, cwd: null, title: null, settings: {},
    getSettings() { return { ...this.settings }; },
    updateSettings(s) { Object.assign(this.settings, s); },
    writeWhenReady() {}, write() {}, submit() {},
  });
  const mgr = {
    sessions,
    nextTabId: () => `tab-t-${++seq}`,
    get: (tabId) => sessions.get(tabId) || null,
    getOrCreate(tabId) {
      if (!sessions.has(tabId)) sessions.set(tabId, mk(tabId));
      return sessions.get(tabId);
    },
    getByInstanceId(id) {
      for (const s of sessions.values()) if (s.instanceId === id) return s;
      return null;
    },
    launchSession(tabId, opts) {
      const s = mgr.getOrCreate(tabId);
      if (opts.title !== undefined) s.title = opts.title;
      s.updateSettings(opts.settings || {});
      s.running = true;
      s.cwd = opts.cwd;
      s.sessId = crypto.randomUUID();
      return s;
    },
    listSaved: () => [],
    findSaved: () => null,
    broadcastTabs() {},
    noteSessionState() {},
  };
  return mgr;
}

function setup() {
  const mgr = fakeMgr();
  const broadcaster = { broadcast() {}, onBroadcast() {} };
  const { createSessionControl } = require('../src/session-control');
  const control = createSessionControl({ mgr, broadcaster, finalizeDelayMs: 5, interruptSettleMs: 5 });
  const orch = shared.createOrchestration({
    mgr, pendingQuestions: new Map(), coreRoot: CORE, dataHome: tmpDir('vistaclair-mn-cards-home-'), broadcaster, control,
    credentials: () => ({ apiKey: true, subscription: false }),
    models: () => [],
    agyAuthStatus: { peek: () => null },
    pushDebounceMs: 20, relayFallbackMs: 40,
  });
  return { mgr, orch };
}

const RUN = { runId: 'abc123', orchestrator: 'orch-abc123', root: '/work/project' };
const WORKER = { name: 'orch-abc123-w1-fix', cwd: '/work/project' };
// Words the owner ruled out of the cards (two of them spelled backwards, so this file does not name them).
const RULED_OUT = ['krof', 'rezis'].map((w) => [...w].reverse().join(''));
const FORBIDDEN = new RegExp(`\\bagents?\\b|\\blead\\b|${RULED_OUT.join('|')}`, 'i');
const count = (text, needle) => text.split(needle).length - 1;

test('the orchestrator card is short: at most 40 lines and 3500 characters', () => {
  const card = orchestratorCard(RUN, {});
  assert.ok(card.split('\n').length <= 40, `${card.split('\n').length} lines`);
  assert.ok(card.length <= 3500, `${card.length} characters`);
  const withHosts = orchestratorCard(RUN, { hosts: [{ name: 'mini', available: true }] });
  assert.ok(withHosts.split('\n').length <= 40, 'a host line stays inside the line budget');
});

test('the worker card names the board tool and the report rule', () => {
  const card = workerCard(RUN, WORKER);
  assert.match(card, /`board` tool \(mcp__orchestrator__board/);
  assert.match(card, /Report with the `report` tool \(mcp__orchestrator__report\) only when done, failed, blocked/);
  assert.match(card, /The report is the last action of the turn\. No progress reports\./);
  assert.ok(!/call_mcp_tool/.test(card), 'a Claude worker has no agy line');
  assert.match(workerCard(RUN, { ...WORKER, engine: 'agy' }), /on agy: call_mcp_tool, server "orchestrator", tool "board"/);
});

test('each rule of the orchestrator card appears exactly once', () => {
  const card = orchestratorCard(RUN, { hosts: [{ name: 'mini', available: true }], maxWorkers: 4, workerModels: ['sonnet', 'haiku'] });
  const rules = {
    heading: '# Role: orchestrator',
    // State
    'state: read first': 'Read .cli_sessions/BOARD.md and the domains its open rows name first',
    'state: write through the tool': 'Write the board only through the `board` tool (mcp__orchestrator__board)',
    'state: one key per topic': 'One key per topic: the same key replaces the old text',
    'state: over a limit': 'Over a limit the tool answers "shorten or replace"',
    'state: tracker': 'An app with its own tracker keeps it as the backlog',
    // For each request
    'request 1': '1. A small task while no worker runs',
    'request 2': '2. Reading, searching, surveying',
    'request 3': '3. Bigger work: one row per deliverable',
    'request 4': '4. A new area: add its domain at once',
    'request 5': '5. Start one worker per row: launch_cli with `domain` and `row`',
    'request 6': '6. Rows that do not wait on each other run at the same time, up to 4 workers',
    // Workers
    'workers: models': 'Worker models (launch_cli `model`): sonnet, haiku',
    'workers: gemini': 'A Gemini worker only when the owner asked for one',
    'workers: talk': 'Workers talk to each other directly',
    'workers: via you': 'Instructions, scope changes and conflicts go through you (SendMessage)',
    'workers: never ask': 'Never ask a worker how it is going: read the board',
    'workers: went wrong': 'A worker went wrong: stop_worker, then close_worker',
    'workers: close by itself': 'A worker closes by itself once done (closeWhenDone is on)',
    'workers: other directory': 'Never edit inside another launch directory with a running session',
    'workers: remote': 'Remote workers: launch_cli `host`',
    // Done
    'done: ran the check': 'A row is done when its worker ran the check and said what it verified',
    'done: look': 'A look check closes as "done, not yet seen"',
    'done: replaced decision': 'A replaced decision: look again at the rows it flags',
    // The owner
    'owner: plain words': 'Tell the owner in plain words: the outcome, what is open, the next step',
    'owner: checklist': 'goes on the checklist: `owner_items`',
    'owner: ask only': 'Ask the owner only about irreversible steps, spend over about $10, or taste',
  };
  for (const [what, phrase] of Object.entries(rules)) assert.strictEqual(count(card, phrase), 1, `${what}: "${phrase}"`);
  for (const h of ['\nState\n', '\nFor each request\n', '\nWorkers\n', '\nDone\n', '\nThe owner\n']) assert.strictEqual(count(card, h), 1, h.trim());
});

test('no Gemini model is offered to the orchestrator', () => {
  for (const opts of [{}, { hosts: [{ name: 'mini', available: true }] }, { agyModels: ['gemini-4-neon-medium'] }]) {
    const card = orchestratorCard(RUN, opts);
    for (const word of ['neon', 'gemini-', 'argon', 'flash', '$0']) assert.ok(!card.toLowerCase().includes(word), `"${word}" in the card`);
    assert.strictEqual(count(card, 'A Gemini worker only when the owner asked for one; the launch refuses it otherwise; never ask the owner to switch it on.'), 1);
  }
});

test('no card or note uses a ruled-out word', () => {
  const texts = {
    orchestrator: orchestratorCard(RUN, { hosts: [{ name: 'mini', available: false, reason: 'offline' }] }),
    worker: workerCard(RUN, WORKER),
    'worker on a branch': workerCard(RUN, { ...WORKER, branch: 'orch/abc123/w1', base: 'main', worktree: { gap: null } }),
    'agy worker': workerCard(RUN, { ...WORKER, engine: 'agy' }),
    'agy note': agyOrchestratorNote(RUN),
  };
  for (const [what, text] of Object.entries(texts)) assert.ok(!FORBIDDEN.test(text), `${what}: ${text.match(FORBIDDEN)}`);
});

test('a host list adds the remote line; none leaves it out', () => {
  assert.ok(!orchestratorCard(RUN, {}).includes('Remote workers'));
  assert.ok(!orchestratorCard(RUN, { hosts: [] }).includes('Remote workers'));
  const card = orchestratorCard(RUN, { hosts: [{ name: 'mini', available: true }, { name: 'rack', available: false, reason: 'offline' }] });
  assert.match(card, /- Remote workers: launch_cli `host` runs a worker on another machine: `mini`, `rack` \(unavailable now: offline\)\./);
  assert.strictEqual(count(card, 'Remote workers'), 1);
});

test('the agy note names call_mcp_tool for the board and keeps the write fence', () => {
  const note = agyOrchestratorNote({ ...RUN, orchestratorDir: '/data/orch-abc123' });
  assert.match(note, /^## Running on agy/);
  assert.match(note, /call_mcp_tool \(server "orchestrator", tool "board"\)/);
  assert.match(note, /TODO\.md, NOTES\.md, ARCHIVE\.md in \/data\/orch-abc123/);
  assert.match(note, /mcp_orchestrator_launch_cli/);
});

// --- the current method's cards are untouched ---

test('a current run: the orchestrator settings are the base and today\'s card, byte for byte', { skip: needs('current') }, () => {
  const { orch } = setup();
  const cwd = tmpDir();
  const s = orch.prepareRun({ cwd, isolation: 'none', engine: 'cli', settings: { appendSystemPrompt: 'BASE' } });
  const run = orch.getRun(s.orchestration.runId);
  assert.ok(!('method' in run));
  assert.strictEqual(s.appendSystemPrompt, `BASE\n\n${shared.orchestratorCard(run, { hosts: [], agyModels: null })}`);
  assert.match(s.appendSystemPrompt, /A\. Ground rules/);
  const bare = orch.prepareRun({ cwd: tmpDir(), isolation: 'none', engine: 'cli' });
  const bareRun = orch.getRun(bare.orchestration.runId);
  assert.strictEqual(bare.appendSystemPrompt, shared.orchestratorCard(bareRun, { hosts: [], agyModels: null }));
});

test('a current worker\'s settings end with today\'s worker card', { skip: needs('current') }, () => {
  const { mgr, orch } = setup();
  const cwd = tmpDir();
  const s = orch.prepareRun({ cwd, isolation: 'none', engine: 'cli', settings: { appendSystemPrompt: 'BASE' } });
  const session = mgr.launchSession('tab-o', { cwd, settings: s });
  const w = orch.launchWorker(session.instanceId, { title: 'fix', task: 'fix the thing' });
  const run = orch.getRun(s.orchestration.runId);
  const worker = run.workers.find(x => x.name === w.worker);
  const text = mgr.sessions.get(w.tabId).settings.appendSystemPrompt;
  assert.ok(text.endsWith(shared.workerCard(run, worker)));
  assert.ok(text.startsWith('BASE\n\n'));
});

test('a current agy orchestrator keeps today\'s note, not the new one', { skip: needs('current') }, () => {
  const { orch } = setup();
  const s = orch.prepareRun({ cwd: tmpDir(), isolation: 'none', engine: 'cli', orchestratorEngine: 'agy', settings: { appendSystemPrompt: 'BASE' } });
  assert.strictEqual(s.engine, 'agy');
  const text = s.appendSystemPrompt;
  assert.match(text, /## Running on agy/);
  assert.match(text, /You run on agy \(Google's Antigravity CLI/);
  assert.match(text, /mcp_orchestrator_launch_cli/);
  assert.match(text, /you write only \S*TODO\.md, \S*NOTES\.md, \S*ARCHIVE\.md \(write_file/);
  assert.ok(!text.includes('tool "board"'));
  assert.match(text, /A\. Ground rules/);
});

test('a new run: the settings carry the new card; today\'s rules are not there', () => {
  const { orch } = setup();
  const s = orch.prepareRun({ cwd: tmpDir(), isolation: 'none', engine: 'cli', method: 'new', settings: { appendSystemPrompt: 'BASE' } });
  const run = orch.getRun(s.orchestration.runId);
  assert.strictEqual(run.method, 'new');
  const expected = cards.orchestratorCard(run, { hosts: [], agyModels: null, maxWorkers: shared.maxWorkersOf(run), workerModels: cards.CLAUDE_MODELS });
  assert.strictEqual(s.appendSystemPrompt, `BASE\n\n${expected}`);
  assert.ok(!s.appendSystemPrompt.includes('A. Ground rules'));
  assert.ok(!s.appendSystemPrompt.includes('# Role: orchestrator — orchestration run abc'));
  assert.match(s.appendSystemPrompt, /Read \.cli_sessions\/BOARD\.md/);
});

test('a new agy orchestrator gets the new card and the new note', () => {
  const { orch } = setup();
  const s = orch.prepareRun({ cwd: tmpDir(), isolation: 'none', engine: 'cli', orchestratorEngine: 'agy', method: 'new' });
  const run = orch.getRun(s.orchestration.runId);
  assert.strictEqual(s.engine, 'agy');
  assert.ok(s.appendSystemPrompt.endsWith(agyOrchestratorNote(run)));
  assert.match(s.appendSystemPrompt, /call_mcp_tool \(server "orchestrator", tool "board"\)/);
  assert.ok(!s.appendSystemPrompt.includes('A. Ground rules'));
});
