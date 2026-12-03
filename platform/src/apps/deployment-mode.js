// Deployment mode — a HOST fact that decides which spend profile applies.
//
//   local     this control room serves its owner on a trusted network
//   deployed  strangers can reach it: paired as a slave peer, or any site on
//             this host has a domain or binds 0.0.0.0 (docs/sites.md). A bot
//             is deliberately NOT a signal: it does not expose the host.
//
// Auto-detected from those signals; the admin can pin either mode in the host
// settings (spend-policy _host.json). Per-request LAN detection is deliberately
// NOT used — forwarded headers are spoofable, a host fact is not.
const spendPolicy = require('./spend-policy');

let deps = {};
let cached = null; // { at, value }
const CACHE_MS = 5000;

function init(options = {}) {
  deps = options; // { hostConfig, appManager, sites? (tests) }
  cached = null;
}

function autoDetect() {
  try { if (deps.hostConfig && deps.hostConfig.isSlave()) return { mode: 'deployed', reason: 'This host is paired as a slave peer' }; } catch {}
  try {
    const sites = deps.sites || require('./sites');
    for (const a of (deps.appManager ? deps.appManager.list() : [])) {
      if (!a || !a.sites || typeof a.sites !== 'object') continue;
      for (const site of Object.keys(a.sites)) {
        let eff = null;
        try { eff = sites.effective(a.name, site); } catch { continue; }
        if (eff.domain) return { mode: 'deployed', reason: `Site ${a.name}/${site} has the domain ${eff.domain}` };
        if (eff.bind === '0.0.0.0') return { mode: 'deployed', reason: `Site ${a.name}/${site} listens on all interfaces (0.0.0.0)` };
      }
    }
  } catch {}
  return { mode: 'local', reason: 'No slave pairing, and no site with a domain or bound to 0.0.0.0' };
}

// { mode, auto, reason, override }
function detect() {
  const now = Date.now();
  if (cached && now - cached.at < CACHE_MS) return cached.value;
  const host = spendPolicy.loadHost();
  const auto = autoDetect();
  const override = host.mode === 'local' || host.mode === 'deployed' ? host.mode : null;
  const value = { mode: override || auto.mode, auto: auto.mode, reason: auto.reason, override, enforce: host.enforce !== false };
  cached = { at: now, value };
  return value;
}

function mode() { return detect().mode; }

// --- protected or not: ONE rule, per app -------------------------------------
//
// "Protected" means: spend limits are enforced for this app and its AI runs
// for app users and visitors get the outside-user ceiling (ai-power.js). It
// is decided here and nowhere else (docs/spend.md "Protected apps"):
//
//   per-app override  `mode` in the app's ADMIN spend policy
//                     (<dataHome>/spend-policy/<app>.json — owner-only, app
//                     code and app AI runs cannot write it)
//     'deployed'      → protected
//     'local'         → not protected
//     'default'/unset → the host: mode 'deployed' AND enforce on
//   no app / a platform pseudo-app → the host only.
//
// The spend profile used follows the same answer: the override's mode, else
// the host mode (a protected app therefore always uses its 'deployed' profile).
const APP_MODES = ['default', 'local', 'deployed'];
const PSEUDO_APPS = new Set(['platform', '__platform__', 'horst', '_host']);

function appOverride(app) {
  if (!app || PSEUDO_APPS.has(app)) return 'default';
  let admin = null;
  try { admin = spendPolicy.get(app); } catch {}
  const m = admin && admin.mode;
  return m === 'local' || m === 'deployed' ? m : 'default';
}

// → { protected, profile: 'local'|'deployed', override, hostMode, enforce, source }
function forApp(app) {
  const det = detect();
  const hostProtected = det.mode === 'deployed' && det.enforce;
  const override = appOverride(app);
  if (override === 'deployed') return { protected: true, profile: 'deployed', override, hostMode: det.mode, enforce: det.enforce, source: 'app' };
  if (override === 'local') return { protected: false, profile: 'local', override, hostMode: det.mode, enforce: det.enforce, source: 'app' };
  return { protected: hostProtected, profile: det.mode, override, hostMode: det.mode, enforce: det.enforce, source: 'host' };
}

function protectedFor(app) { return forApp(app).protected; }

// The spend profile ('local' | 'deployed') that applies to an app.
function profileFor(app) { return forApp(app).profile; }

// The owner's per-app setter (spend-admin.setAppMode → socket app:spend:appMode).
function setAppMode(app, value) {
  if (!APP_MODES.includes(value)) throw new Error(`mode must be one of ${APP_MODES.join(', ')}`);
  spendPolicy.setMode(app, value);
  return forApp(app);
}

function invalidate() { cached = null; }

function setOverride(value) {
  const v = value === 'local' || value === 'deployed' ? value : 'auto';
  spendPolicy.saveHost({ mode: v });
  cached = null;
  return detect();
}

module.exports = { init, detect, mode, invalidate, setOverride, autoDetect, APP_MODES, appOverride, forApp, protectedFor, profileFor, setAppMode };
