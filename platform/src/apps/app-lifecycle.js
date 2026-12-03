// Shared app-lifecycle operations — ONE implementation per owner mutation
// (create / delete / rename / stop / setConfig), called by BOTH the dashboard WS
// handlers in index.js (owner clicks — a click IS the approval) and the
// governed kinds in capabilities/apps.js (an AI's path — proposal-gated,
// ceiling-pinned to propose). Phase 6: every owner mutation is a governed
// kind; the WS path stays for owner clicks, the kind path adds governance.
//
// init() is called from index.js with the dashboard-process dependencies
// (the CLI session manager lives only there);
// the broadcaster comes through core-services like everywhere else. Errors
// are thrown — each caller translates them for its own surface.

let deps = { cliSessionManager: null };

function init(options = {}) {
  deps = { cliSessionManager: options.cliSessionManager || null };
}

function bc() { return require('./core-services').core.broadcaster; }

function broadcastList() {
  const b = bc();
  if (b) b.broadcast({ type: 'app:list', apps: require('./app-manager').list() });
}

// Create a new (empty) app. Returns { name }.
function createApp(name, description) {
  const result = require('./app-manager').create(name, description);
  if (result.error) throw new Error(result.error);
  broadcastList();
  return { name: result.name };
}

// Delete an app and everything the platform holds for it.
async function deleteApp(name) {
  // Terminate any AI sessions the app spawned at runtime (cli.edit,
  // cli.workspace) and drop their persisted data — the app is being removed.
  if (deps.cliSessionManager) {
    deps.cliSessionManager.remove(`app-${name}`);
    deps.cliSessionManager.remove(`app-${name}-tools`);
  }
  require('./cli-workspace').killWorkspaceSessions(name, { remove: true });
  const result = await require('./app-manager').remove(name);
  if (result.error) throw new Error(result.error);
  broadcastList();
  return { name };
}

// Stop an app and everything it runs: spawned helpers, the AI sessions it
// launched at runtime (cli.edit, cli.workspace — kill() keeps their history
// so the work can be resumed). Closing a dashboard tab is NOT a stop.
// Its sites keep running unless `stopSites` (the owner's "Stop sites too").
async function stopApp(name, { stopSites = false } = {}) {
  require('./app-bridge').cleanupApp(name);
  if (stopSites) await require('./sites').stopApp(name);
  if (deps.cliSessionManager) {
    deps.cliSessionManager.kill(`app-${name}`);
    deps.cliSessionManager.kill(`app-${name}-tools`);
  }
  require('./cli-workspace').killWorkspaceSessions(name);
  await require('./app-manager').stopApp(name);
  const b = bc();
  if (b) b.broadcast({ type: 'app:stopped', appName: name });
  broadcastList();
  return { name };
}

// Rename an app. Returns { oldName, newName, warnings }.
async function renameApp(name, newName) {
  const result = await require('./app-manager').rename(name, newName);
  if (result.error) throw new Error(result.error);
  // Its workspace sessions sit in a folder that just moved; they are found by
  // the old name's stamp. kill() keeps their history.
  require('./cli-workspace').killWorkspaceSessions(name);
  const b = bc();
  if (b) b.broadcast({ type: 'app:renamed', oldName: result.oldName, newName: result.newName, warnings: result.warnings || [] });
  broadcastList();
  return result;
}

// App Config write — the sign-in methods (login channels and sender, offered
// to outsiders on the app's gate site, docs/sites-gate.md), description,
// autostart, full-screen presentation and platform contribution.
//
//   auth:   { telegram?, whatsapp?, email? } — merged over the manifest's
//           (an existing `license` entry is kept verbatim)
//   senderEmail, description, autostart, display, platformContribution
//
// The dashboard origin serves the owner only, so nothing here opens a door:
// outsiders reach an app through its sites (docs/apps.md "Who reaches an app").
const CHANNELS = ['telegram', 'whatsapp', 'email'];

function setAppConfig(name, msg = {}) {
  const appManager = require('./app-manager');
  const current = appManager.readManifest(name);
  if (!current) throw new Error(`unknown app "${name}"`);
  const updates = {};
  if (typeof msg.display === 'string') updates.display = msg.display === 'fullscreen' ? 'fullscreen' : 'inline';
  if (typeof msg.description === 'string') updates.description = msg.description;
  if (typeof msg.autostart === 'boolean') updates.autostart = msg.autostart;

  // --- auth block (channels + sender; an existing `license` entry is kept untouched) ---
  const auth = { ...(current.auth || {}) };
  let authTouched = false;
  if (msg.auth && typeof msg.auth === 'object') {
    for (const k of CHANNELS) if (typeof msg.auth[k] === 'boolean') auth[k] = msg.auth[k];
    authTouched = true;
  }
  if (typeof msg.senderEmail === 'string') { auth.sender = msg.senderEmail || null; authTouched = true; }
  if (authTouched) {
    // Tidy: drop false channels and null fields; drop the whole block when
    // nothing substantive remains.
    for (const k of CHANNELS) if (!auth[k]) delete auth[k];
    for (const k of Object.keys(auth)) if (auth[k] === null || auth[k] === undefined || auth[k] === '') delete auth[k];
    updates.auth = Object.keys(auth).length ? auth : undefined;
  }

  const prevContrib = appManager.contributes(name);
  if (typeof msg.platformContribution === 'boolean') updates.platformContribution = msg.platformContribution;
  appManager.updateHostConfig(name, updates); // a slave mirror: this host's overlay, not the master's manifest
  const b = bc();
  // Contribution flip → refresh Horst's capability digest (the tools
  // broadcast is his rebuild trigger; the union itself filters live).
  if (b && typeof msg.platformContribution === 'boolean' && msg.platformContribution !== prevContrib) {
    b.broadcast({ type: 'app:tools:updated', appName: name, tools: require('./app-bridge').getToolsForApp(name) });
  }
  broadcastList();
  return { name };
}

module.exports = { init, createApp, deleteApp, renameApp, stopApp, setAppConfig };
