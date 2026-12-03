// The voice middleman's state on disk: <dataHome>/data/voice-middleman.json
// { sessions: { <sessId>: { on, tabId, runId, lane[], ledger[] } } }. Written
// atomically, a moment after the last change (flush() writes at once). The
// live window is never stored: it is short-term by definition.

const fs = require('fs');
const path = require('path');

const FILE = 'voice-middleman.json';

function createStore(dataHome, { debounceMs = 200 } = {}) {
  const file = path.join(dataHome, 'data', FILE);
  let pending = null;
  let timer = null;

  function load() {
    try {
      const o = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (o && typeof o === 'object' && !Array.isArray(o) && o.sessions && typeof o.sessions === 'object' && !Array.isArray(o.sessions)) return o;
    } catch {}
    return { sessions: {} };
  }

  function write(obj) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, file);
  }

  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!pending) return;
    const build = pending;
    pending = null;
    try { write(typeof build === 'function' ? build() : build); } catch (e) { console.warn(`voice-middleman: cannot save state: ${e.message}`); }
  }

  // `build` is called when the write happens: the newest state, not the one of the first change.
  function save(build) {
    pending = build;
    if (debounceMs <= 0) return flush();
    if (!timer) { timer = setTimeout(flush, debounceMs); timer.unref?.(); }
  }

  return { load, save, flush, file };
}

module.exports = { createStore, FILE };
