// The platform's own settings for the Claude Code sessions it launches headless
// (Agent SDK panel sessions, app AI calls): they do not read the user's
// ~/.claude/settings.json (setting sources never include 'user'), so what the
// platform needs from settings is handed over here, from the session prefs
// (src/session-prefs.js, Setup → Sessions). docs/session-limits.md.
//
//   hooks          the dashboard's hook reporter (every event of
//                  capabilities.HOOK_EVENTS; Inspector, pause, ask lifecycle) and,
//                  while `depthGuard` is on, lib/depth-guard.js on Agent|Task|Workflow
//   autoCompactWindow   `contextWindowCap`, only when set (> 0)
//   env            API_TIMEOUT_MS from `apiTimeoutMs`, only when set (> 0)
//   effort         `sessionEffort`, a session's own choice wins
//
// A plain CLI terminal tab is not covered: it keeps the user's settings and the
// reporter installed there (capabilities.ensureHookReporters).

const path = require('path');
const { HOOK_EVENTS } = require('./capabilities');
const { createSessionPrefs } = require('./session-prefs');

const ROOT = path.join(__dirname, '..');
const REPORTER = path.join(ROOT, 'lib', 'hook-reporter.js');
const GUARD = path.join(ROOT, 'lib', 'depth-guard.js');
const REPORTER_MARKER = '__vistaclair_reporter__';
const GUARD_MATCHER = 'Agent|Task|Workflow';

const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

// The prefs this module reads, with the session prefs' defaults.
function readPrefs(dataHome) {
  const p = createSessionPrefs(dataHome);
  return {
    contextWindowCap: p.get('contextWindowCap'),
    depthGuard: p.get('depthGuard'),
    apiTimeoutMs: p.get('apiTimeoutMs'),
    sessionEffort: p.get('sessionEffort'),
  };
}

// `base`: the caller's own settings object (hooks, other keys), kept; its hooks
// run beside the platform's. → a new settings object.
function platformSettings({ dataHome, base = {}, prefs, reporter = true, cap = true } = {}) {
  const pr = prefs || readPrefs(dataHome);
  const settings = { ...(isObj(base) ? base : {}) };
  const hooks = { ...(isObj(settings.hooks) ? settings.hooks : {}) };
  const add = (ev, entry) => { hooks[ev] = [...(Array.isArray(hooks[ev]) ? hooks[ev] : []), entry]; };
  if (reporter) {
    const command = `node "${REPORTER}" # ${REPORTER_MARKER}`;
    for (const ev of HOOK_EVENTS) add(ev, { hooks: [{ type: 'command', command, timeout: 5 }] });
  }
  if (pr.depthGuard) {
    add('PreToolUse', { matcher: GUARD_MATCHER, hooks: [{ type: 'command', command: `${shellQuote(process.execPath)} ${shellQuote(GUARD)}`, timeout: 5 }] });
  }
  settings.hooks = hooks;
  // A user or project setting must not switch the platform's hooks off (flag settings win).
  settings.disableAllHooks = false;
  if (cap && pr.contextWindowCap > 0) settings.autoCompactWindow = pr.contextWindowCap;
  else delete settings.autoCompactWindow;
  return settings;
}

// Env entries the platform owns for a headless session.
function platformEnv({ dataHome, prefs } = {}) {
  const pr = prefs || readPrefs(dataHome);
  return pr.apiTimeoutMs > 0 ? { API_TIMEOUT_MS: String(pr.apiTimeoutMs) } : {};
}

// For an app AI call (platform/src/apps/ai-service.js, through the addon ctx as `headlessSession`): a
// short-lived `claude -p` that has no dashboard identity, so no reporter and no context cap.
// → { settings: <JSON for --settings>, env }.
function headlessSession({ dataHome, base } = {}) {
  const prefs = readPrefs(dataHome);
  return {
    settings: JSON.stringify(platformSettings({ base, prefs, reporter: false, cap: false })),
    env: platformEnv({ prefs }),
  };
}

module.exports = { headlessSession, platformSettings, platformEnv, readPrefs, REPORTER, GUARD, GUARD_MATCHER, REPORTER_MARKER };
