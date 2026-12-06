const fs = require('fs');
const path = require('path');
const miniAppAuth = require('./tg-miniapp-auth');
const tgRuns = require('./platform-tg-runs');
const tgHub = require('./tg-hub');

// The CLI-session Mini App (/pro/tg-session/) of the platform control bot: its
// home is the sessions hub (tg-hub.js: every live agent session and run, the
// presence of the Mini App and the Telegram policy for agent sessions); a
// session opens as the voice middleman's view (tg-voice-transport.js,
// docs/miniapp-voice.md). Sessions are started by Horst's `session.launch`
// card (launch view) or the dashboard; the chat binds no session. Orchestration
// runs the chat follows (a card per run) are platform-tg-runs.js. Its state
// (`runs`, `hub`) persists in one encrypted file, written atomically, so it
// survives server restarts (GUI-reload resilience).

const KEY = '__platform__'; // platform-telegram.js bot key
const MINIAPP_PATH = '/pro/tg-session/';
// Distinct from the Vista approvals app's header: both Mini Apps live under
// /pro/* and request headers are global to the origin (tg-miniapp-auth.js).
const SESSION_HEADER = 'X-TG-Session';

let deps = {}; // { voice? (ctx.voice), coreDir?, cliSessionManager, store, secretStore, broadcaster, appsDir, pendingQuestions, orchestration?, controlChatId?, runsOptions?, hubOptions? }
let state = { runs: {}, hub: {} }; // runs: platform-tg-runs.js; hub: tg-hub.js

function statePath() {
  return path.join(deps.appsDir, '.tg-sessions.enc');
}

function loadState() {
  state = deps.secretStore.readSecretFile(statePath(), deps.appsDir, { fallback: { runs: {}, hub: {} } });
  delete state.sessions; // the single-session bindings of before: gone
  if (!state.runs) state.runs = {};
  if (!state.hub) state.hub = {};
}

// Atomic: written beside, then renamed over (the card ids must survive a crash).
function saveState() {
  const tmp = `${statePath()}.tmp`;
  deps.secretStore.writeSecretFile(tmp, state, deps.appsDir);
  fs.renameSync(tmp, statePath());
}

function init(options) {
  deps = options;
  loadState();
  const store = { get: () => state, save: saveState };
  tgHub.init({
    cliSessionManager: deps.cliSessionManager,
    voice: () => deps.voice || null,
    pendingQuestions: deps.pendingQuestions,
    state: store,
    runs: tgRuns,
    controlChatId: deps.controlChatId,
    ...(deps.hubOptions || {}), // tests: settleMs, presenceMs, tgCall, now
  });
  tgRuns.init({
    orchestration: deps.orchestration,
    cliSessionManager: deps.cliSessionManager,
    store: deps.store,
    broadcaster: deps.broadcaster,
    pendingQuestions: deps.pendingQuestions,
    controlChatId: deps.controlChatId,
    present: tgHub.present,
    state: store,
    ...(deps.runsOptions || {}), // tests: timing knobs, tgCall
  });
  if (deps.broadcaster?.onBroadcast) {
    deps.broadcaster.onBroadcast(tgRuns.handleBroadcast);
    deps.broadcaster.onBroadcast(tgHub.handleBroadcast);
  }
}

function miniAppUrl() {
  return miniAppAuth.miniAppUrl(MINIAPP_PATH);
}

// --- Mini App API ---

// Mounted by platform/index.js on the pro router (auth-exempt subtree;
// every endpoint self-authenticates via initData exchange / bearer token —
// the shared implementation lives in tg-miniapp-auth.js).
function mountApi(router) {
  const base = '/pro/tg-session/api';
  const { authed } = miniAppAuth.mountAuth(router, base, { key: KEY, header: SESSION_HEADER });

  // The sessions hub (tg-hub.js). Every page of the Mini App posts `presence`
  // while it is visible ({ away: true } when it hides); a hub read counts too.
  router.get(`${base}/hub`, authed(async (req, res) => {
    tgHub.touch();
    res.json(await tgHub.list());
  }));

  router.post(`${base}/hub/seen`, authed(async (req, res) => {
    if (!tgHub.seen(req.body?.key)) return res.status(400).json({ error: 'bad key' });
    res.json({ ok: true });
  }));

  router.post(`${base}/presence`, authed(async (req, res) => {
    if (req.body?.away) tgHub.away(); else tgHub.touch();
    res.json({ ok: true, present: tgHub.present() });
  }));

  // A voice session the owner asked Horst for (session-launch.js): the Mini App
  // opens `?launch=<proposalId>`, reads it and approves it — the start. Another
  // kind or an unknown id is a 404.
  router.get(`${base}/launch/:proposalId`, authed(async (req, res) => {
    const v = require('./session-launch').view(req.params.proposalId);
    if (!v) return res.status(404).json({ error: 'unknown launch' });
    res.json(v);
  }));

  router.post(`${base}/launch/:proposalId/approve`, authed(async (req, res) => {
    const { code, body } = await require('./platform-horst').decideLaunch(req.params.proposalId, req.body?.version ?? null);
    res.status(code).json(body);
  }));

  // The Mini App as a voice client of core's voice middleman (<base>/voice/*,
  // tg-voice-transport.js; docs/miniapp-voice.md). ctx.voice is read per request.
  require('./tg-voice-transport').mount(router, base, { authed, voice: () => deps.voice || null });

  // Orchestration runs: <base>/runs, <base>/run/:runId[/…] (same auth).
  tgRuns.mountApi(router, base, authed);

  // Core's pure browser modules the voice view reuses, under the auth-exempt
  // /pro/tg-session (the webview has no owner cookie).
  require('./tg-voice-transport').mountCoreAssets(router, '/pro/tg-session/core', () => deps.coreDir || null);
}

module.exports = { init, mountApi, miniAppUrl };
