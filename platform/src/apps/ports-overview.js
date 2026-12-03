// The Ports overview of the Apps view (docs/apps-view.md "Ports"): every port the
// apps on THIS host use, in one list.
//
//   site rows  one per declared site, from the engine (sites.status: the host
//              record .sites.json over the manifest defaults, plus the run state)
//   own rows   servers an app runs itself, detected by app-listeners.js (one
//              cached /proc pass for all apps; never blocks, never stored)
//
// Read-only. A site's port / bind / domain are edited through the existing
// path (sites.ownerAction 'settings', WS `app:site:settings`), so the same
// checks apply; own-server rows have no edit, the app controls them.
const fs = require('fs');
const os = require('os');
const path = require('path');

const appManager = () => require('./app-manager');
const sites = () => require('./sites');

function appNames() {
  const dir = appManager().APPS_DIR;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((n) => !n.startsWith('.') && fs.existsSync(path.join(dir, n, 'manifest.json'))).sort();
}

// → { host, rows: [row], reserved: [port], at }
function overview() {
  const eng = sites();
  const rows = [];
  const names = appNames();
  const sitePorts = {};
  for (const app of names) {
    let list = [];
    try { list = eng.list(app); } catch { /* unreadable manifest: no rows */ }
    for (const st of list) {
      if (st.port != null) (sitePorts[app] = sitePorts[app] || []).push(st.port);
      rows.push({
        app, kind: 'site', site: st.site, port: st.port, bind: st.bind, domain: st.domain || null,
        state: st.state, gate: !!st.gate, autostart: st.autostart, error: st.lastError || null,
      });
    }
  }
  const dirs = names.map((n) => appManager().appDir(n));
  const exclude = {};
  names.forEach((n, i) => { if (sitePorts[n]) exclude[dirs[i]] = sitePorts[n]; });
  let own = new Map();
  try { own = require('./app-listeners').forAll(dirs, { exclude }); } catch { /* none */ }
  names.forEach((app, i) => {
    for (const p of (own.get(dirs[i])?.ports || [])) {
      rows.push({ app, kind: 'own', site: null, port: p.port, bind: p.local ? '127.0.0.1' : '0.0.0.0', domain: null, state: 'running', gate: false, autostart: null, error: null });
    }
  });
  rows.sort((a, b) => a.app.localeCompare(b.app) || (a.kind === b.kind ? 0 : a.kind === 'site' ? -1 : 1) || (a.port || 0) - (b.port || 0));
  let reserved = [];
  try { reserved = eng.reservedPorts ? eng.reservedPorts() : []; } catch { /* */ }
  return { host: os.hostname(), rows, reserved, at: Date.now() };
}

module.exports = { overview };
