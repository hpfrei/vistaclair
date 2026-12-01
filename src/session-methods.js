// The registry of session methods: which method a launch uses, and the
// per-directory choice remembered in data/launch-methods.json.
const fs = require('fs');
const path = require('path');
const { launchDirOf } = require('./launch-dir');

// What every method states about itself.
const META = ['name', 'label', 'detail'];

// The "which method?" points: member name -> the boundary-table id and the
// functions of src/orchestration.js that ask it. Later packages add members here;
// a later member may carry `fill` (its value for a method object that omits it).
const POINTS = {
  oneSessionKind: { id: 'B1', askedIn: ['openCli', 'askMode', 'methodTraitsFor'], type: 'boolean' },
  // The name the method's per-method settings (src/session-prefs.js) are stored under.
  prefs: { id: 'B20', askedIn: ['report', 'geminiSetting', 'workerRestartSetting'], type: 'string', fill: (m) => m.name },
  // The method's own MCP tools: tools(run, role) -> [{ name, description, inputSchema }].
  tools: { id: 'B2', askedIn: ['toolParams', 'methodTool'], type: 'function', fill: () => () => [] },
  // callTool(run, { role, worker }, name, args, api) -> the tool's JSON answer ({ error } on a refusal). An answer that
  // carries `rendered` (the files the call wrote) makes the run's sessions re-ask their panes (methodTool).
  callTool: { id: 'B2', askedIn: ['methodTool'], type: 'function', fill: () => (run, caller, name) => ({ error: `no such tool: ${name}` }) },
  // The orchestrator's card: orchestratorCard(run, { hosts, agyModels, maxWorkers, workerModels }) -> text.
  orchestratorCard: { id: 'B3', askedIn: ['prepareRun', 'agyOrchestratorOf', 'orchestratorSettings'], type: 'function', fill: () => (...a) => require('./orchestration').orchestratorCard(...a) },
  // What an agy orchestrator's card adds: agyOrchestrator(run) -> text (the note; the write fence is shared).
  agyOrchestrator: { id: 'B4', askedIn: ['agyOrchestratorOf'], type: 'function', fill: () => () => '' },
  // A worker's card: workerCard(run, worker) -> text.
  workerCard: { id: 'B5', askedIn: ['workerSettings'], type: 'function', fill: () => (...a) => require('./orchestration').workerCard(...a) },
  // launch_cli's extra parameters: { name: JSON-schema property }.
  launchParams: { id: 'B6', askedIn: ['toolParams', 'launchParamsOf'], type: 'object', fill: () => ({}) },
  // launchFields(run, args, api) -> null, or { args, commit({ queued, after }) } (commit() -> the worker's `method` record;
  // queued: the launch waits in the queue, after: the ids it waits for).
  launchFields: { id: 'B6', askedIn: ['launchWorker'], type: 'function', fill: () => () => null },
  // What became of a launch with a `method` record: launchState(run, method, 'started' | 'dropped', api) -> nothing.
  launchState: { id: 'B6', askedIn: ['startWorker', 'launchDropped'], type: 'function', fill: () => () => {} },
  // A worker's first message: workerPrompt(run, worker, { restart, lost, message }, api) -> text.
  workerPrompt: { id: 'B7', askedIn: ['startWorker', 'bringBack'], type: 'function', fill: () => (run, worker) => worker.task },
  // The close rule: checkReport(run, worker, { status, summary, verified, ... }, api) -> null, or the refusal text.
  checkReport: { id: 'B8', askedIn: ['report'], type: 'function', fill: () => () => null },
  // The edit rule (PreToolUse of Edit, Write, MultiEdit, NotebookEdit): editDecision(run, { role, abs, tool }, api)
  // -> null (allowed), or the deny text. A method that omits it adds no rule (the current fence is the current method's own).
  editDecision: { id: 'B9', askedIn: ['decideHook'], type: 'function', fill: () => () => null },
  // The handover texts (B10). handover.refresh(run, api) -> text typed at a refresh; gaps(run, api) -> text|null (what the
  // resume note leaves out, asked once more); warmup(run, api) -> text of a continued resume; fresh(run, seed, { reason,
  // refresh, unanswered }, api) -> a fresh orchestrator's first prompt; relay(run, names, api) / final(run, api) -> the
  // orchestrator's pause texts; workerGap(run, w, since, api) -> text|null (a worker's note gap); carryOffer(cwd, api) ->
  // null | { from, open, startedAt, question } (an earlier run's open work the start modal may offer to carry over);
  // carryAnswer(run, { from, answer, withPrompt }, api) -> text|null (the platform message of a yes, sent at the start).
  handover: {
    id: 'B10', askedIn: ['startRefresh', 'pauseRun', 'onMemberFinalized', 'resumeRun', 'freshOrchestrator', 'openCli', 'askMode', 'startWorkerRestart'], type: 'object',
    fill: () => ({
      refresh: () => null, gaps: () => null, warmup: () => null,
      fresh: (run, seed) => `[vistaclair resume] Read ${seed} first, then continue the run.`,
      relay: () => null, final: () => null, workerGap: () => null, carryOffer: () => null, carryAnswer: () => null,
    }),
  },
  // The state a seed (RESTART.md) reports: seedState(run, { dir, refresh }, api) -> { where, noteFresh, resume, noRequest,
  // state(L) -> { title, text } | null, workerLine(w) -> string | null }.
  seedState: {
    id: 'B11', askedIn: ['seedParts'], type: 'function',
    fill: () => (run, { dir }) => ({ where: `Your session folder is ${dir}.`, noteFresh: false, resume: null, noRequest: '(not recorded — see the owner messages below)', state: () => null, workerLine: () => null }),
  },
  // What a restored orchestrator's recap adds: recapState(run, d, api) -> lines (d = describeRun(run)).
  recapState: { id: 'B12', askedIn: ['recap'], type: 'function', fill: () => () => [] },
  // What the orchestrator is told to update when events arrive.
  eventsHint: { id: 'B13', askedIn: ['takeEvents'], type: 'string', fill: () => 'update TODO.md' },
  // A worker's pause text: workerPause(run, w, { why } = {}, api) -> text|null (`why`: a restart's reason).
  workerPause: { id: 'B14', askedIn: ['pauseRun', 'relayFallback', 'startWorkerRestart'], type: 'function', fill: () => () => null },
  // Launch-setting flags every session of a run carries (the plumbing reads them, never the method's name).
  sessionFlags: { id: 'B15', askedIn: ['prepareRun', 'workerSettings', 'orchestratorSettings'], type: 'object', fill: () => ({}) },
  // The run route's own part (GET /run): runView(run, api) -> { todoText, ... }, spread after describeRun's fields.
  runView: {
    id: 'B16', askedIn: ['runAnswer'], type: 'function',
    fill: () => (run) => {
      try { return { todoText: fs.readFileSync(path.join(run.orchestratorDir || run.runDir, 'TODO.md'), 'utf8') }; } catch { return { todoText: '(TODO.md missing)' }; }
    },
  },
  // The owner's edit (POST /method-action): ownerAction(run, body, api) -> the answer ({ error } on a refusal).
  ownerAction: { id: 'B16', askedIn: ['methodAction'], type: 'function', fill: () => () => ({ error: 'no such action' }) },
  // Where a run's and a worker's state is: run(run, api) / worker(run, w, api) -> null (the folder's TODO.md / NOTES.md
  // fields as they are) or the fields that take their place; listNote: null or list_workers' short-form note.
  stateRefs: {
    id: 'B16', askedIn: ['describeRun', 'describeRemote', 'listWorkers'], type: 'object',
    fill: () => ({ run: () => null, worker: () => null, listNote: null }),
  },
  // The TODO and NOTES panes of a run's session (sdk:todo): panes(run, { role, worker }, api) -> null (the session
  // folder's TODO.md / NOTES.md, as they are read) or { rows, notes, empty: { todo, notes } } (empty: the panes' empty texts).
  panes: { id: 'B16', askedIn: ['sessionPanes'], type: 'function', fill: () => () => null },
};

// The method a run without `run.method` was made with (runs from before the methods existed). prepareRun()
// stores run.method only for another method (stampOf), so a current run's run.json is as it was; shared code
// never names the CURRENT block for it.
const UNSTAMPED = 'current';

// What belongs to one method alone: the removal recipe's lists (docs/session-methods.md, "Removing a method"),
// applied by test/method-removal-rehearsal.js. Per method: `files` and `tests` (paths, a trailing / is a directory,
// * a glob in one directory) are deleted; `lines` are the lines of shared files that name them (removed); `functions`
// are the functions of src/orchestration.js only its block uses. A test case that needs one method is marked
// needs('<name>') (test/session-methods-present.js) and goes with it.
const OWN = {
  current: {
    files: [],
    tests: [],
    lines: [{ file: 'src/orchestration.js', has: 'methods.register(CURRENT);' }],
    block: 'CURRENT',
    functions: ['agyOrchestratorNote', 'workerFreshText', 'currentEditDecision', 'refreshText', 'resumeGaps', 'warmupText', 'freshPrompt', 'relayText', 'finalText', 'workerPauseText', 'workerRestartText', 'currentSeedState', 'currentRecapState'],
  },
  new: {
    files: ['src/method-new/', 'public/method-new-board.js', 'public/method-new-board.css', 'docs/session-records.md'],
    tests: ['test/method-new-*.test.js', 'test/fixtures/method-new-*'],
    lines: [
      { file: 'public/index.html', has: 'method-new-board.' },
      { file: 'CLAUDE.md', has: '| `docs/session-records.md` |' },
    ],
    block: null,
    functions: [],
  },
};

function createMethods({ dataHome, coreRoot, appsDir, worktreesDir, ownDir, env = process.env } = {}) {
  appsDir = appsDir || env.VISTACLAIR_APPS_DIR || path.join(coreRoot, 'vistaclair-apps');
  worktreesDir = worktreesDir || path.join(dataHome, 'data', 'worktrees');
  ownDir = ownDir || path.join(__dirname, 'method-new');
  const file = path.join(dataHome, 'data', 'launch-methods.json');
  const dirOpts = { appsDir, worktreesDir, coreRoot };
  const methods = new Map();

  const defaultName = () => (methods.size ? methods.keys().next().value : null);

  function read() {
    try {
      const o = JSON.parse(fs.readFileSync(file, 'utf8'));
      return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
    } catch { return {}; }
  }

  function write(o) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(o, null, 2));
    fs.renameSync(tmp, file);
  }

  function register(given) {
    if (!given || typeof given !== 'object' || Array.isArray(given)) throw new Error('method must be an object');
    // A member that is missing and has a `fill` is filled on a copy; the registered object is the copy.
    const method = { ...given };
    for (const [k, p] of Object.entries(POINTS)) {
      if (!(k in method) && typeof p.fill === 'function') method[k] = p.fill(method);
    }
    const want = [...META, ...Object.keys(POINTS)];
    const have = Object.keys(method);
    const missing = want.filter((k) => !have.includes(k));
    const extra = have.filter((k) => !want.includes(k));
    if (missing.length || extra.length) {
      throw new Error(`method ${JSON.stringify(method.name)}: missing [${missing.join(', ')}], extra [${extra.join(', ')}]`);
    }
    if (typeof method.name !== 'string' || !method.name) throw new Error('method name must be a non-empty string');
    for (const k of ['label', 'detail']) {
      if (typeof method[k] !== 'string') throw new Error(`method ${method.name}: ${k} must be a string`);
    }
    for (const [k, p] of Object.entries(POINTS)) {
      if (typeof method[k] !== p.type) throw new Error(`method ${method.name}: ${k} must be a ${p.type}`);
    }
    if (methods.has(method.name)) throw new Error(`method ${method.name} is already registered`);
    const allow = env.VISTACLAIR_METHODS;
    if (allow && !allow.split(',').map((s) => s.trim()).includes(method.name)) return false;
    methods.set(method.name, Object.freeze({ ...method }));
    return true;
  }

  function of(runOrName) {
    let name;
    if (typeof runOrName === 'string') name = runOrName;
    else if (runOrName && typeof runOrName === 'object') name = runOrName.method;
    if (name === undefined || name === null || name === '') name = defaultName();
    return (name !== null && methods.get(name)) || null;
  }

  const list = () => [...methods.values()];

  // What prepareRun() stores as run.method for a run of `name`: nothing for the method an absent stamp means.
  const stampOf = (name) => (typeof name === 'string' && name && name !== UNSTAMPED ? name : null);

  function remembered(cwd) {
    const dir = launchDirOf(cwd, dirOpts);
    const name = dir ? read()[dir] : null;
    return typeof name === 'string' && methods.has(name) ? name : defaultName();
  }

  function remember(cwd, name) {
    const dir = launchDirOf(cwd, dirOpts);
    if (!dir || !methods.has(name)) return false;
    const all = read();
    if (name === defaultName()) {
      if (!(dir in all)) return false;
      delete all[dir];
    } else {
      if (all[dir] === name) return false;
      all[dir] = name;
    }
    write(all);
    return true;
  }

  // The method of src/method-new/, if that directory exists.
  function loadOwn(api) {
    let mod;
    try {
      mod = require(ownDir);
    } catch (e) {
      if (e && e.code === 'MODULE_NOT_FOUND' && !fs.existsSync(ownDir)) return null;
      throw e;
    }
    const method = typeof mod === 'function' ? mod(api) : mod;
    return register(method) ? methods.get(method.name) : null;
  }

  return { register, of, list, remembered, remember, loadOwn, stampOf };
}

module.exports = { META, POINTS, OWN, UNSTAMPED, createMethods };
