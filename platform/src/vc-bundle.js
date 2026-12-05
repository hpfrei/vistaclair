// The `/pro/vc.js` bundle: the `vc-*` Web Component library, concatenated per
// request. One implementation, two users: the platform router (index.js,
// `makeVcBundler`) and the headless boot check (`src/apps/app-boot.js`), which
// serves the same bytes to the app page it loads.

const path = require('path');
const fs = require('fs');

// The `vc-*` Web Component library. Order matters: vc-core must load first
// (components assert `Vc.Element` at definition time). The bundle /pro/vc.js is
// core + every component in this order; an individual /pro/vc-<name>.js is served
// with core prepended so a component is never delivered without its base. Core is
// idempotent (redefine-guarded), so loading it repeatedly is harmless.
const VC_COMPONENTS = [
  'vc-input-bar', 'vc-chat-log', 'vc-progress', 'vc-empty-state',
  'vc-model-picker', 'vc-media-viewer', 'vc-markdown', 'vc-dialog', 'vc-sysmon',
  'vc-gauge', 'vc-stage-graph', 'vc-site-status', 'vc-analytics',
];

// Inter-component deps: a single-component request (/pro/vc-<name>.js) also gets
// these prepended (after core, before the component) so a dependency is never
// missing when a component is loaded on its own. The full bundle already includes
// everything in order. vc-markdown opens previews in the shared media viewer.
const VC_DEPS = { 'vc-markdown': ['vc-media-viewer'] };

// Concatenate vc-* source files, caching by combined mtime so edits are picked up
// without a restart but repeat requests don't re-read disk.
function makeVcBundler(publicDir) {
  const cache = new Map(); // key -> { mtime, body }
  const readWithCore = (names) => {
    const files = ['vc-core', ...names].map((n) => path.join(publicDir, n + '.js'));
    let mtime = 0;
    for (const f of files) mtime = Math.max(mtime, fs.statSync(f).mtimeMs);
    const key = names.join(',');
    const hit = cache.get(key);
    if (hit && hit.mtime === mtime) return hit.body;
    const body = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n;\n');
    cache.set(key, { mtime, body });
    return body;
  };
  // The body for a request path, or null when the path is not a bundle (or a
  // file is missing → the caller falls through to static/404).
  const bodyFor = (reqPath) => {
    const m = String(reqPath).match(/^\/pro\/(vc(?:-[a-z-]+)?)\.js$/);
    if (!m) return null;
    const name = m[1];
    let names;
    if (name === 'vc') names = VC_COMPONENTS;            // full bundle
    else if (name === 'vc-core') names = [];             // core alone
    else if (VC_COMPONENTS.includes(name)) names = [...(VC_DEPS[name] || []), name]; // component + deps + core
    else return null;
    try { return readWithCore(names); }
    catch { return null; }
  };
  const middleware = (req, res, next) => {
    const body = bodyFor(req.path);
    if (body == null) return next();
    res.type('application/javascript');
    res.set('Cache-Control', 'no-cache');
    res.send(body);
  };
  middleware.bodyFor = bodyFor;
  return middleware;
}

module.exports = { VC_COMPONENTS, VC_DEPS, makeVcBundler };
