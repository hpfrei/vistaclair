// Pruning session folders by age (docs/session-retention.md).
//
// A session folder (<root>/<key>/: TODO.md, NOTES.md, transcript.jsonl, uploads/)
// ages by the newest mtime of those three files. Two steps, both OFF at 0:
//   pruneImagesDays — the folder's images are deleted (png jpg jpeg webp gif,
//                     anywhere in the folder, so uploads/ too); the rest stays;
//   pruneFolderDays — beforeDelete(dir) runs, then the folder is deleted.
// Never touched: a folder isLive(dir) names; a symlink; anything that does not
// resolve to a direct child of a root; a folder with none of the three age files.
//
// createSessionPrune({ roots, isLive, beforeDelete, prefs, now }) → { preview, run }
//   roots        array of directories, or a function returning one (read per call)
//   isLive(dir)  true → the folder is never touched (a throw counts as true)
//   beforeDelete(dir)  called before a folder is deleted; a throw keeps the folder
//   prefs        { get(key) } — src/session-prefs.js
//   now()        ms; default Date.now
// preview() deletes nothing; run() removes exactly what a preview at that moment lists.

const fs = require('fs');
const path = require('path');

const DAY_MS = 86400000;
const AGE_FILES = ['TODO.md', 'NOTES.md', 'transcript.jsonl'];
const IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i;

function realOrNull(p) { try { return fs.realpathSync(p); } catch { return null; } }

function inside(root, p) {
  const rel = path.relative(root, p);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// Every regular file under dir (symlinks are not followed and not listed) → [{ file, size }].
function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const f = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) walk(f, out);
    else if (e.isFile()) {
      try { out.push({ file: f, size: fs.lstatSync(f).size }); } catch { /* gone */ }
    }
  }
  return out;
}

function createSessionPrune({ roots, isLive, beforeDelete, prefs, now } = {}) {
  const clock = typeof now === 'function' ? now : Date.now;

  function ages() {
    const read = (k) => { const v = prefs ? prefs.get(k) : 0; return Number.isInteger(v) && v > 0 ? v : 0; };
    return { imagesDays: read('pruneImagesDays'), folderDays: read('pruneFolderDays') };
  }

  // The folders to act on, nothing deleted: { imagesDays, folderDays, images: [], folders: [] }.
  function plan() {
    const { imagesDays, folderDays } = ages();
    const out = { imagesDays, folderDays, images: [], folders: [] };
    if (!imagesDays && !folderDays) return out;
    // A failed refresh means the protected set is unknown: nothing is planned.
    if (typeof isLive?.refresh === 'function') { try { isLive.refresh(); } catch { return out; } }
    const list = typeof roots === 'function' ? roots() : roots;
    const seen = new Set();
    const t = clock();
    for (const root of Array.isArray(list) ? list : []) {
      const realRoot = root ? realOrNull(root) : null;
      if (!realRoot) continue;
      let entries;
      try { entries = fs.readdirSync(realRoot, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (!e.isDirectory() || e.isSymbolicLink()) continue;   // a symlink is never followed
        const dir = path.join(realRoot, e.name);
        const real = realOrNull(dir);
        if (!real || real !== dir || !inside(realRoot, real) || seen.has(real)) continue;
        seen.add(real);
        let newest = 0;
        for (const f of AGE_FILES) {
          try { const m = fs.statSync(path.join(real, f)).mtimeMs; if (m > newest) newest = m; } catch { /* none */ }
        }
        if (!newest) continue;
        const ageDays = (t - newest) / DAY_MS;
        const stepFolder = folderDays > 0 && ageDays >= folderDays;
        const stepImages = !stepFolder && imagesDays > 0 && ageDays >= imagesDays;
        if (!stepFolder && !stepImages) continue;
        let live = true;
        try { live = !!isLive?.(real); } catch { live = true; }
        if (live) continue;
        const files = walk(real);
        if (stepFolder) {
          out.folders.push({ dir: real, root: realRoot, ageDays: Math.floor(ageDays), files: files.length, bytes: files.reduce((n, f) => n + f.size, 0) });
        } else {
          const imgs = files.filter(f => IMAGE_RE.test(f.file));
          if (imgs.length) out.images.push({ dir: real, root: realRoot, ageDays: Math.floor(ageDays), files: imgs.length, bytes: imgs.reduce((n, f) => n + f.size, 0), list: imgs.map(f => f.file) });
        }
      }
    }
    return out;
  }

  const sum = (items) => ({ folders: items.length, files: items.reduce((n, i) => n + i.files, 0), bytes: items.reduce((n, i) => n + i.bytes, 0) });
  const shape = (p, extra = {}) => ({
    imagesDays: p.imagesDays, folderDays: p.folderDays,
    images: { ...sum(p.images), items: p.images.map(({ dir, ageDays, files, bytes }) => ({ dir, ageDays, files, bytes })) },
    folders: { ...sum(p.folders), items: p.folders.map(({ dir, ageDays, files, bytes }) => ({ dir, ageDays, files, bytes })) },
    ...extra,
  });

  function preview() { return shape(plan()); }

  function run() {
    const p = plan();
    const errors = [];
    const done = { images: [], folders: [] };
    for (const item of p.images) {
      let files = 0, bytes = 0;
      for (const file of item.list) {
        if (!inside(item.dir, file)) continue;
        try {
          const st = fs.lstatSync(file);
          if (!st.isFile()) continue;
          fs.unlinkSync(file);
          files++; bytes += st.size;
        } catch (e) { if (e.code !== 'ENOENT') errors.push({ dir: item.dir, error: e.message }); }
      }
      if (files) done.images.push({ dir: item.dir, ageDays: item.ageDays, files, bytes });
    }
    for (const item of p.folders) {
      // Re-checked right before the delete: the session may have started since the plan.
      let live = true;
      try { live = !!isLive?.(item.dir); } catch { live = true; }
      if (live || realOrNull(item.dir) !== item.dir || !inside(item.root, item.dir)) continue;
      try {
        if (typeof beforeDelete === 'function') beforeDelete(item.dir);
      } catch (e) { errors.push({ dir: item.dir, error: `beforeDelete: ${e.message}` }); continue; }
      try {
        fs.rmSync(item.dir, { recursive: true, force: true });
        done.folders.push({ dir: item.dir, ageDays: item.ageDays, files: item.files, bytes: item.bytes });
      } catch (e) { errors.push({ dir: item.dir, error: e.message }); }
    }
    return {
      imagesDays: p.imagesDays, folderDays: p.folderDays,
      images: { ...sum(done.images), items: done.images },
      folders: { ...sum(done.folders), items: done.folders },
      errors,
    };
  }

  return { preview, run };
}

// The roots of the server: <dataHome>/data/sessions and the sessionsRoot of every run.
function sessionRoots({ dataHome, orchestration }) {
  return () => {
    const out = [path.join(dataHome, 'data', 'sessions')];
    try {
      for (const { runId } of orchestration.listRuns()) {
        const root = orchestration.getRun(runId)?.sessionsRoot;
        if (root && !out.includes(root)) out.push(root);
      }
    } catch { /* the default root only */ }
    return out;
  };
}

// isLive for the server: true for the folder of
//   - a session tab of the manager (running or not), any engine;
//   - a saved session (history: paused or resumable) and an entry of the restore manifest;
//   - a member (orchestrator or worker) of a run that is not closed;
//   - a folder that holds or is a run's runDir (run.json).
// refresh() rebuilds the set once per scan.
function createIsLive({ mgr, orchestration, dataHome }) {
  let dirs = new Set();
  let runDirs = [];
  const norm = (d) => { if (!d || typeof d !== 'string') return null; const r = path.resolve(d); return realOrNull(r) || r; };
  function refresh() {
    const next = new Set();
    const add = (d) => { const n = norm(d); if (n) next.add(n); };
    for (const s of mgr.sessions.values()) { try { add(s.getSettings?.().sessionDir); } catch { /* skip */ } }
    for (const e of (typeof mgr.listSaved === 'function' ? mgr.listSaved() : [])) add(e?.settings?.sessionDir);
    try {
      const tabs = JSON.parse(fs.readFileSync(path.join(dataHome, 'data', 'cli-open-tabs.json'), 'utf8'));
      if (Array.isArray(tabs)) for (const e of tabs) add(e?.settings?.sessionDir);
    } catch { /* no manifest */ }
    const rd = [];
    for (const { runId } of orchestration.listRuns()) {
      const run = orchestration.getRun(runId);
      if (!run) continue;
      const rdir = norm(run.runDir);
      if (rdir) rd.push(rdir);
      if (run.closed) continue;
      add(run.orchestratorDir || run.runDir);
      for (const w of run.workers || []) add(w.sessionDir);
    }
    dirs = next; runDirs = rd;
  }
  const isLive = (dir) => {
    const n = norm(dir);
    if (!n) return true;
    if (dirs.has(n)) return true;
    return runDirs.some(r => r === n || inside(n, r));
  };
  isLive.refresh = refresh;
  return isLive;
}

module.exports = { createSessionPrune, sessionRoots, createIsLive, IMAGE_RE, AGE_FILES };
