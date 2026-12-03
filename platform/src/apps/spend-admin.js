// Admin-facing views and writes for spend policies — what the dashboard's
// Spend overview, the App Config → Spend section, the card tile and the header
// mode pill read, and what they save. Everything is a view of the same
// resolver (spend-policy) and the same ledger (spend-ledger); no surface can
// disagree with another.
const path = require('path');
const appManager = require('./app-manager');
const spendPolicy = require('./spend-policy');
const spendLedger = require('./spend-ledger');
const spendPricing = require('./spend-pricing');
const spendGate = require('./spend-gate');
const deploymentMode = require('./deployment-mode');

function appDir(name) { return path.join(appManager.APPS_DIR, name); }

// Header pill + mode modal.
function modePayload() {
  const d = deploymentMode.detect();
  const host = spendPolicy.loadHost();
  // Apps that override the server default in their cogwheel (deployment-mode.appOverride).
  const overrides = [];
  for (const a of appManager.list()) {
    const o = a && deploymentMode.appOverride(a.name);
    if (o === 'local' || o === 'deployed') overrides.push({ app: a.name, mode: o });
  }
  return {
    mode: d.mode, auto: d.auto, reason: d.reason, override: d.override, enforce: d.enforce,
    // What the server default means for an app that has no override of its own.
    hostProtected: d.mode === 'deployed' && d.enforce !== false,
    overrides, reviewNotice: !!host.reviewNotice,
  };
}

// The capability rows of the permissions grid: what the manifest ADVERTISES
// (open-world: everything is available regardless — the declaration is
// documentation), what the admin revoked, the cost class and who may ever
// trigger it.
function capabilityRows(name, manifest, effective) {
  const capabilities = require('./capabilities');
  const decl = manifest && manifest.capabilities && typeof manifest.capabilities === 'object' ? manifest.capabilities : null;
  return capabilities.all()
    .filter((c) => c.gated || c.cost !== 'free')
    .map((c) => ({
      key: c.key,
      title: c.title,
      cost: c.cost,
      // Only a revocable module can be taken away per app (structurally absent
      // from the ctx, refused on the Bridge, blocked live when metered).
      revocable: !!c.revocable,
      ctxMembers: c.ctx,
      audiences: c.audiences,
      declared: decl ? capabilities.declarationSatisfies(decl, c.key) : false,
      legacy: !decl,
      revoked: !!(effective.grants && effective.grants[c.key] === false),
      methods: c.methods,
    }));
}

// The app's one effective profile; `mode` is the profile name forApp gave.
function effectiveFor(name, manifest, mode) {
  return spendPolicy.resolve(name, mode, manifest);
}

// Everything the per-app Spend panel needs.
function appPayload(name, { days = 30 } = {}) {
  const manifest = appManager.readManifest(name) || {};
  const det = deploymentMode.detect();
  const admin = spendPolicy.get(name);
  const summary = spendLedger.summary(name, { days }, appDir(name));
  // protection: { protected, profile, override, hostMode, enforce, source }
  // (deployment-mode.forApp). `now` is the app's one profile.
  const protection = deploymentMode.forApp(name);
  const now = effectiveFor(name, manifest, protection.profile);
  return {
    app: name,
    mode: det.mode,
    enforce: det.enforce,
    protection,
    ...accessPayload(name, manifest, protection),
    admin,
    manifestSpend: manifest.spend || null,
    now,
    status: spendGate.status(name, { principal: null }),
    summary,
    storage: { ...spendLedger.storageStatus(name, appDir(name)), capMB: (now.storage || {}).dailyMB ?? 'unlimited' },
    capabilities: capabilityRows(name, manifest, now),
    pricing: spendPricing.sheet(),
    examples: examples(),
  };
}

// The summary card + the grouped manifest of the cogwheel's Access & limits tab
// (access-card.js): read-only, derived, nothing stored.
function accessPayload(name, manifest, protection) {
  const card = require('./access-card');
  let deps = [];
  try { deps = require('./app-deps').forConsumer(name); } catch {}
  let effective = null;
  try { const sites = require('./sites'); effective = (site) => sites.effective(name, site); } catch {}
  // Servers the app runs itself (read-only /proc scan, cached); its declared
  // sites are listed on their own.
  let own = { ports: [] };
  try {
    const sitePorts = Object.keys(manifest.sites || {}).map((site) => { try { return require('./sites').effective(name, site).port; } catch { return null; } }).filter((x) => x != null);
    own = require('./app-listeners').forApp(appDir(name), { exclude: sitePorts });
  } catch {}
  let aiDecl = null;
  try { aiDecl = require('./capabilities').manifestKey('aiExternal').parse(manifest.aiExternal); } catch {}
  const bots = { telegram: false, whatsapp: false };
  try { bots.telegram = !!require('./telegram').getBot(name); } catch {}
  try { bots.whatsapp = !!require('./whatsapp').getAccount(name); } catch {}
  return {
    card: card.summaryCard({ manifest, protection, bots, aiDecl, deps, effective, own }),
    manifestView: card.groupManifest(manifest),
  };
}

// Just the summary card (the live ways-in push, ways-in-watch.js).
function cardFor(name) {
  const manifest = appManager.readManifest(name) || {};
  return accessPayload(name, manifest, deploymentMode.forApp(name)).card;
}

// Worked examples from live prices, so "2000 credits" means something.
function examples() {
  const c = (usd) => Math.round(usd * spendPolicy.CREDITS_PER_USD);
  const t = spendPricing.price('ai.transcribe', 'gpt-4o-mini-transcribe', 10 / 60);
  const i = spendPricing.price('ai.image', 'gemini-3.1-flash-image', 1);
  const s = spendPricing.price('ai.webSearch', null, 1);
  return [
    { label: 'One 10-second transcription', credits: c(t.costUsd) },
    { label: 'One generated image', credits: c(i.costUsd) },
    { label: 'One web search', credits: c(s.costUsd) },
    { label: 'One short LLM turn (~2k in / 500 out on a mid-tier model)', credits: c(2000 * 3 / 1e6 + 500 * 15 / 1e6) },
  ];
}

// The Spend overview: one row per app, host policy, pricing sheet, mode.
function overview() {
  const host = spendPolicy.loadHost();
  const rows = appManager.list().map((a) => {
    const manifest = appManager.readManifest(a.name) || {};
    const prot = deploymentMode.forApp(a.name);
    const eff = effectiveFor(a.name, manifest, prot.profile);
    const sum = spendLedger.summary(a.name, { days: 30 }, appDir(a.name));
    const capabilities = require('./capabilities');
    const decl = manifest.capabilities && typeof manifest.capabilities === 'object' ? manifest.capabilities : null;
    // "Spends on" = what the app plausibly spends: its advertisement, or every
    // metered capability when it advertises nothing (it may use any of them).
    const metered = capabilities.all().filter((c) => c.cost === 'metered' && (!decl || capabilities.declarationSatisfies(decl, c.key))).map((c) => c.key);
    const external = !decl || capabilities.declarationSatisfies(decl, 'http');
    return {
      app: a.name, running: !!a.running,
      preset: eff.preset, paused: eff.paused, source: eff.sources.profile, migrated: eff.migrated,
      protected: prot.protected, appMode: prot.override, profile: prot.profile,
      today: sum.today, month: sum.month, window: sum.window, blocked: sum.blocked,
      appDayCap: eff.caps.app.day, appMonthCap: eff.caps.app.month,
      metered, external,
    };
  });
  return {
    mode: modePayload(),
    host: { local: spendPolicy.resolveHost('local'), deployed: spendPolicy.resolveHost('deployed'), enforce: host.enforce !== false, unitPrices: host.unitPrices || {} },
    hostSummary: spendLedger.summary('_host', { days: 30 }),
    platformSummary: spendLedger.summary('platform', { days: 30 }),
    rows,
    pricing: spendPricing.sheet(),
    examples: examples(),
  };
}

// Card tiles: today / 30d credits + the effective preset per app.
function gridMeta(names) {
  const out = {};
  for (const name of names || []) {
    try {
      const manifest = appManager.readManifest(name) || {};
      const eff = effectiveFor(name, manifest, deploymentMode.profileFor(name));
      const sum = spendLedger.summary(name, { days: 30 }, appDir(name));
      const st = spendLedger.storageStatus(name, appDir(name));
      out[name] = {
        preset: eff.preset, paused: eff.paused, today: sum.today.credits, window: sum.window.credits, cap: eff.caps.app.day, blocked: Object.values(sum.blocked).reduce((a, b) => a + b, 0),
        storageDelta: st.measuredAt ? st.deltaBytes : null, storageCapMB: (eff.storage || {}).dailyMB ?? 'unlimited',
      };
    } catch {}
  }
  return out;
}

function setPolicy(name, policy) {
  const before = spendPolicy.revokedCapabilities(name);
  if (policy === null) {
    // Clearing the admin layer keeps the owner's protected override.
    const keep = (spendPolicy.get(name) || {}).mode;
    spendPolicy.remove(name);
    if (keep) spendPolicy.setMode(name, keep);
  }
  else {
    const saved = spendPolicy.set(name, policy);
    // A saved policy ends the "migrated, please review" state for this app.
    if (saved.migrated) { delete saved.migrated; spendPolicy.set(name, { ...saved }); }
  }
  const after = spendPolicy.revokedCapabilities(name);
  if (!sameSet(before, after)) broadcastRestartHint(name, 'Restart to apply the changed capability revocations');
  return spendPolicy.get(name);
}

// The owner's per-app override of the protected rule ('default' | 'local' |
// 'deployed', deployment-mode.forApp). Socket: app:spend:appMode.
function setAppMode(name, value) {
  if (!appManager.readManifest(name)) throw new Error(`App "${name}" not found`);
  return deploymentMode.setAppMode(name, value);
}

function setHost(patch) {
  const p = { ...(patch || {}) };
  if (p.mode !== undefined) { deploymentMode.setOverride(p.mode); delete p.mode; }
  const saved = spendPolicy.saveHost(p);
  deploymentMode.invalidate();
  return saved;
}

function sameSet(a, b) {
  if (a.size !== b.size) return false;
  for (const k of a) if (!b.has(k)) return false;
  return true;
}

// Revocations are applied when routes.js mounts, so a change reaches a running
// app only on restart. The dashboard shows the hint on the card (app:needRestart).
function broadcastRestartHint(name, reason) {
  const b = require('./core-services').core.broadcaster;
  if (b) b.broadcast({ type: 'app:needRestart', appName: name, reason });
}

module.exports = { modePayload, appPayload, cardFor, overview, gridMeta, setPolicy, setAppMode, setHost, examples, broadcastRestartHint };
