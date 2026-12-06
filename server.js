require('dotenv').config();
// First, so the boot is watched too: a main-thread stall is named on stderr (src/event-loop-watchdog.js).
require('./src/event-loop-watchdog').start();
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const express = require('express');
const { WebSocketServer } = require('ws');
const path = require('path');
const os = require('os');
const rateLimit = require('express-rate-limit');
const { OUTPUTS_DIR, DATA_HOME, PACKAGE_ROOT, ensureDir, setProcessBroadcaster, spawnClaude, buildClaudeArgs } = require('./src/utils');
const InteractionStore = require('./src/store');
const DashboardBroadcaster = require('./src/dashboard-ws');
const createProxyRouter = require('./src/proxy');
const { pendingQuestions } = createProxyRouter;
const CliSessionManager = require('./src/cli-sessions');
const SdkSession = require('./src/sdk-session');
const caps = require('./src/capabilities');
const claudeAuth = require('./src/claude-auth');
const agyAuth = require('./src/agy-auth');
const mcp = require('./src/mcp');
const addons = require('./src/addons');
const { createAddonCtx } = require('./src/addon-host');
const { createOrchestration } = require('./src/orchestration');
const { createSessionPrune, sessionRoots, createIsLive } = require('./src/session-prune');
const { createSessionPrefs } = require('./src/session-prefs');
const { createMiddleman } = require('./src/voice/middleman');
const { createInspectorTts } = require('./src/inspector-tts');
const { createAskLifecycle } = require('./src/ask-lifecycle');
const { createSessionControl } = require('./src/session-control');
const { createCliIsolation } = require('./src/cli-isolation');
const { createAuth } = require('./src/auth');
const csp = require('./src/csp');
const { killStalePortListeners } = require('./src/port-cleanup');
let platformModule = null; // ./platform, loaded unconditionally below
const ruleHandler = require('./src/proxy-rule-handler');
const createApiRouter = require('./src/api');

// Check and auto-install missing dependencies (node-pty for CLI terminals, the
// Agent SDK for SDK sessions; an install updated without `npm install` lacks
// it), then restart so they load
(function checkDependencies() {
  const { execFileSync } = require('child_process');
  const missing = [];
  try { require.resolve('node-pty'); } catch { missing.push('node-pty'); }
  try { require.resolve('@anthropic-ai/claude-agent-sdk'); } catch { missing.push('@anthropic-ai/claude-agent-sdk'); }
  if (missing.length === 0) return;
  if (process.env.VISTACLAIR_SERVER === '1') {
    // Server mode: never mutate the install at boot — install at deploy time.
    console.warn(`Warning: missing dependencies: ${missing.join(', ')}. CLI terminal / Agent SDK features will be unavailable. Run: npm install ${missing.join(' ')}`);
    return;
  }
  console.log(`Installing missing dependencies: ${missing.join(', ')}...`);
  try {
    execFileSync('npm', ['install', '--no-save', ...missing], { cwd: __dirname, stdio: 'inherit' });
  } catch (err) {
    console.error(`Failed to install dependencies: ${err.message}`);
    console.error('CLI terminal / Agent SDK features will be unavailable. Run manually: npm install ' + missing.join(' '));
    return;
  }
  console.log('Dependencies installed. Restarting...\n');
  const child = require('child_process').spawnSync(process.execPath, process.argv.slice(1), { cwd: __dirname, stdio: 'inherit' });
  process.exit(child.status ?? 1);
})();

(async () => {

const fs = require('fs');

// The Agent SDK (Agent SDK sessions) is a hard requirement: loaded before any
// session can spawn, and a boot error when it is missing.
try {
  await SdkSession.ready;
} catch (e) {
  console.error(`Error: ${e.message}`);
  process.exit(1);
}
// The platform (apps, Horst, federation, ...) is part of this repo and always
// loads. A load error is fatal: the supervisor shows it, there is no reduced mode.
try {
  platformModule = require('./platform');
} catch (e) {
  console.error('  Platform: failed to load:', e && e.stack || e);
  process.exit(1);
}

const PROXY_PORT = parseInt(process.env.PROXY_PORT || '3456');
const PORT_ARG = process.argv.slice(2).find(a => /^\d+$/.test(a));
const DASHBOARD_PORT = parseInt(PORT_ARG || process.env.DASHBOARD_PORT || '3457');
const TARGET_URL = process.env.ANTHROPIC_TARGET_URL || 'https://api.anthropic.com';
const MAX_HISTORY = parseInt(process.env.MAX_HISTORY || '200');
const SERVER_MODE = process.env.VISTACLAIR_SERVER === '1';
// Run by bin/supervisor.js (npm start, `vistaclair`): it owns restarts and
// serves the rescue page when this process fails.
const SUPERVISED = !SERVER_MODE && process.env.VISTACLAIR_SUPERVISED === '1';
// Server mode: a generated token would rotate on every pm2 restart, breaking
// internal callers (MCP tools, app-runners) that hold the old value.
if (SERVER_MODE && !process.env.AUTH_TOKEN) {
  console.error('Error: VISTACLAIR_SERVER=1 requires an explicit AUTH_TOKEN env variable.');
  process.exit(1);
}
const AUTH_TOKEN = process.env.AUTH_TOKEN || crypto.randomUUID();
const AUTH_TOKEN_SOURCE = process.env.AUTH_TOKEN ? 'env' : 'generated';
// The server process keeps the token in a constant only: every child it
// spawns inherits process.env, and none of them may find the permanent token
// there (a session gets its own token: src/session-tokens.js). The restart
// path below passes AUTH_TOKEN to the new process explicitly.
for (const name of ['AUTH_TOKEN', 'VISTACLAIR_AUTH_TOKEN', 'MCP_AUTH_TOKEN', 'VISTACLAIR_SESSION_TOKEN']) delete process.env[name];
const DASHBOARD_HOST = process.env.DASHBOARD_HOST || (SERVER_MODE ? '127.0.0.1' : undefined);

// Shared store
const store = new InteractionStore(MAX_HISTORY);

// Dashboard login: sessions, one-time links, add-on login providers (src/login.js)
const { createLogin } = require('./src/login');
const { openDashboard, loginLines, tightenSecretFiles } = require('./src/boot');
const { mountLoginRoutes, mountLoginApi } = require('./src/login-routes');
const login = createLogin({ dataHome: DATA_HOME });
if (fs.existsSync(path.join(DATA_HOME, 'tg-login.enc'))) console.log('  Login: core Telegram login was removed; it is provided by Vistaclair Pro (tg-login.enc left untouched)');

// --- Proxy server (port 3456) ---
const proxyApp = express();
let broadcaster = { broadcast() {} };

const proxyRouter = createProxyRouter(store, { broadcast: (...args) => broadcaster.broadcast(...args) }, TARGET_URL);
proxyApp.use(proxyRouter);
const proxyServer = http.createServer(proxyApp);

// --- Dashboard server (port 3457) ---
const dashboardApp = express();
dashboardApp.set('trust proxy', 'loopback')  // proxies (nginx/ngrok/cloudflared) all run on localhost
// CSP on every dashboard page and asset, before any route answers (src/csp.js).
// Report-only while an add-on that is not cspReady is loaded.
dashboardApp.use(csp.middleware({ reportOnlyWhen: () => addons.cspBlockers().length > 0 }));
// JSON + urlencoded with req.rawBody kept (src/body-parsers.js; the same
// function reaches the platform's site gate through the add-on ctx).
dashboardApp.use(...require('./src/body-parsers').hostBodyParsers());

// Owner authentication — one definition (src/auth.js) shared by the HTTP
// middleware, the WS upgrade, host-local endpoints, and the addon ctx.
const sessionTokens = require('./src/session-tokens').shared;
const auth = createAuth({ authToken: AUTH_TOKEN, login, sessionTokens });
const { isLoopback, safeEqual, getSidFromCookies, isInternal } = auth;

function authCookie(name, value, extra = '') {
  return `${name}=${value}; HttpOnly; SameSite=Lax; Path=/${SERVER_MODE ? '; Secure' : ''}${extra}`;
}

const authLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts, try again in a minute' },
});

// Login routes (no auth required): the token form, /login/auto, one-time
// links and the provider-neutral challenge endpoints (src/login-routes.js).
const loginDeps = {
  login, authToken: AUTH_TOKEN, authCookie, authLimiter, isLoopback, isInternal,
  getSidFromCookies, safeEqual, publicDir: path.join(__dirname, 'public'),
};
mountLoginRoutes(dashboardApp, loginDeps);

// Hook reporter endpoint: a session's own token (header x-vistaclair-session,
// bound to its instanceId), no cookie needed; anything else must be the owner.
let hookSeq = 0;
dashboardApp.post('/api/hook-report', sessionTokens.acceptOrOwner((req) => auth.decide(req)), (req, res) => {
  try {
    const hookData = typeof req.body.hookData === 'string' ? JSON.parse(req.body.hookData) : req.body.hookData;
    const id = `hook-${Date.now()}-${++hookSeq}`;
    const hookTs = hookData.timestamp || Date.now();
    const hookEvent = hookData.hook_event_name || 'unknown';
    // An AskUserQuestion call's end on the session side expires its form.
    askLifecycle.onHook(req.body.instanceId || null, hookData);
    const interaction = {
      id, timestamp: hookTs, isHook: true,
      instanceId: req.body.instanceId || null,
      hookEvent,
      toolName: hookData.tool_name || null,
      toolUseId: hookData.tool_use_id || null,
      hookAgentId: hookData.agent_id || null,
      request: hookData,
      response: { status: 200, body: hookData.tool_response || null },
      timing: { startedAt: hookTs, duration: hookData.duration_ms || 0 },
      status: 'complete', isStreaming: false,
    };
    const sessId = hookData.session_id
      || (interaction.instanceId?.startsWith('cli-') ? interaction.instanceId.slice(4) : null);

    // Stand up the authoritative trace index as soon as we learn the transcript
    // path (SessionStart carries it; so do most subsequent hooks).
    if (sessId && hookData.transcript_path) {
      store.attachTraceIndex(sessId, hookData.transcript_path, broadcaster);
    }

    // Every hook that carries an agent_id belongs to that subagent — stamp it
    // directly (instant, no file read). Tool-call hooks without agent_id are
    // resolved by tool_use_id via the trace index inside store.save/applyResolution.
    if (hookData.agent_id) {
      let metaDescription = hookData.description || null;
      let metaToolUseId = null;
      const ti = sessId ? store.getTraceIndex(sessId) : null;
      const meta = ti ? ti.getAgentMeta(hookData.agent_id) : null;
      if (meta) {
        metaDescription = metaDescription || meta.description;
        metaToolUseId = meta.toolUseId;
      }
      if (!metaDescription && hookData.transcript_path) {
        try {
          const sessionDir = path.join(path.dirname(hookData.transcript_path), path.basename(hookData.transcript_path, '.jsonl'));
          const metaPath = path.join(sessionDir, 'subagents', `agent-${hookData.agent_id}.meta.json`);
          const m = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
          metaDescription = m.description || metaDescription;
          metaToolUseId = metaToolUseId || m.toolUseId || null;
        } catch {}
      }
      interaction.subagent = {
        agentId: hookData.agent_id,
        agentType: hookData.agent_type || meta?.agentType || 'agent',
        description: metaDescription,
        toolUseId: metaToolUseId,
      };
    }
    store.add(interaction);
    store.save(interaction.id);
    broadcaster.broadcast({ type: 'interaction:start', interaction });
    broadcaster.broadcast({ type: 'interaction:complete', interaction });

    // SubagentStop / Stop are authoritative "transcript just flushed" signals —
    // force an immediate rescan so pending LLM turns enrich without watcher lag.
    if ((hookEvent === 'SubagentStop' || hookEvent === 'Stop') && sessId) {
      store.rescanTrace(sessId);
    }

    // The reporter reproduces this answer (stdout, exit code): the pause channel
    // into a plain session and its subagents. A run member gets its answer from
    // its orchestration hook instead, so it is decided once per event.
    const instanceId = interaction.instanceId;
    const session = instanceId ? cliSessionManager.getByInstanceId(instanceId) : null;
    if (session && !session.getSettings().orchestration) {
      return res.json(sessionControl.reply(instanceId, hookData));
    }
  } catch {}
  res.status(200).end();
});

// AskUserQuestion endpoint — called by vista-AskUserQuestion MCP tool handler.
// Broadcasts the question to the dashboard and waits for the user's answer.
const { getInstanceContext } = require('./src/utils');
dashboardApp.post('/api/ask', sessionTokens.acceptOrOwner((req) => auth.decide(req)), async (req, res) => {
  const { instanceId, formData, questions } = req.body;
  const ctx = instanceId ? getInstanceContext(instanceId) : null;
  const session = instanceId ? cliSessionManager.getByInstanceId(instanceId) : null;
  // An SDK session has no tracked process: its tab comes from the session.
  const tabId = ctx?.tabId || session?.tabId || null;
  const title = session?.title || null;
  const cwd = session?.cwd || null;

  let askId = null;
  const promise = orchestration.askUser({
    formData: formData || {}, questions: questions || [], ctx, title, cwd, tabId, instanceId: instanceId || null,
    onPending: (id) => { askId = id; },
  });
  askLifecycle.track(askId, { instanceId: instanceId || null, tabId });

  // The MCP tool gave up (an interrupt, a timeout) or its process ended: it
  // destroys the socket. The form is expired, not live (src/ask-lifecycle.js).
  // Listen on the response, not the request: req 'close' fires as soon as the
  // body is read.
  res.on('close', () => {
    if (!res.writableEnded) askLifecycle.requestClosed(askId);
  });
  console.log(`[api/ask] Broadcasting ask:question askId=${askId} tabId=${tabId || '(none)'}`);

  // An SDK panel shows "awaiting your answer" on the asking area.
  session?.setAwaiting?.(true);
  try {
    const answer = await promise;
    askLifecycle.settled(askId);
    res.json({ ok: true, answer });
  } catch (err) {
    if (!err?.expired) askLifecycle.settled(askId);
    if (!res.destroyed) res.json({ ok: false, error: err.message });
  } finally {
    session?.setAwaiting?.(false);
  }
});

// Landing page (public, no auth)
dashboardApp.use('/landing_page', express.static(path.join(__dirname, 'public', 'landing_page')));

// Health check (no auth — used by client to detect restart completion)
dashboardApp.get('/api/ping', (req, res) => res.json({ ok: true }));

// Auth middleware for all other routes (src/auth.js gateMiddleware): add-on
// public paths, PWA metadata, then the owner decision.
dashboardApp.use(auth.gateMiddleware({ isAuthExempt: (p) => addons.isAuthExempt(p) }));

dashboardApp.use(express.static(path.join(__dirname, 'public')));

// Serve chat outputs at /outputs (directory auto-created)
ensureDir(OUTPUTS_DIR);
// User content: sandboxed unless passive (see userContentHeaders in src/api.js).
dashboardApp.use('/outputs', express.static(OUTPUTS_DIR, { setHeaders: createApiRouter.userContentSetHeaders }));

// The add-on client modules (the platform's Apps/Horst tabs, fleet panel),
// fetched by public/addons-loader.js. Owner-authed: mounted after gateMiddleware.
dashboardApp.get('/api/addons/client-modules', (req, res) => {
  res.json(addons.getClientModules());
});

const dashboardServer = http.createServer(dashboardApp);
// Node cuts any request whose body is not fully received in 5 minutes; a
// slave receiving a publish upload (code/data bundle) over a slow link needs longer.
dashboardServer.requestTimeout = 10 * 60 * 1000;

const cliSessionManager = new CliSessionManager(PROXY_PORT, { broadcast: (...args) => broadcaster.broadcast(...args) }, store, { dashboardPort: DASHBOARD_PORT });

// Orchestrator CLI sessions and the one "new CLI" entry, openCli (an Agent SDK
// session is an orchestrator; a terminal asks Simple / Orchestrator when the
// caller does not say). Owns the dashboard ask form too.
// Live state of every CLI session (busy, subagents, TODO progress) from its hook
// events, and pause / resume (src/session-control.js).
const sessionControl = createSessionControl({
  mgr: cliSessionManager,
  broadcaster: { broadcast: (...args) => broadcaster.broadcast(...args) },
});
const orchestration = createOrchestration({
  mgr: cliSessionManager,
  broadcaster: { broadcast: (...args) => broadcaster.broadcast(...args) },
  pendingQuestions,
  coreRoot: PACKAGE_ROOT,
  dataHome: DATA_HOME,
  control: sessionControl,
});
cliSessionManager.addExitListener(orchestration.onSessionExit);
// A pending AskUserQuestion form whose asking call ended is kept, expired
// (src/ask-lifecycle.js): at a session's exit, close, pause or refresh too.
const askLifecycle = createAskLifecycle({
  pendingQuestions,
  broadcaster: { broadcast: (...args) => broadcaster.broadcast(...args) },
  mgr: cliSessionManager,
  orchestration,
  dataHome: DATA_HOME,
});
cliSessionManager.addExitListener((tabId, session) => askLifecycle.onSessionEnd(tabId, session, 'exit'));
cliSessionManager.addCloseListener((tabId, session, reason) => askLifecycle.onSessionEnd(tabId, session, reason));
// A plain session's own git worktree: landing and teardown (src/cli-isolation.js).
const cliIsolation = createCliIsolation({
  mgr: cliSessionManager,
  broadcaster: { broadcast: (...args) => broadcaster.broadcast(...args) },
  dataHome: DATA_HOME,
});
cliSessionManager.isolation = cliIsolation;
cliSessionManager.addExitListener(cliIsolation.onSessionExit);

// Ask `claude auth status` now, so hasClaudeSubscription()'s first caller
// gets a cached answer instead of waiting on the command.
claudeAuth.authStatus.refresh().catch(() => {});

// WebSocket server on dashboard (with auth)
const wss = new WebSocketServer({ noServer: true });
broadcaster = new DashboardBroadcaster(wss, store, { authToken: AUTH_TOKEN, proxyPort: PROXY_PORT, cliSessionManager });
broadcaster.orchestration = orchestration;   // cli:open (src/ws/cli-handler.js)
broadcaster.sessionControl = sessionControl; // cli:pause / cli:resumeSaved
broadcaster.askLifecycle = askLifecycle;     // expired forms: replay, ask:late, ask:discard
setProcessBroadcaster(broadcaster);
store.setBroadcaster(broadcaster);
// agy-mitm (docs/agy-inspector.md): references only. No listener and no CA
// exist until an agy worker awaits ensureStarted().
require('./src/agy-mitm').configure({ store, broadcaster });

// Add-on auth-exempt upgrade paths (authExemptUpgradePaths) go to their add-on
// only; everything else: owner gate → add-ons → dashboard wss.
dashboardServer.on('upgrade', addons.createUpgradeHandler({
  isOwnerUpgrade: (req, socket) => auth.isOwnerUpgrade(req, socket),
  wss,
}));

cliSessionManager.broadcaster = broadcaster;
// An SDK session's cost counts up per proxied request (subagents included)
// until its turn's result settles it.
broadcaster.onBroadcast((msg) => {
  if (msg.type === 'interaction:complete') cliSessionManager.noteInteraction(msg.interaction);
});

// Wire CLI settings getter for proxy model mapping
createProxyRouter._cliSettingsGetter = (instanceId) => cliSessionManager.getSettingsByInstanceId(instanceId);

// Initialize MCP Server Manager
mcp.init({ broadcaster, store, authToken: AUTH_TOKEN, dashboardPort: DASHBOARD_PORT });

// Initialize add-ons (Pro Apps Platform, etc.) and register their descriptors.
// init() returns a versioned descriptor; core consumes it generically — routers
// are mounted after auth (below), upgrades/clientModules/auth-exempt paths are
// dispatched through the addon registry. No per-add-on branching here.
// The ctx is built by the same factory the headless app-runner uses
// (src/addon-host.js) — one definition, two profiles. Only the dashboard-process
// services are supplied here.
// The Inspector's speech log (src/inspector-tts.js, docs/inspector-tts.md): the platform reports each ai.tts call
// through ctx.recordTts; the entries go to the browsers as inspector:tts (src/ws/inspector-tts-handler.js).
const inspectorTts = createInspectorTts({
  dir: path.join(DATA_HOME, 'data', 'inspector-tts'),
  keepHours: () => createSessionPrefs(DATA_HOME).get('inspectorTtsKeepHours'),
  onChange: () => broadcaster.broadcast(require('./src/ws/inspector-tts-handler').message(inspectorTts)),
});
broadcaster.inspectorTts = inspectorTts;
inspectorTts.start();
// The voice middleman (src/voice/, docs/voice-middleman.md): its services (speech, fast prompt,
// transcription) come from the platform descriptor's platformTools, read at each call.
// Built before the add-on ctx: ctx.voice is its API (src/addon-host.js).
const voice = createMiddleman({
  mgr: cliSessionManager, broadcaster, orchestration, prefs: createSessionPrefs(DATA_HOME), dataHome: DATA_HOME,
  services: () => addons.platformTools(),
  answerAsk: (askId, answer, o) => broadcaster.answerAsk(askId, answer, o),
  ownerSend: require('./src/ws/cli-handler').ownerSend,
  pendingQuestions,
});
broadcaster.voice = voice;   // src/ws/voice-handler.js

const addonCtx = createAddonCtx({
  dataHome: DATA_HOME,
  dashboard: {
    authToken: AUTH_TOKEN, dashboardPort: DASHBOARD_PORT, proxyPort: PROXY_PORT,
    broadcaster, store, cliSessionManager,
    openCli: orchestration.openCli,
    sendToSession: orchestration.sendToSession,
    orchestration, inspectorTts, voice,
    scheduleRestart: () => scheduleRestart(),
    pendingQuestions,
    clearPendingQuestionsForTab: createProxyRouter.clearPendingQuestionsForTab,
    isOwnerRequest: auth.isOwnerRequest,
    // ctx.login: login providers, challenge approval, sessions (src/login.js)
    login: login.api,
  },
});
try {
  const descriptor = platformModule.init(addonCtx);
  if (!addons.registerAddon(descriptor)) throw new Error('descriptor rejected (contract mismatch)');
  console.log('  Platform: loaded');
} catch (e) {
  console.error('  Platform: init failed:', e && e.stack || e);
  process.exit(1);
}
// Mount add-on routers AFTER the auth middleware (declared above) so add-on
// routes are auth-gated by construction, except their declared authExemptPaths.
// The core CSP stops here: an add-on's responses carry its own headers.
dashboardApp.use(csp.dropForAddons);
addons.mountRouters(dashboardApp);

ruleHandler.init({ broadcaster, store, proxyPort: PROXY_PORT, dashboardPort: DASHBOARD_PORT, authToken: AUTH_TOKEN });

// Orchestration runs: hook decisions, worker launch/report tools, the run board.
dashboardApp.use('/api/orchestration', orchestration.router());
// Landing an isolated plain session (POST /land, GET /status).
dashboardApp.use('/api/cli-isolation', cliIsolation.router());

// Images pasted into Agent SDK sessions (the panel's replay).
dashboardApp.get('/api/sdk/upload', SdkSession.uploadRoute(cliSessionManager));

// Mount REST API
// Session folders by age (src/session-prune.js, docs/session-retention.md): off
// while both ages are 0 (the sweep then reads two settings and deletes nothing).
const sessionPrune = createSessionPrune({
  roots: sessionRoots({ dataHome: DATA_HOME, orchestration }),
  isLive: createIsLive({ mgr: cliSessionManager, orchestration, dataHome: DATA_HOME }),
  beforeDelete: orchestration.persistFolderTotals,
  prefs: createSessionPrefs(DATA_HOME),
  now: Date.now,
});
const SESSION_PRUNE_SWEEP_MS = 24 * 60 * 60 * 1000;

function sweepSessionFolders() {
  try {
    const r = sessionPrune.run();
    if (r.images.folders || r.folders.folders) {
      console.log(`  Session folders: ${r.images.files} image(s) in ${r.images.folders} folder(s) and ${r.folders.folders} folder(s) deleted, reclaimed ${((r.images.bytes + r.folders.bytes) / 1048576).toFixed(1)} MB`);
    }
    for (const e of r.errors) console.warn(`  Session folders: ${e.dir}: ${e.error}`);
  } catch (e) { console.warn(`  Session folders: sweep failed — ${e.message}`); }
}

dashboardApp.use('/api', createApiRouter({ broadcaster, store, proxyPort: PROXY_PORT, dashboardPort: DASHBOARD_PORT, authToken: AUTH_TOKEN, cliSessionManager, sessionPrune, voice, inspectorTts }));

function scheduleRestart() {
  setTimeout(() => {
    broadcaster.broadcast({ type: 'server:restarting' });
    for (const client of wss.clients) {
      try { client.terminate(); } catch {}
    }
    dashboardServer.closeAllConnections?.();
    proxyServer.closeAllConnections?.();
    cliSessionManager.saveAllToHistory();
    cliSessionManager.killAll();
    mcp.shutdown();

    // Server mode: pm2 supervises us — a detached child would race the pm2
    // respawn for the ports. Just exit cleanly and let pm2 restart.
    // Supervised: the dedicated exit code asks the supervisor for a fresh
    // process (and its rescue page if that one fails to boot).
    const spawnNew = SERVER_MODE ? () => process.exit(0) : SUPERVISED ? () => process.exit(75) : () => {
      const child = spawn(process.argv[0], process.argv.slice(1), {
        detached: true, stdio: 'inherit', cwd: process.cwd(),
        env: { ...process.env, AUTH_TOKEN, NO_OPEN: '1' },
      });
      child.unref();
      process.exit(0);
    };

    let closed = 0;
    const onClosed = () => { if (++closed >= 2) spawnNew(); };
    dashboardServer.close(onClosed);
    proxyServer.close(onClosed);
    setTimeout(spawnNew, 2000);
  }, 300);
}

// How long an idle headless (`claude -p` / ai.prompt) interaction dir is kept.
// Interactive CLI tabs are exempt — their dirs live and die with the tab and
// its saved-session entry.
const INTERACTIONS_TTL_MS = Number(process.env.VISTACLAIR_INTERACTIONS_TTL_MS) || 60 * 60 * 1000;
const INTERACTIONS_SWEEP_MS = 15 * 60 * 1000;

function sweepInteractions() {
  const pinned = cliSessionManager.getPinnedSessionIds();
  for (const id of addons.collectPinnedSessions()) pinned.add(id);
  const { swept, bytes } = store.sweepStaleSessions({ ttlMs: INTERACTIONS_TTL_MS, pinned });
  if (swept.length) {
    console.log(`  Interactions: swept ${swept.length} idle session dir(s), reclaimed ${(bytes / 1048576).toFixed(1)} MB`);
  }
}

// Broadcast relay for out-of-process addon hosts (Pro app-runners). Reachable
// only via loopback + internal header (the auth middleware admits nothing else
// here from outside, and this re-checks to be explicit).
dashboardApp.post('/api/internal/broadcast', (req, res) => {
  if (!isInternal(req)) {
    return res.status(403).json({ error: 'Internal only' });
  }
  if (!req.body || typeof req.body.type !== 'string') {
    return res.status(400).json({ error: 'Message must have a type' });
  }
  broadcaster.broadcast(req.body);
  res.json({ ok: true });
});

// Dashboard sessions, logout and the host-local login-link (auth handled by
// middleware; src/login-routes.js).
mountLoginApi(dashboardApp, loginDeps);

// Restart endpoint (auth handled by middleware)
dashboardApp.post('/api/restart', (req, res) => {
  res.json({ ok: true, message: 'Server restarting...' });
  scheduleRestart();
});

// Kill a stale server still listening on our ports (unclean restarts). Only
// listeners — never clients such as ngrok's upstream connection; never this
// process, its supervisor or ngrok (src/port-cleanup.js).
// Server mode: pm2 owns process lifecycle — never kill by port; fail fast instead.
if (!SERVER_MODE) {
  try {
    const killed = killStalePortListeners([PROXY_PORT, DASHBOARD_PORT]);
    if (killed.length) console.log(`  Ports: killed stale listener(s) ${killed.join(', ')}`);
  } catch {}
}

for (const srv of [proxyServer, dashboardServer]) {
  srv.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Error: port ${err.port} is already in use.${SERVER_MODE ? ' Another instance running? Check pm2.' : ''}`);
      process.exit(1);
    }
    throw err;
  });
}

// Start both servers (proxy on localhost only)
proxyServer.listen(PROXY_PORT, '127.0.0.1', () => {
  dashboardServer.listen(DASHBOARD_PORT, DASHBOARD_HOST, () => {
    mcp.autoStart();

    // Hook reporters live once at user scope (~/.claude/settings.json), which
    // every `claude` spawn on this box reads — interactive tab or headless, any
    // cwd. Installed at boot so a slave install (same server) gets them too.
    // Reporters used to be written per project dir before each tab spawn; sweep
    // those copies out so the Hooks page and the project dirs stay clean.
    caps.ensureHookReporters(path.join(os.homedir(), '.claude', 'settings.json'), path.join(PACKAGE_ROOT, 'lib', 'hook-reporter.js'));
    const swept = caps.pruneProjectHookReporters();
    if (swept.removed) {
      console.log(`  Hooks: removed project-scope reporter copies from ${swept.removed} dir(s) (reporters now live in ~/.claude/settings.json)`);
    }

    // The shipped Anthropic catalog lands in the registry at boot, so a model
    // this release adds is selectable without a manual Models-page refresh.
    const anthModels = caps.ensureAnthropicModels(DATA_HOME);
    if (anthModels.added?.length) console.log(`  Models: added ${anthModels.added.join(', ')}`);
    if (anthModels.error) console.warn(`  Models: Anthropic catalog reconcile failed — ${anthModels.error}`);

    // The CLI tabs the previous process left open go to the saved sessions (the
    // "+" menu), marked interrupted when they were mid-turn. Nothing reopens by
    // itself unless the owner opted into reopening plain tabs.
    // An isolated session's landing cut off by the restart: aborted, recorded.
    cliIsolation.recover();
    const boot = cliSessionManager.bootOpenTabs();
    if (boot.restored || boot.dropped || boot.archived) {
      console.log(`  CLI tabs: ${boot.archived || 0} saved for resume${boot.restored ? `, restoring ${boot.restored}` : ''}${boot.dropped ? `, dropped ${boot.dropped}` : ''}`);
    }

    // The saved sessions' cost totals are read in the background (async, a
    // chunk per event-loop turn): the first Sessions list after a restart
    // would otherwise parse every transcript with the event loop blocked
    // (seconds, every page load and socket waiting). Until then the list
    // shows the costs known so far; every client then gets it complete.
    const warmStart = Date.now();
    cliSessionManager.warmSavedTotals()
      .then(() => {
        console.log(`  Sessions: cost totals read in ${Date.now() - warmStart} ms`);
        broadcaster.broadcast(cliSessionManager.savedSessionsMessage());
      })
      .catch(e => console.warn(`  Sessions: cost totals warm-up failed — ${e.message}`));

    // Reclaim idle headless (`claude -p`) interaction dirs. Runs after the tab
    // restore so those sessions are already registered, and on a timer well
    // under the TTL so a dir is never much more than an hour past its last use.
    sweepInteractions();
    setInterval(sweepInteractions, INTERACTIONS_SWEEP_MS);

    // Old session folders (both ages 0 = off); after the restore, so saved sessions are known.
    sweepSessionFolders();
    setInterval(sweepSessionFolders, SESSION_PRUNE_SWEEP_MS);

    console.log('');
    console.log('  Claude Code API Proxy running.');
    console.log('');
    console.log(`  Proxy:     http://127.0.0.1:${PROXY_PORT} (localhost only)`);
    console.log(`  Dashboard: http://localhost:${DASHBOARD_PORT}`);
    console.log(`  Upstream:  ${TARGET_URL}`);
    console.log('');
    tightenSecretFiles({ envFile: path.join(PACKAGE_ROOT, '.env'), logDir: path.join(DATA_HOME, 'data', 'logs') });
    // The token itself is never printed (src/boot.js): the browser opens with a
    // single-use login code, and the banner says where a login comes from.
    const autoOpen = !process.env.NO_OPEN && !SERVER_MODE;
    for (const line of loginLines({ tokenSource: AUTH_TOKEN_SOURCE, supervised: SUPERVISED, autoOpen, login, port: DASHBOARD_PORT })) console.log(line);
    console.log('');
    console.log('  Usage:');
    console.log(`    ANTHROPIC_BASE_URL=http://localhost:${PROXY_PORT} claude -p "your prompt"`);
    console.log('');

    // Auto-open dashboard in the default browser (skip with NO_OPEN=1 or server mode)
    if (autoOpen) openDashboard({ port: DASHBOARD_PORT, login, execFile: require('child_process').execFile });

  });
});

// Clean shutdown: unregister MCP servers and stop running apps
function gracefulShutdown() {
  claudeAuth.loginProcess.cancel('shutdown');
  agyAuth.loginProcess.cancel('shutdown');
  cliSessionManager.saveAllToHistory();
  cliSessionManager.killAll();
  try { voice.close(); } catch {}
  try { inspectorTts.stop(); } catch {}
  addons.shutdownAll();
  mcp.shutdown();
  process.exit(0);
}
process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);
process.on('SIGHUP', gracefulShutdown);

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
});
process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
});

})();
