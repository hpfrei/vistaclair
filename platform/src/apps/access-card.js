// The read-only picture of an app's door and limits, in plain words — what the
// cogwheel's "Access & limits" tab shows at its top (summary card) and in its
// Advanced fold (manifest, grouped). Pure over what the caller hands in, so a
// test needs no running server. Nothing here is stored or invented: every line
// is derived from the manifest, the app's sites, bots and own servers, the
// protected rule (deployment-mode.forApp) and the recorded app→app
// dependencies. The dashboard serves the owner only (docs/apps.md "Who
// reaches an app"); outsiders come in through a site, a bot or the app's own
// server.
const CHANNEL_WORDS = { telegram: 'Telegram', whatsapp: 'WhatsApp', email: 'email' };

// Plain words for an AI tool name in `aiExternal.tools`.
const TOOL_WORDS = {
  Read: 'read files', Grep: 'search files', Glob: 'find files',
  Write: 'write files', Edit: 'edit files', NotebookEdit: 'edit files',
  Bash: 'run shell commands', WebSearch: 'search the web', WebFetch: 'fetch web pages',
  Task: 'start helper agents', Agent: 'start helper agents',
};
function toolWords(name) {
  if (TOOL_WORDS[name]) return TOOL_WORDS[name];
  const m = /^mcp__([^_].*?)__(.+)$/.exec(String(name));
  if (m && m[1] === 'app-tools') return m[2] === '*' ? 'use all app tools' : `use the app tool "${m[2]}"`;
  if (m) return m[2] === '*' ? `use all tools of "${m[1]}"` : `use the tool "${m[2]}" of "${m[1]}"`;
  return String(name);
}

// "text only" when the manifest declares no aiExternal tool; else the tools in
// plain words (deduplicated, the order of the manifest).
function aiExternalWords(decl) {
  const tools = decl && decl.declared ? decl.tools : [];
  if (!tools.length) return { text: 'text only (no tools, no files)', tools: [] };
  const words = [];
  for (const t of tools) { const w = toolWords(t); if (!words.includes(w)) words.push(w); }
  const extra = [];
  if (decl.readRoots && decl.readRoots.length) extra.push(`read in: ${decl.readRoots.join(', ')}`);
  if (decl.writeRoots && decl.writeRoots.length) extra.push(`write in: ${decl.writeRoots.join(', ')}`);
  return { text: `text and: ${words.join(', ')}${extra.length ? ` (${extra.join('; ')})` : ''}`, tools: words };
}

// One line of why the app is Local or Deployed, from forApp's source.
function protectionWhy(p) {
  if (p.source === 'app') return p.override === 'deployed' ? 'You set this app to Deployed.' : 'You set this app to Local.';
  if (p.hostMode !== 'deployed') return 'The server default is Local (no outside exposure detected or set).';
  if (!p.enforce) return 'The server is Deployed but "Enforce spend policies" is off, so this app is not limited.';
  return 'The server default is Deployed.';
}

// manifest sites + the host record's port / domain (sites.js effective()).
// A gate site (docs/sites-gate.md) also names its URL and the
// sign-in methods (from `auth`) it offers.
function sitesOf(manifest, effective) {
  const out = [];
  const auth = (manifest && manifest.auth) || {};
  const signIn = ['telegram', 'whatsapp', 'email'].filter((k) => auth[k]).map((k) => CHANNEL_WORDS[k]);
  for (const [site, def] of Object.entries((manifest && manifest.sites) || {})) {
    let eff = null;
    try { eff = effective ? effective(site) : null; } catch {}
    const gate = eff ? !!eff.gate : !!(def && def.gate === true);
    const domain = (eff && eff.domain) || null;
    out.push({
      site,
      port: eff && eff.port != null ? eff.port : (def && (def.port || def.defaultPort)) || null,
      domain,
      access: (def && def.access) || 'public',
      gate,
      url: domain ? `https://${domain}/` : null,
      signIn: gate ? signIn : [],
    });
  }
  return out;
}

// Every way in, in plain words, first the one that is always there.
//   dashboard   you only, always, full access
//   site        each declared website (a gate site with its sign-in methods)
//   bot         the app's Telegram bot / WhatsApp account
//   own         servers the app runs itself (detected listeners, app-listeners.js)
function waysIn({ sites, bots, own }) {
  const ways = [{ kind: 'dashboard', text: 'Dashboard: you only (always, full access)' }];
  for (const s of sites) {
    let text = `Website ${s.site} on port ${s.port == null ? '?' : s.port} (${s.access || 'public'})`;
    if (s.gate) text += `, gate on: the app's pages and API for people who sign in${s.signIn.length ? ` (${s.signIn.join(', ')})` : ' (no sign-in method: public API only)'}`;
    ways.push({ kind: 'site', text, domain: s.domain || null, url: s.url || null, gate: !!s.gate, signIn: s.signIn || [] });
  }
  const b = bots || {};
  if (b.telegram) ways.push({ kind: 'bot', text: 'Telegram bot: anyone who writes to it' });
  if (b.whatsapp) ways.push({ kind: 'bot', text: 'WhatsApp: anyone who writes to it' });
  const ports = (own && own.ports) || [];
  if (ports.length) {
    const n = ports.length;
    const all = ports.every((p) => p.local);
    ways.push({
      kind: 'own',
      text: `Own server on port${n === 1 ? '' : 's'} ${appListeners().portsText(ports)}${all ? ' (this machine only)' : ''} \u2014 run by the app itself; the platform does not control who connects`,
      ports: ports.map((p) => p.port),
    });
  }
  return ways;
}
function appListeners() { return require('./app-listeners'); }

// → the card.
//   protection: deployment-mode.forApp(app); deps: app-deps edges of this app
//   as consumer; effective: site → sites.effective; bots: { telegram, whatsapp }
//   (configured on this host); own: { ports: [{ port, local }] } (app-listeners.forApp)
function summaryCard({ manifest, protection, aiDecl, deps, effective, bots, own }) {
  const m = manifest || {};
  const sites = sitesOf(m, effective);
  const ai = aiExternalWords(aiDecl);
  const limited = !!protection.protected;
  // Does any outside user reach this app's AI through the platform? A site
  // (its gate or site.call) or a bot.
  const outsideDoor = sites.length > 0 || !!(bots && (bots.telegram || bots.whatsapp));
  const uses = (deps || []).some((e) => e && e.provider === 'licencing' && e.status !== 'revoked');
  return {
    who: { sites, ways: waysIn({ sites, bots, own }) },
    ai: {
      text: !outsideDoor ? 'No outside users reach this app\'s AI through the platform (only you)'
        : limited ? ai.text : 'not limited: this app is Local',
      declared: ai.text, limited, outsideDoor, tools: ai.tools,
    },
    protection: {
      protected: limited,
      label: limited ? 'Deployed' : 'Local',
      override: protection.override,
      hostMode: protection.hostMode,
      hostLabel: protection.hostMode === 'deployed' && protection.enforce ? 'Deployed' : 'Local',
      source: protection.source,
      why: protectionWhy(protection),
    },
    licences: uses ? 'uses licencing' : null,
    help: 'Limits and the AI restriction apply only to the platform\'s ways in. What happens on an app\'s own server is the app\'s responsibility.',
  };
}

// --- the manifest, grouped with plain labels -------------------------------------

const GROUPS = [
  { id: 'ways-in', title: 'Ways in' },
  { id: 'ai', title: 'AI for outside users' },
  { id: 'websites', title: 'Websites' },
  { id: 'tools', title: 'Tools' },
  { id: 'jobs', title: 'Scheduled jobs' },
  { id: 'other', title: 'Other' },
];

// key → [group, label]. Anything else lands in Other under its own key.
const KEYS = {
  auth: ['ways-in', 'Sign-in methods'],
  surfaces: ['ways-in', 'Dashboard pages for outsiders (obsolete: outsiders come through a gate site)'],
  public: ['ways-in', 'Open to everyone (obsolete: outsiders come through a gate site)'],
  publicHome: ['ways-in', 'Public home page (obsolete: outsiders come through a gate site)'],
  entry: ['ways-in', 'Entry page (obsolete)'],
  aiExternal: ['ai', 'What AI may do for outside users'],
  sites: ['websites', 'Websites of this app'],
  domain: ['websites', 'Domain of the app (obsolete: a site\'s domain is set in the Sites tab)'],
  tools: ['tools', 'Tools this app exposes'],
  cron: ['jobs', 'Scheduled jobs'],
  jobs: ['jobs', 'Scheduled jobs'],
  schedules: ['jobs', 'Scheduled jobs'],
};

function plain(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v.length > 200 ? `${v.slice(0, 197)}…` : v;
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) return v.map((x) => (x && typeof x === 'object' ? (x.name || x.id || x.title || JSON.stringify(x)) : plain(x))).join(', ');
  const s = JSON.stringify(v);
  return s.length > 240 ? `${s.slice(0, 237)}…` : s;
}

function describe(key, v) {
  if (key === 'auth' && v && typeof v === 'object') {
    const on = ['telegram', 'whatsapp', 'email'].filter((k) => v[k]).map((k) => CHANNEL_WORDS[k]);
    const parts = [on.length ? `sign in by ${on.join(', ')}` : 'no sign-in method'];
    if (v.sender) parts.push(`verification mail from ${v.sender}`);
    if (v.license) parts.push('has a "license" entry (obsolete: licences are the licencing app\'s job)');
    return parts.join('; ');
  }
  if (key === 'surfaces' && v && v.public) {
    const p = v.public;
    const parts = [];
    if (p.landing) parts.push(`landing page ${p.landing}`);
    if (Array.isArray(p.pages) && p.pages.length) parts.push(`pages ${p.pages.join(', ')}`);
    if (Array.isArray(p.api) && p.api.length) parts.push(`API ${p.api.join(', ')}`);
    return parts.join('; ') || plain(v);
  }
  if (key === 'aiExternal') {
    const w = aiExternalWords({ declared: true, tools: (v && v.tools) || [], readRoots: v && v.readRoots, writeRoots: v && v.writeRoots });
    return w.text;
  }
  if (key === 'sites' && v && typeof v === 'object') {
    return Object.entries(v).map(([n, d]) => {
      const port = d && (d.port || d.defaultPort);
      const bits = [port ? `port ${port}` : null, d && d.gate === true ? 'gate on' : null, d && Array.isArray(d.pages) ? `pages ${d.pages.join(', ')}` : null].filter(Boolean);
      return `${n}${bits.length ? ` (${bits.join('; ')})` : ''}`;
    }).join(', ') || plain(v);
  }
  if (key === 'tools' && Array.isArray(v)) {
    return `${v.length} tool${v.length === 1 ? '' : 's'}: ${v.map((t) => (t && t.name) || '?').join(', ')}`;
  }
  return plain(v);
}

// → [{ id, title, rows: [{ key, label, text }] }] — empty groups left out.
function groupManifest(manifest) {
  const m = manifest && typeof manifest === 'object' ? manifest : {};
  const groups = new Map(GROUPS.map((g) => [g.id, { ...g, rows: [] }]));
  for (const [key, v] of Object.entries(m)) {
    if (v === undefined) continue;
    const [gid, label] = KEYS[key] || ['other', key];
    groups.get(gid).rows.push({ key, label, text: describe(key, v) });
  }
  return [...groups.values()].filter((g) => g.rows.length);
}

module.exports = { summaryCard, groupManifest, aiExternalWords, toolWords, protectionWhy, sitesOf };
