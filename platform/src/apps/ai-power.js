// The external AI ceiling: what work done for an app USER or an anonymous
// VISITOR may make an app's AI (and the platform behind it) do.
//
// One function, resolvePower({ audience, app, ask }), called from every gate
// (docs/ai-read-scope.md "External ceiling"):
//   ask.kind 'aiPrompt'   ai-service.aiPrompt: the effective tools and roots
//   ask.kind 'tool'       app-tools.authorizeToolCall: another app's tool
//   ask.kind <critical>   CRITICAL below: refused outright for an external
//                         audience, no grant lifts it
//
// It applies only to a PROTECTED app (deployment-mode.protectedFor: host
// deployed + enforce on, or the owner's per-app override 'deployed'); an app
// that is not protected gets what it asks for, whatever the audience.
//
// The audience comes from spend-context.audience() (the one derivation). The
// owner, Horst, platform internals and an app's own background work have
// `audience: 'owner'` and get exactly what they ask for — this module never
// narrows them. The platform caller (`app === 'platform'`) chooses its own
// tools in platform code and is never limited here.
//
// For an external audience:
//   tools   = requested ∩ manifest `aiExternal.tools` ∩ ceiling
//             (no declaration = text only; a shell tool additionally needs the
//             owner's per-app grant `external-shell` in the admin spend
//             policy, which app code and app AI runs cannot write)
//   writes  only under <app>/.data/ plus declared `aiExternal.writeRoots`
//             inside .data/ or workspaces/
//   reads   the call's readRoots (or declared `aiExternal.readRoots`, else the
//             app directory), never <app>/.vistaclair/ or a .secrets_key
const fs = require('fs');
const path = require('path');

const scope = require('./ai-read-scope');

const SHELL_GRANT = 'external-shell';
const TOOL_PREFIX = 'mcp__app-tools__';

// Never for an external audience, whatever the grant (ask.kind → what it does).
const CRITICAL = {
  session: 'starting a CLI, Agent SDK, change, platform, orchestration or workspace session',
  changeRequest: 'filing a change request',
  'governance.decide': 'deciding an approval proposal',
  'governance.update': 'editing an approval proposal',
  'horst.chat': 'a Horst chat turn',
};

const toolName = (t) => String(t || '').split('(')[0].trim();
const isWild = (t) => typeof t === 'string' && t.endsWith('*');
const covers = (pat, name) => (isWild(pat) ? name.startsWith(pat.slice(0, -1)) : toolName(pat) === toolName(name));
const under = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

function currentAudience() {
  try { return require('./spend-context').audience(); } catch { return 'anonymous'; }
}

// Protected or not (deployment-mode.forApp — the same rule the spend gate
// enforces with): an app that is not protected gets no outside-user ceiling.
// No app named → the app of the current context, else the host setting.
function isProtected(app) {
  try {
    const name = app || require('./spend-context').app() || null;
    return require('./deployment-mode').protectedFor(name);
  } catch { return true; }
}

function isExternal(audience, app) {
  return app !== 'platform' && audience !== 'owner' && isProtected(app);
}

function readManifest(app) {
  try { return require('./app-manager').readManifest(app) || {}; } catch { return {}; }
}

// manifest.aiExternal → { declared, tools, readRoots, writeRoots } (relative
// roots as written; resolved against the app directory by the caller). The
// shape is owned by the `ai` capability module (capabilities/ai.js `manifest`).
function declarationOf(manifest) {
  return require('./capabilities').manifestKey('aiExternal').parse(manifest && manifest.aiExternal);
}

// The owner's per-app grant, in the admin spend policy of the app's profile
// (spend-policy.js `grants`, never the manifest) — for a protected app that
// is its 'deployed' profile.
function shellGranted(app) {
  try {
    const policy = require('./spend-policy');
    const admin = policy.get(app);
    if (!admin) return false;
    const mode = require('./deployment-mode').profileFor(app);
    const grants = admin[mode] && admin[mode].grants;
    return !!(grants && grants[SHELL_GRANT] === true);
  } catch { return false; }
}

// requested ∩ declared, wildcards (`mcp__app-tools__*`) on either side.
function intersectTools(requested, declared) {
  const out = [];
  const add = (t) => { if (!out.includes(t)) out.push(t); };
  for (const r of requested) {
    if (typeof r !== 'string') continue;
    if (isWild(r)) {
      const p = r.slice(0, -1);
      if (declared.some((d) => isWild(d) && p.startsWith(d.slice(0, -1)))) { add(r); continue; }
      for (const d of declared) {
        if (isWild(d) ? d.slice(0, -1).startsWith(p) : d.startsWith(p)) add(d);
      }
    } else if (declared.some((d) => covers(d, r))) add(r);
  }
  return out;
}

// What the external ceiling lets through at all (before the grant).
function ceilingAllows(t) {
  const n = toolName(t);
  return n.startsWith('mcp__') || scope.READ_TOOLS.has(n) || scope.WRITE_TOOLS.has(n)
    || scope.SAFE_TOOLS.has(n) || scope.SHELL_TOOLS.has(n);
}

// A relative root (or an absolute one inside the app) → absolute, or null.
function rootIn(appDir, r) {
  if (typeof r !== 'string' || !r || r.includes('\0') || r.split(/[\\/]+/).includes('..')) return null;
  const abs = path.isAbsolute(r) ? path.normalize(r) : path.join(appDir, r);
  return under(abs, appDir) ? abs : null;
}

// The write roots of an external run: <app>/.data plus declared roots inside
// .data/ or workspaces/, created if missing, kept only when their REAL path is
// still inside <realApp>/.data or <realApp>/workspaces (no symlink escapes).
function writeRootsFor(appDir, declared) {
  let realApp;
  try { realApp = fs.realpathSync(appDir); } catch { return []; }
  const allowedBases = [path.join(realApp, '.data'), path.join(realApp, 'workspaces')];
  const lexBases = [path.join(appDir, '.data'), path.join(appDir, 'workspaces')];
  const out = [];
  for (const r of ['.data', ...declared]) {
    const abs = rootIn(appDir, r);
    if (!abs || !lexBases.some((b) => under(abs, b))) continue;
    try { fs.mkdirSync(abs, { recursive: true }); } catch { continue; }
    let real;
    try { real = fs.realpathSync(abs); } catch { continue; }
    if (allowedBases.some((b) => under(real, b)) && !out.includes(real)) out.push(real);
  }
  return out;
}

function resolveAiPrompt({ audience, app, ask }) {
  const requested = Array.isArray(ask.allowedTools) ? ask.allowedTools : [];
  if (!isExternal(audience, app)) {
    return { audience, external: false, allowedTools: requested, readRoots: ask.readRoots, writeRoots: null, denyPaths: [], stripped: [], reason: null };
  }
  const appDir = ask.appDir;
  const decl = declarationOf(ask.manifest || readManifest(app));
  const granted = shellGranted(app);
  const declaredTools = intersectTools(requested, decl.tools);
  const allowed = [];
  const stripped = [];
  const reasons = [];
  for (const t of declaredTools) {
    const n = toolName(t);
    if (!ceilingAllows(t)) { stripped.push(n); continue; }
    if (scope.SHELL_TOOLS.has(n) && !granted) { stripped.push(n); continue; }
    allowed.push(t);
  }
  for (const t of requested) {
    if (typeof t === 'string' && !declaredTools.includes(t) && !isWild(t)) stripped.push(toolName(t));
  }
  if (requested.length && !decl.declared) reasons.push('the app declares no aiExternal tools: text only');
  else if (requested.some((t) => !declaredTools.includes(t) && !isWild(t))) reasons.push('tools not in manifest aiExternal.tools removed');
  if (declaredTools.some((t) => scope.SHELL_TOOLS.has(toolName(t))) && !granted) reasons.push(`a shell needs the owner's "${SHELL_GRANT}" grant`);

  let readRoots = ask.readRoots;
  if (decl.readRoots) {
    const declaredAbs = decl.readRoots.map((r) => rootIn(appDir, r)).filter(Boolean);
    readRoots = Array.isArray(ask.readRoots)
      ? ask.readRoots.filter((r) => typeof r === 'string' && declaredAbs.some((d) => under(path.normalize(r), d)))
      : declaredAbs;
  }
  const wantsWrite = allowed.some((t) => scope.WRITE_TOOLS.has(toolName(t)));
  const writeRoots = wantsWrite ? writeRootsFor(appDir, decl.writeRoots) : [];
  return {
    audience, external: true, allowedTools: allowed, readRoots, writeRoots,
    denyPaths: [path.join(appDir, '.vistaclair')],
    stripped: [...new Set(stripped)], reason: reasons.length ? `${audience} audience: ${reasons.join('; ')}` : null,
  };
}

// Another app's (or a platform pseudo-app's) tool: an external audience may
// call one with side effects only when the calling app declared it in
// aiExternal.tools (`mcp__app-tools__<app>__<tool>`).
function resolveTool({ audience, app, ask }) {
  const { targetApp, tool, sideEffects } = ask;
  if (!isExternal(audience, app) || !app || targetApp === app) return { allow: true };
  if ((sideEffects || 'writes') === 'none') return { allow: true };
  const decl = declarationOf(ask.manifest || readManifest(app));
  const full = `${TOOL_PREFIX}${targetApp}__${tool}`;
  if (decl.tools.some((d) => covers(d, full))) return { allow: true };
  return {
    allow: false,
    reason: `Tool "${tool}" of "${targetApp}" has side effects (${sideEffects || 'writes'}) and is not declared in ${app}'s manifest aiExternal.tools — refused for ${audience} work`,
  };
}

function resolvePower({ audience, app, ask } = {}) {
  const a = audience || currentAudience();
  if (!ask || typeof ask !== 'object') throw new Error('resolvePower: ask is required');
  if (ask.kind === 'aiPrompt') return resolveAiPrompt({ audience: a, app, ask });
  if (ask.kind === 'tool') return { audience: a, ...resolveTool({ audience: a, app, ask }) };
  const what = CRITICAL[ask.kind];
  if (!what) throw new Error(`resolvePower: unknown ask "${ask.kind}"`);
  // Critical kinds look at the audience only: even the platform name does not
  // lift them when the work is external.
  if (a === 'owner' || !isProtected(app)) return { audience: a, allow: true };
  return { audience: a, allow: false, reason: `${what} is not available to ${a === 'anonymous' ? 'anonymous' : 'app-user'} work (external access; docs/apps.md "External access and AI")` };
}

// Throwing form for the critical gates.
function assertMay(kind, { app = null, audience } = {}) {
  const r = resolvePower({ audience, app, ask: { kind } });
  if (r.allow) return r;
  const err = new Error(r.reason);
  err.code = 'E_EXTERNAL_CEILING';
  throw err;
}

module.exports = {
  SHELL_GRANT, CRITICAL, resolvePower, assertMay, currentAudience, isExternal, isProtected,
  declarationOf, shellGranted, intersectTools,
};
