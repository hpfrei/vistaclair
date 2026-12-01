// Orchestrator CLI sessions: one CLI tab that plans and delegates, worker tabs
// that do the work, Claude Code's own cross-session messaging between them.
//
//   openCli(opts)        the one user-facing "new CLI" entry. `mode` unset is an
//                        orchestrator for an Agent SDK session (a caller's
//                        resume is then dropped: the role starts fresh) and asks
//                        Simple / Orchestrator for a terminal; `auth` unset asks
//                        an SDK session's billing, in one dashboard ask form. An
//                        explicit mode wins.
//   engine               settings.engine 'cli' (a PTY tab) | 'sdk' (an Agent SDK
//                        session, src/sdk-session.js). Never asked: `engine`
//                        unset is the Agent SDK panel, or a terminal when the
//                        app pref fallbackEngine says so. A run has one engine
//                        (run.engine); its workers inherit it. SDK workers are
//                        hidden: they are areas of the run's panel.
//   auth                 settings.auth 'apikey' | 'subscription': what an SDK
//                        session is billed to. Asked only when both credentials
//                        exist; otherwise the form names the one in use. A run
//                        has one (run.auth); its workers inherit it.
//   run directory        <runsDir>/<runId>/ — run.json (server-owned: workers,
//                        events, delivery cursor), TODO.md (the orchestrator's),
//                        sessions/<name>.json (each session's --settings file).
//   identity             settings.name (--name, the messaging address) and the
//                        settings.orchestration stamp. Both persist with the tab,
//                        so a restored tab keeps its address and role.
//   compaction-proof     the role card rides in --append-system-prompt (never
//                        summarized); a SessionStart compact|resume hook
//                        re-injects role, TODO and worker state; TODO.md is the
//                        ground truth the card tells the orchestrator to re-read.
//   hooks                every session's settings file routes its hook events to
//                        lib/orchestration-hook.js, which forwards them here
//                        (handleHook). Caps, guards, report enforcement and event
//                        delivery are all decided in this one process.
//   events               worker exit / idle-without-report / report / landing.
//                        Delivered into the orchestrator's context by its next hook
//                        when it is busy, or by typing a one-line notice into its
//                        tab when it is idle (which starts a turn). A done report
//                        that starts a landing is one event, once it settles.
//                        Quiet events (started/update reports, overlaps) never
//                        type the notice: they ride along with the next delivery,
//                        or push once after QUIET_VALVE_MS (run.quietValve).
//   tools                lib/orchestrator-mcp.js: launch_cli, cancel_launch,
//                        resume_worker, close_worker, stop_worker, list_workers, end_run,
//                        undo_landing (orchestrator); report (workers);
//                        SendMessage, ListAgents (both, SDK runs: Claude Code's
//                        own cross-session messaging is a CLI feature). A message
//                        is submitted into its target with priority 'next' (an
//                        SDK target reads it within its running turn); a busy
//                        CLI target gets it through its next hook instead.
//   landing              a worktree worker's "done" report lands its branch on
//                        the base recorded at launch (rebase, check, merge
//                        --no-ff); its worktree is torn down at close, exit and
//                        end_run once merged and clean (src/worktree-landing.js).
//   areas                launch_cli `area`: overlaps with running workers' areas
//                        are named in its result; checkOverlaps (a timer) tells
//                        the workers involved of a file changed in two live
//                        worktrees, and the orchestrator with a quiet event.
//   launch queue         launch_cli on a full run, or with `after` workers not
//                        finished, waits in run.queue; pumpQueue starts the
//                        ready ones oldest first (closing a finished, landed,
//                        clean idle worker when no slot is free), never while
//                        the run pauses; cancel_launch drops one, end_run all.
//   worker limit         run.maxWorkers (1-10, default 5; maxWorkersOf): the
//                        owner's "Workers: N" select in the orchestrator tab
//                        (cli:runMaxWorkers → setRunMaxWorkers). A change is a
//                        wake event for the orchestrator; a raise pumps the
//                        queue; a lower one stops nothing.
//   session folders      every member keeps TODO.md / NOTES.md in
//                        <sessionsRoot>/<name>/ (session-folders.js); the
//                        orchestrator reads its workers' folders (list_workers
//                        names them) instead of messaging them.
//   pause / resume       pauseRun: the orchestrator relays the pause to its
//                        workers (the server falls back after a delay), each
//                        writes its resume note and is closed quietly; the
//                        orchestrator pauses last. resumeRun reopens the
//                        orchestrator (own transcript, or fresh from the notes);
//                        it warms the workers up with resume_worker
//                        (continue | fresh). refreshOrchestrator replaces a
//                        drifted orchestrator with a fresh one at any time.
//   refresh              instead of compacting, the orchestrator is replaced:
//                        automatically (run.autoRefresh, default on) when an SDK
//                        orchestrator's context reaches AUTO_REFRESH_AT of its
//                        compaction threshold while idle (AUTO_REFRESH_BUSY_AT
//                        at a tool boundary of a long turn), never while its
//                        AskUserQuestion form waits; right after a compaction
//                        (both engines); or by the owner's "↻ Fresh". It writes
//                        its notes in a fixed outline (re-asked once when they
//                        leave out a worker or an owner item); from the start
//                        (run.refreshing.cursor) it gets no event, inbox
//                        message or typed notice — the fresh session gets them
//                        all, labelled. No PAUSED within REFRESH_TIMEOUT_MS: the
//                        old session is interrupted (or, gone, closed) and the
//                        swap goes on. The seed (RESTART.md) is generated at
//                        the swap: the owner log (<runDir>/owner-messages.jsonl),
//                        the last replies (the predecessor's transcript, by
//                        cwd + sessId), every worker's snapshot and open
//                        items, all events since the last refresh; it opens
//                        with the owner messages left unanswered. Owner text
//                        sent from the SDK panel is logged at the send
//                        (ownerSubmit); during a refresh it goes to the run
//                        inbox for the fresh session, and at the swap the old
//                        session's never-taken-in owner turns follow it there.
//                        A refresh is a handover inside one orchestrator
//                        identity, never a pause: session-control saves no
//                        paused entry and sends no cli:paused for it, the old
//                        session is retired (an SDK one's envelopes stop
//                        naming the run, so no panel adopts it as a worker),
//                        its saved entry is forgotten, and the run records it
//                        (run.retiredOrchestrators [{ sessId, replacedBy, n,
//                        at, reason }], lastRefresh.from/to; describeRun's
//                        retiredOrchestrators), which the SDK panel never
//                        shows as a box. A new session that fails to start
//                        leaves the old one saved as paused (resumable: the
//                        run's Resume / Resume from notes) and an owner item.
//                        At load, a saved orchestrator entry a run records as
//                        retired (or, for a run refreshed before that record,
//                        a paused one behind the run's newest orchestrator
//                        entry) is dropped.
//   restart              a worker is restarted instead of compacting: the method's
//                        setting `workerRestartAt` (a fraction of its compaction
//                        threshold, 0 = off) reached while it is idle (at a tool
//                        boundary of a long turn: at least AUTO_REFRESH_BUSY_AT)
//                        asks it for its resume note (control.pause, meta
//                        { mode: 'refresh', restart: true }: a handover, never a
//                        pause for the owner), and at the finalize a FRESH session
//                        of the same worker (address, folder, branch, worktree,
//                        slot) starts (bringBack mode fresh, keepSlot). Nothing
//                        reaches the orchestrator but a quiet event; a report
//                        "paused" meanwhile is not stored, a message to the worker
//                        waits in its inbox for the fresh session. Never for a
//                        final report, a pending question, a stopping, remote or
//                        mirror worker. No note within refreshTimeoutMs: the old
//                        session is interrupted. A run pause meanwhile makes it a
//                        normal pause (pauseRun). A failed start leaves it paused.
//   remote workers       registerHostProvider({ hosts, launch, kill }) (the
//                        add-on ctx; one provider, a second replaces it):
//                        launch_cli `host` (+ `app`) records a member that runs
//                        on another machine (w.host, w.app, w.remote), state
//                        pending-approval until provider.launch resolves the
//                        tab of a registerExternalSession session; the start
//                        or the refusal (.code) is a "remote" event. It counts
//                        toward the run's worker limit and queues like any launch. Its
//                        reports and messages arrive through the handle's
//                        deliver(); SendMessage goes to its adapter's submit;
//                        close_worker / end_run / deleteRun → provider.kill;
//                        stop_worker → its adapter's interrupt. No cwd,
//                        isolation, area or tools; nothing lands; a pause does
//                        not reach it; resume_worker refuses it. Its record
//                        survives a restart (a lost pending launch becomes a
//                        "remote" event); the provider re-adopts its tab.
//   mirror runs          openMirrorRun({ key, orchestrator: { address, host },
//                        deliver }) (the add-on ctx): the slave side. A run
//                        whose orchestrator is an address on another machine,
//                        keyed in <dataHome>/data/mirror-runs/index.json and
//                        re-opened by key. Its members are SDK workers
//                        (launchWorker); their reports and SendMessage to the
//                        orchestrator go to deliver(); submit / interrupt /
//                        kill by address; close(). No orchestrator session:
//                        pause, resume and refresh refuse it.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const folders = require('./session-folders');
const toolPacks = require('./tool-packs');
const landing = require('./worktree-landing');
const { landingView } = require('./landing-state');
const { mergeReplies, pauseText, resumeText } = require('./session-control');
const { transcriptTotals, MODEL_RE } = require('./sdk-session');
const { LATE_RE } = require('./ask-lifecycle');
const agyConfig = require('./agy-worker-config');
const agyAuth = require('./agy-auth');
const { createMethods } = require('./session-methods');
const { createSessionPrefs } = require('./session-prefs');
const { launchDirOf } = require('./launch-dir');
const { resolveAgyModel, isAgyModelName, agyNamesText, NEON_MODEL } = require('./agy-session');

// How many workers of a run may run at once: run.maxWorkers, set by the owner
// in the orchestrator tab's header (setRunMaxWorkers), clamped to
// MIN..MAX_WORKER_LIMIT; a run without it uses the default.
const DEFAULT_MAX_WORKERS = 5;
const MAX_WORKERS = DEFAULT_MAX_WORKERS;   // the old name, kept for callers
const MIN_WORKER_LIMIT = 1;
const MAX_WORKER_LIMIT = 10;
const GEMINI_OFF = 'Gemini workers are off for this session: the owner did not ask for one. Launch with a Claude model (sonnet, opus, haiku, fable). Only the owner switches them on ("Gemini workers" in the orchestrator\'s header).';
// The model a worker may be launched on (launch_cli `model`), as Claude Code's
// Agent tool takes it. Unset: the dashboard's default model for new tabs.
const WORKER_MODELS = ['fable', 'opus', 'sonnet', 'haiku'];
// An agy worker (Google Gemini on the owner's Google AI subscription,
// src/agy-session.js, docs/agy-workers.md): a short name (neon, argon,
// hydrogen, flash, with an effort suffix) or a gemini-… id as `model`.
const AGY_NUDGES = 3;
// An agy orchestrator (docs/agy-workers.md "Orchestrator on agy"): at most
// AGY_AUTO_TURNS automatic turns (event pushes, Stop continuations) in
// AGY_AUTO_WINDOW_MS without a worker event or an owner message; then it holds
// (no new turn, the events wait) until one of those comes. Its context budget
// in tokens: the auto-refresh runs at AUTO_REFRESH_AT of it.
const AGY_AUTO_TURNS = 5;
const AGY_AUTO_WINDOW_MS = 600000;
const AGY_ORCH_CONTEXT = 200000;
const AGY_ORCHESTRATOR = { value: 'neon', label: 'Neon', detail: 'Gemini 4 Neon · Antigravity, Google AI subscription', engine: 'agy' };
const MAX_SUBAGENTS = 3;
const PUSH_DEBOUNCE_MS = 2000;
const RELAY_FALLBACK_MS = 120000;
const OVERLAP_CHECK_MS = 180000;     // how often files changed in two live worktrees of a repo are looked for    // a worker the orchestrator has not told to pause by then hears it from the server
const WATCH_CHECK_MS = 60000;        // how often stuck coordination is looked for (checkWatch)
const WAIT_PEER_MS = 180000;         // a blocked worker idle this long after the peer it names finished is reported
const OWNER_UNANSWERED_MS = 600000;  // an owner message unanswered this long, the orchestrator idle, is reported
const WATCH_REPEAT_MS = 1800000;     // a finding reported once may be reported one more time after this, if still true
const REFRESH_SUGGESTED_AFTER = 3;   // orchestrator compactions (the "↻ Fresh" highlight, auto-refresh off)
const AUTO_REFRESH_AT = 0.8;         // of the orchestrator's compaction threshold: refreshed when idle
const AUTO_REFRESH_BUSY_AT = 0.9;    // … during a turn: the instruction comes with its next tool call
const REFRESH_TIMEOUT_MS = 300000;   // no PAUSED by then: the swap goes on from the server's records
const NOTES_STALE_MS = 1800000;      // a busy worker's TODO unchanged this long: its notes are stale (the seed)
const OWNER_LOG = 'owner-messages.jsonl';   // <runDir>/: every owner message of the run
const SEED_CAP = 30000;               // RESTART.md's size (the unanswered owner messages and the resume note are never cut for it; the rest spills into sidecar files)
const CONTEXT_LIMIT = 9000;          // hook additionalContext is capped at 10k chars
const QUIET_VALVE_MS = 600000;       // quiet events undelivered this long push the orchestrator once
const QUIET_SHOWN = 15;              // quiet events listed in one delivery (the newest); the rest are counted
const EVENT_ITEM_LIMIT = 4000;       // one event's text in a delivery (two always fit in CONTEXT_LIMIT)
// Report statuses that wake the orchestrator; any other (started, update) is
// quiet: it waits for the next delivery.
const WAKE_STATUSES = new Set(['done', 'failed', 'blocked', 'paused']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const AGENT_TOOLS = new Set(['Agent', 'Task']);
const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse',
  'PostToolUseFailure', 'Stop', 'StopFailure', 'SubagentStart', 'SubagentStop'];

// The subagents every worker gets (--agents). Model is fixed per agent so a
// worker cannot drift into running coding work on a cheaper model or reading
// on an expensive one. A subagent does not see its parent's system prompt, so
// each carries the trusted pause channel itself.
const WORKER_AGENTS = {
  runner: {
    description: 'Mechanical jobs: shell commands, device commands, logs, screenshots, installs, web searches. Never edits project files. Returns a short conclusion plus a short excerpt.',
    prompt: `You are a runner subagent working for one worker session. Do the mechanical job you were given: run commands, read logs, take screenshots, install things, search the web. Never edit a project file. Return a short conclusion and a short relevant excerpt of the output, never a dump. ${folders.CONTROL_TRUST}`,
    model: 'haiku',
    tools: ['Bash', 'Read', 'WebFetch', 'WebSearch'],
  },
  explorer: {
    description: 'Read-only search and reading: finds code, traces call paths, answers questions about the codebase. Never modifies files.',
    prompt: `You are a read-only exploration subagent. Search and read to answer the question you were given. Do not modify any file. Return concise conclusions with file:line references, not file dumps. ${folders.CONTROL_TRUST}`,
    model: 'sonnet',
    tools: ['Read', 'Bash', 'WebFetch', 'WebSearch'],
  },
  coder: {
    description: 'Writes and changes code. Give it a precise, self-contained change request: what to change, where, and the objective check that proves it.',
    prompt: `You are a coding subagent working for one worker session. Make exactly the change you were asked for, following the surrounding code style, then run the objective check you were given (the project gate, or the single test that touches it) — no exploratory probe scripts, no repeated full suites. You get at most 2 attempts. If the check still fails after the second, stop and return a failure packet: what you tried, the diff (git diff), and the failing output. Otherwise return a short summary: files changed, the check you ran and its result, anything left open. ${folders.CONTROL_TRUST}`,
    model: 'sonnet',
  },
  architect: {
    description: 'Hard problems and escalation. Takes a task marked hard, or a coder\'s failure packet (what it tried, the diff, the failing output).',
    prompt: `You are an architect subagent working for one worker session. You get a sub-task marked hard, or a coder's failure packet (what it tried, the diff, the failing output). Decide whether to build on the partial edits or reset them with git, then make the change and run the objective check you were given. Return a short summary: files changed, the check you ran and its result, anything left open. ${folders.CONTROL_TRUST}`,
    model: 'opus',
  },
};

function slugify(s, max = 20) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '') || 'task';
}

function realpathOr(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function gitToplevel(dir) {
  try { return git(dir, ['rev-parse', '--show-toplevel']); } catch { return null; }
}

// A new worktree's dependency links and copies (src/worktree-landing.js), as
// its run.json record: { links } when there are any, { gap } the gitignored
// paths it lacks (its card says so).
function linksOf(repo, worktree, dir) {
  const links = landing.createLinks({ repo, worktree, dir });
  const gap = landing.gapList({ repo, worktree, dir, records: links });
  return { ...(links.length ? { links } : {}), ...(gap.paths.length ? { gap } : {}) };
}

// --- Worker areas (launch_cli `area`) ---

// A repo-relative path or glob, normalized: no leading ./, no trailing /;
// '' is the whole repo. An area covers its path and everything under it.
function normArea(p) {
  const s = String(p).trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  return s === '.' ? '' : s;
}

const GLOB = /[*?]/;

// May two path segments name the same entry? * and ? stay within it; two
// globs meet when their literal starts and ends are compatible.
function segmentsMeet(a, b) {
  const ga = GLOB.test(a);
  const gb = GLOB.test(b);
  if (!ga && !gb) return a === b;
  const re = (g) => new RegExp('^' + g.split('').map(c => (c === '*' ? '[^/]*' : c === '?' ? '[^/]' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('') + '$');
  if (!ga) return re(b).test(a);
  if (!gb) return re(a).test(b);
  const head = (g) => g.slice(0, g.search(GLOB));
  const tail = (g) => g.slice(Math.max(g.lastIndexOf('*'), g.lastIndexOf('?')) + 1);
  const meet = (x, y, f) => x[f](y) || y[f](x);
  return meet(head(a), head(b), 'startsWith') && meet(tail(a), tail(b), 'endsWith');
}

// May two areas hold the same file? An area covers its path and everything
// under it; ** may be anything from there on (conservative).
function areasOverlap(a, b) {
  if (a === '' || b === '') return true;
  const sa = a.split('/');
  const sb = b.split('/');
  for (let i = 0; i < Math.min(sa.length, sb.length); i++) {
    if (sa[i].includes('**') || sb[i].includes('**')) return true;
    if (!segmentsMeet(sa[i], sb[i])) return false;
  }
  return true;
}

// launch_cli `area`: a path, or a list of them. Undefined when not given.
function areaOf(area) {
  if (area === undefined || area === null) return undefined;
  const list = (Array.isArray(area) ? area : [area]);
  if (list.some(p => typeof p !== 'string' || !p.trim())) throw new Error('area must be a list of repo-relative paths or globs');
  const out = [...new Set(list.map(normArea))];
  if (out.some(p => p.startsWith('/') || p.split('/').includes('..'))) throw new Error('area paths must be relative to the repo root, without ..');
  return out.length ? out : undefined;
}

// The parameters each orchestration tool takes (lib/orchestrator-mcp.js), with
// a few words each. Claude Code forwards an MCP call unvalidated (an
// orchestrator that lost a deferred tool's schema guesses its parameters), so
// the router refuses any other key and names these, to fix the call from.
const TOOL_PARAMS = {
  launch_cli: {
    title: 'short name, required', task: 'full brief, required', model: `${WORKER_MODELS.join(' | ')} | neon | argon | hydrogen | flash (+ -low|-medium|-high|-xhigh) | a gemini-… id (agy)`,
    engine: 'agy: optional, implied by an agy model name',
    isolation: 'worktree | none', area: 'repo-relative files or globs it will change',
    after: 'workers it waits for', cwd: 'directory inside the run root', tools: 'add-on tools, by name',
    host: 'another machine, for a remote worker', app: 'with host: the app it runs in',
    closeWhenDone: 'close it once done, landed and clean', profile: 'lean | full (default lean)', connectors: 'true: keep the claude.ai connectors', skills: 'true: keep skills and slash commands',
  },
  cancel_launch: { id: 'the queued launch\'s id, required' },
  list_workers: { detail: 'worker addresses or ids (array), "open" or "all": their full entries instead of the short lines' },
  resume_worker: { worker: 'address or id, required', mode: 'continue | fresh, required', message: 'what it does first', tools: 'add-on tools, by name' },
  close_worker: { worker: 'address or id, required' },
  stop_worker: { worker: 'address or id, required', reason: 'why it is stopped' },
  end_run: {},
  undo_landing: { landing: 'merge sha', worker: 'or a worker\'s address or id' },
  owner_items: { action: 'list | add | resolve | drop | reorder', items: 'add: the items', item: 'add: one item', id: 'resolve / drop: the item\'s id', ids: 'resolve / drop: several items\' ids at once', answer: 'resolve: the answer', order: 'reorder: the open items\' ids' },
  report: { status: 'started | blocked | done | failed | paused, required', summary: 'required', filesChanged: 'paths', verified: 'the command you ran and its result, one line; "none: <why>" if nothing could be checked', open: 'what is still open', ownerItems: 'what only the owner can do or decide' },
  SendMessage: { to: 'recipient\'s address, required', message: 'the message, required' },
  ListAgents: {},
};

// Throws on a key `tool` does not take (instanceId is the MCP server's own).
// `more`: the run method's own parameters of the tool, { name: description }.
function checkParams(tool, args, more = {}) {
  const params = { ...TOOL_PARAMS[tool], ...more };
  const unknown = Object.keys(args || {}).filter(k => k !== 'instanceId' && !Object.hasOwn(params, k));
  if (!unknown.length) return;
  const takes = Object.keys(params).length
    ? `${tool} takes: ${Object.entries(params).map(([k, d]) => `${k} (${d})`).join(', ')}`
    : `${tool} takes no parameters`;
  throw new Error(`unknown parameter${unknown.length > 1 ? 's' : ''} ${unknown.map(k => JSON.stringify(k)).join(', ')} — ${takes}`);
}

// launch_cli `title`, trimmed and without a leading worker id ("w58-train11"
// → "train11"): the address puts the new worker's own id in front of it.
function cleanTitle(title) {
  const t = String(title).trim();
  return t.replace(/^w\d+[-_\s]+/i, '').trim() || t;
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

function readJsonOr(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function clip(s, n) {
  s = String(s || '');
  return s.length > n ? s.slice(0, n) + '…' : s;
}

// --- Role cards (system prompt) ---

// The orchestrator's own folder: its session folder for a run created with
// one, the run directory for an older run.
// A "blocked" / "failed" report is superseded while the worker is busy again
// in a turn that began after it: that report is earlier news, and the worker
// shows as working. Idle again, it counts as usual (a message alone, a
// follow-up the worker did not act on, does not clear it; a new report
// replaces it). The stored lastReport is never changed; only the view is.
function reportSuperseded(w, live) {
  const rep = w?.lastReport;
  if (!rep || !['blocked', 'failed'].includes(rep.status)) return false;
  const s = live?.session;
  if (!s?.running || s.busy !== true || !s.busySince) return false;
  return s.busySince > (Date.parse(rep.at) || 0);
}

// lastReport as describeRun / list_workers show it: a superseded one is marked.
const reportView = (w, live) => (reportSuperseded(w, live) ? { ...w.lastReport, superseded: true } : w.lastReport);

function orchestratorDir(run) {
  return run.orchestratorDir || run.runDir;
}

// A worker limit as given (a number or a numeric string) → an integer in
// MIN..MAX_WORKER_LIMIT; anything else → the default.
function clampMaxWorkers(v) {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) return DEFAULT_MAX_WORKERS;
  return Math.min(MAX_WORKER_LIMIT, Math.max(MIN_WORKER_LIMIT, Math.round(n)));
}

// The run's worker limit (run.maxWorkers; a run without it: the default).
function maxWorkersOf(run) {
  return run?.maxWorkers == null ? DEFAULT_MAX_WORKERS : clampMaxWorkers(run.maxWorkers);
}

// `hosts`: the host provider's machines (hostList); none → no remote rule.
function orchestratorCard(run, { hosts = [], agyModels = null } = {}) {
  const dir = orchestratorDir(run);
  const remote = hosts.length
    ? `Remote workers: launch_cli \`host\` runs a worker on another machine: ${hosts.map(h => `\`${h.name}\`${h.available ? '' : ` (unavailable now: ${h.reason || 'no reason given'})`}`).join(', ')}. The owner approves each remote launch on a card first (the platform, not a question for you), so launch_cli returns at once (state pending-approval) and a "remote" event says when it started or why not. It runs in an app's directory there (\`app\`, default the run's app); give no cwd, isolation, area or tools. It reports and takes SendMessage like any worker; close_worker or end_run stops it. It cannot be resumed: launch a new one with its brief and last report.`
    : null;
  const landed = run.isolation === 'worktree'
    ? 'Workers run in their own git worktree on branch `orch/' + run.runId + '/<worker>`. A "done" report lands the branch by code: rebase onto its base branch, the repo\'s check, merge --no-ff. You get "landed <sha>" or "not landed: <reason>"; the worker fixes what it can. Never merge, rebase or reset yourself. A conflict of a worker that is no longer running: resume_worker it, or launch a worker to merge its branch and resolve the conflicts. `undo_landing` reverts a landing with a new commit. `end_run` finishes the run: it removes what can go, says what is kept and why, and keeps every worker\'s record, folder and conversation. A worker stays resumable after end_run (resume_worker adds its worktree back), and launch_cli or resume_worker reopens an ended run.'
    : 'Workers share one working directory: give them disjoint files, say so in each brief, and never let two running workers touch the same file. Project-wide finishing steps the instructions above this card ask for (a check that rewrites shared files, a docs update) go to one final worker once the others are done.';
  // [heading, rules[]]; rules are numbered through the card.
  const groups = [
    ['A. Ground rules', [
      `You coordinate; workers do the work. Never edit code or project files. You write only TODO.md, NOTES.md and ARCHIVE.md in ${dir} (edits elsewhere are blocked). Reading, searching and read-only commands are fine; run at most ${MAX_SUBAGENTS} read-only subagents at once, never to edit code.`,
      `All work goes to workers through \`launch_cli\` (mcp__orchestrator__launch_cli). It takes title (short name, no wN- prefix; required), task (the full brief; required), area (files/dirs/globs it will change; give it in every run, also isolation none), model, isolation, after, cwd, tools (and host/app for remote workers) — not the Agent tool's name/prompt/description. At most ${maxWorkersOf(run)} workers run at once (the owner may change it; an "[orchestration]" event says so). Extra launches queue and start when a slot frees; \`after\` (workers or queue ids) orders them; \`closeWhenDone: true\` closes a worker once it is done, landed and clean, and a finished, landed, clean idle worker may be closed to make room. A follow-up for a running worker goes by SendMessage, never a relaunch. After a refresh or compaction, load launch_cli's schema (ToolSearch "select:mcp__orchestrator__launch_cli") before the first launch.`,
    ]],
    ['B. Memory', [
      'NOTES.md holds the current spec only (aim for about 10 KB): open work, decisions in force with their reasons (owner decisions word for word), promises to the owner, the next step. Replace an overridden decision; never add below it.',
      'TODO.md holds open rows only: id | task (worker) | depends on | status + last report in a few words. Update it when something changes state. Finished rows move to ARCHIVE.md, which you never read on a restart. (This overrides the session-folder rule about done rows, for you only.)',
      'When the owner changes a requirement: update NOTES.md and TODO.md first. Tell a running or idle worker by SendMessage, naming what the change replaces. A queued one: cancel_launch and launch again with the corrected brief.',
    ]],
    ['C. Deciding', [
      'When there is a clear recommendation and the step can be undone (code, builds, staged data, releases you can roll back), do it and report afterwards. This includes plans: launch, then show the plan.',
      'Ask the owner only about irreversible steps, spend over about $10 (one step or accumulated in the run), or matters of taste. Put every question in one AskUserQuestion form. Never re-ask a settled decision.',
    ]],
    ['D. Shaping the work', [
      'One worker per deliverable, from diagnosis to a gated, landed fix. A test build is its own deliverable: one per owner test session, launched `after` the fixes it bundles, unless the owner wants one urgent fix built alone.',
      'Pick the worker\'s model for its typical step: haiku for mechanical jobs (installs, device commands, file moves, searches; isolation none), sonnet for most work (fixes, builds, gates, docs, diagnosis), opus only when the whole task is hard design, rendering or pipeline work: it works in its main thread and delegates mechanical steps (runner) and surveys (explorer) downward. "hard" in a brief marks a SUB-TASK for the architect, never a whole task. ',
      workerModelsText(agyModels),
      `A brief is self-contained: goal, area, the objective check that proves done (a test or the gate; required, the coder's escalation depends on it), constraints, what is ruled out, and a narrowed subagent menu if needed (workers run at most ${MAX_SUBAGENTS} subagents at once). The worker knows only what you write.`,
      'For a fix to something the owner saw, the brief says: reproduce it offline from the owner\'s evidence and show it fixed with a check that fails without the fix, before any device build. Not reproducible: the worker reports blocked and you decide whether to spend the owner\'s time.',
      'Before launching a wave of more than 3 workers, send the owner a 5-line plan with a cost estimate as a message (not an owner item) and go on without waiting. Design workers deliver a "smallest useful slice" and a "not worth building" list.',
      'Plan areas that don\'t overlap. On an overlap event, run those workers one after the other, or expect a conflict at landing.',
    ]],
    ['E. Workers talking to each other', [
      'Prefer ordering with `after`. Peer messages only for an agreement between two workers running at the same time (an API shape, a file format). Write both briefs together: name the peer, what each sends, sent on every outcome (success and failure); the waiting side reports blocked naming its peer.',
    ]],
    ['F. Reports', [
      `Workers report only done, blocked or failed (paused during a pause); they arrive marked "[orchestration]". Done is trusted. ${landed} Don't re-check a done report and launch no reviewer unless the owner asks. Act on blocked and failed.`,
      'Act on the server\'s notes (a stalled worker, a worker waiting on a finished peer, an unanswered owner message). A worker idle without a report after its peer finished is stalled: read its NOTES.md and message it what to do. Never message a worker just to ask how it is going; read its TODO.md and NOTES.md (`list_workers` is one short line per worker; `detail: [worker]` gives the paths).',
      'During a live test the owner talks to the worker directly; it sends you one summary at the end, including the owner\'s decisions. Update NOTES.md and tell the other affected workers.',
    ]],
    ['G. Worker lifecycle', [
      'A worker going the wrong way: `stop_worker` ends its turn and leaves it idle; then SendMessage it or close_worker it. A paused worker: `resume_worker` ("continue" keeps its context; "fresh" starts clean from its brief and notes), never a relaunch. Close finished workers you won\'t reuse with `close_worker` or `closeWhenDone` at launch (they stay listed and resumable). A defect or follow-up in a worker\'s own deliverable goes back to that worker with resume_worker ("continue" if its context is under ~150k tokens, else "fresh"), not to a new worker; unrelated work goes to a new worker.',
      ...(remote ? [remote] : []),
    ]],
    ['H. The owner', [
      'Keep replies short: outcome, what is open, next step, and what each worker reported.',
      'Keep the owner\'s "your turn" checklist right with `owner_items` (list, add, resolve, drop, reorder): `list` once, not after each change (the others return only what changed; resolve and drop take `ids`); merge duplicates, close stale items. Answers arrive as "owner" events.',
      'Where the instructions above this card tell the session to edit files, run checks or update docs, that is workers\' work: put it in a brief.',
    ]],
  ];
  let n = 0;
  const rules = groups.flatMap(([heading, items]) => ['', heading, ...items.map(t => `${++n}. ${t}`)]);
  return [
    `# Role: orchestrator — orchestration run ${run.runId}`,
    '',
    `You are the ORCHESTRATOR of a multi-session run. Your cross-session address is \`${run.orchestrator}\`. These instructions stay in force for the whole session, including after any compaction.`,
    ...rules,
  ].join('\n');
}

function workerCard(run, worker) {
  const where = worker.branch
    ? `You work in a git worktree at ${worker.cwd} on branch \`${worker.branch}\`. Commit your work on this branch before you report "done" (links the server made to the main checkout's dependencies are not yours to commit); your done report lands it: the server rebases it onto \`${worker.base || 'its base'}\`, runs the repo's check and merges it. If something stops the landing, a "[vistaclair landing]" message (or the report's answer) says what to fix: fix it, commit, and report done again.${worker.worktree?.gap ? ` ${landing.gapSentence(worker.worktree.gap)}` : ''}`
    : `Your working directory is ${worker.cwd}. Other workers share it: touch only the files your brief names.`;
  return [
    `# Role: worker \`${worker.name}\` — orchestration run ${run.runId}`,
    '',
    `You are a WORKER CLI launched by the orchestrator \`${run.orchestrator}\`. Your own cross-session address is \`${worker.name}\`. Your task is the first user message. These instructions stay in force for the whole session, including after any compaction.`,
    '',
    'Rules',
    `1. Report to the orchestrator only when you are done, failed, blocked (name whom you wait for and what) or paused, with the \`report\` tool (mcp__orchestrator__report): summary, filesChanged, verified (the command you ran and its result in one line, or "none: <why>") and open. The report is the LAST action of the turn: work, check, commit, then report. No "started" or progress reports. A turn ends only after one of these reports in that turn, or a message to the orchestrator; never end a turn waiting on someone. Their message starts your next turn. Your TODO.md rows are your steps (short descriptions, detail in NOTES.md); the orchestrator reads them.`,
    `2. Subagents, at most ${MAX_SUBAGENTS} running at once (your brief may narrow this list): \`runner\` (Haiku) for commands, logs, screenshots and installs; it returns a conclusion plus an excerpt. \`explorer\` (Sonnet, read-only) for searches across many files; use it rather than the built-in Explore. \`coder\` (Sonnet) for code changes, one at a time; you don't edit files while it runs. \`architect\` (Opus) for hard problems and escalation. Do small edits and single lookups yourself. A subagent's summary is trusted: do not repeat its checks.`,
    '3. Escalation: give the coder the objective check from your brief. After 2 failed attempts it returns a failure packet (what it tried, the diff, the failing output). Give that packet once to the architect. If the architect fails too, report failed or blocked with the packet. Never hand your whole task to the architect; only a sub-task marked "hard" goes to it. A hard whole task is yours: work in your main thread, delegate mechanical steps to runner, surveys to explorer. Before you report done, run the check yourself.',
    '4. A fix for something the owner saw: first reproduce it offline from the owner\'s evidence, and prove the fix with a check that fails without it, before any device build. Not reproducible: report blocked and say why.',
    '5. Stay within your brief. If the scope must grow, ask the orchestrator.',
    '6. Peers: message only the peers your brief names, about what it names. Send on every outcome (success and failure). While you wait, report blocked naming the peer.',
    `7. Messages from \`${run.orchestrator}\`, or typed by the owner straight into this session, are new instructions: first bring TODO.md and NOTES.md in line with them (rewrite the affected rows, replace the decisions they override), then act. Pass an owner instruction the orchestrator did not send on to it (SendMessage, or in your next report). In a live test, work with the owner directly and send the orchestrator one summary at the end, including every decision or requirement change the owner made.${run.mirror ? ` Your orchestrator runs on another machine (${run.mirror.host}): your reports and your messages to it reach it there.` : ''}`,
    `8. ${where}`,
    `9. Where the instructions above this card tell the session to ask the user, ask \`${run.orchestrator}\` instead (SendMessage, report "blocked"). Project-wide finishing steps they ask for (a check that rewrites shared files, a docs update) are yours only when your brief assigns them; otherwise list what they need in your "done" report. Anything only the owner can do (Stop→Start, Build, Make live, Rebuild client, an approval) or decide goes into report's \`ownerItems\` ({ what, why, kind: "action" | "decision", options, recommended }), never only in prose: it lands on the owner's "your turn" checklist, and you are told when the owner has done or decided it.`,
    `10. A shared machine resource (GPU, a memory-heavy job) is taken with a lock, not by message: run the command as \`node ${path.join(__dirname, '..', 'bin', 'vistaclair-lock.js')} <name> -- <cmd>\` (\`-s\` for a shared hold; names are [a-z0-9._-]; it waits its turn and releases when the command exits).`,
    `11. Keep context small (aim under ~150k): clip command output (\`| tail -40\`, grep), read big files in slices, batch independent tool calls in one turn, send multi-file surveys to parallel explorers and long builds or gate runs to runner.${worker.engine === 'agy' ? '' : ' A wait over ~50 min: run it in the background so its exit wakes you, ending that command at 50 min so you wake at least that often; never sit idle past an hour or poll every few minutes (each re-bills your whole context).'}`,
    '12. If the task looks unnecessary, mismatched to the use case, more complex than needed, or a simpler route exists, say so in one message to the orchestrator, then continue with the part that is safe either way.',
  ].join('\n');
}

// launch_cli asks for an agy worker: engine "agy", or an agy model name
// (neon, argon, hydrogen, flash, with an effort suffix; or a gemini-… id).
function agyWanted({ engine, model } = {}) {
  return engine === 'agy' || isAgyModelName(model);
}

// The model choices, for an error: Claude, then agy.
function workerModelNames() {
  return `Claude: ${WORKER_MODELS.join(', ')} (or a full claude-… id); agy: ${agyNamesText()}`;
}

// The agy model id of a launch, or null for a Claude worker. Throws for a
// model that is neither, an engine other than agy, a non-Gemini id, a remote
// host or isolation none. `liveIds`: the ids of the last `agy models` probe.
function agyLaunchModel({ engine, model, host, isolation } = {}, liveIds = null) {
  if (engine !== undefined && engine !== null && engine !== '' && engine !== 'agy') throw new Error('engine must be "agy" (or left out: a Claude worker)');
  if (!agyWanted({ engine, model })) {
    if (model && !WORKER_MODELS.includes(model) && !/^claude-/i.test(String(model))) throw new Error(`model "${model}" is not a worker model. Valid: ${workerModelNames()}`);
    return null;
  }
  const id = resolveAgyModel(model || 'neon', { liveIds });
  if (host !== undefined && host !== null && host !== '') throw new Error('an agy worker cannot run on a remote host');
  if (isolation === 'none') throw new Error('an agy worker needs isolation "worktree": its .agents config lives in its own worktree');
  return id;
}

// The model-choice text of both cards: what a worker can run on and how.
function workerModelsText(liveIds) {
  const live = Array.isArray(liveIds) && liveIds.length ? ` Live agy ids now: ${liveIds.filter(x => /^gemini-/i.test(x)).join(', ')}.` : '';
  return `Worker models (launch_cli \`model\`). Claude: ${WORKER_MODELS.join(', ')} (or a full claude-… id): the model alone, nothing else. agy (Gemini; Google subscription, $0, capped by its 5 h quota): ${agyNamesText()}: the model alone is enough (no engine), with isolation "worktree" (never a remote host).${live}`;
}

// What an agy worker's card adds: its tools under agy's names, and what it lacks.
function agyWorkerNote(worker) {
  return [
    '## Running on agy',
    `You run on agy (Google's Antigravity CLI, model ${worker.model}), not Claude Code. Where this card names Claude tools, use these instead:`,
    '- report to the orchestrator: `mcp_orchestrator_report`; messages: `mcp_orchestrator_SendMessage`, `mcp_orchestrator_ListAgents`.',
    '- your own tools (read_file, write_file, edit_file, run_command, search_web …) for the work itself. You may write only inside your worktree and your session folder; other writes are denied.',
    '- there are no Claude subagents (runner, explorer, coder, architect) for you. Use agy\'s own subagents (invoke_subagent), one at a time; swarm is off. They write only where you may. Work for another provider\'s model is a separate worker: ask the orchestrator.',
    '- ask_question, schedule and workflows are denied.',
    'Messages from the orchestrator can arrive in the middle of a turn, as a system message: read and follow them.',
  ].join('\n');
}

// The files an agy orchestrator may write (its policy's writeFiles).
function orchestratorFiles(run) {
  const dir = orchestratorDir(run);
  return ['TODO.md', 'NOTES.md', 'ARCHIVE.md'].map(f => path.join(dir, f));
}

// An agy orchestrator's hook policy (lib/agy-hook.js), over AgySession's
// defaults: no write root, only its three files; Vistaclair's replacements for
// agy's own ask / schedule tools.
// The current method's edit fence (B9): the orchestrator edits only its own
// notes and the run directory; a worker is not fenced.
function currentEditDecision(run, { role, abs }) {
  if (role !== 'orchestrator') return null;
  const own = orchestratorDir(run);
  if (!isInside(abs, run.runDir) && !isInside(abs, own)) {
    return `The orchestrator does not edit project files (${abs}). Delegate this change to a worker with launch_cli, or message the worker that owns it. You may only edit your TODO.md, NOTES.md and ARCHIVE.md under ${own}.`;
  }
  return null;
}

function agyOrchestratorPolicy(run) {
  const dir = orchestratorDir(run);
  return {
    writeRoots: [],
    writeFiles: orchestratorFiles(run),
    writeDeny: `the orchestrator does not edit project files. Delegate this change to a worker with mcp_orchestrator_launch_cli, or message the worker that owns it. You may only write TODO.md, NOTES.md and ARCHIVE.md in ${dir}.`,
    deny: {
      ask_question: 'Ask the owner with the integrated server\'s vista-AskUserQuestion tool (call_mcp_tool, server "integrated"): one form with every question.',
      ask_permission: 'Not available here: ask the owner with the integrated server\'s vista-AskUserQuestion tool.',
      ask_custom_permission: 'Not available here: ask the owner with the integrated server\'s vista-AskUserQuestion tool.',
      schedule: 'Scheduling is not available here: worker events and owner messages wake you.',
    },
  };
}

// What an agy orchestrator's card adds: its tools under agy's names, and what
// it does instead of the Claude-only tools the card names.
function agyOrchestratorNote(run) {
  return [
    '## Running on agy',
    `You run on agy (Google's Antigravity CLI, model ${run.orchestratorModel || NEON_MODEL}) on the owner's Google AI subscription, not Claude Code. Where this card names Claude tools, use these instead:`,
    '- your run tools are `mcp_orchestrator_launch_cli`, `mcp_orchestrator_list_workers`, `mcp_orchestrator_SendMessage`, `mcp_orchestrator_ListAgents`, `mcp_orchestrator_owner_items`, `mcp_orchestrator_resume_worker`, `mcp_orchestrator_close_worker`, `mcp_orchestrator_stop_worker`, `mcp_orchestrator_cancel_launch`, `mcp_orchestrator_undo_landing`, `mcp_orchestrator_end_run`. They are always loaded: there is no ToolSearch, call them directly.',
    `- the project is ${run.root}. Your working directory is your session folder; read project files by their full path (read_file, view_file, grep_search, run_command for read-only commands such as git -C ${run.root} log).`,
    `- you write only ${orchestratorFiles(run).join(', ')} (write_file / edit_file); every other write is denied. Code changes go to workers.`,
    '- read-only helpers are agy\'s own subagents (invoke_subagent), one at a time; swarm is off. They write only where you may. There are no Claude subagents for you.',
    '- workers run on Claude or on agy: the model list and how to launch each is rule D of this card (launch_cli `model` picks it). Work for another provider\'s model is always a separate worker.',
    '- the owner form ("AskUserQuestion" in this card) is the integrated server\'s `vista-AskUserQuestion` tool, through call_mcp_tool. agy\'s ask_question is denied.',
    'Worker events, messages and owner text can arrive in the middle of a turn, as a system message: read and act on them.',
  ].join('\n');
}

function createOrchestration({ mgr, broadcaster, pendingQuestions, coreRoot, dataHome, control = null, credentials = null, models = null, fallbackEngine = null, pushDebounceMs = PUSH_DEBOUNCE_MS, relayFallbackMs = RELAY_FALLBACK_MS, overlapCheckMs = OVERLAP_CHECK_MS, watchCheckMs = WATCH_CHECK_MS, waitPeerMs = WAIT_PEER_MS, ownerUnansweredMs = OWNER_UNANSWERED_MS, watchRepeatMs = WATCH_REPEAT_MS, quietValveMs = QUIET_VALVE_MS, refreshTimeoutMs = REFRESH_TIMEOUT_MS, agyAuthStatus = null, sessionPrefs = null }) {
  // Session settings (src/session-prefs.js), per method; read per use.
  const prefs = sessionPrefs || createSessionPrefs(dataHome);
  // Which Claude credentials exist: { apiKey, subscription }. Read per ask.
  const claudeCredentials = credentials || (() => require('./capabilities').claudeCredentials(dataHome));
  // The engine of a new session nobody named one for: 'sdk' | 'terminal'
  // (capabilities.getFallbackEnginePref). Read per open.
  const newSessionEngine = fallbackEngine || (() => require('./capabilities').getFallbackEnginePref(dataHome));
  // The model catalog with availability (capabilities.listModelsWithAvailability).
  const modelCatalog = models || (() => require('./capabilities').listModelsWithAvailability(dataHome));
  // --- Session methods (src/session-methods.js; docs/session-methods.md) ---
  // The current method, registered in place: its members are today's code.
  const CURRENT = {
    name: 'current', label: 'Current', detail: 'A terminal asks Simple or Orchestrator.', oneSessionKind: false, prefs: 'current',
    tools: () => [], callTool: (run, caller, name) => ({ error: `no such tool: ${name}` }),
    orchestratorCard, agyOrchestrator: agyOrchestratorNote, workerCard, launchParams: {}, launchFields: () => null, launchState: () => {},
    workerPrompt: (run, w, opts = {}) => (opts.resume ? `${resumeText(w.sessionDir || '(your session folder)', { interrupted: !!opts.interrupted })}${opts.message ? `\n${opts.message}` : ''}` : opts.restart ? workerFreshText(run, w, opts) : w.task),
    checkReport: () => null, editDecision: currentEditDecision,
    handover: { refresh: refreshText, gaps: (run) => resumeGaps(run.runId), warmup: warmupText, fresh: freshPrompt, relay: relayText, final: finalText, workerGap: () => null, carryOffer: () => null, carryAnswer: () => null },
    seedState: currentSeedState, recapState: currentRecapState, eventsHint: 'update TODO.md',
    workerPause: (run, w, o = {}) => (o.why ? workerRestartText(run, w, o.why) : workerPauseText(run, w)),
    sessionFlags: {},
    runView: (run) => ({ todoText: readTodo(run) }), ownerAction: () => ({ error: 'no such action' }),
    stateRefs: { run: () => null, worker: () => null, listNote: null }, panes: () => null,
  };
  const methods = createMethods({ dataHome, coreRoot });
  methods.register(CURRENT);
  methods.loadOwn({ dataHome, coreRoot });
  const methodOf = (runOrName) => methods.of(runOrName);
  const HOOK_SCRIPT = path.join(coreRoot, 'lib', 'orchestration-hook.js');
  const runDirs = new Map();       // runId -> runDir (rebuilt from stamps on miss)
  const volatile = new Map();      // session name -> { agents, reported, nudged, nudges, left (0 | 1 blocked | 2 told), stopping }
  // agy sessions' turn boundaries (src/agy-session.js) are answered as hooks.
  if (typeof mgr.setAgyHookHandler === 'function') mgr.setAgyHookHandler((id, input) => handleHook(id, input));
  const pushTimers = new Map();    // runId -> timeout
  const pendingAsks = new Map();   // dedupe key -> Promise
  const relayTimers = new Map();   // worker name -> pause fallback timeout
  const valveTimers = new Map();   // runId -> quiet-event safety valve timeout (run.quietValve is the state)
  const refreshTimers = new Map(); // runId -> the refresh timeout (run.refreshing is the state)
  const restartTimers = new Map(); // `${runId}:${workerId}` -> a worker restart's timeout (the pause entry is the state)
  // This server process: a worker started in it carries it (w.boot), so one
  // from an earlier process that has not come back still holds its slot.
  const BOOT = crypto.randomBytes(4).toString('hex');
  let askSeq = 0;
  // Remote workers (registerHostProvider): the one provider, the launches
  // waiting for it in this process (`${runId}/${workerId}`), and the remote
  // members' tabs (tabId -> { runId, workerId }) for their exit.
  let hostProvider = null;
  const remoteLaunches = new Set();
  const remoteTabs = new Map();
  // Mirror runs (openMirrorRun): runId -> the add-on's deliver(msg), set at
  // every open (the index on disk maps key -> run).
  const mirrorDeliver = new Map();

  // --- Ask (the dashboard form, shared with /api/ask) ---

  // Broadcast a form and wait for the answer. The entry keeps the broadcast so a
  // dashboard that (re)connects while it is pending gets it again (dashboard-ws).
  // `instanceId`: the asking session's; an orchestrator's pending form holds
  // its auto-refresh, and the owner's answer goes to the run's owner log.
  function askUser({ formData = {}, questions = [], ctx = null, title = null, cwd = null, tabId = null, instanceId = null, onPending } = {}) {
    const askId = `ask-${Date.now()}-${++askSeq}`;
    // The dashboard renders a form from formData.questions (the MCP ask tool
    // sends them there); a caller may pass them separately.
    if (!formData.questions) formData = { ...formData, questions };
    const message = {
      type: 'ask:question',
      askId,
      toolUseIds: [askId],
      forms: [{ toolUseId: askId, formData, questions }],
      title,
      cwd,
      ...(tabId ? { tabId } : {}),
    };
    const promise = new Promise((resolve, reject) => {
      pendingQuestions.set(askId, { formData, questions, resolve, reject, ctx, message, ...(instanceId ? { instanceId } : {}) });
    }).then((answer) => { if (instanceId) noteFormAnswer(instanceId, formData.questions, answer); return answer; })
      .finally(() => pendingQuestions.delete(askId));
    if (onPending) onPending(askId);
    broadcaster.broadcast(message);
    return promise;
  }

  const ENGINE_LABELS = { cli: 'CLI terminal', sdk: 'Agent SDK panel' };
  const AUTH_LABELS = { apikey: 'API key', subscription: 'Claude subscription' };
  // The orchestrator's own model, picked in the New CLI dialog. Workers get
  // theirs from the orchestrator's launch_cli calls.
  const ORCHESTRATOR_MODELS = [
    { value: 'opus[1m]', label: 'Opus', detail: '1M context' },
    { value: 'fable[1m]', label: 'Fable', detail: '1M context' },
  ];
  const MODEL_FAMILIES = ['fable', 'opus', 'sonnet', 'haiku'];

  // The agy sign-in state as last probed (agy-auth's cached answer; never a
  // new probe here): signed-in | signed-out | keyring-locked | not-installed |
  // unknown, or null when nothing probed yet.
  // The ids of the last `agy models` probe (cached; never starts one), or null.
  function agyLiveIds() {
    try { return (agyAuthStatus || agyAuth.authStatus).peek?.()?.models || null; } catch { return null; }
  }

  function agyState() {
    if (!agyAuth.findAgyBin()) return 'not-installed';
    try { return (agyAuthStatus || agyAuth.authStatus).peek?.()?.state || null; } catch { return null; }
  }

  // The models a session's model family can be routed to (the proxy's tab
  // modelMap): usable, not retired. Only what the dialog shows, never a key.
  function remapTargets() {
    let list = [];
    try { list = modelCatalog() || []; } catch { list = []; }
    let providers = {};
    try {
      for (const p of require('./capabilities').listProviders(dataHome) || []) providers[p.key] = p.label;
    } catch { providers = {}; }
    return list
      .filter(m => m && m.name && m.usable && (m.lifecycle || 'current') !== 'retired')
      .map(m => ({
        name: m.name,
        label: m.label || m.name,
        providerKey: m.providerKey || null,
        providerLabel: providers[m.providerKey] || m.providerKey || null,
        contextWindow: Number(m.contextWindow) || null,
        inputCostPerMTok: typeof m.inputCostPerMTok === 'number' ? m.inputCostPerMTok : null,
        outputCostPerMTok: typeof m.outputCostPerMTok === 'number' ? m.outputCostPerMTok : null,
        lifecycle: m.lifecycle || 'current',
        retiresAt: m.retiresAt || null,
        isNew: !!m.isNew,
      }));
  }

  // A dialog's modelMap answer (an object, or its JSON) to a full tab modelMap,
  // or null when nothing is routed. Unknown families and targets that are not
  // usable now are dropped.
  function parseModelMap(value, targets) {
    if (typeof value === 'string') { try { value = JSON.parse(value); } catch { return null; } }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const usable = new Set(targets.map(t => t.name));
    const map = {};
    let any = false;
    for (const family of MODEL_FAMILIES) {
      const target = typeof value[family] === 'string' && usable.has(value[family]) ? value[family] : null;
      map[family] = target;
      if (target) any = true;
    }
    return any ? map : null;
  }

  // Ask what is still open — the session type (a terminal's only: openCli
  // makes an SDK session an orchestrator), an SDK session's billing — in one
  // form. The engine is decided before (openCli), never asked. Billing is a
  // question only when both credentials exist; with one, the form names it and
  // the session is pinned to it. The form defaults to an orchestrator, on the
  // subscription.
  // formData.kind 'new-cli' (with formData.newCli) lets the dashboard draw its
  // own dialog, which also asks the orchestrator's model and an optional
  // routing of model families for the whole session or run; the questions are
  // the generic form's fallback.
  // Resolves { mode, engine, auth, model, modelMap } (the asked ones filled in;
  // auth null for a CLI terminal; model only for an orchestrator), plus
  // `method` when `askMethod` offered it, or null when cancelled.
  async function askMode({ cwd, title, mode = null, engine, auth = null, askMethod = false, method = null, askSecond = false, runsDir = null }) {
    const questions = [];
    let description = null;
    let onlyAuth = null;
    let billing = '';
    let authQuestion = null;
    const creds = claudeCredentials() || {};
    if (!auth && engine !== 'cli') {
      if (creds.apiKey && creds.subscription) {
        authQuestion = {
          id: 'auth', type: 'select', header: 'Billing',
          question: 'Bill the Agent SDK session to the API key or to your Claude subscription?',
          defaultValue: AUTH_LABELS.subscription,
          options: [
            { label: AUTH_LABELS.apikey, description: 'Per token, to the Anthropic API key on the Models page.' },
            { label: AUTH_LABELS.subscription, description: 'Your Claude Max/Pro plan, as a CLI terminal is.' },
          ],
        };
      } else {
        onlyAuth = creds.apiKey ? 'apikey' : creds.subscription ? 'subscription' : null;
        billing = onlyAuth
          ? `billed to the ${onlyAuth === 'apikey' ? 'Anthropic API key' : 'Claude subscription'} (the only Claude credential configured)`
          : 'needs a Claude credential: none is configured (an API key on the Models page, or Sign in to Claude in the dashboard header)';
        description = `Agent SDK panel, ${billing}.`;
      }
    }
    // The method is offered by the start modal only (openCli's askMethod) and
    // only where more than one is registered.
    const offerMethod = askMethod && methods.list().length > 1;
    if (!mode) {
      questions.push({
        id: 'mode', type: 'select', header: 'Session type',
        question: 'Open a simple CLI, or an orchestrator that delegates the work to worker CLIs?',
        defaultValue: 'Orchestrator CLI',
        options: [
          { label: 'Simple CLI', description: 'One Claude Code session, as usual.' },
          { label: 'Orchestrator CLI', description: `Plans and delegates to worker CLIs (up to ${DEFAULT_MAX_WORKERS} at once; adjustable in its header), tracks them in a TODO, never codes itself.` },
        ],
      });
    }
    if (authQuestion) questions.push(authQuestion);
    // An orchestrator may run on agy (neon): where agy has been seen (a probed
    // state other than not installed), the dialog is drawn for that choice
    // even with nothing else to ask.
    const agy = agyState();
    const offerAgy = mode !== 'simple' && !!agy && agy !== 'not-installed';
    // Nothing to ask: the mode was given, a terminal or one credential.
    if (!questions.length && !offerAgy && !offerMethod) return { mode, engine, auth: auth || onlyAuth, model: null, modelMap: null };
    // A manual start in a directory that already has a running session also
    // offers it (`newCli.running`); only a form drawn anyway gets it.
    const running = askSecond ? runningInDir(cwd) : [];
    // A method may offer to carry an earlier run's open work (handover.carryOffer): the first offer, asked only
    // of the form that offers the method; the answer counts only when that method is the one chosen.
    let offer = null;
    if (offerMethod) {
      const api = runsDir ? { ...methodApi, earlierRuns: (a) => methodApi.earlierRuns(a && a.runDir ? a : { ...a, runsDir }) } : methodApi;
      for (const m of methods.list()) {
        let o = null;
        try { o = m.handover.carryOffer(cwd, api); } catch { o = null; }
        if (o) { offer = { method: m.name, from: o.from, question: o.question }; break; }
      }
    }
    const targets = remapTargets();
    let defaultModel = 'opus';
    try { defaultModel = require('./capabilities').getCliModelPref(dataHome) || 'opus'; } catch { /* the fallback */ }
    const newCli = {
      given: { mode, engine, auth },
      credentials: { apiKey: !!creds.apiKey, subscription: !!creds.subscription },
      onlyAuth,
      maxWorkers: DEFAULT_MAX_WORKERS,
      defaultModel,
      orchestratorModels: ORCHESTRATOR_MODELS.map(m => ({ ...m, available: !!(creds.apiKey || creds.subscription) || engine === 'cli' })),
      orchestratorModel: ORCHESTRATOR_MODELS[0].value,
      // neon: the orchestrator on agy, Google AI subscription only; `state` is
      // the agy sign-in state (start is blocked unless signed-in).
      agyOrchestrator: { ...AGY_ORCHESTRATOR, state: agy || 'unknown' },
      families: MODEL_FAMILIES,
      remapTargets: targets,
      labels: { engine: ENGINE_LABELS, auth: AUTH_LABELS, mode: { simple: 'Simple CLI', orchestrator: 'Orchestrator CLI' } },
      ...(offerMethod ? { methods: methods.list().map(({ name, label, detail, oneSessionKind }) => ({ name, label, detail, oneSessionKind })), method } : {}),
      ...(running.length ? { running } : {}),
      ...(offer ? { carryOver: offer } : {}),
    };
    let answer;
    try {
      answer = await askUser({
        formData: { kind: 'new-cli', newCli, title: 'New CLI', submitLabel: 'Open', cancelLabel: 'Cancel', ...(description ? { description } : {}) },
        questions,
        title: title || 'New CLI',
        cwd,
      });
    } catch { return null; }
    if (!Array.isArray(answer) || answer.some(a => a?.id === '_cancelled')) return null;
    // The second start: a running session of the list is opened instead (the other answers do not matter); 'separate' starts a new one.
    const second = answer.find(a => a?.id === 'second')?.answer;
    if (typeof second === 'string' && running.some(r => r.tabId === second) && mgr.sessions.get(second)?.running) return { open: second };
    const separate = second === 'separate';
    // B1: the picked method; one that has a single session kind needs no mode answer.
    let chosen = null;
    if (offerMethod) {
      const picked = answer.find(a => a?.id === 'method')?.answer;
      chosen = (picked && methodOf(picked)) || methodOf(method);
      if (chosen?.oneSessionKind) mode = 'orchestrator';
    }
    const carried = answer.find(a => a?.id === 'carryOver')?.answer;
    const carryOver = offer && chosen?.name === offer.method && (carried === 'yes' || carried === 'no') ? { from: offer.from, answer: carried } : null;
    if (!mode) {
      const value = String(answer.find(a => a?.id === 'mode')?.answer || '');
      if (/orchestrat/i.test(value)) mode = 'orchestrator';
      else if (/simple/i.test(value)) mode = 'simple';
      else return null;
    }
    if (engine === 'sdk' && !auth) {
      // Unanswered falls back to the form's default, the subscription.
      if (!authQuestion) auth = onlyAuth;
      else auth = /api key/i.test(String(answer.find(a => a?.id === 'auth')?.answer || '')) ? 'apikey' : 'subscription';
    }
    // Only an offered orchestrator model counts; unanswered keeps the default
    // pin (the global CLI model).
    const picked = String(answer.find(a => a?.id === 'model')?.answer || '');
    const model = mode === 'orchestrator' && (ORCHESTRATOR_MODELS.some(m => m.value === picked) || picked === AGY_ORCHESTRATOR.value) ? picked : null;
    const modelMap = parseModelMap(answer.find(a => a?.id === 'modelMap')?.answer, targets);
    return { mode, engine, auth: engine === 'sdk' ? auth : null, model, modelMap, ...(offerMethod && chosen ? { method: chosen.name } : {}), ...(carryOver ? { carryOver } : {}), ...(separate ? { separate: true } : {}) };
  }

  // The running sessions of the launch directory of `cwd` that a second start
  // may open instead: not hidden, not a worker, not an add-on tab.
  // The same defaults as createMethods uses for the launch directory.
  const launchDirOpts = { appsDir: process.env.VISTACLAIR_APPS_DIR || path.join(coreRoot, 'vistaclair-apps'), worktreesDir: path.join(dataHome, 'data', 'worktrees'), coreRoot };
  function runningInDir(cwd) {
    const dir = launchDirOf(cwd, launchDirOpts);
    if (!dir) return [];
    const out = [];
    for (const [tabId, s] of mgr.sessions) {
      if (!s?.running || s.hidden || s.external) continue;
      const stamp = stampOf(s);
      if (stamp?.role === 'worker') continue;
      const there = launchDirOf(s.cwd, launchDirOpts);
      if (!there || there !== dir) continue;
      out.push({ tabId, title: s.title || tabId, kind: stamp?.role === 'orchestrator' ? 'orchestrator' : 'simple', engine: s.getSettings?.().engine || 'cli' });
    }
    return out;
  }

  // The launch directory `abs` lies in when it is not the run's own and a
  // session of another run (or of none) runs there: { dir, sessions: [title] }, else null.
  // Worktrees and the data directory belong to no launch directory. Inside the apps
  // directory or the repo, abs's launch directory is launchDirOf(abs); elsewhere the
  // deepest one (the run's own or a running session's) that holds it.
  function busyLaunchDir(run, abs) {
    if (isInside(abs, launchDirOpts.worktreesDir) || isInside(abs, path.join(dataHome, 'data'))) return null;
    const own = launchDirOf(run.root, launchDirOpts);
    const byDir = new Map();
    for (const [tabId, s] of mgr.sessions) {
      if (!s?.running || s.hidden || s.external) continue;
      if (stampOf(s)?.runId === run.runId) continue;
      const d = launchDirOf(s.cwd, launchDirOpts);
      if (!d) continue;
      if (!byDir.has(d)) byDir.set(d, []);
      byDir.get(d).push(s.title || tabId);
    }
    const known = isInside(abs, launchDirOpts.appsDir) || isInside(abs, coreRoot);
    const dir = known ? launchDirOf(abs, launchDirOpts)
      : [own, ...byDir.keys()].filter(d => d && isInside(abs, d)).sort((a, b) => b.length - a.length)[0];
    if (!dir || dir === own || !byDir.has(dir)) return null;
    return { dir, sessions: byDir.get(dir) };
  }

  // --- Runs ---

  function runFile(runDir) { return path.join(runDir, 'run.json'); }

  function loadRun(runDir) {
    const run = readJsonOr(runFile(runDir), null);
    if (run) runDirs.set(run.runId, runDir);
    if (run?.workers?.some(w => w.landing || lostLanding(run, w))) recoverLandings(run);
    if (run?.workers?.some(w => lostLaunch(run, w))) recoverRemote(run);
    // After a restart the valve's timer is gone; its due time is in run.json.
    if (run?.quietValve && !run.quietValve.fired) armValve(run);
    return run;
  }

  function saveRun(run) {
    writeJsonAtomic(runFile(run.runDir), run);
    broadcaster.broadcast({ type: 'orchestration:run', runId: run.runId });
  }

  function findRunDir(runId) {
    if (runDirs.has(runId)) return runDirs.get(runId);
    for (const s of mgr.sessions.values()) {
      const st = s.getSettings?.().orchestration;
      if (st?.runId === runId && st.runDir) { runDirs.set(runId, st.runDir); return st.runDir; }
    }
    // A paused run has no live session: its members' saved entries know it.
    for (const e of savedEntries()) {
      const st = e.settings?.orchestration;
      if (st?.runId === runId && st.runDir) { runDirs.set(runId, st.runDir); return st.runDir; }
    }
    // A mirror run without members yet.
    const m = Object.values(readJsonOr(mirrorIndexFile(), {})).find(x => x?.runId === runId);
    if (m?.runDir && fs.existsSync(runFile(m.runDir))) { runDirs.set(runId, m.runDir); return m.runDir; }
    return null;
  }

  function savedEntries() {
    return typeof mgr.listSaved === 'function' ? mgr.listSaved() : [];
  }

  // The newest saved session of a run member.
  function savedMember(run, pred) {
    return savedEntries().find(e => {
      const st = e.settings?.orchestration;
      return st?.runId === run.runId && pred(st);
    }) || null;
  }

  function getRun(runId) {
    const dir = findRunDir(runId);
    return dir ? loadRun(dir) : null;
  }

  function stampOf(session) {
    return session?.getSettings?.().orchestration || null;
  }

  // Live sessions carrying a stamp, by stamp — never by tab id: core restores a
  // tab under a fresh `tab-<boot>-N`.
  function findByStamp(pred) {
    const out = [];
    for (const [tabId, s] of mgr.sessions) {
      const st = stampOf(s);
      if (st && pred(st)) out.push({ tabId, session: s, stamp: st });
    }
    return out;
  }

  function workerSession(run, workerId) {
    return findByStamp(st => st.runId === run.runId && st.role === 'worker' && st.workerId === workerId)[0] || null;
  }

  function orchestratorSession(run) {
    return findByStamp(st => st.runId === run.runId && st.role === 'orchestrator')[0] || null;
  }

  function vol(name) {
    let v = volatile.get(name);
    if (!v) { v = { agents: 0, reported: false, nudged: false, nudges: 0, left: 0 }; volatile.set(name, v); }
    return v;
  }

  // Keep a run directory that sits inside a git checkout out of `git status`
  // without touching a tracked file: .git/info/exclude is local to the clone.
  function excludeFromGit(runsDir) {
    const top = gitToplevel(runsDir);
    if (!top) return;
    try { git(top, ['check-ignore', '-q', runsDir]); return; } catch {}
    try {
      const excludeFile = path.resolve(top, git(top, ['rev-parse', '--git-path', 'info/exclude']));
      const pattern = '/' + path.relative(top, runsDir).split(path.sep).join('/') + '/';
      const current = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
      if (!current.split('\n').includes(pattern)) {
        fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
        fs.appendFileSync(excludeFile, (current && !current.endsWith('\n') ? '\n' : '') + pattern + '\n');
      }
    } catch {}
  }

  // A session's --settings file: the caller's own settings file (Pro's
  // read-ledger hooks) merged with the orchestration hooks.
  // `worker` (a worker's run record, workers only): a run worker does not
  // auto-fetch the claude.ai cloud connectors (the Docs connector's tools and
  // instructions are in every first request); launch_cli `connectors: true`
  // keeps them. The orchestrator and non-run sessions are unchanged.
  function writeSessionSettings(run, name, baseSettingsFile, { worker } = {}) {
    const base = baseSettingsFile ? readJsonOr(baseSettingsFile, {}) : {};
    const hooks = { ...(base.hooks || {}) };
    const command = `node ${JSON.stringify(HOOK_SCRIPT)}`;
    for (const ev of HOOK_EVENTS) {
      hooks[ev] = [...(hooks[ev] || []), { matcher: '', hooks: [{ type: 'command', command, timeout: 10 }] }];
    }
    const settings = { ...base, hooks, crossSessionInbound: 'accept' };
    if (worker && !worker.connectors) settings.disableClaudeAiConnectors = true;
    const dir = path.join(run.runDir, 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${name}.json`);
    writeJsonAtomic(file, settings);
    return file;
  }

  // Create a run and return the settings that make a launch its orchestrator.
  // `settings` is the caller's own launch settings: its system prompt, settings
  // file and stamps become the base every worker inherits.
  // The runs directory a start in `cwd` uses (prepareRun, and the earlier runs the carry-over offers).
  function runsDirFor(cwd, runsDir) {
    return realpathOr(runsDir || path.join(realpathOr(cwd), '.orchestrator'));
  }

  function prepareRun({ cwd, runsDir, isolation, maxBudgetUsd, engine, auth, orchestratorEngine = null, settings = {}, method = null }) {
    const root = realpathOr(cwd);
    const runId = crypto.randomBytes(3).toString('hex');
    const dir = runsDirFor(cwd, runsDir);
    const runDir = path.join(dir, runId);
    fs.mkdirSync(runDir, { recursive: true });
    excludeFromGit(dir);

    // sessionDir is per session, never inherited; sessionsRoot (the caller's
    // choice of where folders live) is, through the stamps.
    const { appendSystemPrompt, workerAppendSystemPrompt, settingsFile, name: _n, orchestration: _o, model: _m, sessionDir: _d, engine: _e, auth: _a, ...stamps } = settings;
    const sessionsRoot = settings.sessionsRoot || path.join(dataHome, 'data', 'sessions');
    const orchestrator = `orch-${runId}`;
    const run = {
      runId,
      runDir,
      root,
      orchestrator,
      orchestratorDir: path.join(sessionsRoot, orchestrator),
      sessionsRoot,
      isolation: isolation || (gitToplevel(root) ? 'worktree' : 'none'),
      engine: (engine || settings.engine) === 'sdk' ? 'sdk' : 'cli',
      auth: null,
      // The orchestrator's model, for a refresh or a fresh start (orchestratorSettings).
      orchestratorModel: settings.model || null,
      // 'agy': the orchestrator runs on agy (neon); run.engine stays its workers' engine.
      ...(orchestratorEngine === 'agy' ? { orchestratorEngine: 'agy' } : {}),
      // The session method (absent = the method runs had before there were methods: methods.stampOf).
      ...(methods.stampOf(method) ? { method } : {}),
      maxBudgetUsd: maxBudgetUsd || null,
      base: { appendSystemPrompt: appendSystemPrompt || '', ...(typeof workerAppendSystemPrompt === 'string' && workerAppendSystemPrompt ? { workerAppendSystemPrompt } : {}), settingsFile: settingsFile || null, stamps },
      createdAt: new Date().toISOString(),
      request: null,
      closed: false,
      busy: false,
      pausing: null,
      paused: null,
      compactions: 0,
      workerSeq: 0,
      workers: [],
      events: [],
      delivered: 0,
    };
    if (run.engine === 'sdk') run.auth = auth || settings.auth || null;
    const flags = methodOf(run).sessionFlags;
    if (flags.folderNotes === false) fs.mkdirSync(run.orchestratorDir, { recursive: true });
    else folders.ensureFolder(run.orchestratorDir, `Orchestration run ${runId}`);
    saveRun(run);
    runDirs.set(runId, runDir);

    const card = methodOf(run).orchestratorCard(run, cardOpts(run));
    // `settings` still carries workerAppendSystemPrompt: the launch drops it
    // (the orchestrator and a plain session never get the lean prompt).
    const { workerAppendSystemPrompt: _w, ...rest } = settings;
    return {
      ...rest,
      engine: run.engine,
      ...authOf(run),
      name: run.orchestrator,
      sessionDir: run.orchestratorDir,
      orchestration: { runId, role: 'orchestrator', runDir },
      appendSystemPrompt: appendSystemPrompt ? `${appendSystemPrompt}\n\n${card}` : card,
      settingsFile: writeSessionSettings(run, run.orchestrator, settingsFile),
      ...flags,
      ...agyOrchestratorOf(run),
    };
  }

  // What an orchestrator's card is drawn from (the current card reads hosts and agyModels).
  function cardOpts(run) {
    return { hosts: hostList(), agyModels: agyLiveIds(), maxWorkers: maxWorkersOf(run), workerModels: WORKER_MODELS };
  }

  // An agy orchestrator's launch settings over the Claude ones: the engine,
  // its model, the hook policy (the edit fence), the context budget, and the
  // card's agy note. It has no Claude billing: agy runs on the subscription.
  function agyOrchestratorOf(run) {
    if (run.orchestratorEngine !== 'agy') return {};
    const method = methodOf(run);
    const card = method.orchestratorCard(run, cardOpts(run));
    const base = run.base?.appendSystemPrompt;
    return {
      engine: 'agy', auth: undefined, model: run.orchestratorModel || NEON_MODEL,
      appendSystemPrompt: `${base ? `${base}\n\n` : ''}${card}\n\n${method.agyOrchestrator(run)}`,
      agyPolicy: agyOrchestratorPolicy(run), agyContextLimit: AGY_ORCH_CONTEXT, agyRoleOnResume: true,
    };
  }

  // Where the orchestrator session runs: an agy one in its session folder (its
  // .agents config is per session, and the project checkout stays untouched),
  // a Claude one in the run root.
  function orchestratorCwd(run) {
    return run.orchestratorEngine === 'agy' ? orchestratorDir(run) : run.root;
  }

  // A run's billing as launch settings: an SDK run's members carry it.
  function authOf(run) {
    return run.engine === 'sdk' && run.auth ? { auth: run.auth } : {};
  }

  // --- openCli: the one user-facing "new CLI" entry ---

  async function openCli(opts = {}) {
    let mode = opts.mode === 'simple' || opts.mode === 'orchestrator' ? opts.mode : null;
    // Unnamed, the engine is the Agent SDK panel unless the fallback pref says
    // terminal; a caller (a resume, Pro) may still name either.
    const given = opts.engine || opts.settings?.engine;
    const engine = given === 'cli' || given === 'sdk' ? given : newSessionEngine() === 'terminal' ? 'cli' : 'sdk';
    const givenAuth = opts.auth || opts.settings?.auth;
    let auth = givenAuth === 'apikey' || givenAuth === 'subscription' ? givenAuth : null;
    // A caller may name the orchestrator's model neon (agy) without the dialog.
    let model = opts.model === AGY_ORCHESTRATOR.value ? opts.model : null;
    let modelMap = null;
    // B1: this start's method — named by the caller, else the one remembered for its directory.
    let method = (opts.method && methodOf(opts.method) ? opts.method : null) || methods.remembered(opts.cwd);
    // The start modal offers the method (callers that pass askMethod: cli:open, an app's Change); an explicit simple session has no run.
    const askMethod = opts.askMethod === true && mode !== 'simple' && methods.list().length > 1;
    if (!mode && !askMethod && methodOf(method)?.oneSessionKind) mode = 'orchestrator';
    // An Agent SDK session is an orchestrator: only a terminal asks Simple /
    // Orchestrator. That holds for a caller asking a resume too (Pro's app
    // Change): the role starts a fresh transcript, so the resume is dropped;
    // an explicit 'simple' keeps it.
    if (!mode && engine === 'sdk') mode = 'orchestrator';
    // A manual start (askMethod) in a directory with a running session asks whether to open that one (setting secondStartAsk).
    const askSecond = opts.askMethod === true && prefs.get('secondStartAsk') === true;
    let separate = false;
    let carryOver = null;
    if (!mode || (engine === 'sdk' && !auth) || askMethod) {
      // One pending question per target: a double click joins the open ask.
      const key = opts.tabId || `cwd:${opts.cwd}`;
      if (!pendingAsks.has(key)) {
        pendingAsks.set(key, askMode({ cwd: opts.cwd, title: opts.title, mode, engine, auth, askMethod, method, askSecond, runsDir: opts.runsDir }).finally(() => pendingAsks.delete(key)));
      } else {
        return { cancelled: true, duplicate: true };
      }
      const picked = await pendingAsks.get(key);
      if (!picked) return { cancelled: true };
      if (picked.open) return { tabId: picked.open, existing: true };   // nothing launched, remembered or resized
      separate = picked.separate === true;
      ({ mode, auth } = picked);
      model = picked.model || model;
      modelMap = picked.modelMap || null;
      carryOver = picked.carryOver || null;
      if (askMethod && picked.method) { method = picked.method; methods.remember(opts.cwd, method); }
    }
    if (engine !== 'sdk') auth = null;
    // 'Separate': the fixed tab is a running session, so this start gets a fresh tab.
    const tabId = (separate && opts.tabId && mgr.sessions.get(opts.tabId)?.running) ? mgr.nextTabId() : opts.tabId || mgr.nextTabId();
    const { auth: _a, ...callerSettings } = opts.settings || {};
    // The dialog's picks: the routing covers the session, and a run's members
    // through the stamps; the model is the orchestrator's alone (prepareRun
    // keeps it off the stamps, on the run).
    if (modelMap) callerSettings.modelMap = modelMap;
    if (model === AGY_ORCHESTRATOR.value && mode !== 'orchestrator') model = null;   // neon is an orchestrator's only
    const agyOrch = mode === 'orchestrator' && model === AGY_ORCHESTRATOR.value;
    if (agyOrch && !agyAuth.findAgyBin()) throw new Error('agy (the Antigravity CLI) is not installed on this machine: pick a Claude orchestrator');
    if (model) callerSettings.model = agyOrch ? NEON_MODEL : model;
    let afterLaunch = null;   // the owner's prompt, submitted after a carry-over text that goes first
    let carryAfter = null;    // a carry-over text delivered after a prompt that does not auto-submit
    const launch = {
      cwd: opts.cwd, cols: opts.cols, rows: opts.rows, title: opts.title,
      settings: { ...callerSettings, engine, ...(auth ? { auth } : {}) }, hidden: opts.hidden, autoMemory: opts.autoMemory,
      prompt: opts.prompt, autoSubmit: opts.autoSubmit, spawnOpts: opts.spawnOpts,
      // A simple session's own git worktree (src/cli-isolation.js); an
      // orchestrator's isolation is its run's (prepareRun).
      ...(mode !== 'orchestrator' && opts.isolation === 'worktree' ? { isolation: 'worktree', landOnClose: opts.landOnClose === true } : {}),
    };
    // The lean worker prompt is for a run's workers only: a simple session never has it.
    if (mode !== 'orchestrator') delete launch.settings.workerAppendSystemPrompt;
    if (mode === 'orchestrator') {
      launch.settings = prepareRun({
        cwd: opts.cwd, runsDir: opts.runsDir, isolation: opts.isolation,
        maxBudgetUsd: opts.maxBudgetUsd, engine, auth, settings: callerSettings,
        orchestratorEngine: agyOrch ? 'agy' : null, method,
      });
      const run = loadRun(launch.settings.orchestration.runDir);
      // The owner's answer to the carry-over question, as a platform message (never as the owner's own).
      const carry = carryOver && run ? methodOf(run).handover.carryAnswer(run, { ...carryOver, withPrompt: !!launch.prompt }, methodApi) : null;
      if (carry) {
        if (launch.prompt && launch.autoSubmit) { afterLaunch = launch.prompt; launch.prompt = carry; launch.promptFrom = 'vistaclair'; }
        else if (launch.prompt) carryAfter = carry;
        else { launch.prompt = carry; launch.promptFrom = 'vistaclair'; launch.autoSubmit = true; }
      }
      if (agyOrch) launch.cwd = launch.settings.sessionDir;
      launch.spawnOpts = {};   // a fresh transcript: never resume a plain session into the role
      launch.hidden = false;
    }
    if (opts.beforeLaunch) opts.beforeLaunch(tabId);
    mgr.launchSession(tabId, launch);
    // The owner's own prompt follows the carry-over text; a prompt that does not submit stays as it is and the text goes in after the launch.
    if (afterLaunch) mgr.get(tabId)?.submit(afterLaunch);
    if (carryAfter) mgr.get(tabId)?.submit(carryAfter, { from: 'vistaclair' });
    return { tabId, mode, engine, auth, ...(mode === 'orchestrator' ? { method } : {}), ...(model ? { model } : {}), ...(agyOrch ? { orchestratorEngine: 'agy' } : {}), ...(modelMap ? { modelMap } : {}) };
  }

  // --- Workers ---

  function runningWorkers(run) {
    return run.workers.filter(w => workerSession(run, w.id)?.session.running);
  }

  function callerRun(instanceId, role) {
    const session = mgr.getByInstanceId(instanceId);
    const stamp = stampOf(session);
    if (!stamp || (role && stamp.role !== role)) {
      throw new Error(role === 'orchestrator' ? 'only an orchestrator session can do this' : 'not an orchestration session');
    }
    const run = loadRun(stamp.runDir);
    if (!run) throw new Error(`run ${stamp.runId} not found`);
    return { session, stamp, run };
  }

  // A full run names the running workers that are finished, so the
  // orchestrator closes one rather than pushing unrelated work into it.
  function assertCapacity(run) {
    const running = [...runningWorkers(run), ...run.workers.filter(w => w.remote && remoteHoldsSlot(run, w))];
    const limit = maxWorkersOf(run);
    if (running.length >= limit) {
      const available = running.filter(w => workerAvailable(run, w));
      const hint = available.length
        ? `Finished and idle, available to close: ${available.map(w => `${w.name} (last report: ${w.lastReport.status})`).join(', ')}. Close one you will not reuse with close_worker, or send a follow-up with SendMessage to one that worked on the same area.`
        : 'None of them is finished: send a follow-up with SendMessage to one that works on the same area, or wait for a report or an exit event.';
      throw new Error(`${running.length} workers are running and the run's worker limit is ${limit} (${running.map(w => w.name).join(', ')}). ${hint}`);
    }
  }

  // launch_cli: a worker starts at once when a slot is free, its `after`
  // workers are finished and no ready queued launch is ahead of it; else it is
  // queued in run.json (pumpQueue starts it), and the result says so.
  function launchWorker(instanceId, args = {}) {
    const { run } = callerRun(instanceId, 'orchestrator');
    if (run.pausing) throw new Error('this run is being paused: launch nothing new');
    // The run's method may take its own launch fields (a row of a domain); it
    // writes them only once the launch has passed every check (commit).
    const fields = methodOf(run).launchFields(run, args, methodApi);
    if (fields) args = fields.args;
    if (typeof args.title !== 'string' || !args.title.trim()) throw new Error('title is required: a short name for the worker (part of its address)');
    if (typeof args.task !== 'string' || !args.task.trim()) throw new Error('task is required: the complete brief, non-empty');
    agyLaunchModel(args, agyLiveIds());   // refuses a name that is no worker model up front
    const paused = run.workers.filter(w => w.paused);
    if (paused.length) {
      throw new Error(`paused workers must be resumed (resume_worker) before new ones are launched: ${paused.map(w => w.name).join(', ')}`);
    }
    const spec = launchSpec(run, args);
    const queue = run.queue || [];
    const startsNow = freeSlots(run) > 0 && depsMet(run, spec) && !queue.some(e => depsMet(run, e));
    if (fields) spec.method = fields.commit({ queued: !startsNow, after: spec.after || [] });
    // No area: overlaps cannot be detected. It is launched, with a warning.
    const warn = (r) => {
      if (fields && fields.note) r = { ...r, note: r.note ? `${r.note} ${fields.note}` : fields.note };
      if (spec.engine === 'agy') {
        const ignored = ['profile', 'connectors', 'skills'].filter(k => args[k] !== undefined && args[k] !== null);
        if (ignored.length) r = { ...r, note: `${r.note ? `${r.note} ` : ''}${ignored.join(', ')} ${ignored.length > 1 ? 'have' : 'has'} no effect on an agy worker.` };
      }
      if (spec.host || spec.area) return r;
      const w = 'no area given, so its overlaps with other workers cannot be detected: pass area (the files or globs it will change) at launch';
      return { ...r, note: r.note ? `${r.note} Also: ${w}.` : `${w}.` };
    };
    if (startsNow) {
      try { return warn(startWorker(run, spec)); } catch (e) { launchDropped(run, spec); throw e; }
    }
    try { checkQueued(run, spec); } catch (e) { launchDropped(run, spec); throw e; }
    const entry = { id: `q${(run.queueSeq = (run.queueSeq || 0) + 1)}`, ...spec, at: new Date().toISOString() };
    run.queue = [...queue, entry];
    run.closed = false;    // an ended run is reopened by new work
    saveRun(run);
    const mine = pumpQueue(run.runDir, { silent: entry.id }).find(s => s.entry.id === entry.id);
    if (mine?.error) { launchDropped(run, entry); throw mine.error; }
    if (mine) {
      return warn({
        ...mine.result,
        ...(mine.autoClosed ? { autoClosed: mine.autoClosed, closeNote: `the run was full: ${mine.autoClosed} (idle, done, landed, clean) was closed to free its slot; resume_worker brings it back` } : {}),
      });
    }
    const fresh = loadRun(run.runDir);
    const q = queueList(fresh).find(e => e.id === entry.id);
    if (!q) return { queued: false, id: entry.id, note: 'it was not started: see the run events' };
    const available = runningWorkers(fresh).filter(w => workerAvailable(fresh, w));
    return warn({
      queued: true, id: q.id, position: q.position, waitingFor: q.waitingFor,
      note: `queued: it starts when ${q.waitingFor.join(' and ')}. cancel_launch({ id: "${q.id}" }) drops it.${available.length && q.waitingFor.includes('a free slot') ? ` Finished and idle, available to close: ${available.map(w => `${w.name} (last report: ${w.lastReport.status})`).join(', ')}.` : ''}`,
    });
  }

  // A launch's checked parameters, as a queue entry keeps them (cwd resolved,
  // `after` as worker ids). Throws, having changed nothing.
  function launchSpec(run, { title, task, cwd, isolation, model, tools, area, after, host, app, closeWhenDone, profile, connectors, skills, engine } = {}) {
    title = cleanTitle(title);
    const agyModel = agyLaunchModel({ engine, model, host, isolation }, agyLiveIds());
    if (agyModel && !geminiAllowed(run)) throw new Error(GEMINI_OFF);
    if (agyModel) model = agyModel;
    if (host !== undefined && host !== null && host !== '') return remoteSpec(run, { title, task, host, app, cwd, isolation, area, tools, model, after, closeWhenDone, profile, connectors, skills });
    if (app !== undefined && app !== null && app !== '') throw new Error('app is for a remote worker (with host)');
    if (profile !== undefined && profile !== null && profile !== 'lean' && profile !== 'full') throw new Error('profile must be "lean" or "full"');
    if (connectors !== undefined && connectors !== null && typeof connectors !== 'boolean') throw new Error('connectors must be true or false');
    if (skills !== undefined && skills !== null && typeof skills !== 'boolean') throw new Error('skills must be true or false');
    const target = realpathOr(cwd ? path.resolve(run.root, cwd) : run.root);
    if (!isInside(target, run.root)) throw new Error(`cwd must be inside the run root ${run.root}`);
    const spec = {
      title: title || '', task: String(task), cwd: target, isolation: isolation || run.isolation,
      ...(model ? { model } : {}), ...(agyModel ? { engine: 'agy' } : {}), ...(tools !== undefined ? { tools } : {}),
      ...(closeWhenDone === true ? { closeWhenDone: true } : {}),
      ...(profile === 'full' ? { profile: 'full' } : {}),
      ...(connectors === true ? { connectors: true } : {}),
      ...(skills === true ? { skills: true } : {}),
    };
    const areas = areaOf(area);
    if (areas) spec.area = areas;
    const deps = afterOf(run, after);
    if (deps.length) spec.after = deps;
    if (spec.isolation === 'worktree' && !gitToplevel(target)) throw new Error(`isolation "worktree" needs a git repository; ${target} is not in one`);
    if (agyModel) {
      if (spec.isolation !== 'worktree') throw new Error('an agy worker needs isolation "worktree": its .agents config lives in its own worktree (this run\'s default is none: pass isolation "worktree")');
      const tracked = agyConfig.trackedAgentsFiles(target);
      if (tracked.length) throw new Error(`an agy worker cannot run in this repo: it tracks ${tracked.join(', ')}`);
      if (!agyAuth.findAgyBin()) throw new Error('agy (the Antigravity CLI) is not installed on this machine: launch a Claude worker');
    }
    grantsOf(tools);
    return spec;
  }

  // A queued launch's tool packs are asked before it is queued, as the
  // worker it would be now (startWorker asks again when it starts).
  function checkQueued(run, spec) {
    if (spec.host) return;   // no tool packs: startRemote checks its host again
    const id = `w${run.workerSeq + 1}`;
    const grants = grantsOf(spec.tools);
    const probe = { id, name: `${run.orchestrator}-${id}-${slugify(spec.title)}`, title: spec.title || id, task: spec.task, cwd: spec.cwd, branch: null, worktree: null, ...(grants ? { grants } : {}), ...(spec.model ? { model: spec.model } : {}) };
    checkPacks(run, probe, { toolsGiven: spec.tools !== undefined });
  }

  // launch_cli `after`: addresses or ids of workers of this run, as ids; or the
  // id of a queued launch (q12), kept as it is until it starts (the worker it
  // becomes carries it as queueId; depWorker follows it).
  function afterOf(run, after) {
    if (after === undefined || after === null) return [];
    const list = Array.isArray(after) ? after : [after];
    if (list.some(a => typeof a !== 'string' || !a.trim())) throw new Error('after must be a list of worker addresses or ids');
    return [...new Set(list.map((a) => {
      const want = a.trim().replace(/\s+\[[^\]]*\]$/, '');
      const w = run.workers.find(x => x.name === want || x.id === want);
      if (w) return w.id;
      if (QUEUE_ID_RE.test(want)) {
        const started = run.workers.find(x => x.queueId === want);
        if (started) return started.id;
        if ((run.queue || []).some(e => e.id === want)) return want;
        throw new Error(`after: no queued launch ${want} in this run${run.queue?.length ? ` (queued: ${run.queue.map(e => e.id).join(', ')})` : ' (nothing is queued; it may have been cancelled)'}`);
      }
      const other = /^orch-([0-9a-f]{6})-/.exec(want);
      if (other && other[1] !== run.runId) throw new Error(`after: ${want} is a worker of run ${other[1]}, not of this run (${run.runId})`);
      throw new Error(`after: no worker ${want} in this run`);
    }))];
  }

  // A launch with a method record that will not start (cancelled, dropped from
  // the queue, or its start failed): the run's method hears it.
  function launchDropped(run, spec) {
    if (spec && spec.method) launchSaid(() => methodOf(run).launchState(run, spec.method, 'dropped', methodApi));
  }

  // A method's launchState never stops the launch path.
  function launchSaid(fn) {
    try { fn(); } catch (e) { console.error('[orchestration] launchState:', e.message); }
  }

  // Start a worker from a checked launch (launchSpec). Persists it before the spawn.
  function startWorker(run, spec) {
    if (spec.host) {
      const r = startRemote(run, spec);
      if (spec.method) launchSaid(() => methodOf(run).launchState(run, spec.method, 'started', methodApi));
      return r;
    }
    const { title, task, cwd: target, isolation: mode, model, tools, area } = spec;
    const id = `w${++run.workerSeq}`;
    const name = `${run.orchestrator}-${id}-${slugify(title)}`;
    const worker = {
      id, name, title: title || id, task: String(task), cwd: target, branch: null, worktree: null,
      sessionDir: path.join(run.sessionsRoot || path.join(dataHome, 'data', 'sessions'), name),
      launchedAt: new Date().toISOString(), exitedAt: null, lastReport: null, boot: BOOT,
      ...(model ? { model } : {}),
      ...(spec.engine === 'agy' ? { engine: 'agy' } : {}),
      ...(spec.queueId ? { queueId: spec.queueId } : {}),
      ...(spec.closeWhenDone ? { closeWhenDone: true } : {}),
      ...(spec.profile === 'full' ? { profile: 'full' } : {}),
      ...(spec.connectors === true ? { connectors: true } : {}),
      ...(spec.skills === true ? { skills: true } : {}),
      ...(spec.method ? { method: spec.method } : {}),
    };
    const grants = grantsOf(tools);
    if (grants) worker.grants = grants;
    if (area) worker.area = area;
    checkPacks(run, worker, { toolsGiven: tools !== undefined });

    if (mode === 'worktree') {
      const top = gitToplevel(target);
      if (!top) throw new Error(`isolation "worktree" needs a git repository; ${target} is not in one`);
      const branch = `orch/${run.runId}/${id}`;
      const wt = path.join(dataHome, 'data', 'worktrees', run.runId, id);
      fs.mkdirSync(path.dirname(wt), { recursive: true });
      git(top, ['worktree', 'add', '-b', branch, wt, 'HEAD']);
      worker.branch = branch;
      // The branch its landings merge into: the main checkout's at launch.
      worker.base = landing.currentBranch(top);
      worker.worktree = { path: wt, repo: top, ...linksOf(top, wt, target) };
      worker.cwd = path.join(wt, path.relative(top, target));
    }

    const overlaps = areaOverlaps(run, worker);
    run.workers.push(worker);
    run.closed = false;    // an ended run is reopened by new work
    saveRun(run);
    const tabId = spawnWorker(run, worker, methodOf(run).workerPrompt(run, worker, {}, methodApi));
    if (spec.method) launchSaid(() => methodOf(run).launchState(run, spec.method, 'started', methodApi));
    return {
      worker: name, tabId, cwd: worker.cwd, branch: worker.branch, folder: worker.sessionDir, model: mgr.sessions.get(tabId)?.getSettings().model || null,
      ...(overlaps.length ? {
        overlaps,
        note: `its area overlaps running workers' areas (${overlaps.map(o => `${o.worker}: ${o.paths.join(', ')}`).join('; ')}). It was launched: serialize them, or expect a conflict when the later one lands.`,
      } : {}),
    };
  }

  // --- Remote workers (ctx.orchestration.registerHostProvider) ---
  //
  // An add-on (Pro's peer-remote-host.js) provides other machines a worker can
  // run on. launch_cli({ host }) records the member like a local worker (w.host,
  // w.app, w.remote) in state pending-approval and calls provider.launch, which
  // resolves { tabId } of a registerExternalSession tab once the owner approved
  // the launch, or rejects with a .code (REMOTE_CODES). The outcome is a
  // "remote" event. The member's reports and messages come back through the
  // handle's deliver(); SendMessage goes to its tab's adapter.submit(text,
  // { from }); close_worker / end_run / deleteRun call provider.kill. It has no
  // worktree, folder or saved session here: nothing lands, a pause does not
  // reach it, resume_worker refuses it. Its record survives a restart; the
  // provider re-adopts its tab (rebound by tabId or by the tab's stamp).

  const REMOTE_CODES = new Set(['declined', 'refused', 'unavailable', 'invalid', 'failed', 'cancelled']);
  const REMOTE_STATUSES = new Set(['started', 'update', 'done', 'failed', 'blocked', 'paused']);
  const APP_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
  // The run's own app, when its stamps name one (Pro's change / workspace sessions).
  const RUN_APP_STAMPS = ['changeApp', 'workspaceApp'];
  const remoteKey = (run, w) => `${run.runId}/${w.id}`;

  // One provider at a time: a second registration replaces the first, whose
  // handle goes inert (deliver → false, unregister a no-op).
  function registerHostProvider(provider) {
    if (!provider || typeof provider.hosts !== 'function' || typeof provider.launch !== 'function' || typeof provider.kill !== 'function') {
      throw new Error('registerHostProvider needs { hosts, launch, kill } functions');
    }
    const entry = { hosts: provider.hosts, launch: provider.launch, kill: provider.kill };
    hostProvider = entry;
    return Object.freeze({
      deliver: (msg) => (hostProvider === entry ? deliverRemote(msg) : false),
      unregister: () => { if (hostProvider === entry) hostProvider = null; },
    });
  }

  // The provider's hosts, cleaned: [{ name, label, available, reason? }]; [] without one.
  function hostList() {
    if (!hostProvider) return [];
    let list;
    try { list = hostProvider.hosts(); } catch (e) { console.error('[orchestration] hosts():', e.message); return []; }
    if (!Array.isArray(list)) return [];
    return list.filter(h => h && typeof h.name === 'string' && h.name).slice(0, 50).map(h => ({
      name: h.name.slice(0, 100),
      label: typeof h.label === 'string' && h.label ? h.label.slice(0, 200) : h.name.slice(0, 100),
      available: h.available === true,
      ...(h.available !== true && h.reason ? { reason: clip(h.reason, 300) } : {}),
    }));
  }

  // `host` checked against hosts(): the host, or a throw naming the choices.
  function checkHost(host) {
    if (!hostProvider) throw new Error('remote workers need Pro\'s host provider: none is registered, so launch_cli takes no host');
    if (typeof host !== 'string' || !host.trim()) throw new Error('host must be a host name');
    const list = hostList();
    const h = list.find(x => x.name === host.trim());
    const names = list.length ? list.map(x => `${x.name}${x.available ? '' : ` (unavailable: ${x.reason || 'no reason given'})`}`).join(', ') : 'none';
    if (!h) throw new Error(`no host "${host}". Hosts: ${names}`);
    if (!h.available) throw new Error(`host "${h.name}" is unavailable: ${h.reason || 'no reason given'}`);
    return h;
  }

  function runApp(run) {
    const s = run.base?.stamps || {};
    return RUN_APP_STAMPS.map(k => s[k]).find(v => typeof v === 'string' && APP_RE.test(v)) || null;
  }

  // launch_cli with a host: the checked spec, or a throw having changed nothing.
  function remoteSpec(run, { title, task, host, app, cwd, isolation, area, tools, model, after, closeWhenDone, profile, connectors, skills }) {
    const h = checkHost(host);
    const no = (what, why) => { throw new Error(`${what}: ${why}; omit it for a remote worker`); };
    if (cwd !== undefined && cwd !== null && cwd !== '') no('cwd', 'a remote worker runs in its app\'s directory on its host');
    if (isolation !== undefined && isolation !== null && isolation !== 'none') no('isolation', 'a remote worker has no worktree on this machine');
    if (area !== undefined && area !== null) no('area', 'areas are compared between worktrees on this machine');
    if (tools !== undefined) no('tools', 'add-on tool grants are this machine\'s');
    if (closeWhenDone === true) no('closeWhenDone', 'a remote worker is closed with close_worker');
    if (profile !== undefined && profile !== null) no('profile', 'a remote worker has its own prompt');
    if (connectors !== undefined && connectors !== null) no('connectors', 'a remote worker has its own settings');
    if (skills !== undefined && skills !== null) no('skills', 'a remote worker has its own settings');
    const theApp = app === undefined || app === null || app === '' ? runApp(run) : String(app).trim();
    if (!theApp) throw new Error('app: name the app on the host this worker runs in (this run has none of its own)');
    if (!APP_RE.test(theApp)) throw new Error('app must be an app name ([a-z0-9-])');
    const spec = { title: title || '', task: String(task), host: h.name, app: theApp, ...(model ? { model } : {}) };
    const deps = afterOf(run, after);
    if (deps.length) spec.after = deps;
    return spec;
  }

  // Record the member and ask the provider. Returns at once; the outcome is an event.
  function startRemote(run, { title, task, host, app, model, queueId }) {
    checkHost(host);
    const id = `w${++run.workerSeq}`;
    const name = `${run.orchestrator}-${id}-${slugify(title)}`;
    const now = new Date().toISOString();
    const worker = {
      id, name, title: title || id, task: String(task), cwd: null, branch: null, worktree: null, sessionDir: null,
      host, app, remote: { state: 'pending-approval', since: now },
      launchedAt: now, exitedAt: null, lastReport: null, boot: BOOT,
      ...(model ? { model } : {}),
      ...(queueId ? { queueId } : {}),
    };
    run.workers.push(worker);
    run.closed = false;
    saveRun(run);
    const key = remoteKey(run, worker);
    remoteLaunches.add(key);
    const provider = hostProvider;
    const args = {
      runId: run.runId, address: name, title: worker.title, task: worker.task, host, app,
      ...(model ? { model } : {}),
      ...(run.auth === 'apikey' ? { auth: 'apikey' } : {}),
      orchestrator: { address: run.orchestrator, title: orchestratorSession(run)?.session.title || '' },
    };
    let pending;
    try { pending = Promise.resolve(provider.launch(args)); } catch (e) { pending = Promise.reject(e); }
    const runDir = run.runDir;
    pending.then(
      (r) => remoteStarted(runDir, id, r, provider, key),
      (e) => remoteFailed(runDir, id, e, key),
    ).catch(e => console.error('[orchestration] remote launch:', e.message))
      .finally(() => remoteLaunches.delete(key));
    return {
      worker: name, host, app, state: 'pending-approval',
      note: `nothing runs on ${host} until the owner approves its card on the dashboard: a "remote" event says when it started or why not`,
    };
  }

  // `key`: its remoteLaunches entry, dropped once the run is loaded (a launch
  // loaded without one is a lost one: lostLaunch).
  function remoteStarted(runDir, workerId, r, provider, key) {
    const tabId = r && typeof r.tabId === 'string' && r.tabId ? r.tabId.slice(0, 100) : null;
    if (!tabId) return remoteFailed(runDir, workerId, Object.assign(new Error('the host provider named no tab'), { code: 'failed' }), key);
    const run = loadRun(runDir);
    remoteLaunches.delete(key);
    const w = run?.workers.find(x => x.id === workerId);
    if (!w) return;
    // Closed (close_worker, end_run) while the owner was deciding: stop it again.
    if (w.closed) { Promise.resolve().then(() => provider.kill({ runId: run.runId, address: w.name })).catch(() => {}); return; }
    w.remote = { state: 'started', tabId, since: w.remote?.since || null, startedAt: new Date().toISOString() };
    remoteTabs.set(tabId, { runId: run.runId, workerId });
    addEvent(run, { worker: w.name, kind: 'remote', quiet: true, text: `${w.name} started on ${w.host} (the owner approved it)` });
  }

  function remoteFailed(runDir, workerId, e, key) {
    const run = loadRun(runDir);
    remoteLaunches.delete(key);
    const w = run?.workers.find(x => x.id === workerId);
    if (!w) return;
    const code = REMOTE_CODES.has(e?.code) ? e.code : 'failed';
    const error = clip(String(e?.message || e || code), 500);
    const now = new Date().toISOString();
    w.remote = { state: 'failed', code, error, since: w.remote?.since || null, at: now };
    w.exitedAt = now;
    // Cancelled by the run itself (close_worker, end_run): recorded, not delivered.
    addEvent(run, { worker: w.name, kind: 'remote', delivered: code === 'cancelled' && !!w.closed, text: `${w.name}: the launch on ${w.host} came to ${code}: ${error}` });
    pumpQueue(runDir);   // its slot is free
  }

  // A launch left waiting by an earlier server process: nobody waits for it now.
  function lostLaunch(run, w) {
    return w.remote?.state === 'pending-approval' && !remoteLaunches.has(remoteKey(run, w));
  }

  function recoverRemote(run) {
    const now = new Date().toISOString();
    for (const w of run.workers) {
      if (!lostLaunch(run, w)) continue;
      w.remote = { state: 'failed', code: 'cancelled', error: 'the server restarted before the owner approved it: nothing was launched', since: w.remote.since || null, at: now };
      w.exitedAt = now;
      addEvent(run, { worker: w.name, kind: 'remote', text: `${w.name}: the launch on ${w.host} was lost: the server restarted before the owner approved it. Launch it again if it is still wanted` });
    }
  }

  // The member's tab: { tabId, session } (an ExternalSession), or null. By its
  // recorded tabId, else by the tab's stamp (a tab re-adopted after a restart).
  function remoteLive(run, w) {
    if (w.remote?.state !== 'started' || typeof mgr.getExternal !== 'function') return null;
    const ours = (s) => {
      const st = s?.getSettings?.() || {};
      return st.orchestration?.runId === run.runId && st.orchestration?.name === w.name && (!st.externalHost || st.externalHost === w.host);
    };
    const byId = mgr.getExternal(w.remote.tabId);
    if (byId && ours(byId)) return { tabId: w.remote.tabId, session: byId };
    const ext = mgr.external instanceof Map ? [...mgr.external.values()] : [];
    const s = ext.find(ours);
    if (!s) return null;
    remoteTabs.set(s.tabId, { runId: run.runId, workerId: w.id });
    return { tabId: s.tabId, session: s };
  }

  // A worker's live tab, local or remote: { tabId, session } or null.
  function liveOf(run, w) {
    return w.remote ? remoteLive(run, w) : workerSession(run, w.id);
  }

  // Holds one of the run's worker slots: waiting for the owner in this
  // process, running, or started and not back since a restart.
  function remoteHoldsSlot(run, w) {
    if (w.closed || w.deleted) return false;
    if (w.remote.state === 'pending-approval') return remoteLaunches.has(remoteKey(run, w));
    if (w.remote.state !== 'started') return false;
    if (remoteLive(run, w)?.session.running) return true;
    return awaitingRestore(run, w);
  }

  // The panel's state word for a remote member.
  function remoteState(run, w, live) {
    const r = w.remote || {};
    if (r.state === 'pending-approval') return remoteLaunches.has(remoteKey(run, w)) ? 'pending-approval' : 'not started';
    if (r.state === 'failed') return w.closed ? 'closed' : `launch ${r.code || 'failed'}`;
    if (w.closed) return 'closed';   // its tab may still be closing on its host
    if (live?.session.running) return memberState(live.session, w);
    if (w.exitedAt && !w.shutdownAt) return 'exited';
    return 'disconnected';
  }

  function killRemote(run, w) {
    const provider = hostProvider;
    if (!provider) return false;
    Promise.resolve().then(() => provider.kill({ runId: run.runId, address: w.name }))
      .catch(e => console.error(`[orchestration] kill of ${w.name}:`, e?.message || e));
    return true;
  }

  // Close a remote member (close_worker, end_run): killed through the provider,
  // marked closed. The caller saves the run.
  function closeRemote(run, w) {
    const live = remoteLive(run, w);
    const now = new Date().toISOString();
    if (typeof live?.session.costUsd === 'number' && live.session.costUsd > 0) w.costUsd = live.session.costUsd;
    w.closed = true;
    w.closedAt = now;
    if (!w.exitedAt || w.shutdownAt) w.exitedAt = now;
    delete w.shutdownAt;
    delete w.turnStopped;
    return killRemote(run, w);
  }

  // The provider's deliver(): a remote member's report or message, into the run
  // as a local worker's report tool / SendMessage would. False when ignored.
  function deliverRemote(msg) {
    if (!msg || typeof msg !== 'object') return false;
    const run = typeof msg.runId === 'string' ? getRun(msg.runId) : null;
    const w = run?.workers.find(x => x.remote && x.name === msg.address);
    if (!w) return false;
    if (msg.kind === 'report') {
      if (!REMOTE_STATUSES.has(msg.status)) return false;
      w.lastReport = { status: msg.status, summary: clip(msg.summary, 32000), filesChanged: [], verified: '', open: '', at: new Date().toISOString() };
      delete w.turnStopped;
      addEvent(run, { worker: w.name, kind: 'report', text: reportParts(w).join(' — '), quiet: !WAKE_STATUSES.has(msg.status) });
      pumpQueue(run.runDir);   // a queued launch may wait on this worker
      return true;
    }
    if (msg.kind === 'message') {
      const text = String(msg.text ?? '').trim();
      if (!text) return false;
      const orch = orchestratorSession(run);
      if (orch?.session.running && !run.pausing) {
        deliver(orch.session, run.orchestrator, `[message from ${w.name}] ${clip(text, 32000)}`, w.name);
        emitTo(orch.session, run, { platform: { kind: 'message', from: w.name, to: run.orchestrator, text } });
      } else {
        // Not lost while the orchestrator is away: it comes with the events.
        addEvent(run, { worker: w.name, kind: 'message', text: `message from ${w.name}: ${clip(text, EVENT_ITEM_LIMIT - 200)}` });
      }
      return true;
    }
    return false;
  }

  // A remote member's tab exited (cli:exit), or one came back (cli:spawned,
  // re-adopted by the provider after a restart or a reconnect).
  function onRemoteBroadcast(m) {
    if (m?.type === 'cli:exit' && remoteTabs.has(m.tabId)) {
      const { runId, workerId } = remoteTabs.get(m.tabId);
      const run = getRun(runId);
      const w = run?.workers.find(x => x.id === workerId);
      if (!w || w.remote?.tabId !== m.tabId) return;
      if (w.exitedAt && !w.shutdownAt) return;
      w.exitedAt = new Date().toISOString();
      const live = mgr.getExternal?.(m.tabId);
      if (typeof live?.costUsd === 'number' && live.costUsd > 0) w.costUsd = live.costUsd;
      if (mgr._shuttingDown) { w.shutdownAt = w.exitedAt; saveRun(run); return; }
      delete w.shutdownAt;
      if (w.closed) { saveRun(run); return; }
      addEvent(run, { worker: w.name, kind: 'exited', text: `${w.name} exited on ${w.host}${w.lastReport ? ` (last report: ${w.lastReport.status})` : ' without reporting'}` });
      pumpQueue(run.runDir);
      return;
    }
    if (m?.type === 'cli:spawned' && m.external && typeof m.tabId === 'string') {
      const st = m.settings?.orchestration;
      if (!st?.runId || !st.name) return;
      const run = getRun(st.runId);
      const w = run?.workers.find(x => x.remote?.state === 'started' && x.name === st.name);
      if (!w || w.closed || (m.settings.externalHost && m.settings.externalHost !== w.host)) return;
      remoteTabs.set(m.tabId, { runId: run.runId, workerId: w.id });
      const back = mgr.getExternal?.(m.tabId)?.running === true && (w.shutdownAt || w.boot !== BOOT);
      if (w.remote.tabId === m.tabId && !back) return;
      w.remote.tabId = m.tabId;
      if (back) { w.exitedAt = null; delete w.shutdownAt; w.boot = BOOT; }
      saveRun(run);
    }
  }
  if (typeof broadcaster.onBroadcast === 'function') {
    broadcaster.onBroadcast(onRemoteBroadcast);
    broadcaster.onBroadcast(onStatusBroadcast);
  }

  // --- Mirror runs (ctx.orchestration.openMirrorRun) ---
  //
  // The slave side of remote workers: a run whose orchestrator is an address
  // on another machine (run.orchestrator, run.mirror { key, host, closed }),
  // with no orchestrator session here. Keyed by the add-on's `key` in
  // <dataHome>/data/mirror-runs/index.json (key -> { runId, runDir }); the run
  // lives in <dataHome>/data/mirror-runs/<runId>/ and re-opening a key returns
  // it. Its members are ordinary SDK workers (launchWorker): their report and
  // their SendMessage to the orchestrator go to the add-on's deliver(); submit
  // / interrupt / kill act on one by its address. No worktree, queue or
  // landing; the dashboard cannot start, resume, refresh or pause an
  // orchestrator for it (assertNotMirror).

  const KEY_RE = /^[A-Za-z0-9._:-]{1,200}$/;
  const ADDRESS_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
  // Settings a member's caller may not set: the run decides them.
  const RESERVED = new Set(['name', 'orchestration', 'appendSystemPrompt', 'workerAppendSystemPrompt', 'settingsFile', 'engine', 'auth', 'model', 'sessionDir', 'sessionsRoot', 'agents', 'grants', 'maxBudgetUsd', 'modelMap']);

  function mirrorDir() { return path.join(dataHome, 'data', 'mirror-runs'); }
  function mirrorIndexFile() { return path.join(mirrorDir(), 'index.json'); }

  function assertNotMirror(run) {
    if (run?.mirror) throw new Error(`run ${run.runId} is a mirror of the orchestrator ${run.orchestrator} on ${run.mirror.host}: it is run from there`);
  }

  // openMirrorRun({ key, orchestrator: { address, host }, deliver }) → the
  // run's handle. The same key returns the same run (after a restart too).
  function openMirrorRun({ key, orchestrator, deliver: fn } = {}) {
    if (typeof key !== 'string' || !KEY_RE.test(key)) throw new Error('openMirrorRun: key must be 1-200 characters of [A-Za-z0-9._:-]');
    const address = orchestrator?.address;
    if (typeof address !== 'string' || !ADDRESS_RE.test(address)) throw new Error('openMirrorRun: orchestrator.address must be a session address');
    const host = typeof orchestrator?.host === 'string' && orchestrator.host.trim() ? clip(orchestrator.host.trim(), 100) : 'another machine';
    if (typeof fn !== 'function') throw new Error('openMirrorRun: deliver must be a function');
    const index = readJsonOr(mirrorIndexFile(), {});
    let run = index[key]?.runDir ? loadRun(index[key].runDir) : null;
    if (!run?.mirror || run.mirror.key !== key) run = null;
    if (!run) {
      const runId = crypto.randomBytes(3).toString('hex');
      const runDir = path.join(mirrorDir(), runId);
      fs.mkdirSync(runDir, { recursive: true });
      run = {
        runId, runDir, root: runDir, orchestrator: address,
        mirror: { key, host, closed: false },
        orchestratorDir: runDir, sessionsRoot: path.join(dataHome, 'data', 'sessions'),
        isolation: 'none', engine: 'sdk', auth: null, orchestratorModel: null, maxBudgetUsd: null,
        base: { appendSystemPrompt: '', settingsFile: null, stamps: {} },
        createdAt: new Date().toISOString(), request: null, closed: false, busy: false, pausing: null, paused: null,
        compactions: 0, workerSeq: 0, workers: [], events: [], delivered: 0,
      };
      index[key] = { runId, runDir };
      fs.mkdirSync(mirrorDir(), { recursive: true });
      writeJsonAtomic(mirrorIndexFile(), index);
    }
    run.orchestrator = address;
    run.mirror = { key, host, closed: false };
    run.closed = false;
    saveRun(run);
    runDirs.set(run.runId, run.runDir);
    mirrorDeliver.set(run.runId, fn);
    const runId = run.runId;
    let closed = false;
    const live = () => {
      if (closed) throw new Error('this mirror run is closed: open it again');
      const r = loadRun(run.runDir);
      if (!r) throw new Error(`mirror run ${runId} is gone`);
      return r;
    };
    const member = (r, addr) => {
      const w = r.workers.find(x => x.name === String(addr || ''));
      if (!w) throw new Error(`no member ${addr} in mirror run ${runId}`);
      return w;
    };
    return Object.freeze({
      runId,
      launchWorker: async (opts) => mirrorLaunch(live(), opts),
      submit: async (addr, text, { from } = {}) => {
        const r = live();
        const w = member(r, addr);
        const body = String(text ?? '').trim();
        if (!body) throw new Error('text is required');
        const sender = typeof from === 'string' && from.trim() ? clip(from.trim(), 120) : r.orchestrator;
        const ws = workerSession(r, w.id);
        if (!ws?.session.running) throw new Error(`${w.name} is not running`);
        const how = deliver(ws.session, w.name, `[message from ${sender}] ${body}`, sender);
        delete w.turnStopped;
        addFollowUp(r, w.id, body);
        emitTo(ws.session, r, { platform: { kind: 'message', from: sender, to: w.name, text: body } });
        return { delivered: true, how };
      },
      interrupt: async (addr) => {
        const r = live();
        const w = member(r, addr);
        const ws = workerSession(r, w.id);
        if (!ws?.session.running) throw new Error(`${w.name} is not running`);
        vol(w.name).stopping = true;
        if (typeof ws.session.interrupt === 'function') await ws.session.interrupt();
        else ws.session.write?.('\x1b');
        return { interrupted: true };
      },
      kill: async (addr) => {
        const r = live();
        const w = member(r, addr);
        const ws = workerSession(r, w.id);
        if (ws?.session.running) closeLive(r, w, ws);
        else if (!w.closed) { w.closed = true; w.closedAt = new Date().toISOString(); saveRun(r); }
        return { killed: true };
      },
      close: () => {
        if (closed) return;
        closed = true;
        const r = loadRun(run.runDir);
        if (mirrorDeliver.get(runId) === fn) mirrorDeliver.delete(runId);
        if (!r) return;
        for (const w of r.workers) {
          const ws = workerSession(r, w.id);
          if (ws?.session.running) closeLive(r, w, ws);
        }
        r.mirror = { ...r.mirror, closed: true };
        r.closed = true;
        saveRun(r);
      },
    });
  }

  // A member of a mirror run: { title, task, cwd, auth?, model?, settings? }
  // (settings: the caller's stamps, and sessionsRoot) → { tabId, address }.
  function mirrorLaunch(run, { title, task, cwd, auth, model, settings } = {}) {
    if (typeof task !== 'string' || !task.trim()) throw new Error('task is required');
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error('cwd must be an existing absolute directory');
    if (auth != null && auth !== 'apikey' && auth !== 'subscription') throw new Error('auth must be "apikey" or "subscription"');
    if (model != null && model !== '' && (typeof model !== 'string' || !MODEL_RE.test(model))) throw new Error('model is not a model name');
    if (freeSlots(run) <= 0) throw new Error(`${maxWorkersOf(run)} members of this run are running (the run's worker limit)`);
    let stamps = {};
    try { stamps = settings && typeof settings === 'object' && !Array.isArray(settings) ? JSON.parse(JSON.stringify(settings)) : {}; } catch { stamps = {}; }
    const root = typeof stamps.sessionsRoot === 'string' && path.isAbsolute(stamps.sessionsRoot) ? stamps.sessionsRoot : run.sessionsRoot;
    for (const k of Object.keys(stamps)) if (RESERVED.has(k)) delete stamps[k];
    const id = `w${++run.workerSeq}`;
    const name = `${run.orchestrator}-${id}-${slugify(title)}`;
    const worker = {
      id, name, title: clip(title || id, 200), task, cwd: realpathOr(cwd), branch: null, worktree: null,
      sessionDir: path.join(root, name),
      launchedAt: new Date().toISOString(), exitedAt: null, lastReport: null, boot: BOOT,
      ...(model ? { model } : {}), ...(auth ? { auth } : {}),
      ...(Object.keys(stamps).length ? { stamps } : {}),
    };
    checkPacks(run, worker);
    run.workers.push(worker);
    run.closed = false;
    saveRun(run);
    const tabId = spawnWorker(run, worker, worker.task);
    return { tabId, address: name };
  }

  // A member's report / message to the mirror's orchestrator → the add-on's
  // deliver(). 'relayed', or why not (none registered since a restart).
  function relayMirror(run, msg) {
    const fn = mirrorDeliver.get(run.runId);
    if (!fn) {
      addEvent(run, { worker: msg.address, kind: 'mirror', text: `not relayed to ${run.orchestrator} (the run is not open): ${clip(msg.summary ?? msg.text, 300)}` });
      return 'not relayed: the run is not open';
    }
    try { fn(msg); } catch (e) { console.error(`[orchestration] mirror deliver (${run.runId}):`, e.message); return `not relayed: ${e.message}`; }
    return 'relayed';
  }

  // A local report as the one text the remote orchestrator gets.
  function mirrorSummary(w, owner) {
    const r = w.lastReport;
    return [
      r.summary,
      r.filesChanged?.length ? `files: ${r.filesChanged.join(', ')}` : '',
      r.verified ? `verified: ${r.verified}` : '',
      r.open ? `open: ${r.open}` : '',
      owner?.touched.length ? `for the owner: ${owner.touched.map(i => i.what).join('; ')}` : '',
    ].filter(Boolean).join('\n');
  }

  // --- Launch queue (run.queue) ---
  //
  // A launch that cannot start (the run full, its `after` workers not finished)
  // waits in run.queue. pumpQueue starts the ready ones, oldest first, when a
  // slot frees or a dependency lands — never while the run is pausing or
  // paused. A slot is held by a running worker, and by one that was running
  // when an earlier server process stopped and is not back yet (run members are
  // never reopened at boot: they come back by resume). An entry leaves run.json
  // before its worker is spawned, so it never starts twice.

  // A dependency is finished: a worktree worker's last report is done and its
  // landing came to landed or nothing; any other worker's last report is done.
  function depFinished(w) {
    if (!w || w.deleted || w.lastReport?.status !== 'done') return false;
    if (!w.branch) return true;
    const r = w.landingResult;
    return !!r && r.report === w.lastReport.at && (r.outcome === 'landed' || r.outcome === 'nothing');
  }

  // The worker a launch's `after` entry stands for: a worker id, or the worker a
  // queued launch (q12) became; undefined while it is still queued, or gone.
  const QUEUE_ID_RE = /^q\d+$/;
  function depWorker(run, id) {
    return QUEUE_ID_RE.test(id) ? run.workers.find(w => w.queueId === id) : run.workers.find(w => w.id === id);
  }

  function depsMet(run, entry) {
    return (entry.after || []).every(id => depFinished(depWorker(run, id)));
  }

  // Ran in an earlier server process and was live when it stopped (no exit
  // recorded, or a shutdown exit), not back yet and not finished.
  function awaitingRestore(run, w) {
    if (w.boot === BOOT || w.closed || w.paused || w.deleted || w.abandoned) return false;
    if (w.exitedAt && !w.shutdownAt) return false;
    if (w.remote) return w.remote.state === 'started' && !remoteLive(run, w)?.session.running && !depFinished(w);
    return !workerSession(run, w.id)?.session.running && !depFinished(w);
  }

  function freeSlots(run) {
    return maxWorkersOf(run) - run.workers.filter(w => (w.remote ? remoteHoldsSlot(run, w) : workerSession(run, w.id)?.session.running || awaitingRestore(run, w))).length;
  }

  // What a dependency that is not finished came to, when it will not finish
  // by itself: { key (one warning per dependency and report), what } or null.
  function depProblem(run, w) {
    if (depFinished(w)) return null;
    const key = `${w.id}:${w.lastReport?.at || 'none'}`;
    if (w.deleted) return { key, what: 'was deleted' };
    if (w.lastReport?.status === 'failed') return { key, what: `reported failed (${clip(w.lastReport.summary, 200)})` };
    if (w.landing || landingJobs.has(jobKey(run, w))) return null;
    const r = w.landingResult;
    if (w.lastReport?.status === 'done' && r?.report === w.lastReport.at && r.outcome === 'not landed') return { key, what: `came back not landed (${clip(r.reason, 200)})` };
    if (w.closed) return { key, what: `was closed without ${w.branch ? 'landing' : 'reporting done'}` };
    if (w.exitedAt && !w.shutdownAt && !workerSession(run, w.id)?.session.running) return { key, what: `exited without ${w.branch ? 'landing' : 'reporting done'}` };
    return null;
  }

  // One wake event per new dependency problem; the entry keeps waiting.
  function warnDependencies(run) {
    for (const e of run.queue || []) {
      for (const id of e.after || []) {
        const w = depWorker(run, id);
        // A queued launch that was cancelled never starts.
        const gone = !w && QUEUE_ID_RE.test(id) && !(run.queue || []).some(x => x.id === id);
        const p = gone ? { key: `${id}:cancelled`, what: 'was cancelled' } : w && depProblem(run, w);
        if (!p || (e.warned || []).includes(p.key)) continue;
        e.warned = [...(e.warned || []), p.key].slice(-50);
        addEvent(run, { worker: w?.name || null, kind: 'queue', text: `queued launch ${e.id} (${e.title || 'untitled'}) waits on ${w?.name || `queued launch ${id}`} which ${p.what}: cancel_launch it or let it wait` });
      }
    }
  }

  // A running worker the platform may close for a ready queued launch: a
  // worktree worker, idle, its last report done and landed (or nothing to
  // land), no landing in flight, no follow-up since, and a clean worktree.
  function autoClosable(run, w) {
    if (!w.branch || !workerAvailable(run, w) || w.turnStopped || !depFinished(w)) return false;
    if (w.landing || landingJobs.has(jobKey(run, w))) return false;
    if ((w.followUps || []).some(f => f.at > w.lastReport.at)) return false;
    return worktreeChanges(w).length === 0;
  }

  // launch_cli `closeWhenDone`: a running worker with the flag is closed by the
  // platform when it is idle, its last report is done, its branch landed (or had
  // nothing to land; no branch: isolation none), no follow-up came since, and its
  // worktree is clean. Never on blocked, failed, not landed or a stopped turn.
  function closeWhenDoneReady(run, w) {
    if (!w.closeWhenDone || w.closed || w.remote || w.turnStopped) return false;
    if (w.branch) return autoClosable(run, w);
    return workerAvailable(run, w) && w.lastReport?.status === 'done' && !(w.followUps || []).some(f => f.at > w.lastReport.at);
  }

  function sweepCloseWhenDone(runDir) {
    if (mgr._shuttingDown) return [];
    const closed = [];
    for (;;) {
      const run = loadRun(runDir);
      if (!run || run.pausing || run.paused) break;
      const w = runningWorkers(run).find(x => closeWhenDoneReady(run, x));
      if (!w) break;
      closeLive(run, w, workerSession(run, w.id), { auto: 'closeWhenDone' });
      addEvent(run, { worker: w.name, kind: 'closed', quiet: true, text: `${w.name} was closed automatically (closeWhenDone: idle, last report done, ${w.branch ? 'landed, ' : ''}clean); resume_worker brings it back` });
      closed.push(w.name);
    }
    return closed;
  }

  // A worker's turn ends after its report, not before: the sweep runs again a
  // moment later, when it is idle.
  function scheduleCloseSweep(runDir) {
    for (const ms of [1500, 6000, 20000]) {
      const t = setTimeout(() => { try { if (sweepCloseWhenDone(runDir).length) pumpQueue(runDir); } catch (e) { console.error('[orchestration] closeWhenDone:', e.message); } }, ms);
      if (t.unref) t.unref();
    }
  }

  // The landings recorded since a queued launch was queued, as one line of
  // its brief ('' when none).
  function landedSince(run, entry) {
    const list = (run.landings || []).filter(l => l.at >= entry.at && !l.undone);
    if (!list.length) return '';
    return `\n\n[vistaclair queue] Landed since this launch was queued: ${clip(list.map(l => `${l.worker} (${String(l.mergeSha).slice(0, 10)}: ${clip(l.summary, 80)})`).join('; '), 1200)}`;
  }

  // The queue as list_workers and the run board show it.
  function queueList(run) {
    const restoring = run.workers.filter(w => awaitingRestore(run, w)).map(w => w.name);
    const free = freeSlots(run);
    return (run.queue || []).map((e, i) => {
      const unmet = (e.after || []).filter(id => !depFinished(depWorker(run, id)));
      const waitingFor = unmet.map((id) => {
        const w = depWorker(run, id);
        if (!w && QUEUE_ID_RE.test(id)) return (run.queue || []).some(x => x.id === id) ? `queued launch ${id} to start and finish` : `queued launch ${id} (cancelled)`;
        return `${w ? w.name : 'a deleted worker'} to ${w?.branch ? 'land' : 'report done'}`;
      });
      if (!unmet.length) {
        if (run.pausing || run.paused) waitingFor.push('the run to be resumed');
        else if (free <= 0) waitingFor.push(restoring.length ? `a free slot (not back since the restart: ${restoring.join(', ')})` : 'a free slot');
      }
      return {
        id: e.id, position: i + 1, title: e.title, waitingFor, queuedAt: e.at,
        after: (e.after || []).map(id => depWorker(run, id)?.name || id),
        brief: clip(e.task, 300), ...(e.host ? { host: e.host, app: e.app } : { cwd: e.cwd }), ...(e.model ? { model: e.model } : {}), ...(e.area ? { area: e.area } : {}),
      };
    });
  }

  // Start the ready queued launches, oldest first. `silent`: the entry whose
  // start the caller reports itself (launch_cli); every other start is a quiet
  // event. Returns [{ entry, result, autoClosed }].
  const pumping = new Set();
  const pumpAgain = new Set();
  function pumpQueue(runDir, { silent = null } = {}) {
    if (!runDir) return [];
    if (pumping.has(runDir)) { pumpAgain.add(runDir); return []; }
    pumping.add(runDir);
    const started = [];
    try {
      sweepCloseWhenDone(runDir);
      do {
        pumpAgain.delete(runDir);
        started.push(...pumpOnce(runDir, silent));
      } while (pumpAgain.has(runDir));
    } catch (e) {
      console.error('[orchestration] launch queue error:', e.message);
    } finally {
      pumping.delete(runDir);
    }
    return started;
  }

  function pumpOnce(runDir, silent) {
    if (mgr._shuttingDown) return [];
    const out = [];
    for (;;) {
      const run = loadRun(runDir);
      if (!run?.queue?.length) break;
      warnDependencies(run);
      if (run.pausing || run.paused) break;
      const entry = run.queue.find(e => depsMet(run, e));
      if (!entry) break;
      let autoClosed = null;
      if (freeSlots(run) <= 0) {
        const c = runningWorkers(run).filter(w => autoClosable(run, w))
          .sort((a, b) => String(a.lastReport.at).localeCompare(String(b.lastReport.at)))[0];
        if (!c) break;
        closeLive(run, c, workerSession(run, c.id), { auto: entry.id });
        autoClosed = c.name;
        if (freeSlots(run) <= 0) { saveRun(run); break; }
      }
      // Out of run.json before the spawn: a crash now loses it, never doubles it.
      run.queue = run.queue.filter(e => e.id !== entry.id);
      saveRun(run);
      let result;
      try {
        result = startWorker(run, { ...entry, queueId: entry.id, task: `${entry.task}${landedSince(run, entry)}` });
      } catch (e) {
        // launch_cli's own entry: its caller gets the error.
        if (entry.id === silent) { out.push({ entry, error: e, autoClosed }); continue; }
        launchDropped(run, entry);
        addEvent(loadRun(runDir), { worker: null, kind: 'queue', text: `queued launch ${entry.id} (${entry.title || 'untitled'}) could not start and was dropped: ${String(e.message).split('\n')[0]}. Launch it again with launch_cli once that is fixed` });
        continue;
      }
      out.push({ entry, result, autoClosed });
      if (entry.id !== silent) {
        addEvent(loadRun(runDir), {
          worker: result.worker, kind: 'queue', quiet: true,
          text: `queued launch ${entry.id} (${entry.title || 'untitled'}) started as ${result.worker}${autoClosed ? `; ${autoClosed} (idle, done, landed, clean) was closed to free its slot` : ''}`,
        });
      }
    }
    return out;
  }

  // cancel_launch (orchestrator tool): drop a queued launch.
  function cancelLaunch(instanceId, { id } = {}) {
    const { run } = callerRun(instanceId, 'orchestrator');
    const e = (run.queue || []).find(x => x.id === String(id || '').trim());
    if (!e) throw new Error(`no queued launch ${id || '(no id given)'} in this run${run.queue?.length ? `; queued: ${run.queue.map(x => x.id).join(', ')}` : ''}`);
    run.queue = run.queue.filter(x => x.id !== e.id);
    saveRun(run);
    launchDropped(run, e);
    return { cancelled: e.id, title: e.title, queued: run.queue.length };
  }

  // The repo a worker works in (its worktree's main checkout), for comparing
  // areas and changes.
  function repoOf(w) {
    return w.worktree?.repo || w.removedWorktree?.repo || gitToplevel(w.cwd) || w.cwd;
  }

  // The running workers of the run, in the same repo, whose areas overlap a
  // new worker's: [{ worker, paths: ['mine ~ theirs'] }].
  function areaOverlaps(run, worker) {
    if (!worker.area) return [];
    const repo = repoOf(worker);
    const out = [];
    for (const w of runningWorkers(run)) {
      if (!w.area || w.closed || repoOf(w) !== repo) continue;
      const paths = [];
      for (const mine of worker.area) {
        for (const theirs of w.area) if (areasOverlap(mine, theirs)) paths.push(mine === theirs ? mine || '.' : `${mine || '.'} ~ ${theirs || '.'}`);
      }
      if (paths.length) out.push({ worker: w.name, paths });
    }
    return out;
  }

  // A worker's launch settings — the same for its first launch and a fresh
  // restart, so the restart keeps its address, role card and folder. `write`
  // false: nothing written (a check before the launch).
  function workerSettings(run, worker, { write = true } = {}) {
    const card = methodOf(run).workerCard(run, worker);
    // The lean prompt (when the caller gave one) is the default; a worker
    // launched with profile "full" gets the orchestrator's full prompt.
    const workerPrompt = worker.profile === 'full' ? run.base.appendSystemPrompt : (run.base.workerAppendSystemPrompt || run.base.appendSystemPrompt);
    const agy = worker.engine === 'agy';
    const role = workerPrompt ? `${workerPrompt}\n\n${card}` : card;
    return {
      ...run.base.stamps,
      ...(worker.stamps || {}),
      engine: agy ? 'agy' : (run.engine || 'cli'),
      ...authOf(run),
      ...(worker.auth ? { auth: worker.auth } : {}),
      name: worker.name,
      ...(worker.sessionDir ? { sessionDir: worker.sessionDir } : {}),
      orchestration: { runId: run.runId, role: 'worker', workerId: worker.id, orchestrator: run.orchestrator, runDir: run.runDir },
      appendSystemPrompt: agy ? `${role}\n\n${agyWorkerNote(worker)}` : role,
      settingsFile: write ? writeSessionSettings(run, worker.name, run.base.settingsFile, { worker }) : path.join(run.runDir, 'sessions', `${worker.name}.json`),
      agents: WORKER_AGENTS,
      // No skill listing, Skill tool or slash commands (about 6K tokens of
      // every start): run workers report and compact on their own. launch_cli
      // `skills: true` keeps them (e.g. a security-review worker).
      ...(worker.skills ? {} : { disableSlashCommands: true }),
      ...(worker.model || run.model ? { model: worker.model || run.model } : {}),
      ...(run.maxBudgetUsd ? { maxBudgetUsd: run.maxBudgetUsd } : {}),
      ...(worker.grants ? { grants: worker.grants } : {}),
      // A Gemini worker's context window, for its restart ratio (global setting).
      ...(agy && agyContextLimitOf() ? { agyContextLimit: agyContextLimitOf() } : {}),
      ...methodOf(run).sessionFlags,
    };
  }

  // The global setting "agyWorkerContext" (tokens), or 0 when not a number > 0.
  function agyContextLimitOf() {
    const v = prefs.get('agyWorkerContext');
    return typeof v === 'number' && v > 0 ? v : 0;
  }

  // launch_cli / resume_worker `tools`: the add-on tools a worker is granted
  // (opaque names, src/tool-packs.js). Undefined: not given; null: none.
  function grantsOf(tools) {
    if (tools === undefined) return undefined;
    if (!Array.isArray(tools) || tools.some(t => typeof t !== 'string' || !t.trim())) {
      throw new Error('tools must be an array of tool names');
    }
    const list = [...new Set(tools.map(t => t.trim()))];
    return list.length ? { tools: list } : null;
  }

  // Before a worker is spawned: `tools` needs a tool pack of the worker that
  // consumes it, and each of its packs' validate may refuse the launch.
  // Throws, having changed nothing.
  function checkPacks(run, worker, { toolsGiven = false } = {}) {
    const settings = workerSettings(run, worker, { write: false });
    if (toolsGiven && !toolPacks.grantConsumed(settings, 'tools')) {
      throw new Error('tools: no tool pack of this worker handles tools');
    }
    toolPacks.validateToolPacks({ settings });
  }

  // The orchestrator MCP's extra parameters (lib/orchestrator-mcp.js asks at
  // tools/list), by tool: `tools` while a registered pack consumes it, else
  // none, so the schemas read as without packs.
  // `host` / `app` while a host provider names at least one host.
  // `tools` (an orchestrator's instance id given): the MCP tools of the run's
  // method (B2), when it has any; else the answer is { params } alone.
  function toolParams(instanceId) {
    const params = {};
    if (toolPacks.consumedGrants().includes('tools')) {
      const items = { type: 'string' };
      params.launch_cli = { tools: { type: 'array', items, description: 'Add-on tools this worker may use, by name (e.g. app__tool). Fixed for the worker: kept across pause, resume and restart. Omit for none.' } };
      params.resume_worker = { tools: { type: 'array', items, description: 'Replaces the worker\'s add-on tools (an empty array clears them). Omitted: it keeps the ones it has.' } };
    }
    const hosts = hostList();
    if (hosts.length) {
      const names = hosts.map(h => `${h.name}${h.available ? '' : ` (unavailable: ${h.reason || 'no reason given'})`}`).join(', ');
      params.launch_cli = {
        ...(params.launch_cli || {}),
        host: { type: 'string', description: `Run this worker on another machine: ${names}. The owner approves the launch on a card first: the call returns at once (state pending-approval) and a "remote" event says when it started or why not. Not with cwd, isolation, area or tools; it cannot be resumed.` },
        app: { type: 'string', description: 'With host: the app on that machine the worker runs in ([a-z0-9-]). Default: the run\'s app' },
      };
    }
    let run = null;
    if (instanceId) {
      try { ({ run } = callerRun(instanceId, 'orchestrator')); } catch { /* not an orchestrator: params only */ }
    }
    const method = run ? methodOf(run) : null;
    const launch = method?.launchParams || {};
    if (Object.keys(launch).length) params.launch_cli = { ...(params.launch_cli || {}), ...launch };
    const tools = method?.tools(run, 'orchestrator') || [];
    return tools.length ? { params, tools } : { params };
  }

  // launch_cli's extra parameters of the caller's run's method, as checkParams
  // takes them ({ name: description }); {} for any other caller.
  function launchParamsOf(instanceId) {
    let run;
    try { ({ run } = callerRun(instanceId, 'orchestrator')); } catch { return {}; }
    const launch = methodOf(run)?.launchParams || {};
    return Object.fromEntries(Object.entries(launch).map(([k, v]) => [k, v.description || '']));
  }

  // What a method's own tools may use of the orchestration (callTool's `api`).
  const methodApi = Object.freeze({
    launchDirOf: (cwd) => launchDirOf(cwd, launchDirOpts),
    // Which of `names` this run may grant a worker of `model` / `engine` as `tools`: each is only
    // asked of the tool packs (checkPacks), as checkQueued does. Grants nothing, writes nothing.
    grantableTools: (run, names, { model, engine } = {}) => {
      const out = { ok: [], skipped: [] };
      for (const name of names) {
        const id = `w${run.workerSeq + 1}`;
        const probe = { id, name: `${run.orchestrator}-${id}-probe`, title: id, task: '', cwd: run.root, branch: null, worktree: null, grants: { tools: [name] }, ...(model ? { model } : {}), ...(engine === 'agy' ? { engine: 'agy' } : {}) };
        try { checkPacks(run, probe, { toolsGiven: true }); out.ok.push(name); } catch (e) { out.skipped.push({ name, why: e && e.message ? e.message : String(e) }); }
      }
      return out;
    },
    // The method wrote the run's state: its sessions' panes re-ask (sessionPanes).
    stateChanged: (run) => { try { announceState(run); } catch (e) { console.error('[orchestration] announce state:', e.message); } },
    excludeFromGit,
    orchestratorDir,
    // The names of the run's workers whose session runs here.
    runningWorkers: (run) => runningWorkers(run).map(w => w.name),
    busyLaunchDir,
    // Adds or updates owner items of the run and saves it when one changed.
    addOwnerItems: (run, items) => {
      const r = addOwnerItems(run, items);
      if (r.added || r.updated) saveRun(run);
      return r;
    },
    // The other runs in a runs directory that left a TODO.md or NOTES.md in their orchestrator folder, newest
    // first: of `run`'s runs directory, or of the one a start in { cwd, runsDir } would use (no run yet). `alive`:
    // the run's orchestrator session is running.
    earlierRuns: (arg) => {
      const own = arg && typeof arg.runDir === 'string' ? arg : null;
      const runsDir = own ? path.dirname(own.runDir) : arg && typeof arg.cwd === 'string' ? runsDirFor(arg.cwd, arg.runsDir) : null;
      if (!runsDir) return [];
      let names = [];
      try { names = fs.readdirSync(runsDir); } catch { return []; }
      const out = [];
      for (const n of names) {
        const r = readJsonOr(runFile(path.join(runsDir, n)), null);
        if (!r || typeof r.runId !== 'string' || r.runId === own?.runId) continue;
        const dir = orchestratorDir(r);
        const f = folders.readFolder(dir);
        if (!f) continue;
        out.push({
          runId: r.runId, createdAt: r.createdAt || null, method: r.method || null, orchestratorDir: dir,
          todo: path.join(dir, 'TODO.md'), notes: path.join(dir, 'NOTES.md'),
          open: f.items.filter(i => !folders.isDone(i.status)).length, resume: !!f.resume,
          alive: !!orchestratorSession(r)?.session.running,
        });
      }
      return out.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    },
  });

  // B16: where the state of a run's method keeps it, when its method names it (stateRefs).
  const NO_REFS = Object.freeze({ run: () => null, worker: () => null, listNote: null });

  // GET /run: the run board's answer; its method adds its own part (B16).
  function runAnswer(run) {
    const method = methodOf(run) || methodOf(null); // a method no longer registered: the default's view
    return { ...describeRun(run), ...method.runView(run, methodApi), events: run.events.slice(-30) };
  }

  // POST /method-action: the owner's edit of the run's method state (B16):
  // body { runId, action, ...fields }; the method checks the rest.
  function methodAction(body = {}) {
    const run = getRun(String(body.runId || ''));
    if (!run) return { error: 'run not found' };
    const { runId, ...rest } = body;
    const method = methodOf(run);
    return method ? method.ownerAction(run, rest, methodApi) : { error: 'no such action' };
  }

  // B16: the TODO / NOTES panes of a session (sdk:todo, src/ws/cli-handler.js): null when the session is no
  // run's member or its method reads the session folder as it is; else the method's { rows, notes, empty }.
  function sessionPanes(sessId) {
    const live = mgr.getBySessId?.(sessId);
    const st = live ? stampOf(live) : mgr.findSaved?.(sessId)?.settings?.orchestration || null;
    if (!st?.runDir) return null;
    const run = loadRun(st.runDir);
    const method = run && methodOf(run);
    if (!method) return null;
    const worker = st.role === 'worker' ? run.workers.find(w => w.id === st.workerId) || null : null;
    if (st.role === 'worker' && !worker) return null;
    return method.panes(run, { role: st.role, worker }, methodApi);
  }

  // The run's running sessions re-read their panes (the panel re-asks sdk:todo on cli:progress).
  function announceState(run) {
    for (const s of mgr.sessions.values()) {
      if (s.running && s.sessId && stampOf(s)?.runId === run.runId) broadcaster.broadcast({ type: 'cli:progress', sessId: s.sessId });
    }
  }

  // POST /method-tool: the run's method's own tools (B2). Without `name`, the
  // caller's list; with it, the call. The caller (run, role, worker) is the
  // session the instance id names (a session token binds it), never the body.
  const METHOD_TOOL_KEYS = ['instanceId', 'name', 'args'];
  function methodTool(instanceId, body = {}) {
    const extra = Object.keys(body).filter(k => !METHOD_TOOL_KEYS.includes(k));
    if (extra.length) throw new Error(`unknown parameter ${extra.map(k => `"${k}"`).join(', ')} — method-tool takes: name, args`);
    const { stamp, run } = callerRun(instanceId);
    const role = stamp.role;
    const method = methodOf(run);
    const { name, args } = body;
    if (name === undefined) return { tools: method ? method.tools(run, role) : [] };
    if (typeof name !== 'string' || !name) throw new Error('name: the tool name');
    if (args !== undefined && (!args || typeof args !== 'object' || Array.isArray(args))) throw new Error('args: an object');
    if (!method) return { error: `no such tool: ${name}` };
    const worker = role === 'worker' ? run.workers.find(w => w.id === stamp.workerId) || null : null;
    if (role === 'worker' && !worker) throw new Error('worker not found in run');
    const answer = method.callTool(run, { role, worker }, name, args || {}, methodApi);
    // A call that wrote the run's state: its sessions' panes re-ask.
    if (answer && !answer.error && answer.rendered !== undefined) announceState(run);
    return answer;
  }

  // A new session (fresh transcript) for a worker, with `prompt` auto-submitted.
  function spawnWorker(run, worker, prompt) {
    const tabId = mgr.nextTabId();
    const settings = workerSettings(run, worker);
    if (worker.sessionDir) {
      if (settings.folderNotes === false) fs.mkdirSync(worker.sessionDir, { recursive: true });
      else folders.ensureFolder(worker.sessionDir, `${worker.title} (${worker.id})`);
    }
    mgr.launchSession(tabId, {
      cwd: worker.cwd, cols: 120, rows: 32, title: `${worker.title} (${worker.id})`,
      settings, prompt, promptFrom: run.orchestrator, autoSubmit: true,
      ...(run.engine === 'sdk' ? { hidden: true } : {}),
    });
    return tabId;
  }

  // list_workers. Default: the run header and ONE short line per worker (every
  // worker the run has had, closed ones too, so a closed one can be found and
  // resumed): "address | state | model | [earlier ]status: summary | [branch X |] landing".
  // `detail` (addresses or ids, "open" = every running or paused worker, "all"
  // = every worker, the closed ones compact) answers with the full entries of
  // exactly those workers instead of the lines. The GUI reads describeRun
  // itself (GET /run), never this.
  const LIST_SUMMARY = 100;      // chars of a running worker's last report in its line
  const LIST_SUMMARY_GONE = 40;  // ... of a closed, stopped or exited worker's

  function listWorkers(instanceId, { detail } = {}) {
    const { run } = callerRun(instanceId);
    const d = describeRun(run);
    const counts = { total: d.workers.length };
    for (const w of d.workers) counts[w.state] = (counts[w.state] || 0) + 1;
    const header = {
      runId: d.runId, orchestrator: d.orchestrator, engine: d.engine, root: d.root, isolation: d.isolation, closed: d.closed,
      pausing: d.pausing, paused: d.paused, maxWorkers: d.maxWorkers, maxWorkersRange: d.maxWorkersRange,
      ...('todo' in d ? { todo: d.todo, notes: d.notes } : { boardFile: d.boardFile }),
      orchestratorState: d.orchestratorState, orchestratorCost: d.orchestratorCost, orchestratorApiCost: d.orchestratorApiCost, compactions: d.compactions, refreshSuggested: d.refreshSuggested,
      refreshing: d.refreshing, pendingEvents: d.pendingEvents,
      openOwnerItems: d.ownerItems.filter(i => i.state === 'open').length, unansweredOwner: d.unansweredOwner,
      counts,
    };
    const asked = detail === undefined || detail === null || detail === '' ? null : (Array.isArray(detail) ? detail : [detail]).map(x => String(x ?? '').trim().replace(/\s+\[[^\]]*\]$/, '')).filter(Boolean);
    if (asked && !asked.length) throw new Error('detail must name workers (addresses or ids), "open" or "all"');
    if (!asked) {
      return {
        ...header,
        queue: d.queue.map(q => ({ id: q.id, position: q.position, title: q.title, waitingFor: q.waitingFor, ...(q.after.length ? { after: q.after } : {}) })),
        workers: d.workers.map(w => shortWorker(run, w)),
        note: (methodOf(run)?.stateRefs || NO_REFS).listNote || 'workers: one line each, "address | state | model | last report | [branch, when not orch/<runId>/<id> |] landing". Full entries (paths of TODO.md and NOTES.md, brief, progress, cost): list_workers({ detail: ["<address or id>", …] }) or detail "open" (every running or paused worker).',
      };
    }
    const picked = [];
    const notFound = [];
    const add = (w, full) => { if (!picked.some(p => p.w === w)) picked.push({ w, full }); };
    for (const x of asked) {
      if (x === 'open') d.workers.filter(w => w.running || w.paused).forEach(w => add(w, true));
      else if (x === 'all') d.workers.forEach(w => add(w, w.running || w.paused));
      else {
        const w = d.workers.find(y => y.name === x || y.id === x);
        if (w) add(w, true); else notFound.push(x);
      }
    }
    return {
      ...header, queue: d.queue,
      detail: picked.map(p => (p.full ? p.w : compactWorker(p.w))),
      ...(notFound.length ? { notFound } : {}),
    };
  }

  // One worker's line for list_workers.
  function shortWorker(run, w) {
    const gone = !w.running && !w.paused;
    const r = w.lastReport;
    const last = r ? `${r.superseded ? 'earlier ' : ''}${r.status}: ${clip(String(r.summary || '').replace(/\s+/g, ' ').trim(), gone ? LIST_SUMMARY_GONE : LIST_SUMMARY)}` : 'no report';
    const l = w.landing;
    const landed = !w.branch ? '' : !l ? '' : l.state === 'not-landed' ? `NOT LANDED${l.reason ? ` (${clip(l.reason, 60)})` : ''}` : `${l.state}${l.undone ? ' (undone)' : ''}${l.current === false ? ' (older report)' : ''}`;
    const branch = w.branch && w.branch !== `orch/${run.runId}/${w.id}` ? `branch ${w.branch}` : '';
    const flags = [w.turnStopped ? 'stopped turn' : '', w.available ? 'can close' : '', w.closeWhenDone && !w.closed ? 'closeWhenDone' : '', w.host ? `host ${w.host}` : ''].filter(Boolean).join(', ');
    return [w.name, flags ? `${w.state} (${flags})` : w.state, w.model || '-', last, branch, landed].filter((x, i) => i < 4 || x).join(' | ');
  }

  function compactWorker(w) {
    return {
      worker: w.worker, name: w.name, id: w.id, title: w.title, state: w.state, closedAt: w.closedAt,
      lastReport: w.lastReport ? { status: w.lastReport.status, summary: clip(w.lastReport.summary, 160), ...(w.lastReport.superseded ? { superseded: true } : {}) } : null,
      branch: w.branch, ...('todo' in w ? { todo: w.todo, notes: w.notes } : { domain: w.domain, row: w.row }),
      ...(w.landing ? { landing: w.landing } : {}),
      ...(w.grants ? { grants: w.grants } : {}),
      ...(w.host ? { host: w.host, remote: w.remote } : {}),
    };
  }

  // What a session folder shows at a glance: progress, the item in progress,
  // the TODO's age and whether a resume note exists.
  function folderSummary(dir) {
    const f = dir ? folders.readFolder(dir) : null;
    if (!f) return null;
    return {
      done: f.progress.done, total: f.progress.total, doing: f.progress.doing,
      todoUpdatedAt: f.todoUpdatedAt ? new Date(f.todoUpdatedAt).toISOString() : null,
      hasResumeNote: !!f.resume,
    };
  }

  // The panel's state word for a member: busy / idle / awaiting (SDK) while it
  // runs, else why it is not running.
  function memberState(session, w) {
    if (session?.running) return session.state && session.state !== 'exited' ? session.state : session.busy ? 'busy' : 'idle';
    if (!w) return 'exited';
    return w.paused ? 'paused' : w.closed ? 'closed' : w.abandoned ? 'abandoned' : w.exitedAt ? 'exited' : 'stopped';
  }

  // An SDK session's main-agent context ({ tokens, window, compactAt,
  // percent of the window }), or null while nothing has counted it.
  function contextOf(session) {
    const c = session?.context;
    if (!c || c.tokens == null) return null;
    return { tokens: c.tokens, window: c.window || null, compactAt: c.compactAt || null, percent: c.window ? Math.round((c.tokens / c.window) * 100) : null };
  }

  // The highest of the live, the recorded and (an SDK member) its folder's
  // transcript total: a member just resumed may not have reported its
  // carried-over total yet, and run.json may hold less than the folder's
  // every session (one stored before costs carried across a fresh restart).
  function costOf(session, stored, dir) {
    const live = typeof session?.costUsd === 'number' ? session.costUsd : null;
    const kept = typeof stored === 'number' ? stored : null;
    const folder = dir ? transcriptTotals(dir).costUsd || null : null;
    const known = [live, kept, folder].filter(c => c !== null);
    return known.length ? Math.max(...known) : null;
  }

  // An agy member's API-equivalent cost (its billed cost is 0): the higher of the
  // live session's and its folder's transcript total and the stored one
  // (persistFolderTotals: the folder may be deleted), so a closed member keeps it;
  // {} when there is none.
  function apiCostOf(session, dir, key = 'apiCost', stored = 0) {
    const live = Number.isFinite(session?.apiUsd) ? session.apiUsd : 0;
    const folder = dir ? transcriptTotals(dir).apiUsd || 0 : 0;
    const kept = Number.isFinite(stored) ? stored : 0;
    const usd = Math.max(live, folder, kept);
    return usd > 0 ? { [key]: usd } : {};
  }

  // Before a member's folder is deleted: keeps the folder's transcript totals in
  // run.json (the higher of stored and folder). { runId, member, costUsd, apiUsd },
  // or null when no run member owns the folder.
  function persistFolderTotals(sessionDir) {
    if (!sessionDir) return null;
    const target = path.resolve(sessionDir);
    for (const { runId } of listRuns()) {
      const run = getRun(runId);
      if (!run) continue;
      const w = run.workers.find(x => x.sessionDir && path.resolve(x.sessionDir) === target);
      const orch = !w && path.resolve(orchestratorDir(run)) === target;
      if (!w && !orch) continue;
      const t = transcriptTotals(target);
      const costUsd = Number.isFinite(t.costUsd) ? t.costUsd : 0;
      const apiUsd = Number.isFinite(t.apiUsd) ? t.apiUsd : 0;
      const holder = w || run;
      const [costKey, apiKey] = w ? ['costUsd', 'apiUsd'] : ['orchestratorCost', 'orchestratorApiUsd'];
      let rose = false;
      if (costUsd > (holder[costKey] || 0)) { holder[costKey] = costUsd; rose = true; }
      if (apiUsd > (holder[apiKey] || 0)) { holder[apiKey] = apiUsd; rose = true; }
      if (rose) saveRun(run);
      return { runId, member: w ? w.name : 'orchestrator', costUsd: holder[costKey] || 0, apiUsd: holder[apiKey] || 0 };
    }
    return null;
  }

  // The method a start in `cwd` takes without the modal (its launch directory's).
  function methodFor(cwd) { return methods.remembered(cwd); }
  // Its neutral traits, never its name: what the platform may look at (cli.edit's door).
  function methodTraitsFor(cwd) { return { oneSessionKind: methodOf(methodFor(cwd))?.oneSessionKind === true }; }
  // The registered methods' names, the default first (VISTACLAIR_METHODS may skip one).
  function methodNames() { return methods.list().map((m) => m.name); }

  function describeRun(run) {
    const refs = methodOf(run)?.stateRefs || NO_REFS;
    const orch = orchestratorSession(run);
    const saved = savedEntries();
    // A member that is not running is known by its newest saved session (its
    // sessId keys the SDK panel's history).
    const savedId = (pred) => saved.find(e => {
      const st = e.settings?.orchestration;
      return st?.runId === run.runId && pred(st);
    })?.id || null;
    return {
      runId: run.runId,
      orchestrator: run.orchestrator,
      ...(run.method ? { method: run.method } : {}),
      engine: run.engine || 'cli',
      root: run.root,
      isolation: run.isolation,
      closed: run.closed,
      ...(refs.run(run, methodApi) || { todo: path.join(orchestratorDir(run), 'TODO.md'), notes: path.join(orchestratorDir(run), 'NOTES.md') }),
      pausing: !!run.pausing,
      paused: run.paused || null,
      // How many workers may run at once (setRunMaxWorkers).
      maxWorkers: maxWorkersOf(run),
      maxWorkersRange: [MIN_WORKER_LIMIT, MAX_WORKER_LIMIT],
      ...(run.mirror ? { mirror: { key: run.mirror.key, host: run.mirror.host, orchestrator: run.orchestrator, closed: !!run.mirror.closed } } : {}),
      orchestratorRunning: !!orch?.session.running,
      orchestratorSessId: orch?.session.sessId || savedId(st => st.role === 'orchestrator'),
      orchestratorTabId: orch?.tabId || null,
      orchestratorState: memberState(orch?.session, null),
      orchestratorCost: costOf(orch?.session, run.orchestratorCost, run.engine === 'sdk' ? orchestratorDir(run) : null),
      ...apiCostOf(orch?.session, run.orchestratorEngine === 'agy' || run.engine === 'sdk' ? orchestratorDir(run) : null, 'orchestratorApiCost', run.orchestratorApiUsd),
      // An orchestrator on agy (neon): its engine, a blocked state, a turn-cap hold.
      ...(run.orchestratorEngine === 'agy' ? { orchestratorEngine: 'agy', orchestratorBlocked: run.orchestratorBlocked || null, orchestratorHeld: !!run.agyTurns?.held } : {}),
      compactions: run.compactions || 0,
      refreshSuggested: (run.compactions || 0) >= REFRESH_SUGGESTED_AFTER,
      // The orchestrator's automatic refresh (setRunAutoRefresh), the one in
      // progress, how many there were and the last.
      autoRefresh: autoRefreshOf(run),
      // Gemini workers: whether a launch may use agy (the owner's switch, else the method's setting).
      geminiWorkers: geminiAllowed(run),
      refreshing: run.refreshing ? { at: run.refreshing.at, reason: run.refreshing.reason, n: run.refreshing.n, ...(run.refreshing.pct != null ? { pct: run.refreshing.pct } : {}) } : null,
      refreshes: run.refreshes || 0,
      lastRefresh: run.lastRefresh || null,
      // The sessions earlier refreshes replaced: the orchestrator's history.
      retiredOrchestrators: [...retiredIds(run)],
      pendingEvents: run.events.filter(e => e.seq > run.delivered).length,
      ownerItems: ownerItemsView(run),
      // Owner messages the orchestrator has not replied to yet (or that wait
      // for the fresh one of a refresh).
      unansweredOwner: run.mirror ? 0 : unansweredOwner(run, { previous: orch?.session || null, refresh: run.refreshing }).length,
      // Launches waiting for a slot or their `after` workers (launch_cli).
      queue: queueList(run),
      workers: run.workers.map(w => {
        if (w.remote) return describeRemote(run, w);
        const live = workerSession(run, w.id);
        return {
          worker: w.name, name: w.name, id: w.id, title: w.title, running: !!live?.session.running, tabId: live?.tabId || null,
          sessId: live?.session.sessId || savedId(st => st.role === 'worker' && st.workerId === w.id),
          engine: run.engine || 'cli',
          model: w.model || live?.session.getSettings().model || null,
          state: memberState(live?.session, w),
          cost: costOf(live?.session, w.costUsd, run.engine === 'sdk' ? w.sessionDir : null),
          ...apiCostOf(live?.session, w.sessionDir || null, 'apiCost', w.apiUsd),
          cwd: w.cwd, branch: w.branch, launchedAt: w.launchedAt, exitedAt: w.exitedAt, lastReport: reportView(w, live),
          landing: landingOfWorker(run, w),
          paused: !!w.paused, abandoned: !!w.abandoned,
          closed: !!w.closed, closedAt: w.closedAt || null, available: workerAvailable(run, w),
          ...(w.turnStopped ? { turnStopped: w.turnStopped } : {}),
          ...(w.closeWhenDone ? { closeWhenDone: true } : {}),
          brief: clip(w.task, 300),
          ...(w.grants ? { grants: w.grants } : {}),
          ...(run.engine === 'sdk' ? { context: live?.session.running ? contextOf(live.session) : null } : {}),
          ...(w.contextPeak > 0 ? { contextPeak: w.contextPeak } : {}),
          ...(refs.worker(run, w, methodApi) || {
            todo: w.sessionDir ? path.join(w.sessionDir, 'TODO.md') : null,
            notes: w.sessionDir ? path.join(w.sessionDir, 'NOTES.md') : null,
            progress: folderSummary(w.sessionDir),
          }),
          // Its last sign of work (report, TODO/NOTES, transcript): the run board's idle time.
          lastActivityAt: isoOf(workerSnapshot(run, w).lastActivity),
          live: live && control ? control.liveOf(live.session) : null,
        };
      }),
    };
  }

  // describeRun's entry for a remote member: no cwd, branch or worktree; its
  // TODO / NOTES are the provider's copy (the tab's settings.sessionDir).
  function describeRemote(run, w) {
    const refs = methodOf(run)?.stateRefs || NO_REFS;
    const live = remoteLive(run, w);
    const dir = live?.session.getSettings().sessionDir || null;
    const r = w.remote || {};
    return {
      worker: w.name, name: w.name, id: w.id, title: w.title, running: !!live?.session.running, tabId: live?.tabId || null,
      sessId: live?.session.sessId || null, engine: 'sdk',
      host: w.host, app: w.app,
      remote: { state: r.state, ...(r.code ? { code: r.code, error: r.error } : {}), ...(r.startedAt ? { startedAt: r.startedAt } : {}) },
      model: w.model || live?.session.getSettings().model || null,
      state: remoteState(run, w, live),
      cost: costOf(live?.session, w.costUsd, null),
      cwd: null, branch: null, launchedAt: w.launchedAt, exitedAt: w.exitedAt, lastReport: reportView(w, live),
      paused: false, abandoned: false,
      closed: !!w.closed, closedAt: w.closedAt || null, available: workerAvailable(run, w),
      ...(w.turnStopped ? { turnStopped: w.turnStopped } : {}),
      brief: clip(w.task, 300),
      context: live?.session.running ? contextOf(live.session) : null,
      ...(w.contextPeak > 0 ? { contextPeak: w.contextPeak } : {}),
      ...(refs.worker(run, w, methodApi) || {
        todo: dir ? path.join(dir, 'TODO.md') : null,
        notes: dir ? path.join(dir, 'NOTES.md') : null,
        progress: folderSummary(dir),
      }),
      live: null,
    };
  }

  // describeRun by id, null for an unknown run (the add-on ctx).
  function describeRunById(runId) {
    const run = getRun(String(runId || ''));
    return run ? describeRun(run) : null;
  }

  // Every run a live or saved session is stamped with — running, paused or
  // ended — one summary each, the most recently changed first (the add-on ctx:
  // no other list of runs exists). A run whose run.json is gone is left out.
  function listRuns() {
    const saved = savedEntries();
    const ids = new Set();
    for (const m of findByStamp(st => !!st.runId)) ids.add(m.stamp.runId);
    for (const e of saved) if (e.settings?.orchestration?.runId) ids.add(e.settings.orchestration.runId);
    const out = [];
    for (const runId of ids) {
      const run = getRun(runId);
      if (!run) continue;
      const orch = orchestratorSession(run);
      const entry = saved.find(e => e.settings?.orchestration?.runId === runId && e.settings.orchestration.role === 'orchestrator') || null;
      const running = !!orch?.session.running;
      let updatedAt = null;
      try { updatedAt = fs.statSync(runFile(run.runDir)).mtime.toISOString(); } catch { /* none */ }
      out.push({
        runId,
        name: run.orchestrator,
        title: (orch ? orch.session.title : entry?.title) || (run.mirror ? `${run.orchestrator} on ${run.mirror.host}` : null),
        cwd: (orch ? orch.session.cwd : entry?.cwd) || run.root,
        engine: run.engine || 'cli',
        state: running ? memberState(orch.session, null) : run.mirror ? (run.closed ? 'closed' : 'mirror') : run.pausing ? 'pausing' : run.paused ? 'paused' : run.closed ? 'closed' : 'exited',
        busy: running && orch.session.busy === true,
        paused: !!run.paused,
        pausing: !!run.pausing,
        orchestratorTabId: orch?.tabId || null,
        orchestratorSessId: orch?.session.sessId || entry?.id || null,
        workerCount: run.workers.length,
        updatedAt,
        ...(run.mirror ? { mirror: { host: run.mirror.host, orchestrator: run.orchestrator } } : {}),
      });
    }
    return out.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }

  // end_run: finish the run. Worktrees go as at a worker's exit (teardown);
  // every worker keeps its record, folder and saved session, so resume_worker
  // can still bring it back (restoreWorktree adds its worktree again), and new
  // work (launch_cli, resume_worker) reopens the run.
  function endRun(instanceId) {
    const { run } = callerRun(instanceId, 'orchestrator');
    const removed = [];
    const kept = [];
    for (const w of run.workers) {
      if (!w.worktree) continue;
      const r = teardownWorker(run, w);
      if (r.removed) removed.push(w.name);
      else kept.push({ worker: w.name, reason: r.kept, ...(r.files?.length ? { files: r.files } : {}) });
    }
    // Remote members stop: their host keeps nothing for the run.
    const remoteClosed = [];
    for (const w of run.workers) {
      if (!w.remote || w.closed) continue;
      if (remoteHoldsSlot(run, w)) { closeRemote(run, w); remoteClosed.push(w.name); }
    }
    if (kept.length === 0) run.closed = true;
    // Queued launches go: an ended run starts nothing by itself.
    const dropped = (run.queue || []).map(e => ({ id: e.id, title: e.title }));
    const droppedSpecs = run.queue || [];
    run.queue = [];
    saveRun(run);
    for (const e of droppedSpecs) launchDropped(run, e);
    return {
      removed, kept, closed: run.closed,
      ...(remoteClosed.length ? { remoteClosed } : {}),
      ...(dropped.length ? { queueDropped: dropped, queueNote: `${dropped.length} queued launch(es) dropped (${dropped.map(e => e.id).join(', ')}): launch them again with launch_cli if they are still wanted` } : {}),
    };
  }

  // --- Landing (src/worktree-landing.js) ---
  //
  // A worker's "done" report lands its branch: code, not the orchestrator,
  // rebases it onto the base recorded at launch, runs the repo's check and
  // merges it --no-ff. What stops it goes back to the worker (and the
  // orchestrator hears it as an event); a landing is recorded in run.landings.
  // w.landing marks one in flight in run.json: a restart finds it there,
  // aborts its rebase and reports it not landed (recoverLandings); its
  // `step` / `stepAt` say what it is doing (rebase | check | queue | merge) and
  // since when. Landings of different workers rebase and check in parallel
  // (src/worktree-landing.js); a worker's own landings queue behind each other.

  const landingJobs = new Map();   // `${runId}/${workerId}` -> promise of the landing in flight

  const jobKey = (run, w) => `${run.runId}/${w.id}`;

  // The real changes in a worker's worktree, as the one cleanliness check
  // sees them (recorded links are not changes): ['?? file', …], [] when none
  // or unreadable.
  function worktreeChanges(w) {
    if (!w?.worktree || !fs.existsSync(w.worktree.path)) return [];
    try { return landing.changes(w.worktree.path, w.worktree.links).map(c => `${c.code.trim()} ${c.path}`); } catch { return []; }
  }

  // What a worktree worker left after its done report that nothing landed:
  // 'uncommitted changes (…)' / 'commits on <branch>', else null. Not while a
  // landing is in flight or after one that came back not landed (it was told).
  function unlandedWork(run, w) {
    if (!w.worktree || !w.branch || !w.base || landingJobs.has(jobKey(run, w))) return null;
    if (w.landingResult?.outcome === 'not landed' || w.landingResult?.outcome === 'landing') return null;
    const files = worktreeChanges(w);
    if (files.length) return `uncommitted changes (${clip(files.join(', '), 300)})`;
    const { repo } = w.worktree;
    return landing.hasNew(repo, w.branch, w.base) ? `commits on ${w.branch}` : null;
  }

  // Remove a worker's worktree once its branch is merged into its base and
  // nothing real is left: links unlinked, `git worktree remove`, `git branch
  // -d`. Else kept, with the reason (w.worktreeKept). { removed } | { kept, files }.
  function teardownWorker(run, w) {
    if (!w.worktree) return { removed: false, kept: 'no worktree', files: [] };
    if (workerSession(run, w.id)?.session.running) return { kept: 'still running', files: [] };
    if (landingJobs.has(jobKey(run, w))) return { kept: 'landing in progress', files: [] };
    const { repo, path: wt, links = [] } = w.worktree;
    const r = landing.teardown({ repo, worktree: wt, branch: w.branch, base: w.base || 'HEAD', links });
    if (r.removed) {
      w.removedWorktree = w.worktree;
      w.worktree = null;
      delete w.worktreeKept;
    } else {
      w.worktreeKept = { reason: r.kept, ...(r.files.length ? { files: r.files } : {}), at: new Date().toISOString() };
    }
    return r;
  }

  // Into a running worker: a landing that needs its hand, or an overlap with
  // another worktree (`tag`). False when it is not running.
  function tellWorker(run, w, text, tag = 'landing') {
    const live = workerSession(run, w.id);
    if (!live?.session.running) return false;
    const body = `[vistaclair ${tag}] ${text}`;
    deliver(live.session, w.name, body, 'vistaclair');
    emitTo(live.session, run, { platform: { kind: 'message', from: 'vistaclair', to: w.name, text: body } });
    return true;
  }

  // A landing's outcome, other than landed: what the worker is told (null:
  // nothing it can do) and the orchestrator's event.
  function notLanded(w, r) {
    const list = (files) => files.slice(0, 30).join(', ') + (files.length > 30 ? `, … (${files.length} in all)` : '');
    switch (r.outcome) {
      case 'dirty': return {
        worker: `Your branch was not landed: your worktree has uncommitted changes (${list(r.files)}). Commit them on ${w.branch} or discard them, then report done again.`,
        event: `uncommitted changes in its worktree (${list(r.files)})`,
      };
      case 'link-committed': return {
        worker: `Your branch was not landed: it commits dependency links (${list(r.files)}), which are code's, not yours. Remove them from your commits (git rm --cached, then commit), then report done again.`,
        event: `its branch commits dependency links (${list(r.files)})`,
      };
      case 'conflict': return {
        worker: `Your branch was not landed: it conflicts with ${w.base} in ${list(r.files)}. ${w.base} is untouched. In your worktree run \`git rebase ${w.base}\`, resolve the conflicts, finish the rebase, re-run your check and report done again.`,
        event: `its branch conflicts with ${w.base} in ${list(r.files)}; ${w.base} untouched`,
        gone: `resume_worker it with this, or launch a worker to merge ${w.branch} into its own branch and resolve the conflicts (its landing brings ${w.name}'s work in)`,
      };
      case 'check-failed': return {
        worker: `Your branch was not landed: the repo's check failed after rebasing onto ${w.base}. Fix it, commit, and report done again. Output (tail):\n${clip(r.output, 2500)}`,
        event: `the check failed after rebasing onto ${w.base}: ${clip(String(r.output || '').trim().split('\n').slice(-3).join(' / '), 300)}`,
      };
      case 'manifest-unreadable': return {
        worker: null,
        event: `its manifest ${r.file} is unreadable (${r.error}), so the check would be skipped. Nothing changed: once the manifest is fixed (committed on ${w.base}), have ${w.name} report done again`,
      };
      case 'owner-dirty': return {
        worker: null,
        event: r.files.length
          ? `the owner has uncommitted changes in ${r.checkout} to files this landing changes (${list(r.files)}). Nothing changed: once they are committed or stashed, have ${w.name} report done again`
          : `${r.message}. Nothing changed: once it is finished, have ${w.name} report done again`,
      };
      default: return { worker: null, event: r.message || r.outcome };
    }
  }

  // A report as its event's parts: [head, files, verified, open] (the empty
  // ones left out). A landing's outcome goes right after the head.
  function reportParts(w) {
    const rep = w.lastReport || {};
    const parts = [`${w.name} reported ${rep.status || 'update'}: ${clip(rep.summary, 600)}`];
    if (rep.filesChanged?.length) parts.push(`files: ${rep.filesChanged.join(', ')}`);
    if (rep.verified) parts.push(`verified: ${clip(rep.verified, 300)}`);
    if (rep.open) parts.push(`open: ${clip(rep.open, 300)}`);
    return parts;
  }

  // The one event of a done report that went to landing: the report with what
  // the landing came to.
  function landingEvent(run, w, parts, outcome, kind) {
    const [head, ...rest] = parts?.length ? parts : reportParts(w);
    addEvent(run, { worker: w.name, kind, text: [head, outcome, ...rest].join(' — ') });
  }

  // What the landing of a done report (by its `at`) came to: landing (queued
  // or running) | landed (with its merge sha) | nothing | not landed. A queued
  // launch's `after` reads it (depFinished); the worker's box shows it
  // (landingOfWorker, src/landing-state.js).
  function noteLanding(w, outcome, reportAt, reason = '', sha = null) {
    w.landingResult = {
      outcome, report: reportAt || null, at: new Date().toISOString(), base: w.base || null,
      ...(sha ? { sha } : {}), ...(reason ? { reason: clip(reason, 300) } : {}),
    };
  }

  // A worker's landing as describeRun shows it, or null.
  function landingOfWorker(run, w) {
    return landingView(w, { inFlight: landingJobs.has(jobKey(run, w)), landings: run.landings || [] });
  }

  // Record a landing in run.landings.
  function recordLanding(run, w, r, summary) {
    run.landings = [...(run.landings || []), {
      worker: w.name, branch: w.branch, base: w.base, preLandSha: r.preLandSha, mergeSha: r.mergeSha, head: r.head,
      summary: clip(summary, 300), at: new Date().toISOString(),
    }];
  }

  // Running workers of the same repo whose changes touch files a landing just
  // brought onto the base: they meet them when they land. '' when none.
  function landedOverlaps(run, w, r) {
    const repo = w.worktree?.repo || w.removedWorktree?.repo;
    let landed;
    try { landed = new Set(git(repo, ['diff', '--name-only', r.preLandSha, r.mergeSha]).split('\n').filter(Boolean)); } catch { return ''; }
    const hits = [];
    for (const o of run.workers) {
      if (o.id === w.id || !o.worktree || o.worktree.repo !== repo || !o.branch || !workerSession(run, o.id)?.session.running) continue;
      const shared = landing.changedFiles({ repo, worktree: o.worktree.path, branch: o.branch, base: o.base, links: o.worktree.links }).filter(f => landed.has(f));
      if (shared.length) hits.push(`${o.name} (${clip(shared.join(', '), 300)})`);
    }
    return hits.length ? `; running workers changing the same files: ${hits.join(', ')} — they meet these changes when they land` : '';
  }

  // Record what a landing came to: run.landings and the report's one event; a
  // stop goes back to the worker when it can act on it.
  function settleLanding(runDir, workerId, r, { summary, parts, reportAt }, key, job) {
    const run = loadRun(runDir);
    // Loaded while the job is still listed: loadRun must not take it for one
    // a restart cut off.
    if (landingJobs.get(key) === job) landingJobs.delete(key);
    const w = run?.workers.find(x => x.id === workerId);
    if (!w) return;
    delete w.landing;
    if (r.outcome === 'nothing') {
      // Nothing new on the branch: the report on its own.
      noteLanding(w, 'nothing', reportAt);
      addEvent(run, { worker: w.name, kind: 'report', text: (parts || reportParts(w)).join(' — ') });
      return;
    }
    if (r.outcome === 'landed') {
      noteLanding(w, 'landed', reportAt, '', r.mergeSha);
      recordLanding(run, w, r, summary);
      landingEvent(run, w, parts, `landed ${r.mergeSha} (${w.branch} merged into ${w.base})${landedOverlaps(run, w, r)}`, 'landed');
      // Already gone (closed, exited): its worktree goes now.
      if (!workerSession(run, w.id)?.session.running) { teardownWorker(run, w); saveRun(run); }
      return;
    }
    const n = notLanded(w, r);
    let told = '';
    if (n.worker) told = tellWorker(run, w, n.worker) ? ` Sent back to ${w.name}.` : ` ${w.name} is not running: ${n.gone || 'resume_worker it with this'}.`;
    noteLanding(w, 'not landed', reportAt, n.event);
    landingEvent(run, w, parts, `not landed: ${n.event}.${told}`, 'not landed');
  }

  // The step a landing is in, in run.json (the worker's box says it and for how long).
  function landingStep(runDir, workerId, step) {
    const run = loadRun(runDir);
    const w = run?.workers.find(x => x.id === workerId);
    if (!w?.landing) return;
    w.landing.step = step;
    w.landing.stepAt = new Date().toISOString();
    saveRun(run);
  }

  // A done report of a worktree worker: land its branch. The quick stops are
  // decided here (the report's answer says them); the rest runs in the
  // background; only the merge into the base is one at a time. The report and its landing
  // are one event (`parts`: the report's); `evented` says this took it over.
  // Returns { note (the report's answer, or null), evented }.
  function startLanding(run, w, parts) {
    if (!w.worktree || !w.branch) return { note: null, evented: false };
    const reportAt = w.lastReport?.at;
    if (!w.base) {
      noteLanding(w, 'not landed', reportAt, 'no base branch was recorded at launch');
      landingEvent(run, w, parts, `not landed: no base branch was recorded at launch (a detached HEAD, or a worker from before landing); merge ${w.branch} by hand`, 'not landed');
      return { note: 'not landed: no base branch was recorded at launch; the orchestrator is told', evented: true };
    }
    const { repo, path: wt, links = [] } = w.worktree;
    const key = jobKey(run, w);
    // One of its landings still in flight: this one queues behind it.
    const pre = landingJobs.has(key) ? null : landing.precheck({ repo, worktree: wt, branch: w.branch, base: w.base, links });
    if (pre?.outcome === 'nothing') { noteLanding(w, 'nothing', reportAt); return { note: null, evented: false }; }
    if (pre) {
      const n = notLanded(w, pre);
      noteLanding(w, 'not landed', reportAt, n.event);
      landingEvent(run, w, parts, `not landed: ${n.event}.${n.worker ? ` ${w.name} is told in its report's answer.` : ''}`, 'not landed');
      return { note: n.worker || `not landed: ${n.event}`, evented: true };
    }
    const summary = w.lastReport?.summary || '';
    const cfg = landing.readConfig(repo, path.join(repo, path.relative(wt, w.cwd)), { base: w.base });
    const job = (landingJobs.get(key) || Promise.resolve()).then(async () => {
      const fresh = loadRun(run.runDir);
      const fw = fresh?.workers.find(x => x.id === w.id);
      if (!fw?.worktree) {
        // Its worktree went meanwhile: nothing to land, the report on its own.
        if (fw) {
          noteLanding(fw, 'nothing', reportAt);
          addEvent(fresh, { worker: fw.name, kind: 'report', text: parts.join(' — ') });
          pumpQueue(run.runDir);
        }
        return;
      }
      // The report's parts ride along: a restart that cuts the landing off
      // still sends the one event (recoverLandings).
      fw.landing = { at: new Date().toISOString(), branch: fw.branch, base: fw.base, report: parts, summary, reportAt };
      saveRun(fresh);
      let r;
      try {
        r = await landing.land({
          repo, worktree: wt, branch: fw.branch, base: fw.base, links,
          message: `Merge ${fw.branch}: ${clip(String(summary).split('\n')[0], 120)}`,
          check: cfg?.check || null,
          checkDir: cfg ? path.join(wt, path.relative(repo, cfg.dir)) : null,
          manifest: cfg?.error ? cfg : null,
          onStep: (step) => landingStep(run.runDir, w.id, step),
        });
      } catch (e) {
        r = { outcome: 'error', message: String(e.message || e).split('\n')[0] };
      }
      settleLanding(run.runDir, w.id, r, { summary, parts, reportAt }, key, job);
      // A queued launch may wait on this landing.
      pumpQueue(run.runDir);
      return r;
    }).catch((e) => {
      if (landingJobs.get(key) === job) landingJobs.delete(key);
      console.error('[orchestration] landing error:', e.message);
    });
    landingJobs.set(key, job);
    // In run.json (saved by report) until it settles: the worker's box shows
    // "landing…"; one a restart cuts off before it starts is recovered.
    noteLanding(w, 'landing', reportAt);
    return { note: 'your branch is being landed: you will hear back only if something stops it', evented: true };
  }

  // The landing in flight for a worker (by address), or null. For tests and
  // callers that wait for it.
  function landingOf(name) {
    for (const [key, job] of landingJobs) {
      const [runId, workerId] = key.split('/');
      const run = getRun(runId);
      if (run?.workers.some(w => w.id === workerId && w.name === name)) return job;
    }
    return null;
  }

  // The merge of a landing a restart cut off between the merge commit and
  // saving its result: the branch has nothing beyond its base, and a merge
  // commit on the base has the branch tip as its second parent. { mergeSha,
  // preLandSha, head } or null.
  function mergeMade(w) {
    const repo = w.worktree?.repo;
    if (!repo || !w.base || !landing.branchExists(repo, w.branch) || !landing.branchExists(repo, w.base)) return null;
    if (landing.hasNew(repo, w.branch, w.base)) return null;
    try {
      const head = git(repo, ['rev-parse', `refs/heads/${w.branch}`]);
      for (const line of git(repo, ['log', '--merges', '-n', '200', '--format=%H %P', `refs/heads/${w.base}`]).split('\n')) {
        const [mergeSha, preLandSha, second] = line.split(' ');
        if (second === head) return { mergeSha, preLandSha, head };
      }
    } catch {}
    return null;
  }

  // A landing recorded as queued (landingResult `landing`) that no job in
  // this process runs and that never started (no w.landing).
  function lostLanding(run, w) {
    return w.landingResult?.outcome === 'landing' && !w.landing && !landingJobs.has(jobKey(run, w));
  }

  // Landings a restart cut off (w.landing set, no job in this process): abort
  // their rebase (and a half-done merge). A merge already made counts as
  // landed; anything else is reported not landed. Either way the report's one
  // event. Called by loadRun.
  function recoverLandings(run) {
    for (const w of run.workers) {
      if (landingJobs.has(jobKey(run, w))) continue;
      if (!w.landing && lostLanding(run, w)) {
        // Queued behind another landing when the server stopped: never started.
        const reportAt = w.landingResult.report;
        noteLanding(w, 'not landed', reportAt, 'the landing was cut off by a restart before it started');
        landingEvent(run, w, null, `not landed: the landing was cut off by a restart before it started; ${w.base || 'the base'} is as before. Have ${w.name} report done again`, 'not landed');
        continue;
      }
      if (!w.landing) continue;
      const { report: parts, summary = w.lastReport?.summary || '', reportAt = w.lastReport?.at } = w.landing;
      let aborted = [];
      if (w.worktree) {
        try { aborted = landing.abortInterrupted({ repo: w.worktree.repo, worktree: w.worktree.path, branch: w.branch, base: w.base }); } catch {}
      }
      delete w.landing;
      const made = mergeMade(w);
      if (made && (run.landings || []).some(l => l.mergeSha === made.mergeSha)) {
        // An earlier landing's merge: this one had nothing new to land.
        noteLanding(w, 'nothing', reportAt);
        addEvent(run, { worker: w.name, kind: 'report', text: (parts || reportParts(w)).join(' — ') });
        continue;
      }
      if (made) {
        noteLanding(w, 'landed', reportAt, '', made.mergeSha);
        recordLanding(run, w, made, summary);
        landingEvent(run, w, parts, `landed ${made.mergeSha} (${w.branch} merged into ${w.base}; its landing was cut off by a restart after the merge)`, 'landed');
        continue;
      }
      noteLanding(w, 'not landed', reportAt, 'the landing was cut off by a restart');
      landingEvent(run, w, parts, `not landed: the landing was cut off by a restart${aborted.length ? ` (${aborted.join(' and ')} aborted)` : ''}; ${w.base || 'the base'} is as before. Have ${w.name} report done again`, 'not landed');
    }
  }

  // --- Overlap warnings ---

  // Files changed in two live worktrees of the same repo: committed on their
  // branches (against their base) or not (the cleanliness check, links
  // excluded). Only runs with two or more live worktree workers in one repo
  // cost anything. The workers of a new (file, worker pair) are told directly
  // (they can act on it); the orchestrator gets one quiet event per check.
  // run.overlapsWarned keeps the pairs so none is told twice.
  function checkOverlaps() {
    const dirs = new Set(findByStamp(st => st.role === 'worker').filter(m => m.session.running).map(m => m.stamp.runDir));
    for (const dir of dirs) {
      const run = loadRun(dir);
      if (!run || run.pausing) continue;
      const byRepo = new Map();
      for (const w of run.workers) {
        if (!w.worktree || !w.branch || landingJobs.has(jobKey(run, w)) || !workerSession(run, w.id)?.session.running) continue;
        if (!byRepo.has(w.worktree.repo)) byRepo.set(w.worktree.repo, []);
        byRepo.get(w.worktree.repo).push(w);
      }
      const warned = new Set(run.overlapsWarned || []);
      const found = [];
      const tell = new Map();   // worker name -> Map(other worker name -> files new to the pair)
      const note = (a, b, file) => {
        if (!tell.has(a)) tell.set(a, new Map());
        const m = tell.get(a);
        m.set(b, [...(m.get(b) || []), file]);
      };
      for (const [repo, ws] of byRepo) {
        if (ws.length < 2) continue;
        const touched = new Map();   // file -> worker names
        for (const w of ws) {
          const files = landing.changedFiles({ repo, worktree: w.worktree.path, branch: w.branch, base: w.base, links: w.worktree.links });
          for (const f of files) touched.set(f, [...(touched.get(f) || []), w.name]);
        }
        for (const [file, names] of touched) {
          let fresh = false;
          for (let i = 0; i < names.length; i++) {
            for (let j = i + 1; j < names.length; j++) {
              const key = [file, ...[names[i], names[j]].sort()].join('\0');
              if (!warned.has(key)) {
                warned.add(key);
                fresh = true;
                note(names[i], names[j], file);
                note(names[j], names[i], file);
              }
            }
          }
          if (fresh) found.push(`${file} (${names.join(', ')})`);
        }
      }
      if (!found.length) continue;
      run.overlapsWarned = [...warned].slice(-1000);
      for (const [name, others] of tell) {
        const w = run.workers.find(x => x.name === name);
        const shared = [...others].map(([o, files]) => `with ${o}: ${clip(files.join(', '), 600)}`).join('; ');
        tellWorker(run, w, `Files you change are also changed in another worker's worktree (${shared}). Keep your change to those files minimal, and expect to rebase onto ${w.base || 'your base'} when the other one lands first.`, 'overlap');
      }
      addEvent(run, { worker: null, kind: 'overlap', quiet: true, text: `files changed in more than one worktree: ${clip(found.join('; '), 1500)}. The workers involved are told. Serialize them, or expect a conflict when the later one lands` });
    }
  }

  const overlapTimer = overlapCheckMs > 0 ? setInterval(() => {
    try { checkOverlaps(); } catch (e) { console.error('[orchestration] overlap check error:', e.message); }
  }, overlapCheckMs) : null;
  overlapTimer?.unref?.();

  // --- Watch: stuck coordination ---
  //
  // Plain code, no model: every watchCheckMs each live run is looked at for
  //  1. a worker whose last report is "blocked" and names a peer (its id or
  //     name in the summary / open text) that has since finished (reported
  //     done or failed, landed, or closed), the blocked worker idle for more
  //     than waitPeerMs since then;
  //  2. an owner message to the orchestrator unanswered for more than
  //     ownerUnansweredMs while the orchestrator is idle (unansweredOwner).
  // All findings of one pass are ONE "watch" event that wakes the
  // orchestrator, worded as an action; workers are never messaged from here.
  // run.watchSent keeps { at, n } per finding: reported once, and once more
  // after watchRepeatMs if still true. Off for mirror runs (no orchestrator
  // session here), paused runs, and while the orchestrator is being refreshed
  // or paused (the fresh one gets the events anyway).
  const mins = (ms) => Math.max(1, Math.round(ms / 60000));
  const nameRe = (n) => new RegExp(`(?<![\\w-])${String(n).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i');

  // When a peer finished (ms), or 0 while it has not: its done / failed
  // report, its landing, or its closing - the earliest.
  function peerFinishedAt(p) {
    const t = [];
    if (['done', 'failed'].includes(p.lastReport?.status)) t.push(Date.parse(p.lastReport.at || '') || 0);
    if (p.landingResult?.outcome === 'landed') t.push(Date.parse(p.landingResult.at || '') || 0);
    if (p.closed) t.push(Date.parse(p.closedAt || '') || 0);
    const ok = t.filter(Boolean);
    return ok.length ? Math.min(...ok) : 0;
  }

  function watchFindings(run, orch, now) {
    const found = [];   // { key, text }
    for (const w of run.workers) {
      const rep = w.lastReport;
      if (rep?.status !== 'blocked' || w.deleted || w.closed || w.abandoned || w.paused) continue;
      const live = liveOf(run, w);
      if (!live?.session.running || live.session.busy) continue;
      const blockedAt = Date.parse(rep.at || '') || 0;
      const text = `${rep.summary || ''}\n${rep.open || ''}`;
      const idleSince = workerSnapshot(run, w).lastActivity;
      for (const p of run.workers) {
        if (p === w || p.deleted || (!nameRe(p.id).test(text) && !nameRe(p.name).test(text))) continue;
        const plive = liveOf(run, p);
        if (plive?.session.running && plive.session.busy) continue;   // working again
        const at = peerFinishedAt(p);
        if (!at || at <= blockedAt || now - Math.max(at, idleSince) <= waitPeerMs) continue;
        found.push({ key: `peer:${w.id}:${p.id}:${rep.at}`, text: `${w.name} is blocked on ${p.name}, which finished ${mins(now - at)} min ago: message ${w.name} what to do.` });
      }
    }
    const idle = orch.session.running && !orch.session.busy && !run.busy;
    if (idle) {
      for (const m of unansweredOwner(run, { previous: orch.session })) {
        const at = Date.parse(m.startedAt || m.at) || 0;
        if (!at || now - at <= ownerUnansweredMs) continue;
        found.push({ key: `owner:${m.id || m.at}`, text: `An owner message has been unanswered for ${mins(now - at)} min while you are idle (“${clip(String(m.text).replace(/\s+/g, ' '), 160)}”): answer it or act on it now.` });
      }
    }
    return found;
  }

  function checkWatch({ now = Date.now() } = {}) {
    const dirs = new Set(findByStamp(st => st.role === 'orchestrator' || st.role === 'worker').filter(m => m.session.running).map(m => m.stamp.runDir));
    for (const dir of dirs) {
      const run = loadRun(dir);
      if (!run || run.mirror || run.paused || run.pausing || run.refreshing || run.closed) continue;
      const orch = orchestratorSession(run);
      if (!orch?.session.running || control?.isPausing(orch.session)) continue;
      const sent = run.watchSent || {};
      const fresh = watchFindings(run, orch, now).filter(f => {
        const s = sent[f.key];
        return !s || (s.n < 2 && now - s.at >= watchRepeatMs);
      });
      if (!fresh.length) continue;
      for (const f of fresh) sent[f.key] = { at: now, n: (sent[f.key]?.n || 0) + 1 };
      run.watchSent = Object.fromEntries(Object.entries(sent).sort((a, b) => a[1].at - b[1].at).slice(-200));
      addEvent(run, { worker: null, kind: 'watch', text: fresh.map(f => f.text).join('\n') });
    }
  }

  const watchTimer = watchCheckMs > 0 ? setInterval(() => {
    try { checkWatch(); } catch (e) { console.error('[orchestration] watch check error:', e.message); }
  }, watchCheckMs) : null;
  watchTimer?.unref?.();

  // undo_landing (orchestrator tool): revert a landing's merge on its base, a
  // new commit. `landing` is its merge sha (a prefix will do), else the newest
  // landing of `worker` not undone yet.
  async function undoLanding(instanceId, { landing: sha, worker } = {}) {
    const { run } = callerRun(instanceId, 'orchestrator');
    const want = String(sha || '').trim();
    const list = run.landings || [];
    const rec = want
      ? list.find(l => l.mergeSha.startsWith(want))
      : [...list].reverse().find(l => !l.undone && (l.worker === worker || run.workers.find(w => w.id === worker)?.name === l.worker));
    if (!rec) throw new Error(want ? `no landing ${want} in this run` : `no landing of ${worker || '(no worker given)'} to undo`);
    if (rec.undone) throw new Error(`landing ${rec.mergeSha} was already undone by ${rec.undone.revertSha}`);
    const w = run.workers.find(x => x.name === rec.worker);
    const repo = w?.worktree?.repo || w?.removedWorktree?.repo || gitToplevel(run.root);
    const r = await landing.undo({ repo, base: rec.base, mergeSha: rec.mergeSha });
    if (r.outcome !== 'reverted') {
      const why = r.outcome === 'owner-dirty' && r.files.length
        ? `uncommitted changes in ${r.checkout} to files the revert changes (${r.files.join(', ')}); nothing changed`
        : `${r.message}; nothing changed`;
      throw new Error(`cannot undo ${rec.mergeSha}: ${why}`);
    }
    const fresh = loadRun(run.runDir);
    const fr = (fresh.landings || []).find(l => l.mergeSha === rec.mergeSha);
    fr.undone = { at: new Date().toISOString(), revertSha: r.revertSha };
    addEvent(fresh, { worker: rec.worker, kind: 'undone', text: `landing ${rec.mergeSha} of ${rec.worker} reverted by ${r.revertSha} on ${rec.base}`, delivered: true });
    return { undone: rec.mergeSha, revertSha: r.revertSha, base: rec.base, worker: rec.worker };
  }

  // --- Pause, refresh, resume ---

  function relayText(run, names) {
    return [
      `[vistaclair pause] The owner is pausing this run (for example for a reboot). It will be resumed later from everyone's notes.`,
      `1. Now send each running worker (${names.map(n => `\`${n}\``).join(', ')}) its pause instructions with SendMessage: what to finish (a productive edit in progress), what to drop (tests, probes, builds, validation — they are re-run after the resume), and to bring its TODO.md up to date, write \`## Resume\` in its NOTES.md and report "paused".`,
      '2. Launch nothing new. Then stop and wait: you will be told when every worker is paused.',
    ].join('\n');
  }

  function finalText(run) {
    return `[vistaclair pause] Every worker of run ${run.runId} is paused. Bring your TODO.md up to date and write the \`## Resume\` section of your NOTES.md (${orchestratorDir(run)}) for the whole run: each worker's state (its own folder holds its notes), decisions taken, what is open, the next steps. Reply PAUSED.`;
  }

  function refreshWhy(r) {
    return r.reason === 'auto' ? `your context reached ${r.pct}% of its compaction threshold`
      : r.reason === 'compaction' ? 'you compacted' : 'the owner asked for it';
  }

  // The refresh instruction: notes in a fixed outline, complete enough that a
  // successor who knows only them and the server's records carries on.
  function refreshText(run) {
    const r = run.refreshing || {};
    const who = r.reason === 'auto' ? `Your context is at ${r.pct}% of its compaction threshold: Vistaclair is refreshing you before it compacts`
      : r.reason === 'compaction' ? 'You have just compacted: Vistaclair is refreshing you' : 'The owner is refreshing you';
    return [
      `[vistaclair pause] ${who} (refresh #${r.n || 1}). This session will be replaced by a fresh orchestrator with a clean context that continues run ${run.runId} from your notes. Workers keep running; their reports, events and messages wait for your successor. Launch nothing and message no one now.`,
      `Bring your TODO.md up to date, then write the \`## Resume\` section of your NOTES.md (${orchestratorDir(run)}) with these parts — your successor knows only your notes and the server's records:`,
      '### Workers — every running, paused or queued worker by name: what it does, what you await from it.',
      '### Decisions — each with why.',
      '### Suspicions / hypotheses',
      '### Ruled out',
      '### Promises to the owner — including anything promised "later" or "at the end".',
      '### Open owner questions — every open owner item by its id (o3), and any question you asked the owner in chat that is still unanswered.',
      '### Next steps',
      'Reply PAUSED.',
    ].join('\n');
  }

  // What the orchestrator's resume note leaves out: the running and paused
  // workers and the open owner items it does not name. The re-ask, or null.
  function resumeGaps(runId) {
    const run = getRun(runId);
    if (!run?.refreshing) return null;
    const resume = folders.readFolder(orchestratorDir(run))?.resume || '';
    const flat = normText(resume);
    const names = (x) => x && new RegExp(`(^|[^\\w-])${String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w-])`, 'i').test(resume);
    const workers = run.workers.filter(w => (w.paused || liveOf(run, w)?.session.running) && !names(w.name) && !names(w.id));
    const items = orderedOwnerItems(run).filter(i => !names(i.id) && !(i.key && names(i.key)) && !(normText(i.what) && flat.includes(normText(i.what))));
    if (!workers.length && !items.length) return null;
    const missing = [
      workers.length ? `the workers ${workers.map(w => `\`${w.name}\``).join(', ')}` : '',
      items.length ? `the open owner items ${items.map(i => `${i.id} (${clip(i.what, 80)})`).join(', ')}` : '',
    ].filter(Boolean).join('; and ');
    return `[vistaclair pause] Your \`## Resume\` (${path.join(orchestratorDir(run), 'NOTES.md')}) does not name ${missing}. Add each — a worker under Workers (what it does, what you await from it), an owner item under Open owner questions (by its id) — then reply PAUSED.`;
  }

  function workerPauseText(run, w) {
    return `${pauseText(w.sessionDir || '(your session folder)')}\nBefore replying, report status "paused" with the \`report\` tool (summary: your resume note in two lines).`;
  }

  function workerRestartText(run, w, why) {
    return `${workerPauseText(run, w)}\n[vistaclair restart] ${why}: when you have written the note and reported, the server starts a fresh session of you (same address, folder and branch) that continues from your brief and notes. Nothing else changes for your orchestrator.`;
  }

  function warmupText(run) {
    const paused = run.workers.filter(w => w.paused).map(w => `\`${w.name}\``);
    return [
      `[vistaclair resume] Run ${run.runId} was paused and is now resumed. Read your TODO.md and the \`## Resume\` section of your NOTES.md (${orchestratorDir(run)}), then each paused worker's TODO.md and NOTES.md (list_workers gives the paths).`,
      paused.length
        ? `Warm up the run: for each paused worker (${paused.join(', ')}) call resume_worker with mode "continue" (it keeps its own context) or "fresh" (a clean session from its brief and notes — use it when its notes and its reported files disagree, or it looked confused before the pause), and a message saying what to do first. Never relaunch a paused worker's task with launch_cli.`
        : 'No worker is paused: continue the run from your TODO.',
    ].join('\n');
  }

  // Pause a whole run. The orchestrator relays the pause to its running workers
  // (a worker it has not messaged within relayFallbackMs hears it from the
  // server); each worker writes its resume note and is closed; the orchestrator
  // writes its own last and is closed too. A run whose orchestrator is not
  // running pauses its workers directly.
  function pauseRun(runId) {
    const run = getRun(runId);
    if (!run) throw new Error('run not found');
    assertNotMirror(run);
    if (!control) throw new Error('pause is not available');
    if (run.pausing) return { already: true };
    const orch = orchestratorSession(run);
    if (run.refreshing || (orch && control.isPausing(orch.session))) throw new Error('the orchestrator is being refreshed; pause the run once the fresh one is up');
    const orchRunning = !!orch?.session.running;
    const workers = runningWorkers(run);
    const method = methodOf(run);
    const h = method.handover;
    const since = Date.now();
    run.pausing = { at: new Date().toISOString(), workers: workers.map(w => w.name), relayed: [], finalTyped: !workers.length };
    saveRun(run);
    for (const w of workers) {
      const ws = workerSession(run, w.id);
      const text = method.workerPause(run, w, {}, methodApi);
      // A worker being restarted pauses like the others: its handover becomes a pause.
      const entry = control.pauseEntry?.(ws.session);
      if (entry?.meta?.restart) {
        entry.meta = { runId, role: 'worker', workerId: w.id };
        clearRestartTimer(run.runId, w.id);
      }
      control.pause(ws.tabId, {
        type: !orchRunning, text, stopText: text,
        hookText: orchRunning ? `[vistaclair pause] The owner is pausing this run. Start no new work; your orchestrator \`${run.orchestrator}\` is sending you what to finish.` : null,
        checkNote: () => { const r = getRun(runId); const x = r && r.workers.find(y => y.id === w.id); return x ? h.workerGap(r, x, since, methodApi) : null; },
        meta: { runId, role: 'worker', workerId: w.id },
      });
      if (orchRunning) relayTimers.set(w.name, setTimeout(() => relayFallback(runId, w.id), relayFallbackMs));
    }
    if (orchRunning) {
      const text = workers.length ? h.relay(run, workers.map(w => w.name), methodApi) : h.final(run, methodApi);
      control.pause(orch.tabId, {
        text, hookText: text, stopText: h.final(run, methodApi),
        holdUntil: () => workersStillPausing(runId),
        checkNote: () => { const r = getRun(runId); return r ? h.gaps(r, methodApi) : null; },
        meta: { runId, role: 'orchestrator', mode: 'pause' },
      });
    } else if (!workers.length) {
      run.pausing = null;
      run.paused = { at: new Date().toISOString(), workers: [] };
      saveRun(run);
    }
    return { pausing: true, workers: workers.map(w => w.name), orchestrator: orchRunning };
  }

  function workersStillPausing(runId) {
    const run = getRun(runId);
    if (!run?.pausing) return false;
    return run.pausing.workers.some(name => {
      const w = run.workers.find(x => x.name === name);
      const ws = w && workerSession(run, w.id);
      return !!(ws?.session.running && control.isPausing(ws.session));
    });
  }

  function relayFallback(runId, workerId) {
    const run = getRun(runId);
    const w = run?.workers.find(x => x.id === workerId);
    if (!run?.pausing || !w) return;
    relayTimers.delete(w.name);
    if (run.pausing.relayed.includes(w.name)) return;
    const ws = workerSession(run, w.id);
    if (ws && control.isPausing(ws.session)) control.deliver(ws.tabId, methodOf(run).workerPause(run, w, {}, methodApi));
  }

  // A pausing member was saved and closed (session-control). Workers: mark
  // paused; the last one tells the orchestrator to write its own note.
  // Orchestrator: a pause ends the run's pausing; a refresh starts the fresh one.
  function onMemberFinalized(session, p) {
    const stamp = stampOf(session);
    if (!stamp) return;
    const run = loadRun(stamp.runDir);
    if (!run) return;
    if (stamp.role === 'worker') {
      const w = run.workers.find(x => x.id === stamp.workerId);
      if (!w) return;
      if (p.meta?.restart) {
        clearRestartTimer(run.runId, w.id);
        // A run pause meanwhile has rewritten the entry; if it did not, this is a restart.
        if (!run.pausing) { finishWorkerRestart(run, w, session); return; }
      }
      w.paused = true;
      w.pausedAt = new Date().toISOString();
      if (typeof session.costUsd === 'number') w.costUsd = session.costUsd;
      clearTimeout(relayTimers.get(w.name));
      relayTimers.delete(w.name);
      saveRun(run);
      if (run.pausing && !workersStillPausing(run.runId)) {
        const orch = orchestratorSession(run);
        if (orch?.session.running && control.isPausing(orch.session)) {
          if (!run.pausing.finalTyped) {
            run.pausing.finalTyped = true;
            saveRun(run);
            control.deliver(orch.tabId, methodOf(run).handover.final(run, methodApi));
          }
        } else {
          run.paused = { at: new Date().toISOString(), workers: run.pausing.workers };
          run.pausing = null;
          saveRun(run);
        }
      }
      pumpQueue(run.runDir);   // a freed slot; nothing starts while the run pauses
      return;
    }
    if (p.meta?.mode === 'refresh') {
      swapOrchestrator(run, { settings: session.getSettings(), title: session.title, replaces: session.sessId, previous: session });
      return;
    }
    run.paused = { at: new Date().toISOString(), workers: run.pausing?.workers || [] };
    run.pausing = null;
    saveRun(run);
  }

  // Replace a running orchestrator with a fresh one: it writes its notes, is
  // closed, and a new session (same address, card and folder, clean context)
  // continues from them. The owner's "↻ Fresh"; the automatic ones (context
  // near the compaction threshold, a compaction) go through startRefresh too.
  function refreshOrchestrator(runId) {
    if (!control) throw new Error('refresh is not available');
    const run = getRun(runId);
    if (!run) throw new Error('run not found');
    assertNotMirror(run);
    if (run.pausing) throw new Error('the run is being paused');
    if (run.refreshing) throw new Error('the orchestrator is already being refreshed');
    const orch = orchestratorSession(run);
    if (!orch?.session.running) throw new Error('the orchestrator is not running: restart it fresh from the "+" menu');
    return startRefresh(run, { reason: 'owner' });
  }

  // --- Orchestrator refresh ---
  // run.refreshing = { at, cursor, reason: auto|compaction|owner, pct, n,
  // afterCompaction, timedOut } from the start of a refresh to the swap. The
  // old session gets no event and no inbox message after `cursor` (the
  // delivery cursor at the start), nor any typed notice; workers, landings and
  // the launch queue go on. At the swap the new session (same address) gets
  // every event after the cursor (run.handover labels them) and the inbox.

  const autoRefreshOf = (run) => run.autoRefresh !== false;

  function startRefresh(run, { reason, pct = null }) {
    const orch = orchestratorSession(run);
    if (!orch?.session.running) throw new Error('the orchestrator is not running');
    const h = methodOf(run).handover;
    run.refreshing = {
      at: new Date().toISOString(), cursor: run.delivered, reason, n: (run.refreshes || 0) + 1,
      ...(pct != null ? { pct } : {}), ...(reason === 'compaction' ? { afterCompaction: true } : {}),
    };
    saveRun(run);
    try {
      control.pause(orch.tabId, {
        text: h.refresh(run, methodApi), checkNote: () => { const r = getRun(run.runId); return r ? h.gaps(r, methodApi) : null; },
        meta: { runId: run.runId, role: 'orchestrator', mode: 'refresh' },
      });
    } catch (e) {
      run.refreshing = null;
      saveRun(run);
      throw e;
    }
    clearTimeout(refreshTimers.get(run.runId));
    const t = setTimeout(() => refreshTimedOut(run.runId), refreshTimeoutMs);
    t.unref?.();
    refreshTimers.set(run.runId, t);
    return { refreshing: true, reason, n: run.refreshing.n };
  }

  // No PAUSED in time: the old session is stopped (finalize swaps), or, gone
  // already, the swap goes on from its saved entry.
  function refreshTimedOut(runId) {
    refreshTimers.delete(runId);
    const run = getRun(runId);
    if (!run?.refreshing) return;
    run.refreshing.timedOut = true;
    saveRun(run);
    const orch = orchestratorSession(run);
    if (orch?.session.running && control.isPausing(orch.session)) {
      try { control.interrupt(orch.tabId); return; } catch (e) { console.error('[orchestration] refresh timeout:', e.message); }
    }
    const entry = savedMember(run, st => st.role === 'orchestrator');
    if (orch) {
      orch.session.noteRetired?.();
      mgr.closeQuiet?.(orch.tabId, 'refresh');
    }
    swapOrchestrator(run, {
      settings: orch?.session.getSettings() || entry?.settings, title: orch?.session.title || entry?.title,
      replaces: orch?.session.sessId || entry?.id, previous: orch?.session || (entry ? { sessId: entry.id, cwd: entry.cwd } : null),
    });
  }

  function swapOrchestrator(run, { settings, title, replaces, previous }) {
    clearTimeout(refreshTimers.get(run.runId));
    refreshTimers.delete(run.runId);
    const r = run.refreshing;
    if (!r) return null;   // swapped already
    const carried = carryUnsent(run, previous, r);
    return freshOrchestrator(run, { settings, title, replaces, refresh: r, previous, carried });
  }

  // The orchestrator's context against its compaction threshold (an SDK
  // session's), or null when nothing counted it.
  function contextRatio(session) {
    const c = session?.context;
    return c && c.tokens > 0 && c.compactAt > 0 ? c.tokens / c.compactAt : null;
  }

  // An AskUserQuestion form of this session waiting for the owner.
  function questionPending(session) {
    for (const q of pendingQuestions.values()) if (q.instanceId && q.instanceId === session.instanceId) return true;
    return false;
  }

  // Start a refresh when the orchestrator nears its compaction threshold:
  // idle at AUTO_REFRESH_AT, or `busy` (a tool boundary of a long turn) at
  // AUTO_REFRESH_BUSY_AT. Never while the run pauses or refreshes, nor while
  // a form of it waits for the owner.
  function maybeAutoRefresh(session, { busy = false } = {}) {
    if (!control || !session?.running) return null;
    const st = stampOf(session);
    if (st?.role !== 'orchestrator' || !st.runDir) return null;
    const ratio = contextRatio(session);
    if (ratio == null || ratio < (busy ? AUTO_REFRESH_BUSY_AT : AUTO_REFRESH_AT)) return null;
    if (!busy && session.busy) return null;
    if (control.isPausing(session) || questionPending(session)) return null;
    const run = loadRun(st.runDir);
    if (!run || run.mirror || !autoRefreshOf(run) || run.pausing || run.refreshing) return null;
    return startRefresh(run, { reason: 'auto', pct: Math.round(ratio * 100) });
  }

  // An SDK status (each reply, a turn's end): an idle orchestrator past the threshold.
  function onStatusBroadcast(m) {
    if (m?.type !== 'sdk:event' || m.ev?.platform?.kind !== 'status' || m.ev.platform.state !== 'idle' || !m.sessId) return;
    for (const s of mgr.sessions.values()) {
      if (s.sessId !== m.sessId) continue;
      try { maybeAutoRefresh(s); } catch (e) { console.error('[orchestration] auto-refresh:', e.message); }
      try { notePeak(s); } catch (e) { console.error('[orchestration] context peak:', e.message); }
      try { maybeWorkerRestart(s); } catch (e) { console.error('[orchestration] worker restart:', e.message); }
      return;
    }
  }

  // The most context a worker has had (w.contextPeak, tokens), saved when it grows.
  function notePeak(session) {
    const tokens = session?.context?.tokens;
    const st = stampOf(session);
    if (st?.role !== 'worker' || !st.runDir || !(tokens > 0)) return;
    const run = loadRun(st.runDir);
    const w = run?.workers.find(x => x.id === st.workerId);
    if (!w || !(tokens > (w.contextPeak || 0))) return;
    w.contextPeak = tokens;
    saveRun(run);
  }

  // B20: the run's method's setting of "Gemini workers" (docs/session-limits.md);
  // an unknown method (or none) allows, as before the setting existed.
  function geminiSetting(run) {
    const method = methodOf(run);
    return !method || prefs.get('geminiWorkers', method.prefs) !== false;
  }
  // The owner's choice for this run (setRunGeminiWorkers), else the method's setting.
  const geminiAllowed = (run) => (typeof run.geminiWorkers === 'boolean' ? run.geminiWorkers : geminiSetting(run));

  // --- Worker restart (instead of a compaction) ---

  // The method's setting "restart a worker at this share of its compaction
  // threshold" (docs/session-limits.md); 0 (or none, or an unknown method) is off.
  function workerRestartSetting(run) {
    const method = methodOf(run);
    const v = method ? prefs.get('workerRestartAt', method.prefs) : 0;
    return typeof v === 'number' && v > 0 ? v : 0;
  }

  // A worker whose pause is a restart (meta.restart): no pause for the owner.
  const restarting = (session) => !!control?.pauseEntry?.(session)?.meta?.restart;
  const restartKey = (runId, workerId) => `${runId}:${workerId}`;
  function clearRestartTimer(runId, workerId) {
    const key = restartKey(runId, workerId);
    clearTimeout(restartTimers.get(key));
    restartTimers.delete(key);
  }

  // Start a restart when a worker's context reaches the setting: idle, or `busy`
  // (a tool boundary of a long turn) at least AUTO_REFRESH_BUSY_AT. Never for a
  // remote or mirror worker, while the run pauses, after a final report, with a
  // form waiting for the owner, or while it is being stopped.
  function maybeWorkerRestart(session, { busy = false } = {}) {
    if (!control || !session?.running) return null;
    const st = stampOf(session);
    if (st?.role !== 'worker' || !st.runDir) return null;
    const run = loadRun(st.runDir);
    if (!run || run.mirror || run.pausing || run.paused) return null;
    const w = run.workers.find(x => x.id === st.workerId);
    if (!w || w.remote) return null;
    const at = workerRestartSetting(run);
    if (!(at > 0)) return null;
    const ratio = contextRatio(session);
    // A Gemini worker with no context count yet: restart after N turns instead.
    const turnsAt = ratio == null && !busy && session.engine === 'agy' ? agyRestartTurns() : 0;
    const turnsDue = turnsAt > 0 && (w.turns || 0) >= turnsAt;
    if (!turnsDue && (ratio == null || ratio < (busy ? Math.max(at, AUTO_REFRESH_BUSY_AT) : at))) return null;
    if (!busy && session.busy) return null;
    if (control.isPausing(session) || questionPending(session) || vol(w.name).stopping) return null;
    // A final report ends the work, unless a later turn has begun since.
    const last = w.lastReport;
    if (last && ['done', 'failed', 'blocked'].includes(last.status) && !(session.busy && session.busySince > Date.parse(last.at))) return null;
    if (turnsDue) return startWorkerRestart(run, w, session, { turns: w.turns, reason: 'turns' });
    return startWorkerRestart(run, w, session, { pct: Math.round(ratio * 100), reason: 'context' });
  }

  // The global setting "agyWorkerRestartTurns", or 0 when not a number > 0.
  function agyRestartTurns() {
    const v = prefs.get('agyWorkerRestartTurns');
    return typeof v === 'number' && v > 0 ? v : 0;
  }

  function startWorkerRestart(run, w, session, { pct, turns, reason }) {
    const live = workerSession(run, w.id);
    if (!live?.session.running) throw new Error(`${w.name} is not running`);
    const why = reason === 'turns' ? `You have run ${turns} turns without a context count` : `Your context is at ${pct} % of its limit`;
    const method = methodOf(run);
    const text = method.workerPause(run, w, { why }, methodApi);
    const since = Date.now();
    control.pause(live.tabId, {
      text, stopText: text,
      checkNote: () => { const r = getRun(run.runId); const x = r && r.workers.find(y => y.id === w.id); return x ? method.handover.workerGap(r, x, since, methodApi) : null; },
      meta: { runId: run.runId, role: 'worker', workerId: w.id, mode: 'refresh', restart: true, reason },
    });
    clearRestartTimer(run.runId, w.id);
    const t = setTimeout(() => workerRestartTimedOut(run.runId, w.id), refreshTimeoutMs);
    t.unref?.();
    restartTimers.set(restartKey(run.runId, w.id), t);
    return { restarting: true, worker: w.name, ...(reason === 'turns' ? { turns } : { pct }) };
  }

  // No note in time: the old session is stopped (its finalize restarts it), or,
  // gone already, the fresh one starts from here.
  function workerRestartTimedOut(runId, workerId) {
    restartTimers.delete(restartKey(runId, workerId));
    const run = getRun(runId);
    const w = run?.workers.find(x => x.id === workerId);
    if (!w) return;
    const live = workerSession(run, w.id);
    if (live?.session.running) {
      if (restarting(live.session)) {
        try { control.interrupt(live.tabId); } catch (e) { console.error('[orchestration] restart timeout:', e.message); }
      }
      return;
    }
    if (run.pausing || w.paused) return;
    if (live) { live.session.noteRetired?.(); mgr.closeQuiet?.(live.tabId, 'refresh'); }
    finishWorkerRestart(run, w, null);
  }

  // The old session is closed (a handover): count the restart, then bring the
  // worker back fresh into its own slot. Everything is saved before bringBack,
  // which reloads run.json.
  function finishWorkerRestart(run, w, session) {
    clearRestartTimer(run.runId, w.id);
    const ratio = session ? contextRatio(session) : null;
    if (typeof session?.costUsd === 'number' && session.costUsd > 0) w.costUsd = session.costUsd;
    w.restarts = (w.restarts || 0) + 1;
    const turns = ratio == null && session?.engine === 'agy' && w.turns > 0 ? w.turns : null;
    w.lastRestart = { at: new Date().toISOString(), n: w.restarts, ...(ratio != null ? { pct: Math.round(ratio * 100) } : turns != null ? { turns } : {}) };
    w.turns = 0;
    saveRun(run);
    const pct = w.lastRestart.pct;
    try {
      const { tabId } = bringBack(run, w, { mode: 'fresh', keepSlot: true });
      seedResumedCost(tabId, w.costUsd);
      addEvent(loadRun(run.runDir), { worker: w.name, kind: 'restart', quiet: true, text: `${w.name} restarted fresh${pct != null ? ` at ${pct} % of its context` : turns != null ? ` after ${turns} turns` : ''} (restart #${w.restarts}): same address, folder and branch` });
    } catch (e) {
      const fresh = loadRun(run.runDir);
      const fw = fresh.workers.find(x => x.id === w.id);
      if (fw) { fw.paused = true; fw.pausedAt = new Date().toISOString(); }
      saveRun(fresh);
      addEvent(fresh, { worker: w.name, kind: 'restart', text: `${w.name}'s restart failed: ${e.message}. Bring it back with resume_worker (mode fresh).` });
      pumpQueue(fresh.runDir);
    }
  }

  // The orchestrator header's "Gemini workers" switch. Only the owner reaches it
  // (cli:runGeminiWorkers): no orchestrator tool sets it.
  function setRunGeminiWorkers(runId, on) {
    if (typeof on !== 'boolean') throw new Error('geminiWorkers must be true or false');
    const run = getRun(runId);
    if (!run) throw new Error('run not found');
    assertNotMirror(run);
    if (geminiAllowed(run) === on) return { runId: run.runId, geminiWorkers: on, changed: false };
    run.geminiWorkers = on;
    addEvent(run, { worker: null, kind: 'owner', text: on ? 'The owner allowed Gemini workers for this session.' : 'The owner switched Gemini workers off for this session.', delivered: true });
    return { runId: run.runId, geminiWorkers: on, changed: true };
  }

  // The run board's "Auto-refresh" toggle (default on).
  function setRunAutoRefresh(runId, on) {
    if (typeof on !== 'boolean') throw new Error('autoRefresh must be true or false');
    const run = getRun(runId);
    if (!run) throw new Error('run not found');
    assertNotMirror(run);
    if (autoRefreshOf(run) === on) return { runId: run.runId, autoRefresh: on, changed: false };
    run.autoRefresh = on;
    addEvent(run, { worker: null, kind: 'owner', text: `The owner turned the orchestrator's automatic refresh ${on ? 'on' : 'off'}.`, delivered: true });
    return { runId: run.runId, autoRefresh: on, changed: true };
  }

  function refreshEventText(r) {
    const what = r.reason === 'auto' ? `auto-refreshed at ${r.pct}%` : r.reason === 'compaction' ? 'refreshed after compaction' : 'refreshed by owner';
    return `${what} (#${r.n})${r.timedOut ? ' — the old session did not reply PAUSED in time; its resume note may be missing or partial' : ''}`;
  }

  // --- The owner's messages (<runDir>/owner-messages.jsonl) ---
  // Every owner message of the run, for a fresh orchestrator's seed: prompts
  // typed to the orchestrator, answers to its forms, owner-item answers. One
  // JSON object per line: { at, kind: prompt|form|owner-item, text, id? }.
  // A prompt from the dashboard's SDK panel is logged when it is sent
  // (ownerSubmit), with its id; the UserPromptSubmit of its turn then adds a
  // marker { at, kind: 'started', id } instead of a second entry. A prompt
  // typed during a refresh (queued: 'refresh') or carried over at the swap
  // (carried: true) went to the fresh orchestrator's inbox.

  // Vistaclair's own texts typed into an orchestrator, by their prefixes;
  // anything else (an "[Image: …]" prompt too) is the owner's.
  const NOTICE_PREFIXES = ['[vistaclair pause]', '[vistaclair resume]', '[vistaclair landing]', '[vistaclair]', '[orchestration]', '[message from '];
  const isNotice = (text) => NOTICE_PREFIXES.some(p => text.startsWith(p)) || CLI_INJECTED.test(text);

  function ownerLogFile(run) { return path.join(run.runDir, OWNER_LOG); }

  function appendOwnerLine(run, obj) {
    try { fs.appendFileSync(ownerLogFile(run), JSON.stringify(obj) + '\n'); } catch (e) { console.error('[orchestration] owner log:', e.message); }
  }

  function logOwner(run, kind, text, extra = {}) {
    const t = String(text ?? '').trim();
    if (!t) return;
    appendOwnerLine(run, { at: new Date().toISOString(), kind, ...extra, text: t });
  }

  // The messages, oldest first; a started marker becomes its entry's startedAt.
  function readOwnerLog(run) {
    let raw = '';
    try { raw = fs.readFileSync(ownerLogFile(run), 'utf8'); } catch { return []; }
    const out = [];
    const started = new Map();
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const m = JSON.parse(line);
        if (m?.kind === 'started' && m.id) { if (!started.has(m.id)) started.set(m.id, m.at); } else if (m && typeof m.text === 'string') out.push(m);
      } catch { /* a torn line */ }
    }
    for (const m of out) if (m.id && started.has(m.id)) m.startedAt = started.get(m.id);
    return out;
  }

  // An owner prompt worth recording: none of the server's notices, nor a late
  // answer (noteLate records it).
  const ownerText = (text) => { const t = String(text ?? '').trim(); return t && !isNotice(t) && !LATE_RE.test(t) ? t : ''; };

  // Prompts logged at their send whose turn has not started yet: runDir ->
  // [{ id, text }], oldest first. Matched (and marked started) by the
  // UserPromptSubmit of their turn; in memory only, like the sessions.
  const sentOwner = new Map();

  function noteSent(run, id, text) {
    sentOwner.set(run.runDir, [...(sentOwner.get(run.runDir) || []), { id, text }].slice(-50));
  }

  // The sent prompt this UserPromptSubmit starts (its id), taken off the list.
  function takeSent(run, prompt) {
    const list = sentOwner.get(run.runDir) || [];
    const i = list.findIndex(x => x.text === prompt || prompt.includes(x.text));
    if (i < 0) return null;
    const [hit] = list.splice(i, 1);
    return hit.id;
  }

  function dropSent(run, id) {
    const list = sentOwner.get(run.runDir);
    if (list) sentOwner.set(run.runDir, list.filter(x => x.id !== id));
  }

  const queuedLabel = (how, images) => `[owner message — ${how === 'refresh' ? 'typed while your predecessor was being refreshed' : 'sent to your predecessor, which never took it in before the refresh'}: it is for you; answer it${images ? `; its ${images} image(s) could not be carried over, ask the owner to send them again if needed` : ''}]`;

  // The owner's text from the dashboard's SDK panel (ws sdk:send) into a
  // run's orchestrator: logged now, with its id. While a refresh runs it
  // never reaches the old session: it waits in the run inbox for the fresh
  // orchestrator (its first hook brings it), labelled. null: not a run
  // orchestrator (the caller submits). { how: submitted|queued-refresh, id }.
  function ownerSubmit(session, text, { images = [] } = {}) {
    const st = stampOf(session);
    if (st?.role !== 'orchestrator' || !st.runDir) return null;
    const run = loadRun(st.runDir);
    if (!run || run.mirror) return null;
    const body = String(text ?? '');
    const t = ownerText(body);
    const imgs = Array.isArray(images) ? images : [];
    if (run.refreshing) {
      if (!body.trim()) throw new Error('the orchestrator is being refreshed: send the image(s) again once the fresh one is up');
      const id = crypto.randomUUID();
      queueMessage(run.runDir, run.orchestrator, `${queuedLabel('refresh', imgs.length)}\n${body.trim()}`);
      if (t) logOwner(run, 'prompt', t, { id, queued: 'refresh' });
      return { how: 'queued-refresh', id, ...(imgs.length ? { imagesDropped: imgs.length } : {}) };
    }
    if (run.agyTurns) { agyFreshInput(run); saveRun(run); }
    const r = session.submit(body, { images: imgs });
    const id = r?.id || crypto.randomUUID();
    if (t) {
      logOwner(run, 'prompt', t, { id });
      noteSent(run, id, t);
    }
    return { how: 'submitted', ...(r && typeof r === 'object' ? r : {}), id };
  }

  // At a refresh's swap: the owner's turns the old session never took in
  // (still queued, or cancelled by its close or the timeout's interrupt) go
  // to the fresh orchestrator's inbox verbatim, on the log. Their ids.
  function carryUnsent(run, previous, refresh) {
    const list = typeof previous?.unsentInputs === 'function' ? previous.unsentInputs(Date.parse(refresh?.at || '') || 0) : [];
    if (!list.length) return [];
    const logged = new Set(readOwnerLog(run).map(m => m.id).filter(Boolean));
    const ids = [];
    for (const u of list) {
      const body = String(u?.text ?? '').trim();
      if (!body || isNotice(body) || LATE_RE.test(body) || ids.includes(u.id)) continue;
      queueMessage(run.runDir, run.orchestrator, `${queuedLabel('carried', u.images?.length || 0)}\n${body}`);
      if (!u.id || !logged.has(u.id)) logOwner(run, 'prompt', body, { id: u.id || crypto.randomUUID(), carried: true });
      dropSent(run, u.id);
      ids.push(u.id);
    }
    return ids;
  }

  // The time of the orchestrator's last final reply (ms; 0: none; null: no
  // transcript to tell): a turn's closing text. A pause's or refresh's
  // PAUSED does not count (one ending in PAUSED, or naming it after `refresh` began). Cached per transcript file (size, mtime).
  const replyCache = new Map();
  function lastReplyAt(run, previous, refresh) {
    const sdk = (run.engine || 'cli') === 'sdk';
    const file = sdk ? path.join(orchestratorDir(run), 'transcript.jsonl')
      : previous?.sessId && typeof mgr.transcriptFile === 'function' ? mgr.transcriptFile(previous.cwd || run.root, previous.sessId) : null;
    if (!file) return null;
    let stat;
    try { stat = fs.statSync(file); } catch { return null; }
    const key = `${file}|${refresh?.at || ''}`;
    const hit = replyCache.get(key);
    if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) return hit.at;
    const from = refresh ? Date.parse(refresh.at) || Infinity : Infinity;
    let at = 0;
    for (const r of lastReplies(run, previous, Infinity)) {
      const t = Date.parse(r.at || '') || 0;
      if ((t >= from && /\bPAUSED\b/.test(r.text)) || /\bPAUSED\W*$/.test(r.text)) continue;
      at = Math.max(at, t);
    }
    if (replyCache.size > 50) replyCache.clear();
    replyCache.set(key, { size: stat.size, mtimeMs: stat.mtimeMs, at });
    return at;
  }

  // Owner messages the orchestrator has not answered: prompts and form
  // answers whose turn started after its last final reply (no transcript to
  // tell: since the last refresh), and the ones `carried` (ids) at a swap,
  // oldest first.
  function unansweredOwner(run, { previous = null, refresh = null, carried = [] } = {}) {
    const after = lastReplyAt(run, previous, refresh) ?? (Date.parse(run.lastRefresh?.at || '') || 0);
    const keep = new Set(carried);
    return readOwnerLog(run).filter(m => (m.kind === 'prompt' || m.kind === 'form') && !m.discarded
      && ((m.id && keep.has(m.id)) || (Date.parse(m.startedAt || m.at) || 0) > after));
  }

  // The owner answered a form an orchestrator asked (askUser).
  function noteFormAnswer(instanceId, questions, answer) {
    const session = mgr.getByInstanceId(instanceId);
    const st = stampOf(session);
    if (st?.role !== 'orchestrator') return;
    const run = loadRun(st.runDir);
    if (!run) return;
    const list = Array.isArray(answer) ? answer : [answer];
    if (list.some(a => a?.id === '_cancelled')) { logOwner(run, 'form', '(the owner cancelled the form)'); return; }
    const asked = new Map((questions || []).map(q => [q?.id, q?.question]));
    const show = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
    logOwner(run, 'form', list.map(a => (a && typeof a === 'object' && 'answer' in a)
      ? `Q: ${a.question || asked.get(a.id) || a.id || ''}\nA: ${show(a.answer)}` : show(a)).join('\n\n'));
  }

  // --- A late answer to an expired form (src/ask-lifecycle.js) ---

  // The asker's run address, or null for a plain session.
  function askAddress(session) {
    const st = stampOf(session);
    if (!st?.runDir) return null;
    return { runDir: st.runDir, runId: st.runId, role: st.role, workerId: st.workerId || null, name: session.getSettings().name || st.role };
  }

  // The orchestrator is being replaced by a refresh: its end is that swap.
  function isRefreshing(session) {
    const st = stampOf(session);
    return st?.role === 'orchestrator' && !!st.runDir && !!loadRun(st.runDir)?.refreshing;
  }

  // Into the CURRENT session at `address` (after a refresh, the new
  // orchestrator): delivered like a message (deliver: idle, a turn; busy, its
  // next hook; refreshing, the fresh one); none running, its inbox, which its
  // next start takes. { how: submitted|queued|queued-not-running, to }.
  function deliverLate(address, text) {
    const run = loadRun(address.runDir);
    if (!run) throw new Error('its run is gone');
    const named = findByStamp(st => st.runDir === address.runDir).filter(m => m.session.getSettings().name === address.name);
    const hit = named.find(m => m.session.running);
    if (!hit) {
      queueMessage(run.runDir, address.name, text);
      return { how: 'queued-not-running', to: address.name };
    }
    const w = address.workerId ? run.workers.find(x => x.id === address.workerId) : null;
    const how = w?.remote ? submitRemote(hit.session, address.name, text, 'owner') : deliver(hit.session, address.name, text, 'owner');
    return { how, to: address.name };
  }

  // The late answer (or its discard) on the record: an orchestrator's goes to
  // the owner log (the seed of a later refresh), flagged late; a worker's sent
  // answer is an owner follow-up. Its prompt is not recorded again (LATE_RE).
  function noteLate(address, text, { discarded = false } = {}) {
    const run = loadRun(address.runDir);
    if (!run) return;
    if (address.role === 'orchestrator') logOwner(run, 'form', text, { late: true, ...(discarded ? { discarded: true } : {}) });
    else if (!discarded && address.workerId) addFollowUp(run, address.workerId, text, 'owner');
  }

  function orchestratorSettings(run) {
    const card = methodOf(run).orchestratorCard(run, cardOpts(run));
    return {
      ...run.base.stamps,
      engine: run.engine || 'cli',
      ...authOf(run),
      name: run.orchestrator,
      sessionDir: orchestratorDir(run),
      orchestration: { runId: run.runId, role: 'orchestrator', runDir: run.runDir },
      appendSystemPrompt: run.base.appendSystemPrompt ? `${run.base.appendSystemPrompt}\n\n${card}` : card,
      settingsFile: writeSessionSettings(run, run.orchestrator, run.base.settingsFile),
      ...(run.orchestratorModel ? { model: run.orchestratorModel } : {}),
      ...methodOf(run).sessionFlags,
      ...agyOrchestratorOf(run),
    };
  }

  // A member's model was switched on its live SDK session (sdk:setModel). A
  // worker's run.json entry follows, so a fresh restart (workerSettings) and
  // describeRun use it; the orchestrator's model lives in its own settings
  // (manifest, saved entry), kept here too for a fresh start without an entry.
  function memberModelChanged(session, model) {
    const stamp = stampOf(session);
    const run = stamp ? loadRun(stamp.runDir) : null;
    if (!run || !model) return false;
    if (stamp.role === 'worker') {
      const w = run.workers.find(x => x.id === stamp.workerId);
      if (!w) return false;
      w.model = model;
    } else {
      run.orchestratorModel = model;
    }
    saveRun(run);
    return true;
  }

  // A model map for the whole run (the SDK toolbar's Models dialog): every
  // live member's settings (the proxy reads them per request, so the next
  // request is rewritten), every member's saved entry (a resume reads it),
  // and the run's base stamps, so a worker launched or restarted later and a
  // fresh orchestrator inherit it. Targets not usable now are dropped; an
  // empty map routes nothing.
  function setRunModelMap(runId, value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('modelMap must be an object');
    const run = getRun(runId);
    if (!run) throw new Error('run not found');
    const modelMap = parseModelMap(value, remapTargets()) || Object.fromEntries(MODEL_FAMILIES.map(f => [f, null]));
    run.base.stamps = { ...run.base.stamps, modelMap };
    saveRun(run);
    const live = findByStamp(st => st.runId === run.runId);
    for (const { session } of live) {
      session.updateSettings({ modelMap });
      mgr.noteSettingsChanged?.(session);
    }
    patchSavedMembers(run, new Set(live.map(m => m.session.sessId).filter(Boolean)), { modelMap });
    return { runId: run.runId, modelMap, sessions: live.length };
  }

  // Every saved entry of the run's members but `liveIds` takes `patch`: a
  // resume reads it.
  function patchSavedMembers(run, liveIds, patch, { skipAgy = false } = {}) {
    for (const e of savedEntries()) {
      if (e.settings?.orchestration?.runId !== run.runId || liveIds.has(e.id)) continue;
      if (skipAgy && e.settings?.engine === 'agy') continue;
      mgr.patchSavedSettings?.(e.id, (st) => ({ ...st, ...patch }));
    }
  }

  // A run-wide switch's sessions: the run's tabs and the external sessions
  // (an add-on's, src/external-session.js) stamped with it. `live`: those
  // running; the rest only carry the setting (`patch`) to their next launch,
  // as the saved entries of the members without a tab do. An agy member (the
  // neon orchestrator, a neon worker: Google subscription, Gemini model) is
  // no target of a model or billing switch.
  function switchTargets(run, patch) {
    const all = findByStamp(st => st.runId === run.runId).map(m => m.session);
    const ext = mgr.external instanceof Map ? [...mgr.external.values()] : [];
    for (const s of ext) if (stampOf(s)?.runId === run.runId) all.push(s);
    const sessions = all.filter(s => s.engine !== 'agy');
    const live = sessions.filter(s => s.running);
    for (const s of sessions) {
      if (s.running || s.external) continue;
      s.updateSettings(patch);
      mgr.noteSettingsChanged?.(s);
    }
    const skip = new Set(all.filter(s => s.engine === 'agy' || s.running).map(s => s.sessId).filter(Boolean));
    patchSavedMembers(run, skip, patch, { skipAgy: true });
    return live;
  }

  // `fn(session)` on every live member, as its tab's own switch would: one
  // that throws or rejects is named in out.failed and the others go on.
  async function switchMembers(live, fn, out, what) {
    await Promise.all(live.map(async (session) => {
      const member = session.getSettings().name || session.tabId;
      try {
        await fn(session);
        out.switched.push(member);
      } catch (e) {
        out.failed.push({ member, error: String(e?.message || e) });
        console.error(`[orchestration] ${what} of ${member}: ${e?.message || e}`);
      }
    }));
  }

  // The billing for the whole run (the SDK toolbar's toggle, a usage-limit
  // notice's "Continue on API credits", ctx.orchestration.setRunAuth): every
  // live member switches (SdkSession.setAuth: at once when idle, after its
  // turn when busy, a pausing one only in its settings; an external one
  // through its adapter), every stopped member's saved entry follows (a
  // resume reads it), and run.auth, so a worker launched or restarted later
  // and a fresh orchestrator inherit it. continueTurn: a member the usage
  // limit stopped goes on after its switch. A refusal (bad auth, unknown or
  // terminal run, missing credential) changes nothing. Resolves { runId,
  // auth, switched: [name], failed: [{ member, error }], sessions (live
  // members), applied: { now | pending | already | saved | failed: n } }.
  async function setRunAuth(runId, auth, { continueTurn = false } = {}) {
    if (auth !== 'apikey' && auth !== 'subscription') throw new Error('auth must be "apikey" or "subscription"');
    const run = getRun(runId);
    if (!run) throw new Error('run not found');
    if (run.engine !== 'sdk') throw new Error('only an Agent SDK run has a billing switch');
    const creds = claudeCredentials() || {};
    if (auth === 'apikey' && !creds.apiKey) throw new Error('No Anthropic API key is stored: add one on the Models page.');
    if (auth === 'subscription' && !creds.subscription) throw new Error('No Claude subscription is signed in: Sign in to Claude, in the dashboard header.');
    run.auth = auth;
    saveRun(run);
    const live = switchTargets(run, { auth });
    const out = { runId: run.runId, auth, switched: [], failed: [], sessions: live.length, applied: {} };
    const count = (how) => { out.applied[how] = (out.applied[how] || 0) + 1; };
    await switchMembers(live, async (session) => {
      try {
        if (session.external) {
          const r = await session.call('setAuth', auth, { continueTurn });
          count(typeof r?.applied === 'string' ? r.applied.slice(0, 40) : 'now');
        } else if (typeof session.setAuth === 'function') {
          count(session.setAuth(auth, { continueTurn }).applied);
        } else {
          // A terminal bills to the claude CLI's own login: its settings
          // carry the billing to its next launch.
          session.updateSettings({ auth });
          mgr.noteSettingsChanged?.(session);
          count('saved');
        }
      } catch (e) {
        count('failed');
        throw e;
      }
    }, out, 'billing switch');
    return out;
  }

  // The model for the whole run (ctx.orchestration.setRunModel): every live
  // member switches as from its tab (SdkSession.setModel: its next turn; an
  // external one through its adapter), every stopped member's saved entry
  // follows, and run.json (run.model, the orchestrator's and every worker's
  // model), so a worker launched later without its own model, a restarted one
  // and a fresh orchestrator start on it. A live terminal cannot change its
  // model mid-session: it is named in failed, and its settings carry the
  // model to its next launch. A refusal (bad model, unknown run) changes
  // nothing. Resolves { runId, model, switched: [name], failed: [{ member,
  // error }] }.
  async function setRunModel(runId, model) {
    if (typeof model !== 'string' || !model.trim()) throw new Error('model must be a non-empty string');
    if (!MODEL_RE.test(model)) throw new Error(`invalid model ${JSON.stringify(model)}`);
    const run = getRun(runId);
    if (!run) throw new Error('run not found');
    run.model = model;
    // An agy member (the neon orchestrator, a neon worker) keeps its Gemini
    // model: a run-wide switch is for the Claude members.
    if (run.orchestratorEngine !== 'agy') run.orchestratorModel = model;
    for (const w of run.workers) if (w.engine !== 'agy') w.model = model;
    saveRun(run);
    const live = switchTargets(run, { model });
    const out = { runId: run.runId, model, switched: [], failed: [] };
    await switchMembers(live, async (session) => {
      if (session.external) return session.call('setModel', model);
      if (session.kind === 'sdk' && typeof session.setModel === 'function') return session.setModel(model);
      session.updateSettings({ model });
      mgr.noteSettingsChanged?.(session);
      throw new Error('a terminal cannot change its model mid-session: it starts on it when resumed or restarted');
    }, out, 'model switch');
    return out;
  }

  // The run's worker limit (the orchestrator tab's header): run.maxWorkers,
  // clamped to MIN..MAX_WORKER_LIMIT. A change is an event for the
  // orchestrator (it wakes it) and, raised, starts the queued launches that
  // now fit; lowered, it stops nothing: new starts wait until fewer run.
  // Resolves { runId, maxWorkers, changed, started: [worker] }.
  function setRunMaxWorkers(runId, value) {
    const n = typeof value === 'string' && value.trim() ? Number(value) : value;
    if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error(`maxWorkers must be a number from ${MIN_WORKER_LIMIT} to ${MAX_WORKER_LIMIT}`);
    const run = getRun(runId);
    if (!run) throw new Error('run not found');
    const maxWorkers = clampMaxWorkers(n);
    const before = maxWorkersOf(run);
    if (run.maxWorkers === maxWorkers) return { runId: run.runId, maxWorkers, changed: false, started: [] };
    run.maxWorkers = maxWorkers;
    if (maxWorkers === before) { saveRun(run); return { runId: run.runId, maxWorkers, changed: false, started: [] }; }
    addEvent(run, { worker: null, kind: 'owner', text: `The owner set the worker limit to ${maxWorkers} (was ${before}).` });
    const started = maxWorkers > before ? pumpQueue(run.runDir).filter(s => s.result).map(s => s.result.worker) : [];
    return { runId: run.runId, maxWorkers, changed: true, started };
  }

  // A member resumed with its own transcript carries its recorded cost on.
  function seedResumedCost(tabId, usd) {
    const s = tabId ? mgr.get(tabId) : null;
    if (typeof s?.seedCost === 'function') s.seedCost(usd);
  }

  // --- The seed of a fresh orchestrator (RESTART.md) ---
  // Ground truth from run.json, the owner log, the transcript and every
  // member's folder, generated at the swap (never edited by a model) and
  // written next to its TODO so it can be re-read.

  // The tail of a JSONL file (its last `bytes`), parsed; torn lines skipped.
  function jsonlTail(file, bytes = 4 * 1024 * 1024) {
    let fd = null;
    try {
      fd = fs.openSync(file, 'r');
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - bytes);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const lines = buf.toString('utf8').split('\n');
      if (start > 0) lines.shift();
      const out = [];
      for (const l of lines) { if (l.trim()) { try { out.push(JSON.parse(l)); } catch { /* torn */ } } }
      return out;
    } catch { return []; } finally { if (fd != null) fs.closeSync(fd); }
  }

  // The orchestrator's last replies (a turn's final text), oldest first: an
  // SDK run's from its folder's transcript, a CLI one's from Claude Code's.
  function lastReplies(run, previous, n = 5) {
    const out = [];
    if ((run.engine || 'cli') === 'sdk') {
      for (const e of jsonlTail(path.join(orchestratorDir(run), 'transcript.jsonl'))) {
        const m = e?.ev?.sdk;
        if (m?.type === 'result' && !m.parent_tool_use_id && typeof m.result === 'string' && m.result.trim()) out.push({ at: e.ts ? new Date(e.ts).toISOString() : null, text: m.result.trim() });
      }
    } else if (previous?.sessId && typeof mgr.transcriptFile === 'function') {
      for (const e of jsonlTail(mgr.transcriptFile(previous.cwd || run.root, previous.sessId))) {
        if (e?.type !== 'assistant' || e.isSidechain || !Array.isArray(e.message?.content)) continue;
        const text = e.message.content.filter(b => b?.type === 'text').map(b => b.text).join('\n').trim();
        if (text) out.push({ at: e.timestamp || null, text });
      }
    }
    return out.slice(-n);
  }

  // `git status --porcelain` of a tree, read-only (no index refresh): { count, first } or null.
  function treeStatus(cwd) {
    if (!cwd || !fs.existsSync(cwd)) return null;
    try {
      const out = execFileSync('git', ['--no-optional-locks', '-C', cwd, 'status', '--porcelain'], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024 });
      const files = out.split('\n').filter(Boolean);
      return { count: files.length, first: files.slice(0, 8) };
    } catch { return null; }
  }
  const treeLine = (t) => (!t ? 'not a git tree (or git failed)' : !t.count ? 'clean' : `${t.count} changed: ${t.first.map(f => f.trim()).join(', ')}${t.count > t.first.length ? ', …' : ''}`);

  const areaText = (a) => (Array.isArray(a) ? (a.length ? a.join(', ') : 'none') : (a ? String(a) : 'none'));
  const isoOf = (ms) => (ms ? new Date(ms).toISOString() : null);
  function mtimeMs(file) { try { return fs.statSync(file).mtimeMs; } catch { return 0; } }

  // One worker at the swap.
  function workerSnapshot(run, w) {
    const live = liveOf(run, w);
    const running = !!live?.session.running;
    const busy = running && live.session.busy === true;
    const state = w.remote ? remoteState(run, w, live) : memberState(live?.session, w);
    const dir = w.remote ? live?.session.getSettings().sessionDir || null : w.sessionDir;
    const f = dir ? folders.readFolder(dir) : null;
    const rep = w.lastReport;
    const superseded = reportSuperseded(w, live);
    const blocked = rep?.status === 'blocked' && !superseded && (running || w.paused);
    const awaiting = running && !busy && !!rep && ['done', 'failed', 'paused'].includes(rep.status);
    const lastActivity = Math.max(Date.parse(rep?.at || '') || 0, f?.todoUpdatedAt || 0, f?.notesUpdatedAt || 0,
      dir ? mtimeMs(path.join(dir, 'transcript.jsonl')) : 0, Date.parse(w.exitedAt || '') || 0, Date.parse(w.launchedAt || '') || 0);
    const stale = busy && f?.todoUpdatedAt && Date.now() - f.todoUpdatedAt > NOTES_STALE_MS;
    const ctx = running ? contextOf(live.session) : null;
    return {
      w, live, running, busy, state, f, rep, superseded, blocked, awaiting, lastActivity, stale, ctx,
      active: running || !!w.paused,
      rank: blocked ? 0 : awaiting ? 1 : running ? 2 : w.paused ? 3 : 4,
    };
  }

  // The seed is RESTART.md, held to about SEED_CAP: what the owner typed that
  // went unanswered and the predecessor's resume note are never cut; the bulky
  // rest is cut in steps (SEED_LEVELS) and its full text goes to sidecar files
  // next to it, which RESTART.md lists with one line each.
  const SEED_SIDECARS = {
    owner: ['RESTART-owner.md', 'the original request in full, every owner message verbatim (oldest first) and the open owner items in full'],
    events: ['RESTART-events.md', 'every event since the last refresh, in order'],
    workers: ['RESTART-workers.md', 'every worker in full: brief, last report, files, open items, resume note, follow-ups; closed ones with a longer summary'],
  };
  const SEED_LEVELS = (() => {
    const detail = [
      { brief: 2000, report: 1500, verified: 400, open: 3000, resume: 3000, ups: 3000 },
      { brief: 500, report: 600, verified: 300, open: 800, resume: 800, ups: 600 },
      { brief: 200, report: 300, verified: 0, open: 400, resume: 0, ups: 0 },
    ];
    const base = { events: 6000, owner: 6000, replies: 3, replyChars: 2000, todo: 8000, closed: 120, request: 4000, opens: 1500, opensTotal: 8000, why: 300, itemsMax: 1e9, detail: detail[0] };
    const steps = [{}, { events: 1500, owner: 2500 }, { replies: 1, replyChars: 1500, todo: 3000, closed: 60, opensTotal: 4000, why: 200 }, { events: 0, owner: 0 },
      { detail: detail[1], why: 150, opensTotal: 2000, itemsMax: 30 }, { closed: 0, request: 1500, replies: 0, opens: 600, opensTotal: 1000 }, { detail: detail[2], todo: 1500, why: 0, itemsMax: 15 }];
    let cur = base;
    return steps.map(s => (cur = { ...cur, ...s }));
  })();

  function seedParts(run, { reason = 'paused', refresh = null, previous = null, unanswered = null } = {}) {
    const now = new Date().toISOString();
    const dir = orchestratorDir(run);
    const st = methodOf(run).seedState(run, { dir, refresh }, methodApi);
    const last = run.lastRefresh || null;   // the previous refresh: { at, seq, n }
    const sinceWhat = last ? `the last refresh (#${last.n}, ${last.at})` : 'the run started';
    const open0 = unanswered || unansweredOwner(run, { previous, refresh });
    const log = readOwnerLog(run);
    const logFile = ownerLogFile(run);
    const replies = lastReplies(run, previous);
    const snaps = run.workers.map(w => workerSnapshot(run, w)).sort((a, b) => a.rank - b.rank);
    const shared = (run.isolation === 'none' || snaps.some(s => !s.w.worktree && !s.w.remote)) ? treeStatus(run.root) : null;
    const trees = new Map(snaps.filter(s => (s.active || s.blocked) && !s.w.remote && s.w.worktree).map(s => [s.w.id, treeLine(treeStatus(s.w.cwd))]));
    const inbox = readJsonOr(inboxFile(run.runDir), {})[run.orchestrator] || [];
    const cursor = refresh ? refresh.cursor : run.delivered;
    const evs = run.events.filter(e => !last || e.seq > last.seq);
    const evLine = (e) => (e.quiet
      ? `- #${e.seq} ${e.at} [${e.kind}, quiet] ${clip(String(e.text || '').replace(/\s+/g, ' '), 200)}`
      : `- #${e.seq} ${e.at} [${e.kind}] ${clip(e.text, 1500)}`);
    const side = (k) => path.join(dir, SEED_SIDECARS[k][0]);
    const KIND = { prompt: 'typed to the orchestrator', form: 'answer to an orchestrator form', 'owner-item': 'owner item resolved' };
    const lateOf = (m) => (m.late ? (m.discarded ? ' (late: the question had expired; the owner discarded it)' : ' (late: the question had expired; sent to the orchestrator as a message)') : '');

    // One worker's detail block (a running, paused or blocked one) as `d` caps its parts.
    const workerBlock = (s, d) => {
      const { w, f, rep } = s;
      const out = [];
      const flag = s.blocked ? ' — BLOCKED, waiting on you' : s.awaiting ? ` — idle after "${rep.status}", waiting on you` : '';
      out.push('', `### \`${w.name}\` (${w.id}) — ${s.state}${flag}`, '');
      out.push(`- Title: ${w.title || '(none)'}; area: ${areaText(w.area)}`);
      out.push(`- Folder: ${w.remote ? `on ${w.host}` : w.sessionDir || '(none)'}${w.branch ? `; branch ${w.branch}` : ''}`);
      const wl = st.workerLine(w);
      if (wl != null) out.push(wl);
      if (f) out.push(`- TODO: ${f.progress.done}/${f.progress.total} done${f.progress.doing ? `, doing ${f.progress.doing.id}: ${clip(f.progress.doing.description, 160)}` : ''}; updated ${isoOf(f.todoUpdatedAt) || 'never'}${s.stale ? ` — NOTES STALE: unchanged for ${Math.round((Date.now() - f.todoUpdatedAt) / 60000)} min while busy` : ''}`);
      out.push(`- Last activity: ${isoOf(s.lastActivity) || 'unknown'}${s.ctx ? `; context ${s.ctx.percent ?? '?'}% of its window${s.ctx.compactAt ? ` (${Math.round((s.ctx.tokens / s.ctx.compactAt) * 100)}% of its compaction threshold)` : ''}` : ''}`);
      if (!w.remote) out.push(`- Working tree: ${w.worktree ? `${w.cwd}: ${trees.get(w.id)}` : 'the shared tree (above)'}`);
      out.push(`- Last report: ${rep ? `${rep.status} at ${rep.at}${s.superseded ? ' (earlier: it is working again)' : ''}: ${clip(rep.summary, d.report)}` : '(none)'}`);
      if (rep?.filesChanged?.length) out.push(`  - files: ${clip(rep.filesChanged.join(', '), d.report)}`);
      if (rep?.verified && d.verified) out.push(`  - verified: ${clip(rep.verified, d.verified)}`);
      if (rep?.open) out.push(`  - open: ${clip(rep.open, d.open)}`);
      out.push('- Brief:', '', '```', clip(w.task, d.brief), '```');
      const ups = d.ups ? followUpsText(w, '- Follow-ups since its brief, oldest first:', d.ups) : '';
      if (ups) out.push('', ups);
      if (f?.resume && d.resume) out.push('', '- Resume note:', '', clip(f.resume, d.resume));
      return out;
    };
    const closedLine = (s, n) => (n
      ? `- \`${s.w.name}\` (${s.w.id}) — ${s.state}; area: ${areaText(s.w.area)}; last report: ${s.rep ? `${s.rep.status} at ${s.rep.at}: ${clip(String(s.rep.summary || '').replace(/\s+/g, ' '), n)}` : 'none'}`
      : `- \`${s.w.name}\` — ${s.state}; ${s.rep ? s.rep.status : 'no report'}`);
    const full0 = SEED_LEVELS[0].detail;
    const shrunk = (s, d) => d !== full0 && [['report', s.rep?.summary], ['open', s.rep?.open], ['brief', s.w.task]].some(([k, v]) => String(v || '').length > d[k]);

    // The whole seed at one level of SEED_LEVELS: { main, spill }.
    function build(L) {
      const spill = { owner: false, events: false, workers: false };
      const lines = [];
      const h = (t) => lines.push('', `## ${t}`, '');
      lines.push(`# Fresh restart — orchestration run ${run.runId}`, '');
      lines.push(refresh
        ? `Written by Vistaclair at ${now}, at the swap of refresh #${refresh.n} (${refreshWhy(refresh)}; started ${refresh.at}).`
        : `Written by Vistaclair at ${now} (the previous orchestrator session was ${reason}).`);
      lines.push(`Generated from the server's run record (${runFile(run.runDir)}), the owner log and the session folders — no model wrote it. Where your notes disagree with it, it wins. ${st.where}`);
      if (refresh?.afterCompaction) lines.push('', '**Your predecessor wrote its notes after a compaction**: its memory of the run was already a summary. Check its notes against the records below.');
      const noteFresh = st.noteFresh;
      if (refresh?.timedOut) lines.push('', `**The resume note is missing or partial**: your predecessor did not reply PAUSED within ${Math.round(refreshTimeoutMs / 60000)} min and was stopped. Rebuild the picture from the records below.`);
      else if (!noteFresh) lines.push('', '**No resume note was written for this restart**: the one below (if any) is older. Rebuild the picture from the records below.');
      const sidecarAt = lines.length;   // the sidecar list goes here once known

      h('Unanswered owner messages');
      if (!open0.length) lines.push('(none)');
      else {
        lines.push(`The owner's messages after which your predecessor gave no final reply, oldest first, verbatim and whole. Handle them first.`);
        open0.forEach((m, i) => {
          const how = m.carried ? ' — it never reached your predecessor; it also comes with your first prompt'
            : m.queued === 'refresh' ? ' — typed during the refresh; it also comes with your first prompt' : '';
          const kind = m.kind === 'form' ? 'answer to an orchestrator form' : 'typed to the orchestrator';
          lines.push('', `### ${i + 1}. ${m.at} — ${kind}${how}`, '', m.text);
        });
      }

      h('The original request');
      const req = run.request || '';
      if (!req) lines.push(st.noRequest);
      else if (req.length > L.request) { spill.owner = true; lines.push(`${req.slice(0, L.request)}… [clipped: the full text is in ${side('owner')}]`); }
      else lines.push(req);

      h('Owner messages since the run started');
      if (!log.length) lines.push(`(none recorded in ${logFile})`);
      else {
        const shown = [];
        let used = 0;
        let cut = 0;
        for (let i = log.length - 1; i >= 0; i--) {
          const m = log[i];
          const head = `### ${m.at} — ${KIND[m.kind] || m.kind}${lateOf(m)}`;
          const room = L.owner - used - head.length;
          let text = m.text;
          if (room < 400 && i < log.length - 1) { cut = i + 1; break; }
          if (i === log.length - 1 && L.owner === 0) { cut = i + 1; break; }
          if (text.length > Math.max(room, 400)) text = `${text.slice(0, Math.max(room, 400))}… [clipped: the full text is in ${side('owner')}]`;
          shown.unshift(head, '', text, '');
          used += head.length + text.length + 2;
        }
        const clipped = shown.some(x => x.includes('[clipped: the full text is in'));
        if (cut || clipped) spill.owner = true;
        lines.push(`All ${log.length}, oldest first${spill.owner ? `; ${cut || clipped ? 'the newest here, ' : ''}all of them verbatim in ${side('owner')}` : ''}; the log is ${logFile} (one JSON object per line).`, '');
        if (cut) lines.push(`(${cut} older message(s) not shown here: read them in ${side('owner')})`, '');
        lines.push(...shown);
      }

      h('Your predecessor\'s last replies (verbatim, oldest first)');
      const reps = replies.slice(-L.replies);
      if (!replies.length) lines.push('(not available)');
      else if (!reps.length) lines.push(`(${replies.length} not shown: your resume note below says where it stood)`);
      for (const r of reps) lines.push(`### ${r.at || '(time unknown)'}`, '', clip(r.text, L.replyChars), '');

      h('Your predecessor\'s resume note');
      lines.push(st.resume || '(none written)');

      h('Open owner items');
      const open = orderedOwnerItems(run);
      if (!open.length) lines.push('(none)');
      if (open.length > L.itemsMax) { spill.owner = true; lines.push(`(${L.itemsMax} of ${open.length} shown, blocking first; all of them: owner_items list, or ${side('owner')})`); }
      for (const i of open.slice(0, L.itemsMax)) {
        if (i.why && i.why.length > L.why) spill.owner = true;
        lines.push(`- ${i.id} [${i.kind}${i.blocking ? ', blocking' : ''}] ${i.what}${i.worker ? ` (from ${i.worker})` : ''}${i.why && L.why ? ` — why: ${clip(i.why, L.why)}` : ''}${i.options?.length ? ` — options: ${i.options.join(' | ')}` : ''}${i.recommended ? ` — recommended: ${i.recommended}` : ''}`);
      }
      const resolved = (run.ownerItems || []).filter(i => i.state !== 'open' && (!last || String(i.resolvedAt) > last.at));
      if (resolved.length) {
        lines.push('', `Resolved since ${sinceWhat}:`);
        for (const i of resolved) lines.push(`- ${i.id} ${i.state} by ${i.resolvedBy || 'owner'} at ${i.resolvedAt}: ${i.what}${i.answer ? ` — ${i.answer}` : ''}`);
      }

      if (inbox.length) {
        h('Messages waiting for you (they also come with your first prompt)');
        for (const m of inbox) lines.push(`- ${clip(m, 3000)}`);
      }

      h('Workers');
      lines.push('Blocked and waiting-on-you first, then running, paused; the finished ones one line each at the end.');
      if (shared !== null || run.isolation === 'none') lines.push('', `Shared working tree ${run.root} (workers without a worktree): git status ${treeLine(shared)}`);
      for (const s of snaps.filter(x => x.active || x.blocked)) {
        if (shrunk(s, L.detail)) spill.workers = true;
        lines.push(...workerBlock(s, L.detail));
        if (L.detail.resume === 0 && s.f?.resume) { spill.workers = true; lines.push('', `- Resume note: in ${side('workers')} and in its folder`); }
      }
      const rest = snaps.filter(x => !x.active && !x.blocked);
      if (rest.length) {
        lines.push('', `### Finished or stopped (${rest.length})`, '');
        for (const s of rest) {
          if (L.closed < 300 && s.rep?.summary && String(s.rep.summary).replace(/\s+/g, ' ').length > L.closed) spill.workers = true;
          lines.push(closedLine(s, L.closed));
        }
      }

      const queue = queueList(run);
      if (queue.length) {
        h('Queued launches');
        for (const q of queue) lines.push(`- ${q.id} ${q.title} — waiting for: ${q.waitingFor.join(', ') || 'nothing'}; area: ${areaText(q.area)} — ${q.brief}`);
      }

      h(`Open items from worker reports since ${sinceWhat}`);
      let opens = 0;
      let omitted = 0;
      let usedOpens = 0;
      for (const w of run.workers) {
        const list = (w.opens || []).filter(o => !last || o.at > last.at);
        const rep = w.lastReport;
        if (rep?.open && (!last || rep.at > last.at) && !list.some(o => o.at === rep.at)) list.push({ at: rep.at, status: rep.status, open: rep.open });
        if (!list.length) continue;
        const block = [];
        for (const o of list) {
          const line = `- ${o.at} (${o.status}): ${clip(o.open, L.opens)}`;
          if (o.open.length > L.opens) spill.workers = true;
          if (usedOpens + line.length > L.opensTotal) { omitted++; spill.workers = true; continue; }
          usedOpens += line.length;
          block.push(line);
          opens++;
        }
        if (block.length) lines.push('', `### \`${w.name}\``, '', ...block);
      }
      if (omitted) lines.push('', `(${omitted} more open item(s): ${side('workers')})`);
      if (!opens && !omitted) lines.push('(none)');

      const state = st.state(L);
      if (state) { h(state.title); lines.push(state.text); }

      h(`Events since ${sinceWhat}`);
      const from = (last?.seq || 0) + 1;
      if (evs.length && evs[0].seq > from) lines.push(`(events #${from}–#${evs[0].seq - 1} are no longer kept in run.json)`);
      if (!evs.length) lines.push('(none)');
      else {
        const all = evs.map(e => ({ e, line: evLine(e) }));
        let used = 0;
        let first = all.length;
        while (first > 0 && used + all[first - 1].line.length + 1 <= L.events) { first--; used += all[first].line.length + 1; }
        if (first > 0) { spill.events = true; lines.push(`(the ${all.length - first} newest of ${all.length} events are here; all of them in ${side('events')})`); }
        const shownEv = all.slice(first);
        const before = shownEv.filter(x => x.e.seq <= cursor);
        const after = shownEv.filter(x => x.e.seq > cursor);
        if (before.length) lines.push(`Delivered to your predecessor (${before.length}):`, '', ...before.map(x => x.line));
        if (after.length) lines.push('', `Not delivered to your predecessor — they also come with your first prompt (${after.length}):`, '', ...after.map(x => x.line));
      }

      const sidecars = Object.keys(SEED_SIDECARS).filter(k => spill[k]);
      if (sidecars.length) lines.splice(sidecarAt, 0, '', '## Sidecar files (read them only when you need the detail)', '', ...sidecars.map(k => `- ${side(k)} — ${SEED_SIDECARS[k][1]}`));
      return { main: lines.join('\n') + '\n', spill };
    }

    let built;
    for (const L of SEED_LEVELS) { built = build(L); if (built.main.length <= SEED_CAP) break; }
    const files = {};
    if (built.spill.owner) {
      const o = ['# Owner words — orchestration run ' + run.runId, '', '## The original request', '', run.request || '(not recorded)', '', `## Owner messages (${log.length}, oldest first)`, ''];
      for (const m of log) o.push(`### ${m.at} — ${KIND[m.kind] || m.kind}${lateOf(m)}`, '', m.text, '');
      const items = orderedOwnerItems(run);
      if (items.length) o.push(`## Open owner items in full (${items.length})`, '', ...items.map(i => `- ${i.id} [${i.kind}${i.blocking ? ', blocking' : ''}] ${i.what}${i.worker ? ` (from ${i.worker})` : ''}${i.why ? ` — why: ${i.why}` : ''}${i.options?.length ? ` — options: ${i.options.join(' | ')}` : ''}${i.recommended ? ` — recommended: ${i.recommended}` : ''}`), '');
      files[SEED_SIDECARS.owner[0]] = o.join('\n');
    }
    if (built.spill.events) files[SEED_SIDECARS.events[0]] = [`# Events since ${sinceWhat} — orchestration run ${run.runId}`, '', ...evs.map(evLine), ''].join('\n');
    if (built.spill.workers) {
      const o = [`# Workers in full — orchestration run ${run.runId}`];
      for (const s of snaps.filter(x => x.active || x.blocked)) o.push(...workerBlock(s, full0));
      const rest = snaps.filter(x => !x.active && !x.blocked);
      if (rest.length) o.push('', `## Finished or stopped (${rest.length})`, '', ...rest.map(s => closedLine(s, 300)));
      const opensAll = run.workers.flatMap(w => (w.opens || []).map(x => ({ w, ...x })));
      if (opensAll.length) o.push('', '## Every open item reported (last 20 per worker)', '', ...opensAll.map(x => `- ${x.w.name} ${x.at} (${x.status}): ${clip(x.open, 4000)}`));
      files[SEED_SIDECARS.workers[0]] = o.join('\n') + '\n';
    }
    return { main: built.main, files };
  }

  // The current method's seed state: its own TODO.md and NOTES.md in its session folder.
  function currentSeedState(run, { dir, refresh }) {
    const own = folders.readFolder(dir);
    const todo = readTodo(run);
    return {
      where: `Your own TODO.md and NOTES.md are in ${dir}.`,
      noteFresh: !!own?.resume && (!refresh || (own.notesUpdatedAt || 0) >= Date.parse(refresh.at)),
      resume: own?.resume || null,
      noRequest: '(not recorded — see the owner messages below, your TODO.md and NOTES.md)',
      state: (L) => ({ title: 'Your TODO.md', text: todo.length > L.todo ? `${todo.slice(0, L.todo)}\n… [clipped: read ${path.join(dir, 'TODO.md')}]` : todo }),
      workerLine: () => null,
    };
  }

  function seedText(run, opts = {}) { return seedParts(run, opts).main; }

  function writeSeed(run, opts = {}) {
    const dir = orchestratorDir(run);
    const file = path.join(dir, 'RESTART.md');
    fs.mkdirSync(dir, { recursive: true });
    const { main, files } = seedParts(run, opts);
    // The sidecars of an earlier seed are stale now: only this one's stay.
    for (const [name] of Object.values(SEED_SIDECARS)) { if (!files[name]) fs.rmSync(path.join(dir, name), { force: true }); }
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
    fs.writeFileSync(file, main);
    return file;
  }

  function freshPrompt(run, seed, { reason, refresh, unanswered = 0 }) {
    const dir = orchestratorDir(run);
    const first = unanswered ? `${unanswered} owner message(s) went unanswered by your predecessor: they head ${seed} ("Unanswered owner messages"). Handle them first — answer or act on each before anything else.` : null;
    const paused = run.workers.filter(w => w.paused).length;
    const warm = 'Warm up the run: resume each paused worker with resume_worker (mode "continue" keeps its context, "fresh" starts it clean from its brief and notes), with a message saying what to do first. Never relaunch a paused worker\'s task with launch_cli.';
    if (!refresh) {
      return [
        `[vistaclair resume] You are a fresh orchestrator session continuing orchestration run ${run.runId} with a clean context; the previous orchestrator session was ${reason}.`,
        ...(first ? [first] : []),
        `Read ${seed} first — it holds the original request, the owner's messages, every worker's state, brief, last report and resume note — then your TODO.md and NOTES.md in ${dir}.`,
        'Judge the notes against the reports and the workers\' folders rather than trusting them blindly.',
        paused ? `Then ${warm.charAt(0).toLowerCase()}${warm.slice(1)}` : 'Then continue the run from your TODO.',
      ].join(' ');
    }
    return [
      `[vistaclair resume] You are a fresh orchestrator session taking over orchestration run ${run.runId} after refresh #${refresh.n} (${refreshWhy(refresh)}), with a clean context. Same address, same workers.`,
      ...(first ? [first] : []),
      `1. Read ${seed} first (Vistaclair wrote it at the swap: the owner's messages, your predecessor's last replies and resume note, the open owner items, every worker's state and open items, all events since the last refresh), then your TODO.md and NOTES.md in ${dir}.`,
      '2. Call list_workers (one short line per worker, closed ones too; list_workers({ detail: ["<address>", …] }) or detail "open" gives the full entries of just those workers).',
      '3. Reconcile: where the notes disagree with the server\'s records and events, the records and events win — correct TODO.md and NOTES.md.',
      '4. Act on the events and messages that arrived since your predecessor\'s notes (they come with this prompt; some may already be in the notes).',
      ...(paused ? [`5. ${warm}`] : []),
      `${paused ? 6 : 5}. Then reply to the owner with a short takeover note — "Taken over after refresh #${refresh.n}: N workers running, M open items, next: …" — and add an owner item (owner_items add) for each mismatch you found between the notes and the records.`,
    ].join('\n');
  }

  // A fresh orchestrator session (same address, card and folder) from the seed:
  // a paused run's "Resume from notes", or the swap of a refresh (`refresh`:
  // run.refreshing). A refresh whose new session does not start keeps the old
  // transcript resumable, marks nothing delivered and tells the owner.
  function freshOrchestrator(run, { settings, title, replaces, reason = 'paused', refresh = null, previous = null, carried = [] } = {}) {
    assertNotMirror(run);
    const unanswered = unansweredOwner(run, { previous, refresh, carried });
    const seed = writeSeed(run, { reason, refresh, previous, unanswered });
    const prompt = methodOf(run).handover.fresh(run, seed, { reason, refresh, unanswered: unanswered.length }, methodApi);
    const tabId = mgr.nextTabId();
    let failure = null;
    try {
      mgr.launchSession(tabId, {
        cwd: orchestratorCwd(run), cols: 120, rows: 32, title: title || run.orchestrator,
        settings: settings || orchestratorSettings(run), prompt, autoSubmit: true, hidden: false,
      });
      if (!mgr.get(tabId)?.running) failure = 'the new session did not start';
    } catch (e) {
      if (!refresh) throw e;
      failure = e.message;
    }
    const now = new Date().toISOString();
    const fresh = loadRun(run.runDir) || run;
    if (refresh && failure) {
      if (mgr.get(tabId)) mgr.closeQuiet?.(tabId, 'refresh');
      // The handover saved nothing (session-control finalize): the old
      // session becomes the run's paused orchestrator, resumable.
      keepResumable(previous);
      fresh.delivered = Math.min(fresh.delivered, refresh.cursor);
      fresh.refreshing = null;
      fresh.busy = false;
      addOwnerItems(fresh, [{
        key: `refresh-failed-${refresh.n}`,
        what: `The fresh orchestrator of refresh #${refresh.n} did not start: resume the run from the "+" menu`,
        why: `${failure}. The previous orchestrator's conversation is kept ("Resume" continues it, "Resume from notes" starts fresh from ${seed}); nothing it missed was marked delivered.`,
      }], { blocking: true });
      saveRun(fresh);
      addEvent(fresh, { worker: null, kind: 'refresh', text: `refresh #${refresh.n} failed: ${failure}`, delivered: true });
      return { tabId: null, seed, failed: failure };
    }
    if (replaces && typeof mgr.forgetSaved === 'function') mgr.forgetSaved(replaces);
    const newSessId = mgr.get(tabId)?.sessId || null;
    fresh.compactions = 0;
    fresh.refreshedAt = now;
    fresh.pausing = null;
    fresh.busy = false;
    if (refresh) {
      const lastSeq = fresh.events.length ? fresh.events[fresh.events.length - 1].seq : 0;
      // At least once: whatever came after the cursor goes to the new session.
      fresh.delivered = Math.min(fresh.delivered, refresh.cursor);
      if (lastSeq > fresh.delivered) fresh.handover = { upTo: lastSeq };
      fresh.refreshes = refresh.n;
      fresh.refreshing = null;
      fresh.lastRefresh = { at: now, seq: lastSeq, n: refresh.n, reason: refresh.reason, from: replaces || null, to: newSessId };
      // The handover inside one orchestrator identity: the retired session is
      // part of the orchestrator's history, never a member of its own.
      if (replaces) recordRetired(fresh, { sessId: replaces, replacedBy: newSessId, n: refresh.n, at: now, reason: refresh.reason });
    }
    if (!fresh.workers.some(w => w.paused)) fresh.paused = null;
    saveRun(fresh);
    if (refresh) addEvent(fresh, { worker: null, kind: 'refresh', text: refreshEventText(refresh), delivered: true });
    return { tabId, seed };
  }

  // A refresh's predecessor: run.retiredOrchestrators, oldest first, one
  // entry per sessId.
  function recordRetired(run, rec) {
    const list = Array.isArray(run.retiredOrchestrators) ? run.retiredOrchestrators.filter(r => r.sessId !== rec.sessId) : [];
    list.push(rec);
    run.retiredOrchestrators = list;
  }

  function retiredIds(run) {
    return new Set((run?.retiredOrchestrators || []).map(r => r.sessId).filter(Boolean));
  }

  // A failed swap: the old orchestrator (closed by the handover, unsaved) is
  // saved as paused so "Resume" continues it.
  function keepResumable(previous) {
    if (!previous?.sessId || !previous.cwd || typeof mgr.saveToHistory !== 'function') return;
    const saved = mgr.findSaved?.(previous.sessId);
    const settings = typeof previous.getSettings === 'function' ? previous.getSettings() : saved?.settings;
    if (!settings) return;
    mgr.saveToHistory({
      sessId: previous.sessId, cwd: previous.cwd, title: previous.title ?? saved?.title, settings,
      autoMemory: previous.autoMemory ?? saved?.autoMemory, flags: { paused: true, pausedAt: Date.now() },
    });
  }

  // Leftovers of a refresh before handovers were kept out of the saved
  // sessions: a saved orchestrator entry the run records as retired, or (a run
  // refreshed before that record existed) a paused one that is not the run's
  // newest orchestrator entry, is dropped. Once, at load.
  function dropRetiredEntries() {
    if (typeof mgr.listSaved !== 'function' || typeof mgr.forgetSaved !== 'function') return 0;
    const newest = new Map();   // runId -> the newest orchestrator entry's id
    const drop = [];
    const runs = new Map();
    for (const e of mgr.listSaved()) {
      const st = e.settings?.orchestration;
      if (st?.role !== 'orchestrator' || !st.runId || !st.runDir) continue;
      if (!runs.has(st.runDir)) runs.set(st.runDir, loadRun(st.runDir));
      const run = runs.get(st.runDir);
      if (!run) continue;
      const first = !newest.has(st.runId);
      if (first) newest.set(st.runId, e.id);
      const live = orchestratorSession(run)?.session.sessId;
      if (retiredIds(run).has(e.id) || (e.paused && run.refreshes > 0 && (!first || (live && live !== e.id)))) drop.push(e.id);
    }
    for (const id of drop) mgr.forgetSaved(id);
    return drop.length;
  }

  // Reopen a paused run from the "+" menu: the orchestrator continues its own
  // transcript and warms the workers up, or (fresh) a new orchestrator starts
  // from the notes. A continue whose transcript is gone becomes a fresh start.
  function resumeRun(runId, { fresh = false } = {}) {
    const run = getRun(runId);
    if (!run) throw new Error('run not found');
    assertNotMirror(run);
    if (orchestratorSession(run)?.session.running) throw new Error('the orchestrator is already running');
    const entry = savedMember(run, st => st.role === 'orchestrator');
    const lost = !fresh && !control?.canContinue(entry);
    if (fresh || lost) {
      const reason = lost ? 'paused, and its conversation could not be restored' : 'paused';
      const previous = entry ? { sessId: entry.id, cwd: entry.cwd } : null;
      const out = { runId, fresh: true, fellBack: lost, ...freshOrchestrator(run, { settings: entry?.settings, title: entry?.title, replaces: entry?.id, reason, previous }) };
      pumpQueue(run.runDir);
      return out;
    }
    run.pausing = null;
    if (!run.workers.some(w => w.paused)) run.paused = null;
    saveRun(run);
    const resumed = control.resumeSaved(entry.id, { message: methodOf(run).handover.warmup(run, methodApi), fallback: false });
    seedResumedCost(resumed.tabId, run.orchestratorCost);
    pumpQueue(run.runDir);
    return { runId, fresh: false, ...resumed };
  }

  // A worker whose worktree is gone (teardown, deleted by hand) gets it back at
  // the same path before it runs again: its transcript is keyed by its cwd. On
  // its own branch if that still exists, else a new one from its base (HEAD
  // without one), with its dependency links. Throws, and changes nothing, when
  // that fails; a worker without a branch is untouched.
  function restoreWorktree(run, w) {
    if (!w.branch || fs.existsSync(w.cwd)) return;
    const was = w.worktree || w.removedWorktree || {};
    const wt = was.path || path.join(dataHome, 'data', 'worktrees', run.runId, w.id);
    const repo = was.repo || gitToplevel(run.root);
    try {
      if (!repo) throw new Error(`${run.root} is not in a git repository`);
      try { git(repo, ['worktree', 'prune']); } catch {}
      let exists = false;
      try { exists = git(repo, ['branch', '--list', w.branch]).length > 0; } catch {}
      fs.mkdirSync(path.dirname(wt), { recursive: true });
      const from = landing.branchExists(repo, w.base) ? w.base : 'HEAD';
      git(repo, exists ? ['worktree', 'add', wt, w.branch] : ['worktree', 'add', '-b', w.branch, wt, from]);
      fs.mkdirSync(w.cwd, { recursive: true });
    } catch (e) {
      throw new Error(`${w.name}'s worktree ${wt} is gone and could not be recreated: ${String(e.message).split('\n')[0]}`);
    }
    w.worktree = { path: wt, repo, ...linksOf(repo, wt, path.join(repo, path.relative(wt, w.cwd))) };
    delete w.worktreeKept;
    delete w.removedWorktree;
    saveRun(run);
  }

  // Bring a worker back: its own transcript (continue), or a fresh session with
  // the same address, card and folder, seeded with its brief (fresh). A
  // continue whose transcript is gone becomes a fresh start (`fellBack`).
  // A run ended with end_run is reopened. `tools` (resume_worker) replaces
  // its grants; omitted, it keeps them.
  // The current method's first message of a worker's fresh session: its brief,
  // the follow-ups since, and where its state is. `message`: the orchestrator's line.
  function workerFreshText(run, w, { lost = false, message: from = '' } = {}) {
    const why = lost ? 'its earlier conversation could not be restored, so this is a fresh session' : 'this is a fresh restart';
    const ups = followUpsText(w, 'Follow-ups since your brief, oldest first:', 4000);
    const task = ups ? 'the brief above is your original task and the follow-ups after it are what you were told since (the newest is your current task), already partly done' : 'the brief above is your original task, already partly done';
    return `${w.task}\n\n${ups ? `${ups}\n\n` : ''}[vistaclair resume] You are worker \`${w.name}\` and ${why} with a clean context: ${task}. Your TODO.md and NOTES.md in ${w.sessionDir} are your state — read them first, check the files they name, re-run whatever was cut off and continue from the \`## Resume\` note. ${from}`.trim();
  }

  function bringBack(run, w, { mode = 'continue', message = '', tools, keepSlot = false } = {}) {
    if (w.remote) throw new Error(`${w.name} is a remote worker on ${w.host}: it cannot be resumed. Launch a new one with launch_cli({ host }) from its brief and its last report`);
    if (workerSession(run, w.id)?.session.running) throw new Error(`${w.name} is already running: send it a message instead`);
    if (!keepSlot) assertCapacity(run);   // a restarted worker never left its slot
    const grants = tools === undefined ? w.grants || null : grantsOf(tools);
    const { grants: _g, ...rest } = w;
    checkPacks(run, grants ? { ...rest, grants } : rest, { toolsGiven: tools !== undefined });
    restoreWorktree(run, w);
    if (grants) w.grants = grants;
    else delete w.grants;
    const from = message ? `From your orchestrator \`${run.orchestrator}\`: ${message}` : '';
    const old = savedMember(run, st => st.role === 'worker' && st.workerId === w.id);
    const lost = mode !== 'fresh' && !control?.canContinue(old);
    const startsFresh = mode === 'fresh' || lost;
    let tabId;
    if (mode === 'fresh' || lost) {
      const prompt = methodOf(run).workerPrompt(run, w, { restart: true, lost, message: from }, methodApi);
      tabId = spawnWorker(run, w, prompt);
      if (old && typeof mgr.forgetSaved === 'function') mgr.forgetSaved(old.id);
    } else {
      const text = methodOf(run).workerPrompt(run, w, { resume: true, interrupted: !!old.interrupted, message: from }, methodApi);
      // Its saved settings, with the run's grants (replaced or cleared).
      let settings;
      if (grants || old.settings?.grants) {
        const { grants: _sg, ...kept } = old.settings || {};
        settings = grants ? { ...kept, grants } : kept;
      }
      ({ tabId } = control.resumeSaved(old.id, { message: text, fallback: false, ...(settings ? { settings } : {}) }));
      seedResumedCost(tabId, w.costUsd);
    }
    const fresh = loadRun(run.runDir);
    const fw = fresh.workers.find(x => x.id === w.id);
    if (grants) fw.grants = grants;
    else delete fw.grants;
    fw.paused = false;
    if (startsFresh) fw.turns = 0;
    fw.exitedAt = null;
    delete fw.closed;
    delete fw.closedAt;
    delete fw.autoClosed;
    delete fw.shutdownAt;
    fw.boot = BOOT;
    fw.resumedAt = new Date().toISOString();
    if (!fresh.workers.some(x => x.paused)) fresh.paused = null;
    fresh.closed = false;
    saveRun(fresh);
    // The last paused worker back unpauses the run: queued launches may start.
    if (!fresh.paused) pumpQueue(fresh.runDir);
    const v = vol(w.name);
    v.agents = 0; v.reported = false; v.nudged = false; v.nudges = 0; v.left = 0; v.stopping = false;
    return { worker: w.name, tabId, mode: mode === 'fresh' || lost ? 'fresh' : 'continue', ...(lost ? { fellBack: true, note: 'its conversation could not be restored, so it was started fresh from its brief and notes' } : {}) };
  }

  // resume_worker (orchestrator tool). Counts against the worker cap.
  function resumeWorker(instanceId, { worker, mode = 'continue', message = '', tools } = {}) {
    const { run } = callerRun(instanceId, 'orchestrator');
    if (run.pausing) throw new Error('this run is being paused');
    const w = run.workers.find(x => x.name === worker || x.id === worker);
    if (!w) throw new Error(`no worker ${worker} in this run`);
    const out = bringBack(run, w, { mode, message, tools });
    if (message) addFollowUp(loadRun(run.runDir), w.id, message);
    return out;
  }

  // close_worker (orchestrator tool): close a finished worker the orchestrator
  // will not reuse, freeing its slot. Saved like a pause (history entry kept,
  // inspector data and transcript untouched) and closed quietly — no exit
  // event: the orchestrator closed it itself. Its worktree goes when merged and
  // clean (teardownWorker). It stays listed, marked closed, and resume_worker
  // brings it back.
  function closeWorker(instanceId, { worker } = {}) {
    const { run } = callerRun(instanceId, 'orchestrator');
    if (run.pausing) throw new Error('this run is being paused');
    const w = run.workers.find(x => x.name === worker || x.id === worker);
    if (!w) throw new Error(`no worker ${worker} in this run`);
    if (w.remote) return closeRemoteWorker(run, w);
    const live = workerSession(run, w.id);
    if (!live?.session.running) throw new Error(`${w.name} is not running${w.closed ? ' (already closed)' : w.paused ? ' (paused)' : ''}`);
    if (live.session.busy) throw new Error(`${w.name} is busy: close it once it has reported and gone idle, or stop it first with stop_worker`);
    // Idle is the only hard guard: closing is reversible (resume_worker), so a
    // worker whose last report is update/started/none closes too, with a note.
    const status = w.lastReport?.status;
    const unreported = !['done', 'failed'].includes(status);
    const wasStopped = !!w.turnStopped;
    const { now, td } = closeLive(run, w, live);
    const p = folderSummary(w.sessionDir);
    const open = p ? p.total - p.done : 0;
    const notes = [
      ...(unreported && !wasStopped ? [`its last report was ${status || 'none'}, not done or failed`] : []),
      ...(open > 0 ? [`${open} open TODO row(s)`] : []),
    ];
    const out = {
      worker: w.name, closed: true, closedAt: now, lastReport: status,
      ...(notes.length ? { note: `closed with ${notes.join(' and ')}${open > 0 && !(unreported && !wasStopped) ? `: its last report was ${status}` : ''}` } : {}),
      ...(td ? { worktree: td.removed ? 'removed' : `kept: ${td.kept}${td.files?.length ? ` (${td.files.join(', ')})` : ''}` } : {}),
      resume: 'it stays in list_workers; resume_worker (continue or fresh) brings it back',
    };
    pumpQueue(run.runDir);
    return out;
  }

  // close_worker of a remote member: a launch still waiting for the owner is
  // cancelled; a running one closes on the same terms as a local worker; one
  // not back since a restart is let go. provider.kill does it.
  function closeRemoteWorker(run, w) {
    const live = remoteLive(run, w);
    const st = remoteState(run, w, live);
    const waiting = st === 'pending-approval';
    if (!waiting && !remoteHoldsSlot(run, w)) throw new Error(`${w.name} is not running (${st})`);
    if (live?.session.running) {
      if (live.session.busy) throw new Error(`${w.name} is busy: close it once it has reported and gone idle, or stop it first with stop_worker`);
    }
    const killed = closeRemote(run, w);
    saveRun(run);
    pumpQueue(run.runDir);
    return {
      worker: w.name, host: w.host, closed: true, closedAt: w.closedAt, lastReport: w.lastReport?.status || null,
      ...(waiting ? { note: 'its launch was cancelled before the owner approved it' } : {}),
      ...(killed ? {} : { note: 'no host provider is registered: it is marked closed here only' }),
      resume: 'a remote worker cannot be resumed: launch a new one with launch_cli({ host })',
    };
  }

  // Close a live worker quietly (close_worker, or `auto`: the queued launch it
  // is closed for): saved like a pause, marked closed, its worktree torn down
  // when merged and clean. Saves the run.
  function closeLive(run, w, live, { auto = null } = {}) {
    const s = live.session;
    if (s.sessId && s.cwd) mgr.saveToHistory({ sessId: s.sessId, cwd: s.cwd, title: s.title, settings: s.getSettings(), autoMemory: s.autoMemory });
    mgr.closeQuiet(live.tabId, 'close_worker');
    const now = new Date().toISOString();
    w.closed = true;
    w.closedAt = now;
    if (auto) w.autoClosed = { at: now, for: auto };
    delete w.turnStopped;
    w.exitedAt = now;
    if (typeof s.costUsd === 'number') w.costUsd = s.costUsd;
    volatile.delete(w.name);
    dropInbox(run.runDir, w.name);
    const td = w.worktree ? teardownWorker(run, w) : null;
    saveRun(run);
    return { now, td };
  }

  // stop_worker (orchestrator tool): end a busy worker's current turn (the SDK
  // session's interrupt, Esc in a terminal) without closing it. It stays
  // running and idle with its folder, branch and transcript; the orchestrator
  // sends it new instructions or closes it. The Stop that ends the interrupted
  // turn, if any, is neither nudged nor reported as idle. Recorded as a run
  // event, not delivered back: the orchestrator stopped it itself.
  function stopWorker(instanceId, { worker, reason = '' } = {}) {
    const { run } = callerRun(instanceId, 'orchestrator');
    if (run.pausing) throw new Error('this run is being paused');
    const w = run.workers.find(x => x.name === worker || x.id === worker);
    if (!w) throw new Error(`no worker ${worker} in this run`);
    const live = liveOf(run, w);
    if (w.remote && !live?.session.running) {
      const st = remoteState(run, w, live);
      throw new Error(`${w.name} (on ${w.host}) is ${st}${st === 'pending-approval' ? ': nothing runs yet; close_worker cancels its launch' : ''}`);
    }
    if (!live?.session.running) throw new Error(`${w.name} is not running${w.closed ? ' (closed)' : w.paused ? ' (paused)' : ''}`);
    if (!live.session.busy) throw new Error(`${w.name} is idle: nothing to stop. Send it new instructions with SendMessage, or close it with close_worker`);
    vol(w.name).stopping = true;
    // A remote member: its tab adapter's interrupt (the turn ends on its host).
    if (w.remote) live.session.call('interrupt').catch(e => console.error(`[orchestration] interrupt of ${w.name}:`, e.message));
    else if (typeof live.session.interrupt === 'function') live.session.interrupt();
    else live.session.write('\x1b');
    const at = new Date().toISOString();
    const why = clip(String(reason || '').trim(), 500);
    w.turnStopped = { at, ...(why ? { reason: why } : {}) };
    addEvent(run, { worker: w.name, kind: 'stopped', text: `${w.name} was stopped by the orchestrator${why ? `: ${why}` : ''}`, delivered: true });
    return {
      worker: w.name, stopped: true, at,
      next: 'it stays running and goes idle: send it new instructions with SendMessage, or close it with close_worker',
    };
  }

  // A worker row clicked in the "+" menu: the same as resume_worker "continue",
  // so a lost transcript still restarts it from its brief, not a bare prompt.
  function resumeSavedWorker(sessionId) {
    const entry = typeof mgr.findSaved === 'function' ? mgr.findSaved(sessionId) : null;
    const st = entry?.settings?.orchestration;
    if (st?.role !== 'worker') throw new Error('not a worker session');
    const run = loadRun(st.runDir);
    const w = run?.workers.find(x => x.id === st.workerId);
    if (!w) throw new Error('its run is gone; delete it from the list');
    return bringBack(run, w, { mode: 'continue' });
  }

  // Delete a whole run from the "+" menu: its open member tabs (closed
  // quietly, like close_worker), every member's saved session, the session
  // folders, the run directory and the worktrees. A member mid-turn or a
  // worktree with uncommitted changes stops it unless `force` (one refusal
  // naming both: { refused, busy, dirty }); forced, a busy member is
  // interrupted, then closed. An unmerged branch is kept.
  function deleteRun(runId, { force = false } = {}) {
    const run = getRun(runId);
    const entries = savedEntries().filter(e => e.settings?.orchestration?.runId === runId);
    const live = findByStamp(st => st.runId === runId);
    const nameOf = (st) => st.role === 'worker' ? run?.workers.find(w => w.id === st.workerId)?.name || st.workerId : run?.orchestrator || 'orchestrator';
    const busy = live.filter(m => m.session.busy)
      .map(m => ({ worker: nameOf(m.stamp), title: m.session.title || nameOf(m.stamp), tabId: m.tabId }));
    const dirty = [];
    const keptBranches = [];
    for (const w of run?.workers || []) {
      if (worktreeChanges(w).length) dirty.push({ worker: w.name, path: w.worktree.path });
    }
    if ((busy.length || dirty.length) && !force) return { refused: true, busy, dirty };
    for (const { tabId, session: s, stamp } of live) {
      if (s.busy) {
        if (typeof s.interrupt === 'function') Promise.resolve(s.interrupt()).catch(() => {});
        else s.write?.('\x1b');
      }
      mgr.closeQuiet(tabId, 'delete_run');
      if (s.sessId && !entries.some(e => e.id === s.sessId)) entries.push({ id: s.sessId });
      volatile.delete(nameOf(stamp));
      if (run) dropInbox(run.runDir, nameOf(stamp));
    }
    for (const w of run?.workers || []) {
      if (w.worktree && !removeWorktree(w)) keptBranches.push(w.branch);
      if (w.remote && !w.closed && remoteHoldsSlot(run, w)) killRemote(run, w);
    }
    for (const e of entries) mgr.deleteSavedSession(e.id);
    const dirs = [run?.orchestratorDir, ...(run?.workers || []).map(w => w.sessionDir)];
    for (const d of dirs) {
      if (d && path.basename(path.dirname(d)) === 'sessions') fs.rmSync(d, { recursive: true, force: true });
    }
    if (run?.runDir && path.basename(run.runDir) === run.runId) fs.rmSync(run.runDir, { recursive: true, force: true });
    runDirs.delete(runId);
    broadcaster.broadcast({ type: 'orchestration:run', runId, deleted: true });
    return { deleted: entries.length, keptBranches, busy, dirty };
  }

  // The run record of a saved worker session, and the worker in it.
  function memberOf(entry) {
    const st = entry?.settings?.orchestration;
    if (st?.role !== 'worker') return {};
    const run = loadRun(st.runDir);
    return { run, w: run?.workers.find(x => x.id === st.workerId) };
  }

  // The worktree of a saved worker with uncommitted changes, as deleteRun
  // lists them: [{ worker, path }] or [].
  function memberDirty(entry) {
    const { w } = memberOf(entry);
    return worktreeChanges(w).length ? [{ worker: w.name, path: w.worktree.path }] : [];
  }

  // A deleted worker's worktree goes whatever its branch: links unlinked
  // first, --force only over real changes the owner chose to drop. Its branch
  // is deleted when merged into its base. Returns whether it was (or is gone).
  function removeWorktree(w) {
    const { repo, path: wt, links = [] } = w.worktree;
    const dirty = worktreeChanges(w).length > 0;
    landing.unlinkLinks(links);
    try { git(repo, ['worktree', 'remove', ...(dirty ? ['--force'] : []), wt]); } catch {}
    return landing.teardown({ repo, worktree: wt, branch: w.branch, base: w.base || 'HEAD' }).removed === true;
  }

  // A worker deleted on its own from the "+" menu stays in run.json, marked.
  // Its worktree goes as in deleteRun: uncommitted changes refuse it unless
  // `force` (nothing changed), an unmerged branch is kept.
  function noteMemberDeleted(entry, { force = false } = {}) {
    const { run, w } = memberOf(entry);
    if (!w) return null;
    const dirty = memberDirty(entry);
    if (dirty.length && !force) return { refused: true, dirty };
    const keptBranches = [];
    if (w.worktree && !workerSession(run, w.id)?.session.running) {
      if (!removeWorktree(w)) keptBranches.push(w.branch);
      w.removedWorktree = w.worktree;
      w.worktree = null;
    }
    w.deleted = true;
    w.paused = false;
    if (!run.workers.some(x => x.paused)) run.paused = null;
    saveRun(run);
    return { keptBranches, dirty };
  }

  // A running worker the orchestrator may close (close_worker): idle, and its
  // last report is done or failed, or it was stopped (stop_worker). Open TODO
  // rows do not hold it.
  function workerAvailable(run, w) {
    const live = liveOf(run, w);
    return !!live?.session.running && !live.session.busy && (['done', 'failed'].includes(w.lastReport?.status) || !!w.turnStopped);
  }

  // A live worker that no longer holds its orchestrator's close: available
  // (or abandoned and idle), and its TODO has no open row (no rows counts as
  // none).
  function workerFinished(run, w) {
    const live = workerSession(run, w.id);
    if (!live || live.session.busy) return false;
    if (!w.abandoned && !workerAvailable(run, w)) return false;
    const progress = folderSummary(w.sessionDir);
    return !progress || progress.done >= progress.total;
  }

  // May this tab be closed? A worker only once its work is complete (its last
  // report is done/failed, and it is idle) — or when forced, which abandons it;
  // an orchestrator only while none of its workers is still at work.
  function closeCheck(tabId, { force = false } = {}) {
    const session = mgr.get ? mgr.get(tabId) : mgr.sessions.get(tabId);
    const stamp = stampOf(session);
    if (!stamp) return { ok: true };
    const run = loadRun(stamp.runDir);
    if (!run) return { ok: true };
    if (stamp.role === 'worker') {
      const w = run.workers.find(x => x.id === stamp.workerId);
      if (!w) return { ok: true };
      const complete = w.abandoned || ['done', 'failed'].includes(w.lastReport?.status);
      if (complete && !session.busy) return { ok: true };
      if (force) {
        w.abandoned = true;
        saveRun(run);
        return { ok: true, abandoned: true };
      }
      return { ok: false, canForce: true, reason: `${w.name} has not finished its work. A worker is paused through its orchestrator, and closes once it reports done or failed. Force-closing abandons it.` };
    }
    const running = runningWorkers(run).filter(w => !workerFinished(run, w));
    const busy = running.filter(w => workerSession(run, w.id)?.session.busy);
    const idle = running.filter(w => !busy.includes(w));
    const lastOf = (w) => w.lastReport?.status || 'none';
    // Owner decision: only a busy worker holds the orchestrator tab. Idle ones
    // (whatever their last report) are closed with it, resumable like close_worker.
    if (busy.length) {
      return { ok: false, canForce: false, reason: `Workers of this run are still working (${busy.map(w => `${w.name}, last report: ${lastOf(w)}`).join('; ')}). Pause the run, or wait for them to finish.` };
    }
    for (const w of idle) {
      try { closeLive(run, w, workerSession(run, w.id)); } catch (e) { console.error(`[orchestration] closing idle ${w.name}:`, e.message); }
    }
    return { ok: true };
  }

  if (control) control.onFinalized(onMemberFinalized);

  function report(instanceId, { status, summary, filesChanged, verified, open, ownerItems } = {}) {
    const { session, stamp, run } = callerRun(instanceId, 'worker');
    const w = run.workers.find(x => x.id === stamp.workerId);
    if (!w) throw new Error('worker not found in run');
    // The resume note of a restart: the fresh session continues from the notes,
    // so it is neither a report nor a wake event.
    if (status === 'paused' && restarting(session) && !run.pausing) {
      if (Array.isArray(ownerItems)) addOwnerItems(run, ownerItems, { worker: w.name });
      saveRun(run);
      return { ok: true, restart: 'noted: a fresh session of you continues from your notes' };
    }
    // B20: a method that wants it refuses a done without verified, before anything is stored.
    const method = methodOf(run);
    if (status === 'done' && !String(verified ?? '').trim() && method && prefs.get('doneNeedsVerified', method.prefs) === true) {
      throw new Error('done needs "verified": the command you ran and its result, or "none: <why>"');
    }
    // B8: the method's close rule, also before anything is stored.
    const refused = method ? method.checkReport(run, w, { status, summary, filesChanged, verified, open }, methodApi) : null;
    if (refused) throw new Error(refused);
    w.lastReport = { status: status || 'update', summary: summary || '', filesChanged: filesChanged || [], verified: verified || '', open: open || '', at: new Date().toISOString() };
    // Every report's `open`, for the seed of the next refresh.
    if (w.lastReport.open) w.opens = [...(w.opens || []), { at: w.lastReport.at, status: w.lastReport.status, open: clip(w.lastReport.open, 4000) }].slice(-20);
    delete w.turnStopped;
    if (WAKE_STATUSES.has(w.lastReport.status)) vol(session.getSettings().name).reported = true;
    const parts = reportParts(w);
    // What only the owner can do or decide: the run's checklist (run.ownerItems).
    const owner = Array.isArray(ownerItems) ? addOwnerItems(run, ownerItems, { worker: w.name, blocking: w.lastReport.status === 'blocked' }) : null;
    if (owner?.touched.length) parts.push(`for the owner: ${clip(owner.touched.map(i => i.what).join('; '), 400)}`);
    // A done report that goes to landing is one event, with its outcome.
    const { note, evented } = w.lastReport.status === 'done' ? startLanding(run, w, parts) : { note: null, evented: false };
    if (!evented) addEvent(run, { worker: w.name, kind: 'report', text: parts.join(' — '), quiet: !WAKE_STATUSES.has(w.lastReport.status) });
    else saveRun(run);   // the landing job reads lastReport from run.json
    pumpQueue(run.runDir);   // a queued launch may wait on this worker
    if (run.mirror) relayMirror(run, { address: w.name, kind: 'report', status: w.lastReport.status, summary: mirrorSummary(w, owner) });
    const notFinal = !WAKE_STATUSES.has(w.lastReport.status) ? { warning: `status "${w.lastReport.status}" is NOT a final report: if the task is finished, report again with status exactly "done" (or failed / blocked / paused)` } : {};
    return { ok: true, ...notFinal, ...(note ? { landing: note } : {}), ...(owner ? { ownerItems: { added: owner.added, updated: owner.updated, ignored: owner.ignored } } : {}) };
  }

  // --- The owner's checklist (run.ownerItems) ---
  // The actions only the owner can do (Stop→Start, Build, Make live, approvals)
  // and the decisions waiting on the owner, gathered from the workers' reports
  // and kept right by the orchestrator (owner_items). A list in run.json, so it
  // survives a restart: { id, what, why, kind, options, recommended, key,
  // worker (the proposer), blocking, at, state: open|done|dropped, resolvedAt,
  // answer, resolvedBy }. An item is the same as another by its key, else by
  // its normalised `what` when either has none; an open one is updated, never duplicated, and a
  // resolved one is opened again only when its `why` is different.

  const OWNER_ITEM_MAX = 10;     // items one call may carry
  const OWNER_RESOLVED_KEPT = 30; // resolved items kept in run.json
  const OWNER_RESOLVED_SHOWN = 10;

  const normText = (v) => String(v ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const sameItem = (a, b) => (a.key && b.key) ? normText(a.key) === normText(b.key) : normText(a.what) === normText(b.what);

  // One item from the caller's fields; null when it has no `what`.
  function cleanOwnerItem(f) {
    if (!f || typeof f !== 'object') return null;
    const what = clip(String(f.what ?? '').replace(/\s+/g, ' ').trim(), 300);
    if (!what) return null;
    const kind = f.kind === 'decision' ? 'decision' : 'action';
    const options = kind === 'decision' && Array.isArray(f.options)
      ? f.options.map(o => clip(String(o ?? '').trim(), 120)).filter(Boolean).slice(0, 8) : [];
    const key = String(f.key ?? '').trim();
    const recommended = String(f.recommended ?? '').trim();
    return {
      what, kind,
      why: clip(String(f.why ?? '').trim(), 600),
      ...(options.length ? { options } : {}),
      ...(kind === 'decision' && recommended ? { recommended: clip(recommended, 120) } : {}),
      ...(key ? { key: clip(key, 80) } : {}),
      ...(f.blocking === true ? { blocking: true } : {}),
    };
  }

  // Adds or updates items in run.ownerItems (the caller saves the run).
  // { added, updated, ignored, touched: [item] }.
  function addOwnerItems(run, fields, { worker = null, blocking = false } = {}) {
    run.ownerItems ||= [];
    const out = { added: 0, updated: 0, ignored: 0, touched: [] };
    for (const f of fields.slice(0, OWNER_ITEM_MAX)) {
      const c = cleanOwnerItem(f);
      if (!c) { out.ignored++; continue; }
      const now = new Date().toISOString();
      const open = run.ownerItems.find(i => i.state === 'open' && sameItem(i, c));
      if (open) {
        Object.assign(open, { what: c.what, kind: c.kind, why: c.why || open.why, updatedAt: now });
        if (c.options) open.options = c.options; else if (c.kind === 'action') delete open.options;
        if (c.recommended) open.recommended = c.recommended;
        if (c.key) open.key = c.key;
        if (c.blocking || blocking) open.blocking = true;
        out.updated++; out.touched.push(open);
        continue;
      }
      // Resolved before, for the same reason: it stays resolved.
      const done = run.ownerItems.filter(i => i.state !== 'open' && sameItem(i, c)).pop();
      if (done && normText(done.why) === normText(c.why)) { out.ignored++; continue; }
      run.ownerSeq = (run.ownerSeq || 0) + 1;
      const item = { id: `o${run.ownerSeq}`, ...c, worker, at: now, state: 'open' };
      if (blocking && !item.blocking) item.blocking = true;
      run.ownerItems.push(item);
      out.added++; out.touched.push(item);
    }
    return out;
  }

  // The open items in the order the owner sees them: after a reorder, as
  // arranged; by default the ones that block others first, then oldest.
  function orderedOwnerItems(run) {
    const open = (run.ownerItems || []).filter(i => i.state === 'open');
    if (run.ownerManual) return open;
    return open.map((i, n) => [i, n]).sort(([a, x], [b, y]) => (b.blocking ? 1 : 0) - (a.blocking ? 1 : 0) || String(a.at).localeCompare(String(b.at)) || x - y).map(([i]) => i);
  }

  // What the dashboard gets: the open items in order, then the latest resolved.
  function ownerItemsView(run) {
    const resolved = (run.ownerItems || []).filter(i => i.state !== 'open')
      .sort((a, b) => String(b.resolvedAt).localeCompare(String(a.resolvedAt))).slice(0, OWNER_RESOLVED_SHOWN);
    return [...orderedOwnerItems(run), ...resolved];
  }

  // Resolve (done) or drop an open item. `by`: 'owner' (the dashboard) wakes the
  // orchestrator with an event and tells the proposing worker if it runs; 'orchestrator'
  // is recorded on the board only.
  function resolveOwnerItem(run, id, { state = 'done', answer = '', by = 'owner' } = {}) {
    const item = (run.ownerItems || []).find(i => i.id === String(id || '').trim());
    if (!item) throw new Error(`no owner item ${id} in run ${run.runId}`);
    if (item.state !== 'open') throw new Error(`owner item ${item.id} is already ${item.state}`);
    if (state !== 'done' && state !== 'dropped') throw new Error('state must be done or dropped');
    const ans = clip(String(answer ?? '').trim(), 600);
    if (state === 'done' && item.kind === 'decision' && !ans) throw new Error('a decision needs an answer');
    Object.assign(item, { state, resolvedAt: new Date().toISOString(), resolvedBy: by, ...(ans ? { answer: ans } : {}) });
    const closed = run.ownerItems.filter(i => i.state !== 'open');
    if (closed.length > OWNER_RESOLVED_KEPT) {
      const gone = new Set(closed.sort((a, b) => String(a.resolvedAt).localeCompare(String(b.resolvedAt))).slice(0, closed.length - OWNER_RESOLVED_KEPT));
      run.ownerItems = run.ownerItems.filter(i => !gone.has(i));
    }
    const verb = state === 'dropped' ? 'dropped' : item.kind === 'decision' ? 'decided' : 'did';
    const text = `${verb}: ${item.what}${ans ? ` — ${ans}` : ''}`;
    if (by === 'owner') {
      agyFreshInput(run);
      logOwner(run, 'owner-item', `${item.id} ${text}`);
      addEvent(run, { worker: item.worker || null, kind: 'owner', text: `owner ${text}` });
      const ts = item.worker ? run.workers.find(w => w.name === item.worker) : null;
      const live = ts ? workerSession(run, ts.id) : null;
      if (live?.session.running) {
        deliver(live.session, ts.name, `[message from the owner] ${text}`, 'owner');
        emitTo(live.session, run, { platform: { kind: 'message', from: 'owner', to: ts.name, text: `${text}` } });
      }
    } else {
      addEvent(run, { worker: item.worker || null, kind: 'owner', text: `owner item ${state === 'dropped' ? 'dropped' : 'closed'} by the orchestrator: ${item.what}${ans ? ` — ${ans}` : ''}`, delivered: true });
    }
    return item;
  }

  // The orchestrator's owner_items tool: list | add | resolve | drop | reorder.
  // Only `list` returns the whole checklist: every other action answers with
  // what it changed (ids) and openCount, so a burst of calls stays small.
  const ownerBrief = (i) => ({ id: i.id, what: clip(i.what, 100), state: i.state, ...(i.kind === 'decision' ? { kind: 'decision' } : {}), ...(i.answer ? { answer: clip(i.answer, 100) } : {}) });
  const openCountOf = (run) => (run.ownerItems || []).filter(i => i.state === 'open').length;

  function ownerItems(instanceId, { action = 'list', items, item, id, ids, answer, order } = {}) {
    const { session, run } = callerRun(instanceId, 'orchestrator');
    const from = session.getSettings().name || 'orchestrator';
    switch (action) {
      case 'list':
        return { ok: true, openCount: openCountOf(run), ownerItems: ownerItemsView(run) };
      case 'add': {
        const list = Array.isArray(items) ? items : item ? [item] : null;
        if (!list) throw new Error('add needs `items` (an array of { what, why, kind, options, recommended, key })');
        const r = addOwnerItems(run, list, { worker: from });
        saveRun(run);
        return { ok: true, added: r.added, updated: r.updated, ignored: r.ignored, items: r.touched.map(ownerBrief), openCount: openCountOf(run) };
      }
      case 'resolve':
      case 'drop': {
        const want = Array.isArray(ids) ? ids : id !== undefined && id !== null ? [id] : [];
        const list = [...new Set(want.map(x => String(x ?? '').trim()).filter(Boolean))];
        if (!list.length) throw new Error(`${action} needs \`id\` or \`ids\` (the items' ids, o1, o2, …)`);
        const done = [];
        const errors = [];
        for (const one of list) {
          try { done.push(ownerBrief(resolveOwnerItem(run, one, { state: action === 'drop' ? 'dropped' : 'done', answer, by: 'orchestrator' }))); }
          catch (e) { errors.push({ id: one, error: e.message }); }
        }
        if (!done.length) throw new Error(errors.map(e => e.error).join('; '));
        saveRun(run);
        return { ok: true, [action === 'drop' ? 'dropped' : 'resolved']: done, ...(errors.length ? { errors } : {}), openCount: openCountOf(run) };
      }
      case 'reorder': {
        if (!Array.isArray(order)) throw new Error('reorder needs `order`: the open items\' ids, first to last');
        const open = orderedOwnerItems(run);
        const byId = new Map(open.map(i => [i.id, i]));
        const named = [...new Set(order.map(String))].map(x => byId.get(x)).filter(Boolean);
        const rest = open.filter(i => !named.includes(i));
        const sorted = [...named, ...rest];
        run.ownerItems = [...sorted, ...run.ownerItems.filter(i => i.state !== 'open')];
        run.ownerManual = true;
        saveRun(run);
        return { ok: true, order: sorted.map(i => i.id), openCount: sorted.length };
      }
      default:
        throw new Error('action must be list, add, resolve, drop or reorder');
    }
  }

  // The owner's view, over every run with an open item: [{ runId, name, title,
  // state, items }], runs with the most waiting first.
  function ownerList(runId) {
    const ids = runId ? [runId] : listRuns().map(r => r.runId);
    const out = [];
    for (const rid of ids) {
      const run = getRun(rid);
      if (!run) continue;
      const items = orderedOwnerItems(run);
      if (!items.length && !runId) continue;
      const orch = orchestratorSession(run);
      out.push({ runId: rid, name: run.orchestrator, title: orch?.session.title || null, items: runId ? ownerItemsView(run) : items });
    }
    return out.sort((a, b) => b.items.length - a.items.length);
  }

  function ownerResolve({ runId, id, action, answer } = {}) {
    const run = getRun(String(runId || ''));
    if (!run) throw new Error('run not found');
    const state = action === 'drop' ? 'dropped' : action === 'done' ? 'done' : null;
    if (!state) throw new Error('action must be done or drop');
    resolveOwnerItem(run, id, { state, answer, by: 'owner' });
    return { ok: true, ownerItems: ownerItemsView(run) };
  }

  // The owner's bulk delete from the checklist: the items go from run.ownerItems
  // entirely, open or resolved, silently — no event, no message to anyone (the
  // owner's choice; a Drop is the way that tells). Unknown ids are skipped.
  function ownerDelete({ runId, ids } = {}) {
    const run = getRun(String(runId || ''));
    if (!run) throw new Error('run not found');
    if (!Array.isArray(ids)) throw new Error('ids must be an array of owner item ids');
    const gone = new Set(ids.map(x => String(x ?? '').trim()).filter(Boolean));
    const before = (run.ownerItems || []).length;
    run.ownerItems = (run.ownerItems || []).filter(i => !gone.has(i.id));
    const deleted = before - run.ownerItems.length;
    if (deleted) saveRun(run);
    return { ok: true, deleted, ownerItems: ownerItemsView(run) };
  }

  // --- Messages between run members (SendMessage / ListAgents) ---

  // The run's members, by address: the orchestrator, then every worker.
  function members(run) {
    const out = [{ name: run.orchestrator, role: 'orchestrator', id: null, title: 'orchestrator', worker: null, live: orchestratorSession(run) }];
    for (const w of run.workers) out.push({ name: w.name, role: 'worker', id: w.id, title: w.title, worker: w, live: liveOf(run, w) });
    return out;
  }

  // `to` is an address (optionally with Claude Code's ` [ref]` suffix), a
  // worker id (w2) or "orchestrator".
  function resolveMember(run, to) {
    const want = String(to || '').trim().replace(/\s+\[[^\]]*\]$/, '');
    if (!want) throw new Error('`to` is required');
    const list = members(run);
    const m = list.find(x => x.name === want) || list.find(x => x.id && x.id === want) || (want === 'orchestrator' ? list[0] : null);
    if (!m) throw new Error(`no member ${want} in run ${run.runId}. Members: ${list.map(x => x.name).join(', ')}`);
    return m;
  }

  // An SDK panel event for one member (kept in its transcript); a CLI member
  // has no panel, so it is only broadcast.
  function emitTo(session, run, ev) {
    if (typeof session?.emitEvent === 'function') session.emitEvent(ev);
    else if (session?.sessId) broadcaster.broadcast({ type: 'sdk:event', sessId: session.sessId, runId: run.runId, ts: Date.now(), ev });
  }

  // Messages waiting for a busy CLI member's next hook live in <runDir>/inbox.json
  // ({ name: [message, …] }, oldest first), so a restart does not lose them:
  // the restored member's SessionStart or next hook takes them. A file of its
  // own, not run.json: a caller holding an older run object would save over
  // them. All access is synchronous, in this one process.
  function inboxFile(runDir) { return path.join(runDir, 'inbox.json'); }

  function writeInbox(runDir, all) {
    try {
      if (Object.keys(all).length) writeJsonAtomic(inboxFile(runDir), all);
      else fs.rmSync(inboxFile(runDir), { force: true });
    } catch (e) { console.error('[orchestration] inbox write error:', e.message); }
  }

  function queueMessage(runDir, name, body) {
    const all = readJsonOr(inboxFile(runDir), {});
    all[name] = [...(all[name] || []), body];
    writeInbox(runDir, all);
  }

  function dropInbox(runDir, name) {
    const all = readJsonOr(inboxFile(runDir), {});
    if (!(name in all)) return;
    delete all[name];
    writeInbox(runDir, all);
  }

  // A member's waiting messages, joined, or null; taken (removed) when
  // returned. `room`: left waiting when they need more than that.
  function takeInbox(runDir, name, room = CONTEXT_LIMIT) {
    const all = readJsonOr(inboxFile(runDir), {});
    const q = all[name];
    if (!q?.length) return null;
    const text = q.join('\n\n');
    if (room < CONTEXT_LIMIT && text.length > room) return null;
    delete all[name];
    writeInbox(runDir, all);
    return clip(text, CONTEXT_LIMIT);
  }

  const joinContext = (...parts) => parts.filter(Boolean).join('\n\n') || null;

  // Keep what the worker was told after its brief (the last 10): a reused
  // worker's current task, for its recap, a fresh restart and the seed. From
  // the orchestrator unless `from` is 'owner' (typed into the worker's session).
  function addFollowUp(run, workerId, text, from) {
    const w = run?.workers.find(x => x.id === workerId);
    if (!w) return;
    const up = { at: new Date().toISOString(), text: clip(text, 2000), ...(from === 'owner' ? { from } : {}) };
    w.followUps = [...(w.followUps || []), up].slice(-10);
    saveRun(run);
  }

  // A worker's prompt the owner typed: not the brief (its launch, a fresh
  // restart) and none of the server's or a member's texts, which all start
  // with "[" ([message from …], [vistaclair …], [orchestration] …). Nor are the
  // CLI's own injections (a finished subagent/background task as
  // <task-notification>, /clear and local-command output, system reminders):
  // those are skipped, not recorded.
  const CLI_INJECTED = /^<(task-notification|system-reminder|local-command-caveat|local-command-stdout|local-command-stderr|command-name|command-message|command-args)[\s>]/;
  function ownerPrompt(w, prompt) {
    const text = typeof prompt === 'string' ? prompt.trim() : '';
    if (!text || text.startsWith('[') || CLI_INJECTED.test(text) || LATE_RE.test(text)) return '';
    const brief = String(w.task || '').trim();
    if (brief && text.startsWith(brief)) return '';
    return text;
  }

  // A worker's follow-ups under `heading`, oldest first, within `budget` chars:
  // the newest are kept, older ones left out. '' when there are none.
  function followUpsText(w, heading, budget) {
    const list = w.followUps || [];
    if (!list.length) return '';
    const lines = [];
    let used = heading.length;
    for (let i = list.length - 1; i >= 0; i--) {
      const line = `- ${list[i].at}, from ${list[i].from === 'owner' ? 'the owner' : 'the orchestrator'}: ${list[i].text}`;
      if (used + line.length + 1 > budget) { lines.unshift(`- (${i + 1} older follow-up(s) left out)`); break; }
      lines.unshift(line);
      used += line.length + 1;
    }
    return [heading, ...lines].join('\n');
  }

  // SendMessage: deliver `message` to a member of the caller's run as a user
  // turn "[message from <name>] …". An SDK target takes it with priority 'next'
  // (busy: read after its running tool calls, in the same turn; idle: starts a
  // turn); an idle CLI target has it typed; a busy CLI target gets it through
  // its next hook (tool result, prompt, or a Stop block).
  function sendMessage(instanceId, { to, message } = {}) {
    const { session, stamp, run } = callerRun(instanceId);
    const from = session.getSettings().name || stamp.role;
    const text = String(message ?? '').trim();
    if (!text) throw new Error('message is required');
    const target = resolveMember(run, to);
    if (target.name === from) throw new Error('that is your own address');
    if (run.mirror && target.role === 'orchestrator') {
      const how = relayMirror(run, { address: from, kind: 'message', text });
      emitTo(session, run, { platform: { kind: 'message', from, to: target.name, text } });
      return { ok: true, to: target.name, delivery: how };
    }
    const ts = target.live?.session;
    if (target.worker?.remote && !ts?.running) {
      const st = remoteState(run, target.worker, target.live);
      throw new Error(`${target.name} (on ${target.worker.host}) is ${st}${st === 'pending-approval' ? ': it gets its brief when the owner approves; nothing to send to yet' : ''}`);
    }
    if (!ts?.running) {
      throw new Error(target.role === 'worker'
        ? `${target.name} is not running${target.worker.paused ? ' (paused)' : ''}${stamp.role === 'orchestrator' ? ': bring it back with resume_worker, passing this as its message' : ''}`
        : `the orchestrator ${target.name} is not running`);
    }
    if (target.role === 'orchestrator' && run.agyTurns) { agyFreshInput(run); saveRun(run); }
    const delivery = target.worker?.remote
      ? submitRemote(ts, target.name, `[message from ${from}] ${text}`, from)
      : deliver(ts, target.name, `[message from ${from}] ${text}`, from);
    if (stamp.role === 'orchestrator' && target.role === 'worker') {
      delete target.worker.turnStopped;   // its new instructions: no longer a stopped worker
      addFollowUp(run, target.id, text);
    }
    const ev = { platform: { kind: 'message', from, to: target.name, text } };
    emitTo(session, run, ev);
    if (!target.worker?.remote) emitTo(ts, run, ev);   // a remote tab's events are its provider's
    return { ok: true, to: target.name, delivery };
  }

  // Into a running member: an SDK session takes it as a next-priority turn, an
  // idle CLI has it typed, a busy CLI gets it through its next hook (inbox).
  function deliver(ts, name, body, from) {
    // A refreshing orchestrator: the message waits for the fresh one.
    const st = stampOf(ts);
    if (st?.role === 'orchestrator' && st.runDir && loadRun(st.runDir)?.refreshing) {
      queueMessage(st.runDir, name, body);
      return 'queued';
    }
    // A blocked agy orchestrator (sign-in, quota, a failed run) starts no turn
    // by itself: the message waits for the owner's next one (or the sign-in).
    if (st?.role === 'orchestrator' && ts.engine === 'agy' && st.runDir) {
      if (ts.blocked) { queueMessage(st.runDir, name, body); return 'queued'; }
      // An idle one: this message is an automatic turn, under the cap.
      const run = !ts.busy ? loadRun(st.runDir) : null;
      if (run) {
        const ok = agyAutoTurn(run, ts);
        saveRun(run);
        if (!ok) { queueMessage(st.runDir, name, body); return 'queued'; }
      }
    }
    // A worker being restarted: the message waits for the fresh session.
    if (st?.role === 'worker' && st.runDir && restarting(ts)) {
      queueMessage(st.runDir, name, body);
      return 'queued';
    }
    if (ts.kind === 'sdk') {
      ts.submit(body, { priority: 'next', from });
    } else if (!ts.busy || !stampOf(ts)?.runDir) {
      ts.submit(body, { from });
    } else {
      queueMessage(stampOf(ts).runDir, name, body);
      return 'queued';
    }
    return 'submitted';
  }

  // Into a remote member: its tab adapter's submit(text, { from }). A refusal
  // comes back after this returns: logged, not thrown.
  function submitRemote(ts, name, body, from) {
    ts.call('submit', body, { from }).catch(e => console.error(`[orchestration] message to ${name}:`, e.message));
    return 'submitted';
  }

  // ctx.sendToSession (src/addon-host.js): a message from outside the run (an
  // add-on, e.g. 'apps' when a long tool job finished) into a run session by
  // its address, delivered like SendMessage. { delivered, how }.
  function sendToSession(address, text, { from } = {}) {
    const body = String(text ?? '').trim();
    if (!body) throw new Error('text is required');
    const sender = String(from || '').trim() || 'vistaclair';
    const want = String(address || '').trim();
    const named = findByStamp(() => true).filter(m => m.session.getSettings().name === want);
    const hit = named.find(m => m.session.running) || named[0];
    if (!hit) return { delivered: false, how: 'no session with that address' };
    if (!hit.session.running) return { delivered: false, how: 'not running' };
    const how = deliver(hit.session, want, `[message from ${sender}] ${body}`, sender);
    emitTo(hit.session, { runId: hit.stamp.runId }, { platform: { kind: 'message', from: sender, to: want, text: body } });
    return { delivered: true, how };
  }

  // ListAgents: the caller's run, every member with its state.
  function listAgents(instanceId) {
    const { session, run } = callerRun(instanceId);
    return {
      you: session.getSettings().name || null,
      runId: run.runId,
      agents: members(run).map(m => ({
        name: m.name, role: m.role, title: m.title,
        state: m.worker?.remote ? remoteState(run, m.worker, m.live) : run.mirror && m.role === 'orchestrator' ? `on ${run.mirror.host}` : memberState(m.live?.session, m.worker),
        ...(m.worker?.host ? { host: m.worker.host } : {}),
        ...(m.worker?.lastReport ? { lastReport: `${m.worker.lastReport.status}: ${clip(m.worker.lastReport.summary, 200)}` } : {}),
      })),
    };
  }

  // --- Events and delivery ---

  // `delivered`: recorded for the run board only (the orchestrator caused it),
  // unless older events still wait, which carry it along. `quiet`: recorded
  // and shown as any other, but it does not wake an idle orchestrator; it
  // rides along with the next delivery, or the safety valve pushes once.
  function addEvent(run, { worker, kind, text, delivered = false, quiet = false }) {
    const seq = (run.events.length ? run.events[run.events.length - 1].seq : 0) + 1;
    run.events.push({ seq, at: new Date().toISOString(), worker, kind, text, ...(quiet ? { quiet: true } : {}) });
    if (run.events.length > 200) run.events = run.events.slice(-200);
    if (delivered && run.delivered === seq - 1) run.delivered = seq;
    // A mirror run's orchestrator is on another machine: nothing waits here.
    if (run.mirror) run.delivered = seq;
    if (worker && !quiet && !delivered) agyFreshInput(run);
    const pending = run.delivered < seq;
    if (pending && quiet && !run.quietValve) run.quietValve = { due: new Date(Date.now() + quietValveMs).toISOString() };
    saveRun(run);
    if (!pending) return;
    if (quiet) armValve(run);
    else schedulePush(run.runId);
  }

  // The quiet events' safety valve: undelivered past run.quietValve.due, they
  // push the orchestrator once (fired). The state is in run.json; the timer is
  // re-armed by loadRun after a restart. Delivery clears it (takeEvents).
  function armValve(run) {
    const v = run.quietValve;
    if (!v || v.fired || valveTimers.has(run.runId)) return;
    const runId = run.runId;
    const t = setTimeout(() => {
      valveTimers.delete(runId);
      const fresh = getRun(runId);
      const fv = fresh?.quietValve;
      if (!fv || fv.fired) return;
      // A newer valve (the old one was delivered, new quiet events came): wait for its time.
      if (Date.parse(fv.due) > Date.now() + 50) { armValve(fresh); return; }
      if (!fresh.events.some(e => e.seq > fresh.delivered)) { delete fresh.quietValve; saveRun(fresh); return; }
      fv.fired = true;
      saveRun(fresh);
      schedulePush(runId);
    }, Math.max(0, Date.parse(v.due) - Date.now()));
    t.unref?.();
    valveTimers.set(runId, t);
  }

  // The pending events as one context block: wake items first, whole, then the
  // newest quiet ones as one-liners (at most QUIET_SHOWN, the rest counted).
  // The limit never cuts a wake item: quiet lines go first, and wake items
  // that do not fit stay pending (with everything after them) for the next
  // delivery. `wakeOnly`: null unless a wake item is pending. Null when none.
  function takeEvents(run, { wakeOnly = false } = {}) {
    const fresh = run.events.filter(e => e.seq > run.delivered);
    if (!fresh.length) return null;
    if (wakeOnly && fresh.every(e => e.quiet)) return null;
    const budget = CONTEXT_LIMIT - 300;   // the heading and the "+N more" line
    const line = (e, n) => `- [${e.kind}] ${clip(e.quiet ? String(e.text || '').replace(/\s+/g, ' ') : e.text, n)}`;
    const wake = [];
    let used = 0;
    let cut = null;
    for (const e of fresh) {
      if (e.quiet) continue;
      const l = line(e, EVENT_ITEM_LIMIT);
      if (wake.length && used + l.length + 1 > budget) { cut = e.seq; break; }
      wake.push(l);
      used += l.length + 1;
    }
    const taken = cut ? fresh.filter(e => e.seq < cut) : fresh;
    const quiet = taken.filter(e => e.quiet);
    const shown = [];
    for (let i = quiet.length - 1; i >= 0 && shown.length < QUIET_SHOWN; i--) {
      const l = line(quiet[i], 300);
      if (used + l.length + 1 > budget) break;
      shown.unshift(l);
      used += l.length + 1;
    }
    const more = quiet.length - shown.length;
    run.delivered = taken[taken.length - 1].seq;
    if (!run.events.some(e => e.quiet && e.seq > run.delivered)) delete run.quietValve;
    // The first deliveries after a refresh's swap: from before the new session.
    const handover = !!run.handover && taken[0].seq <= run.handover.upTo;
    if (run.handover && run.delivered >= run.handover.upTo) delete run.handover;
    saveRun(run);
    const lines = [...wake, ...shown, ...(more ? [`- +${more} more on the run board`] : [])];
    const hint = methodOf(run).eventsHint;
    const text = handover
      ? `[orchestration] ${taken.length} event(s) since your predecessor's notes — some may already be in them; act on those not yet handled and ${hint}:\n${lines.join('\n')}`
      : `[orchestration] ${taken.length} worker event(s) — act on them and ${hint}:\n${lines.join('\n')}`;
    // Hook context never shows in the SDK stream: the panel gets it as a notice.
    orchestratorSession(run)?.session.emitEvent?.({ platform: { kind: 'notice', text } });
    return text;
  }

  // --- An agy orchestrator's automatic turns (AGY_AUTO_TURNS) ---
  // run.agyTurns = { times: [ms], held: ms|null, itemId }: the automatic turns
  // since the last worker event or owner message, in the window. In run.json,
  // so a restart keeps the count.
  function agyAutoTimes(run, now = Date.now()) {
    return (run.agyTurns?.times || []).filter(t => now - t < AGY_AUTO_WINDOW_MS);
  }

  // May an automatic turn start now? Records it when yes; when no, holds (one
  // panel notice and one owner item per hold). The caller saves the run.
  function agyAutoTurn(run, session, { now = Date.now() } = {}) {
    if (session?.engine !== 'agy') return true;
    const times = agyAutoTimes(run, now);
    if (times.length < AGY_AUTO_TURNS) {
      run.agyTurns = { ...(run.agyTurns || {}), times: [...times, now], held: null };
      return true;
    }
    if (!run.agyTurns?.held) {
      const text = `The neon orchestrator holds: ${AGY_AUTO_TURNS} automatic turns in ${Math.round(AGY_AUTO_WINDOW_MS / 60000)} min without a worker event or an owner message. Pending events wait; a worker event or any message from you continues it.`;
      const { touched } = addOwnerItems(run, [{ key: 'agy-turn-cap', what: 'The neon orchestrator paused its automatic turns (turn cap)', why: text }]);
      run.agyTurns = { ...(run.agyTurns || {}), times, held: now, itemId: touched[0]?.id || null };
      session.emitEvent?.({ platform: { kind: 'notice', level: 'warn', text } });
    }
    return false;
  }

  // A worker event or an owner message: the count starts again, a hold ends.
  // The caller saves the run.
  function agyFreshInput(run) {
    const t = run.agyTurns;
    if (!t || (!t.times?.length && !t.held)) return;
    if (t.held && t.itemId) {
      const item = (run.ownerItems || []).find(i => i.id === t.itemId && i.state === 'open');
      if (item) Object.assign(item, { state: 'done', resolvedAt: new Date().toISOString(), resolvedBy: 'platform' });
    }
    run.agyTurns = { times: [], held: null };
  }

  // An agy orchestrator's turn ran (a fresh one, or one that reached Stop):
  // its blocked state and the owner item it raised are over. The caller saves.
  function agyUnblocked(run) {
    if (!run.orchestratorBlocked) return;
    const key = `agy-orchestrator-${run.orchestratorBlocked.kind}`;
    for (const i of run.ownerItems || []) {
      if (i.state === 'open' && i.key === key) Object.assign(i, { state: 'done', resolvedAt: new Date().toISOString(), resolvedBy: 'platform' });
    }
    delete run.orchestratorBlocked;
  }

  // Anything waiting for the orchestrator (without taking it).
  function orchestratorPending(run) {
    if (run.events.some(e => e.seq > run.delivered && !e.quiet)) return true;
    const q = readJsonOr(inboxFile(run.runDir), {})[run.orchestrator];
    return !!q?.length;
  }

  function schedulePush(runId) {
    if (pushTimers.has(runId)) return;
    pushTimers.set(runId, setTimeout(() => {
      pushTimers.delete(runId);
      const run = getRun(runId);
      if (!run) return;
      const pending = run.events.filter(e => e.seq > run.delivered).length;
      if (!pending || run.busy || run.pausing || run.refreshing) return;   // busy: its next hook picks them up; pausing / refreshing: the resume / the fresh one does
      const orch = orchestratorSession(run);
      if (!orch?.session.running) return; // not running: SessionStart(resume) delivers
      if (control?.isPausing(orch.session)) return;      // being refreshed: the fresh one gets them
      // An agy orchestrator: never a turn while blocked (sign-in, quota, a
      // failed run: no automatic retry), nor past its automatic-turn cap.
      if (orch.session.engine === 'agy') {
        if (orch.session.blocked) return;
        if (!agyAutoTurn(run, orch.session)) { saveRun(run); return; }
      }
      // Idle: type a one-line notice, which starts a turn; its UserPromptSubmit
      // hook then attaches the events themselves.
      run.busy = true;
      saveRun(run);
      orch.session.submit(`[orchestration] ${pending} worker event(s) pending`, { from: 'orchestration' });
    }, pushDebounceMs));
  }

  // Core's exit listener: a worker exit becomes an event (and tears its
  // worktree down when it can); an orchestrator exit
  // clears its busy flag so the next event after a restart is pushed again.
  function onSessionExit(tabId, session) {
    const stamp = stampOf(session);
    if (!stamp) return;
    const run = loadRun(stamp.runDir);
    if (!run) return;
    if (stamp.role === 'orchestrator') {
      run.busy = false;
      if (typeof session.costUsd === 'number') run.orchestratorCost = session.costUsd;
      saveRun(run);
      return;
    }
    const w = run.workers.find(x => x.id === stamp.workerId);
    if (!w) return;
    w.exitedAt = new Date().toISOString();
    // A shutdown exit: it holds its slot until it is back (awaitingRestore).
    if (mgr._shuttingDown) w.shutdownAt = w.exitedAt;
    else delete w.shutdownAt;
    if (typeof session.costUsd === 'number') w.costUsd = session.costUsd;
    addEvent(run, { worker: w.name, kind: 'exited', text: `${w.name} exited${w.lastReport ? ` (last report: ${w.lastReport.status})` : ' without reporting'}` });
    // Its worktree goes when merged and clean — not at a server shutdown,
    // which exits every session that is restored at the next boot.
    if (w.worktree && !mgr._shuttingDown) { teardownWorker(run, w); saveRun(run); }
    pumpQueue(run.runDir);   // its slot is free (never at a shutdown: pumpOnce)
  }

  // --- Hooks ---

  function workerLine(w) {
    const state = w.host
      ? `on ${w.host}: ${w.running ? (w.available ? 'running, finished — close_worker if not reused' : 'running') : w.state}`
      : w.running ? (w.available ? 'running, finished — close_worker if not reused' : 'running') : w.paused ? 'paused — resume_worker brings it back' : w.closed ? 'closed — resume_worker brings it back' : w.abandoned ? 'abandoned' : 'stopped';
    const p = w.progress;
    const progress = p ? ` — TODO ${p.done}/${p.total}${p.doing ? `, doing ${p.doing.id}: ${clip(p.doing.description, 80)}` : ''}${p.hasResumeNote ? ', has a resume note' : ''}` : '';
    const last = w.lastReport ? ` — last report: ${w.lastReport.status}: ${clip(w.lastReport.summary, 200)}` : '';
    return `- ${w.worker} [${state}] ${w.title}${progress}${last}${w.todo ? ` (folder: ${path.dirname(w.todo)})` : ''}`;
  }

  function recap(run, stamp) {
    if (stamp.role === 'orchestrator') {
      const d = describeRun(run);
      const workers = d.workers.map(workerLine).join('\n') || '- none launched yet';
      return [
        `[orchestration] Context restored. You are the ORCHESTRATOR \`${run.orchestrator}\` of run ${run.runId}; your role card in the system prompt still applies.`,
        ...methodOf(run).recapState(run, d, methodApi),
        'Workers:', workers,
      ].join('\n');
    }
    const w = run.workers.find(x => x.id === stamp.workerId) || {};
    // The follow-ups come first in the budget: they hold the current task.
    const ups = followUpsText(w, 'Follow-ups since your brief, oldest first (the newest is your current task):', 4000);
    return [
      `[orchestration] Context restored. You are WORKER \`${w.name}\` of run ${run.runId}, launched by \`${run.orchestrator}\`; your role card in the system prompt still applies. Report with the \`report\` tool; delegate to \`coder\` / \`explorer\`.`,
      'Your original brief:', clip(w.task, Math.min(4000, CONTEXT_LIMIT - ups.length - 1200)),
      ...(ups ? [ups] : []),
      w.lastReport ? `Your last report: ${w.lastReport.status}: ${clip(w.lastReport.summary, 500)}` : 'You have not reported yet.',
    ].join('\n');
  }

  function currentRecapState(run, d) {
    return [`TODO (${d.todo}):`, clip(readTodo(run), 5000)];
  }

  function readTodo(run) {
    try { return fs.readFileSync(path.join(orchestratorDir(run), 'TODO.md'), 'utf8'); } catch { return '(TODO.md missing)'; }
  }

  function readNotes(dir) {
    try { return fs.readFileSync(path.join(dir, 'NOTES.md'), 'utf8'); } catch { return ''; }
  }

  const ctxOut = (event, text) => (text ? { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }) } : {});
  const deny = (msg) => ({ exitCode: 2, stderr: msg });

  // Decide one hook event. Returns { exitCode?, stdout?, stderr? } for the hook
  // script to reproduce. Unknown sessions get {} (no effect). The session
  // control's answer (live state, the pause channel) is merged in; while the
  // session is pausing, its Stop is decided by the pause alone.
  function handleHook(instanceId, input = {}) {
    const session = mgr.getByInstanceId(instanceId);
    // An orchestrator near its compaction threshold in a long turn: the
    // refresh starts here, and this very hook carries its instruction (the
    // session control's reply below).
    if (input.hook_event_name === 'PostToolUse' && !input.agent_id) {
      try { maybeAutoRefresh(session, { busy: true }); } catch (e) { console.error('[orchestration] auto-refresh:', e.message); }
      try { maybeWorkerRestart(session, { busy: true }); } catch (e) { console.error('[orchestration] worker restart:', e.message); }
    }
    const ctl = control ? control.reply(instanceId, input) : {};
    if (input.hook_event_name === 'Stop' && control?.isPausing(session)) return ctl;
    return mergeReplies(input.hook_event_name, decideHook(session, input), ctl);
  }

  function decideHook(session, input) {
    const stamp = stampOf(session);
    if (!stamp) return {};
    const run = loadRun(stamp.runDir);
    if (!run) return {};
    const name = session.getSettings().name || stamp.role;
    const v = vol(name);
    const ev = input.hook_event_name;
    const tool = input.tool_name || '';
    const isOrch = stamp.role === 'orchestrator';
    // A pausing run delivers no worker events: the resume brings them. Nor
    // does a refreshing one, nor its inbox: the fresh orchestrator gets them.
    const events = (opts) => (run.pausing || run.refreshing ? null : takeEvents(run, opts));
    const inboxOf = (room) => ((isOrch && run.refreshing) || (!isOrch && restarting(session)) ? null : takeInbox(run.runDir, name, room));

    switch (ev) {
      case 'SessionStart': {
        const src = input.source;
        if (src === 'startup' || src === 'resume' || src === 'clear') { v.agents = 0; v.reported = false; v.nudged = false; v.nudges = 0; v.left = 0; v.stopping = false; }
        if (isOrch) {
          run.busy = false;
          if (src === 'compact') {
            run.compactions = (run.compactions || 0) + 1;
            if (run.refreshing) run.refreshing.afterCompaction = true;
          }
          // A refresh this process no longer drives (the server restarted
          // mid-refresh): the old session goes on, with what it missed.
          const lost = run.refreshing && src !== 'compact' && !control?.isPausing(session) ? run.refreshing : null;
          if (lost) {
            run.delivered = Math.min(run.delivered, lost.cursor);
            run.refreshing = null;
          }
          saveRun(run);
          if (lost) addEvent(run, { worker: null, kind: 'refresh', text: `refresh #${lost.n} did not finish (the server restarted): the orchestrator continues its own conversation`, delivered: true });
          // The backstop: a compacted orchestrator is refreshed at once.
          if (src === 'compact' && control && autoRefreshOf(run) && !run.pausing && !run.refreshing && !run.mirror
            && session.running && !control.isPausing(session)) {
            try { startRefresh(run, { reason: 'compaction' }); } catch (e) { console.error('[orchestration] refresh after compaction:', e.message); }
          }
        } else {
          // Back from a pause, however it was resumed (resume_worker, the "+" menu).
          const w = run.workers.find(x => x.id === stamp.workerId);
          if (w?.paused && src !== 'compact') {
            w.paused = false;
            if (!run.workers.some(x => x.paused)) run.paused = null;
            saveRun(run);
            if (!run.paused) pumpQueue(run.runDir);
          }
        }
        // Messages queued before a restart (inbox.json) come with the start.
        if (src !== 'compact' && src !== 'resume') return ctxOut('SessionStart', inboxOf());
        let text = recap(run, stamp);
        if (isOrch) {
          const ev2 = events();
          if (ev2) text += `\n\n${ev2}`;
        }
        text = clip(text, CONTEXT_LIMIT);
        // Only when they fit whole; else the next hook brings them.
        return ctxOut('SessionStart', joinContext(text, inboxOf(CONTEXT_LIMIT - text.length - 2)));
      }
      case 'UserPromptSubmit': {
        if (!isOrch) {
          v.reported = false; v.nudged = false; v.nudges = 0; v.left = 0; v.stopping = false;
          const w = run.workers.find(x => x.id === stamp.workerId);
          const typed = w && ownerPrompt(w, input.prompt);
          if (typed) addFollowUp(run, w.id, typed, 'owner');
          return ctxOut('UserPromptSubmit', inboxOf());
        }
        run.busy = true;
        // The run's original request, for a fresh orchestrator's seed: the first
        // prompt that is not one of the dashboard's own notices.
        const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
        if (!run.request && prompt && !prompt.startsWith('[')) run.request = clip(prompt, 8000);
        // Every owner prompt goes to the owner log (the seed's owner messages).
        // One sent from the SDK panel was logged at its send: only marked started.
        const sentId = ownerText(prompt) ? takeSent(run, prompt) : null;
        if (sentId) appendOwnerLine(run, { at: new Date().toISOString(), kind: 'started', id: sentId });
        else if (ownerText(prompt)) logOwner(run, 'prompt', prompt);
        if (ownerText(prompt)) agyFreshInput(run);
        agyUnblocked(run);
        saveRun(run);
        return ctxOut('UserPromptSubmit', joinContext(inboxOf(), events()));
      }
      case 'PreToolUse': {
        if (tool === 'Workflow') return deny('Workflows are disabled in orchestration sessions (they would bypass the subagent cap). Use the Agent tool, at most 3 at once.');
        if (AGENT_TOOLS.has(tool)) {
          if (v.agents >= MAX_SUBAGENTS) return deny(`${MAX_SUBAGENTS} subagents are already running in this session. Wait for one to finish, then launch the next.`);
          v.agents++;
          return {};
        }
        // B9: the run's method decides an edit (the current one: the orchestrator edits only its notes).
        if (EDIT_TOOLS.has(tool)) {
          const target = input.tool_input?.file_path || input.tool_input?.notebook_path || '';
          const abs = path.resolve(input.cwd || run.root, target);
          const denied = methodOf(run)?.editDecision(run, { role: stamp.role, abs, tool }, methodApi);
          if (denied) return deny(denied);
        }
        return {};
      }
      case 'PostToolUse': {
        // Exact address, optionally with a ` [ref]` suffix — a sibling worker's
        // name also starts with the orchestrator's. Claude Code's own
        // SendMessage and the orchestrator server's (mcp__orchestrator__SendMessage,
        // SDK runs) alike.
        const to = /(^|__)SendMessage$/.test(tool) && typeof input.tool_input?.to === 'string' ? input.tool_input.to : null;
        const addressed = (n) => to === n || (to || '').startsWith(`${n} [`);
        if (!isOrch) {
          if (to && (addressed(run.orchestrator) || to === 'orchestrator')) v.reported = true;
          // Only a report that hands the turn back counts: "started" and
          // progress reports do not (a worker waiting on a peer must say so).
          if (/(^|__)report$/.test(tool) && WAKE_STATUSES.has(input.tool_input?.status)) v.reported = true;
          return ctxOut('PostToolUse', inboxOf());
        }
        if (to && run.pausing) {
          // The orchestrator relayed the pause to a worker: no server fallback.
          const w = run.workers.find(x => addressed(x.name) || to === x.id);
          if (w && !run.pausing.relayed.includes(w.name)) {
            run.pausing.relayed.push(w.name);
            clearTimeout(relayTimers.get(w.name));
            relayTimers.delete(w.name);
            saveRun(run);
          }
        }
        return ctxOut('PostToolUse', joinContext(inboxOf(), events()));
      }
      case 'PostToolUseFailure': {
        if (AGENT_TOOLS.has(tool)) v.agents = Math.max(0, v.agents - 1);
        return {};
      }
      case 'SubagentStop': {
        v.agents = Math.max(0, v.agents - 1);
        return {};
      }
      case 'StopFailure': {
        if (isOrch) { run.busy = false; saveRun(run); }
        return {};
      }
      case 'Stop': {
        if (isOrch) {
          if (session.engine === 'agy' && run.orchestratorBlocked && !input.interrupted) { agyUnblocked(run); saveRun(run); }
          // An agy orchestrator past its automatic-turn cap: what is pending
          // waits (not taken), and the turn ends.
          if (session.engine === 'agy' && !input.interrupted && orchestratorPending(run) && !run.pausing && !run.refreshing && !agyAutoTurn(run, session)) {
            run.busy = false;
            saveRun(run);
            return {};
          }
          // Quiet events alone do not keep it working: they wait for the next delivery.
          const msgs = inboxOf();
          const pending = joinContext(msgs, events({ wakeOnly: !msgs }));
          if (pending) return { stdout: JSON.stringify({ decision: 'block', reason: pending }) };
          run.busy = false;
          saveRun(run);
          return {};
        }
        // A Gemini worker counts its turns: its restart has no context count to go by.
        if (session.engine === 'agy') {
          const tw = run.workers.find(x => x.id === stamp.workerId);
          if (tw) { tw.turns = (tw.turns || 0) + 1; saveRun(run); }
        }
        // The orchestrator stopped this turn (stop_worker): it ends here.
        if (v.stopping) { v.stopping = false; return {}; }
        if (run.workers.find(x => x.id === stamp.workerId)?.closeWhenDone) scheduleCloseSweep(run.runDir);
        // A message arrived during the turn: it continues with it.
        const msgs = inboxOf();
        if (msgs) return { stdout: JSON.stringify({ decision: 'block', reason: msgs }) };
        // Still working in the background (subagents, background shells): not idle.
        if (Array.isArray(input.background_tasks) && input.background_tasks.length) return {};
        if (v.reported) {
          // Done, then more work in the worktree that the report did not land:
          // blocked once to commit it and report again, else the orchestrator hears.
          const w = run.workers.find(x => x.id === stamp.workerId);
          const left = w?.lastReport?.status === 'done' ? unlandedWork(run, w) : null;
          if (!left || v.left === 2) return {};
          const nudges = v.nudges || 0;
          if (v.left === 0 && (session.engine === 'agy' ? nudges < AGY_NUDGES : !input.stop_hook_active)) {
            v.left = 1;
            v.nudges = nudges + 1;
            return { stdout: JSON.stringify({ decision: 'block', reason: `You reported done, but work exists that the report did not land: ${left}. Commit it and report done again, or discard it.` }) };
          }
          v.left = 2;
          addEvent(run, { worker: name, kind: 'unlanded', text: `${name} reported done, then left work that is not landed: ${left}` });
          return {};
        }
        // A non-final last report (update / started) does not count as reported:
        // it is nudged again, but never more than 3 times in a turn.
        const lastRep = run.workers.find(x => x.id === stamp.workerId)?.lastReport;
        const nudges = v.nudges || 0;
        // An agy worker's turn is one process: each nudge is a turn of its own,
        // at most AGY_NUDGES of them, whatever its last report.
        const nudge = session.engine === 'agy' ? nudges < AGY_NUDGES
          : (!v.nudged && !input.stop_hook_active) || (v.nudged && lastRep && !WAKE_STATUSES.has(lastRep.status) && nudges < 3);
        if (nudge) {
          v.nudged = true;
          v.nudges = nudges + 1;
          const wrong = lastRep && !WAKE_STATUSES.has(lastRep.status) ? ` Your last report had status "${lastRep.status}", which is NOT a final report and does not end the turn.` : '';
          return { stdout: JSON.stringify({ decision: 'block', reason: `Before ending this turn, report to the orchestrator \`${run.orchestrator}\` with the \`report\` tool (status, summary, filesChanged, verified: the command you ran and its result, open).${wrong} A finished task is reported with status exactly "done" (even if your summary says so); otherwise "failed", "blocked" (name whom you wait for and what) or "paused". "update", "started" and progress reports are not final and do not end a turn; a message to another worker does not end a turn either.` }) };
        }
        const last = run.workers.find(x => x.id === stamp.workerId)?.lastReport;
        const head = last ? `${name} went idle; last report: ${last.status} (${clip(last.summary, 200)}).` : `${name} went idle without reporting.`;
        addEvent(run, { worker: name, kind: 'idle', text: `${head} Its last message: ${clip(input.last_assistant_message, 500)}` });
        return {};
      }
      case 'AgyBlocked': {
        // An agy turn that cannot go on (sign-in, quota, a failed run): the
        // worker is blocked as by its own report, and the orchestrator hears it.
        if (isOrch) {
          // The orchestrator on agy: idle and blocked; the owner hears it. A
          // sign-in re-runs the turn by itself; otherwise the owner's next
          // message starts a turn. Nothing retries it automatically.
          const reason = clip(String(input.reason || 'agy run failed'), 500);
          const kind = String(input.kind || 'error');
          run.busy = false;
          run.orchestratorBlocked = { kind, reason, at: new Date().toISOString() };
          const what = kind === 'auth' ? 'Sign in to Antigravity: the neon orchestrator needs it (agy sign-in needed)'
            : kind === 'quota' ? 'The neon orchestrator is out of Google AI quota'
              : 'The neon orchestrator stopped: its agy turn failed';
          const why = kind === 'auth' ? `${reason} Models → Gemini → Antigravity, or the header pill.`
            : `${reason} Nothing retries it by itself: send it a message to go on${kind === 'quota' ? ' once the quota is back' : ''}. Worker events and messages wait for it.`;
          addOwnerItems(run, [{ key: `agy-orchestrator-${kind}`, what, why }], { blocking: true });
          saveRun(run);
          return {};
        }
        const w = run.workers.find(x => x.id === stamp.workerId);
        if (!w) return {};
        const reason = clip(String(input.reason || 'agy run failed'), 500);
        w.lastReport = { status: 'blocked', summary: reason, filesChanged: [], verified: '', open: input.kind === 'auth' ? 'it re-runs by itself after the sign-in' : '', at: new Date().toISOString(), by: 'platform', agy: String(input.kind || 'error') };
        vol(name).reported = true;
        addEvent(run, { worker: w.name, kind: 'report', text: `${w.name}: blocked — ${reason}` });
        pumpQueue(run.runDir);
        return {};
      }
      default:
        return {};
    }
  }

  // POST /api/orchestration/agy-hook (lib/agy-hook.js, an agy session's hook).
  // PreInvocation (once per model call): what reached the session during its
  // turn — text submitted to it, its inbox, the pause text — as one injected
  // system message; nothing to inject is {}. unknown-tool: logged once.
  function agyHook(instanceId, body = {}) {
    const session = mgr.getByInstanceId(instanceId);
    if (!session || session.engine !== 'agy') return {};
    if (body.event === 'unknown-tool') { session.noteUnknownTool?.(body.name); return {}; }
    if (body.event !== 'PreInvocation') return {};
    session.syncPolicy?.();
    const role = session.takeResumeRole ? session.takeResumeRole() : null;
    const parts = [...(role ? [role] : []), ...(session.takeQueued ? session.takeQueued() : [])];
    // The same delivery a Claude session gets after a tool call.
    const r = handleHook(instanceId, { hook_event_name: 'PostToolUse', tool_name: '', cwd: session.cwd, agy: true });
    let ctx = null;
    try { ctx = r && r.stdout ? JSON.parse(r.stdout)?.hookSpecificOutput?.additionalContext : null; } catch {}
    if (ctx) parts.push(ctx);
    const text = parts.filter(Boolean).join('\n\n');
    return text ? { injectSteps: [{ systemMessage: { systemMessage: text } }] } : {};
  }

  // /api/orchestration — mounted behind the dashboard's auth: the hook script
  // and the MCP server call over loopback with the internal header, the GUI
  // with its owner session.
  function router() {
    const express = require('express');
    const r = express.Router();
    const call = (fn) => async (req, res) => {
      try { res.json((await fn(req.body || {})) || {}); } catch (e) { res.json({ error: e.message }); }
    };
    r.post('/hook', (req, res) => {
      try { res.json(handleHook(req.body?.instanceId, req.body?.input)); } catch (e) {
        console.error('[orchestration] hook error:', e.message);
        res.json({});
      }
    });
    r.post('/agy-hook', (req, res) => {
      try { res.json(agyHook(req.body?.instanceId, req.body || {})); } catch (e) {
        console.error('[orchestration] agy hook error:', e.message);
        res.json({});
      }
    });
    // The MCP tools (lib/orchestrator-mcp.js): an unknown parameter is refused.
    const tool = (name, fn) => call((b) => { checkParams(name, b); return fn(b); });
    r.post('/launch', call((b) => { checkParams('launch_cli', b, launchParamsOf(b.instanceId)); return launchWorker(b.instanceId, b); }));
    r.post('/cancel-launch', tool('cancel_launch', b => cancelLaunch(b.instanceId, b)));
    r.post('/workers', tool('list_workers', b => listWorkers(b.instanceId, b)));
    r.post('/end', tool('end_run', b => endRun(b.instanceId)));
    r.post('/undo-landing', tool('undo_landing', b => undoLanding(b.instanceId, b)));
    r.post('/report', tool('report', b => report(b.instanceId, b)));
    r.post('/resume-worker', tool('resume_worker', b => resumeWorker(b.instanceId, b)));
    r.post('/close-worker', tool('close_worker', b => closeWorker(b.instanceId, b)));
    r.post('/stop-worker', tool('stop_worker', b => stopWorker(b.instanceId, b)));
    r.post('/send-message', tool('SendMessage', b => sendMessage(b.instanceId, b)));
    r.post('/list-agents', tool('ListAgents', b => listAgents(b.instanceId)));
    r.post('/tool-params', call(b => toolParams(b.instanceId)));
    r.post('/method-tool', call(b => methodTool(b.instanceId, b)));
    r.post('/owner-items', tool('owner_items', b => ownerItems(b.instanceId, b)));
    // The run board (GUI).
    r.post('/pause', call(b => pauseRun(String(b.runId || ''))));
    r.post('/refresh', call(b => refreshOrchestrator(String(b.runId || ''))));
    r.post('/auto-refresh', call(b => setRunAutoRefresh(String(b.runId || ''), b.autoRefresh)));
    r.post('/resume-run', call(b => resumeRun(String(b.runId || ''), { fresh: b.fresh === true })));
    r.post('/delete-run', call(b => deleteRun(String(b.runId || ''), { force: b.force === true })));
    // The owner's checklist (GUI): GET lists, one run's or every run's open
    // items; POST resolves (done, with an answer for a decision) or drops one.
    r.get('/owner-items', (req, res) => {
      try { res.json({ runs: ownerList(String(req.query.runId || '') || null) }); } catch (e) { res.status(400).json({ error: e.message }); }
    });
    r.post('/owner-resolve', call(b => ownerResolve(b)));
    // POST deletes several at once, silently: { runId, ids }.
    r.post('/owner-delete', call(b => ownerDelete(b)));
    r.get('/run', (req, res) => {
      const run = getRun(String(req.query.runId || ''));
      // A run whose orchestrator is an external session (another machine's):
      // its members as that session's adapter describes them.
      const ext = run ? null : mgr.externalOrchestration?.(String(req.query.runId || ''));
      if (ext) {
        return ext.then((d) => res.json(d && typeof d === 'object' ? d : {}))
          .catch((e) => { if (!res.headersSent) res.status(502).json({ error: e.message }); });
      }
      if (!run) return res.status(404).json({ error: 'run not found' });
      res.json(runAnswer(run));
    });
    // The owner's edit of the run's method state (GUI only: no session token
    // lists it in src/session-tokens.js, and one that got here is refused).
    r.post('/method-action', (req, res, next) => (req.vcSession ? res.status(401).json({ error: 'Unauthorized' }) : next()), call(b => methodAction(b)));
    return r;
  }

  try { dropRetiredEntries(); } catch (e) { console.error('[orchestration] retired entries:', e.message); }

  return {
    router, openCli, askUser, prepareRun, launchWorker, cancelLaunch, listWorkers, endRun, undoLanding, landingOf, checkOverlaps, checkWatch, report, ownerItems, ownerList, ownerResolve, ownerDelete, sendMessage, listAgents, sendToSession, toolParams, methodTool, runAnswer, methodAction, sessionPanes,
    handleHook, onSessionExit, askAddress, isRefreshing, deliverLate, noteLate, ownerSubmit, getRun, describeRun, describeRunById, listRuns, findByStamp, writeSessionSettings,
    pauseRun, refreshOrchestrator, resumeRun, resumeWorker, closeWorker, stopWorker, resumeSavedWorker, deleteRun, closeCheck, noteMemberDeleted, memberDirty,
    memberModelChanged, setRunModelMap, setRunAuth, setRunModel, setRunMaxWorkers, setRunAutoRefresh, setRunGeminiWorkers, registerHostProvider, hostList, openMirrorRun,
    writeSeed, dropRetiredEntries, methodFor, methodTraitsFor, methodNames, persistFolderTotals,
    MAX_WORKERS, DEFAULT_MAX_WORKERS, MIN_WORKER_LIMIT, MAX_WORKER_LIMIT, MAX_SUBAGENTS, WORKER_AGENTS,
  };
}

module.exports = { createOrchestration, TOOL_PARAMS, checkParams, orchestratorCard, agyLaunchModel, workerModelsText, workerCard, WORKER_AGENTS, MAX_WORKERS, DEFAULT_MAX_WORKERS, MIN_WORKER_LIMIT, MAX_WORKER_LIMIT, clampMaxWorkers, maxWorkersOf, MAX_SUBAGENTS };
