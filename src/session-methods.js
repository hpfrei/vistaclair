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
  // callTool(run, { role, worker }, name, args, api) -> the tool's JSON answer ({ error } on a refusal).
  callTool: { id: 'B2', askedIn: ['methodTool'], type: 'function', fill: () => (run, caller, name) => ({ error: `no such tool: ${name}` }) },
  // The orchestrator's card: orchestratorCard(run, { hosts, agyModels, maxWorkers, workerModels }) -> text.
  orchestratorCard: { id: 'B3', askedIn: ['prepareRun', 'agyOrchestratorOf', 'orchestratorSettings'], type: 'function', fill: () => (...a) => require('./orchestration').orchestratorCard(...a) },
  // What an agy orchestrator's card adds: agyOrchestrator(run) -> text (the note; the write fence is shared).
  agyOrchestrator: { id: 'B4', askedIn: ['agyOrchestratorOf'], type: 'function', fill: () => () => '' },
  // A worker's card: workerCard(run, worker) -> text.
  workerCard: { id: 'B5', askedIn: ['workerSettings'], type: 'function', fill: () => (...a) => require('./orchestration').workerCard(...a) },
  // launch_cli's extra parameters: { name: JSON-schema property }.
  launchParams: { id: 'B6', askedIn: ['toolParams', 'launchParamsOf'], type: 'object', fill: () => ({}) },
  // launchFields(run, args, api) -> null, or { args, commit() } (commit() -> the worker's `method` record).
  launchFields: { id: 'B6', askedIn: ['launchWorker'], type: 'function', fill: () => () => null },
  // A worker's first message: workerPrompt(run, worker, { restart, lost, message }, api) -> text.
  workerPrompt: { id: 'B7', askedIn: ['startWorker', 'bringBack'], type: 'function', fill: () => (run, worker) => worker.task },
  // The close rule: checkReport(run, worker, { status, summary, verified, ... }, api) -> null, or the refusal text.
  checkReport: { id: 'B8', askedIn: ['report'], type: 'function', fill: () => () => null },
  // The edit rule (PreToolUse of Edit, Write, MultiEdit, NotebookEdit): editDecision(run, { role, abs, tool }, api)
  // -> null (allowed), or the deny text. A method that omits it adds no rule (the current fence is the current method's own).
  editDecision: { id: 'B9', askedIn: ['decideHook'], type: 'function', fill: () => () => null },
};

// What belongs to one method alone (the removal recipe's lists).
const OWN = {
  current: { functions: ['agyOrchestratorNote', 'workerFreshText', 'currentEditDecision'] },
  new: { files: ['src/method-new/', 'test/method-new-*.test.js'] },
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

  return { register, of, list, remembered, remember, loadOwn };
}

module.exports = { META, POINTS, OWN, createMethods };
