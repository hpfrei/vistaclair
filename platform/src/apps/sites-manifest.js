'use strict';
// The manifest's `sites` block: the one validator (app-lint and the sites
// engine both call it). Pure: no requires beyond fs/path, so app-lint stays cheap.
//
//   "sites": { "<site>": { handler, pages, dynamicPages, gate, defaultPort, bind, autostart, access, platform, analytics } }
//
// docs/sites.md. P1 builds access "public" and platform "none" | "controlled";
// the other values are refused with a "not built yet" message.

const fs = require('fs');
const path = require('path');

const SITE_NAME_RE = /^[a-z][a-z0-9-]{0,30}$/;
const BINDS = ['127.0.0.1', '0.0.0.0'];
const ACCESS_BUILT = ['public'];
const ACCESS_LATER = ['users', 'vc'];
const PLATFORM_BUILT = ['none', 'controlled'];
const PLATFORM_LATER = ['loose'];
const KNOWN_KEYS = new Set(['handler', 'pages', 'dynamicPages', 'gate', 'defaultPort', 'bind', 'autostart', 'access', 'platform', 'analytics']);
// One `pages` entry: a file under the app's public/ ("app.html") or a subtree ("app/**").
const PAGE_SEG = '[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}';
const PAGE_RE = new RegExp(`^${PAGE_SEG}(?:/${PAGE_SEG})*(?:/\\*\\*)?$`);
const PAGES_MAX = 50;
const MIN_PORT = 1024;
const RESERVED_PORTS = [3456, 3457]; // core's proxy and dashboard defaults; the engine adds the live ones

function validPort(p) { return Number.isInteger(p) && p >= MIN_PORT && p <= 65535; }

// -> { errors: [msg], warnings: [msg], sites: { name: normalised } }. `appDir`
// (optional) also checks that the handler file exists.
function validateSites(block, { appDir = null, reservedPorts = RESERVED_PORTS } = {}) {
  const errors = [];
  const warnings = [];
  const sites = {};
  if (block === undefined || block === null) return { errors, warnings, sites };
  if (typeof block !== 'object' || Array.isArray(block)) {
    errors.push('"sites" must be an object of { "<site>": { … } }');
    return { errors, warnings, sites };
  }
  const ports = new Map();
  for (const [name, raw] of Object.entries(block)) {
    const at = `sites.${name}`;
    if (!SITE_NAME_RE.test(name)) { errors.push(`${at}: a site name is lowercase letters, digits and "-", starting with a letter (≤ 31 chars)`); continue; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { errors.push(`${at}: must be an object`); continue; }
    for (const k of Object.keys(raw)) if (!KNOWN_KEYS.has(k)) warnings.push(`${at}.${k}: unknown key (known: ${[...KNOWN_KEYS].join(', ')})`);
    const s = {};
    // pages: files under public/ the runner serves itself (docs/sites-gate.md)
    let pages = null;
    if (raw.pages !== undefined) {
      if (!Array.isArray(raw.pages) || !raw.pages.length || raw.pages.length > PAGES_MAX) errors.push(`${at}.pages: a list of 1–${PAGES_MAX} files under public/, e.g. ["app.html", "app/**"]`);
      else {
        const bad = raw.pages.filter(p => typeof p !== 'string' || !PAGE_RE.test(p) || p.split('/').some(seg => seg === '..' || seg.startsWith('.')));
        if (bad.length) errors.push(`${at}.pages: ${bad.map(b => JSON.stringify(b)).join(', ')} — each entry is a file under public/ ("app.html") or a folder with "/**" ("app/**"); no "..", no dotfiles, no other wildcards`);
        else {
          pages = [...new Set(raw.pages)];
          if (appDir) {
            for (const p of pages) {
              const f = path.join(appDir, 'public', p.replace(/\/\*\*$/, ''));
              if (!fs.existsSync(f)) warnings.push(`${at}.pages: public/${p.replace(/\/\*\*$/, '')} does not exist yet`);
            }
          }
        }
      }
    }
    // gate: /api/app/** and /api/auth/** go through the platform's gate into the app's routes
    let gate = false;
    if (raw.gate !== undefined && typeof raw.gate !== 'boolean') errors.push(`${at}.gate: true or false`);
    else gate = raw.gate === true;
    // dynamicPages: exact page paths answered by the app's own GET route through the gate
    // (an app.html with Open Graph tags per shared link) instead of the file
    let dynamicPages = null;
    let dynamicBad = false;
    if (raw.dynamicPages !== undefined) {
      dynamicBad = true;
      if (!Array.isArray(raw.dynamicPages) || !raw.dynamicPages.length || raw.dynamicPages.length > PAGES_MAX) errors.push(`${at}.dynamicPages: a list of 1–${PAGES_MAX} page paths, e.g. ["app.html"]`);
      else {
        const bad = raw.dynamicPages.filter(p => typeof p !== 'string' || !PAGE_RE.test(p) || p.endsWith('/**') || p.split('/').some(seg => seg === '..' || seg.startsWith('.')));
        if (bad.length) errors.push(`${at}.dynamicPages: ${bad.map(b => JSON.stringify(b)).join(', ')} — each entry is one exact page path ("app.html"); no folders, wildcards, ".." or dotfiles`);
        else if (raw.gate !== true) errors.push(`${at}.dynamicPages: needs "gate": true (the page is answered by the app's own route through the gate)`);
        else if (raw.dynamicPages.some(p => /^api\/(app|auth)\//.test(p))) errors.push(`${at}.dynamicPages: /api/app/** and /api/auth/** already go through the gate`);
        else { dynamicPages = [...new Set(raw.dynamicPages)]; dynamicBad = false; }
      }
    }
    // handler: a .js file inside a subdirectory of the app (the fence grants that directory, never the app root);
    // optional when the site serves pages
    const h = raw.handler;
    let handler;
    if (h === undefined && (pages || dynamicPages)) handler = null;
    else if (typeof h !== 'string' || !h.trim()) errors.push(`${at}.handler: required (unless the site lists "pages" or "dynamicPages"), e.g. "site/index.js"`);
    else {
      const norm = h.replace(/\\/g, '/').replace(/^\.\//, '');
      if (path.isAbsolute(h) || norm.split('/').some(seg => seg === '..' || seg === '')) errors.push(`${at}.handler: a relative path inside the app, without ".."`);
      else if (!norm.includes('/')) errors.push(`${at}.handler: must live in its own directory (e.g. "site/index.js"), not the app root — the site may read only that directory`);
      else if (norm.split('/').some(seg => seg.startsWith('.'))) errors.push(`${at}.handler: no dot-directories in the path`);
      else if (!/\.(c?js)$/.test(norm)) errors.push(`${at}.handler: a .js or .cjs file`);
      else if (appDir && !fs.existsSync(path.join(appDir, norm))) errors.push(`${at}.handler: ${norm} does not exist`);
      else handler = norm;
    }
    if (handler !== undefined) s.handler = handler;
    // defaultPort
    if (!validPort(raw.defaultPort)) errors.push(`${at}.defaultPort: an integer ${MIN_PORT}–65535`);
    else if (reservedPorts.includes(raw.defaultPort)) errors.push(`${at}.defaultPort: ${raw.defaultPort} is the dashboard's or the proxy's port`);
    else if (ports.has(raw.defaultPort)) errors.push(`${at}.defaultPort: ${raw.defaultPort} is also the port of sites.${ports.get(raw.defaultPort)}`);
    else { ports.set(raw.defaultPort, name); s.defaultPort = raw.defaultPort; }
    // bind
    const bind = raw.bind === undefined ? '127.0.0.1' : raw.bind;
    if (!BINDS.includes(bind)) errors.push(`${at}.bind: "127.0.0.1" (default) or "0.0.0.0"`);
    else s.bind = bind;
    // autostart
    if (raw.autostart !== undefined && typeof raw.autostart !== 'boolean') errors.push(`${at}.autostart: true or false`);
    else s.autostart = raw.autostart !== false;
    // access (required: the exposure decision is explicit)
    if (raw.access === undefined) errors.push(`${at}.access: required — "public" (anyone who reaches the port or domain)`);
    else if (ACCESS_LATER.includes(raw.access)) errors.push(`${at}.access: "${raw.access}" is not built yet — only "public" sites exist today`);
    else if (!ACCESS_BUILT.includes(raw.access)) errors.push(`${at}.access: "public" (also planned, not built yet: "users", "vc")`);
    else s.access = raw.access;
    // platform (what the site may use from the platform)
    const platform = raw.platform === undefined ? 'none' : raw.platform;
    if (PLATFORM_LATER.includes(platform)) errors.push(`${at}.platform: "${platform}" is not built yet — use "none" (default) or "controlled"`);
    else if (!PLATFORM_BUILT.includes(platform)) errors.push(`${at}.platform: "none" (default) or "controlled"`);
    else s.platform = platform;
    if (gate && platform !== 'controlled') { errors.push(`${at}.gate: the gate lets the site reach the app's routes — set "platform": "controlled"`); delete s.platform; }
    // analytics: opt in to the platform's privacy-friendly counting (docs/analytics.md)
    let analytics = false;
    if (raw.analytics !== undefined && typeof raw.analytics !== 'boolean') errors.push(`${at}.analytics: true or false`);
    else analytics = raw.analytics === true;
    if (Object.keys(s).length === 6 && !dynamicBad) sites[name] = { ...s, analytics, gate, pages, dynamicPages };
  }
  return { errors, warnings, sites };
}

// Does a site-relative path ("app/x.js", no leading slash) match one of the pages? → the page entry or null.
function pageMatch(pages, rel) {
  if (!Array.isArray(pages) || typeof rel !== 'string') return null;
  for (const p of pages) {
    if (p.endsWith('/**')) { const dir = p.slice(0, -3); if (rel === dir || rel.startsWith(dir + '/')) return p; }
    else if (rel === p) return p;
  }
  return null;
}
// What `/` redirects to: the first .html entry of pages (then of dynamicPages), or null.
function firstHtml(pages, dynamicPages) { return [...(pages || []), ...(dynamicPages || [])].find(p => /\.html?$/i.test(p) && !p.endsWith('/**')) || null; }

module.exports = { validateSites, validPort, pageMatch, firstHtml, SITE_NAME_RE, BINDS, RESERVED_PORTS, MIN_PORT };
