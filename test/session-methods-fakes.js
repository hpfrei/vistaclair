// A fake session manager and a broadcast bus for the conformance suite
// (test/session-methods-conformance.test.js): a helper, not a test. It stands alone, so that the
// suite still runs when src/method-new/ and test/fixtures/method-new-* are deleted.
// Nothing here spawns `claude`.

const crypto = require('crypto');

function fakeMgr() {
  const sessions = new Map(); const launches = []; const writes = []; const submits = []; const emitted = [];
  let history = []; const closed = []; let seq = 0;
  const mk = (tabId) => ({
    tabId, instanceId: `cli-${tabId}`, running: false, busy: false, sessId: null, cwd: null, title: null, settings: {},
    getSettings() { return { ...this.settings }; },
    updateSettings(s) { Object.assign(this.settings, s); },
    writeWhenReady(data) { writes.push({ tabId, data }); },
    write(data) { writes.push({ tabId, data }); },
    submit(data, opts) { submits.push({ tabId, data, opts }); writes.push({ tabId, data }); writes.push({ tabId, data: '\r' }); },
    seedCost(usd) { this.seeded = usd; },
    notePaused() { this.exitNote = 'paused'; },
    noteRetired() { this.exitNote = 'replaced'; },
    setAuth(auth) { this.settings.auth = auth; return { auth, applied: 'now' }; },
  });
  const mgr = {
    sessions, launches, writes, closed, submits, emitted,
    get history() { return history; },
    nextTabId: () => `tab-t-${++seq}`,
    get: (tabId) => sessions.get(tabId) || null,
    getOrCreate(tabId) { if (!sessions.has(tabId)) sessions.set(tabId, mk(tabId)); return sessions.get(tabId); },
    getByInstanceId(id) { for (const s of sessions.values()) if (s.instanceId === id) return s; return null; },
    spawn(tabId, cwd, cols, rows, { resumeSessionId } = {}) {
      const s = mgr.getOrCreate(tabId); s.running = true; s.cwd = cwd; s.sessId = resumeSessionId || crypto.randomUUID();
      mgr.saveToHistory({ sessId: s.sessId, cwd, title: s.title, settings: s.getSettings() });
    },
    launchSession(tabId, opts) {
      const s = mgr.getOrCreate(tabId);
      if (opts.title !== undefined) s.title = opts.title;
      s.updateSettings(opts.settings || {});
      if (opts.hidden != null) s.hidden = opts.hidden;
      if (s.settings.engine === 'sdk') { s.kind = 'sdk'; s.emitEvent = (ev) => emitted.push({ tabId, ev }); }
      mgr.spawn(tabId, opts.cwd, opts.cols, opts.rows);
      launches.push({ tabId, opts });
      if (opts.prompt && opts.autoSubmit) writes.push({ tabId, data: opts.prompt });
      return s;
    },
    saveToHistory(e) {
      const prev = history.find((h) => h.id === e.sessId);
      history = history.filter((h) => h.id !== e.sessId);
      const f = e.flags || {};
      history.unshift({ id: e.sessId, cwd: e.cwd, title: e.title, settings: e.settings || {}, startedAt: prev?.startedAt || Date.now(), ...(f.paused ? { paused: true } : {}), ...(f.interrupted ? { interrupted: true } : {}) });
    },
    listSaved: () => history, findSaved: (id) => history.find((h) => h.id === id) || null,
    forgetSaved(id) { history = history.filter((h) => h.id !== id); },
    patchSavedSettings(id, fn) { const h = history.find((x) => x.id === id); if (h) h.settings = fn(h.settings || {}); return !!h; },
    noteSettingsChanged() {}, deleteSavedSession(id) { history = history.filter((h) => h.id !== id); },
    lost: new Set(), transcriptExists: (cwd, id) => !mgr.lost.has(id),
    closeReasons: [],
    closeQuiet(tabId, reason) { const s = sessions.get(tabId); sessions.delete(tabId); if (s) { s.running = false; closed.push(tabId); mgr.closeReasons.push(reason); } },
    broadcastTabs() {}, noteSessionState() {},
  };
  return mgr;
}

function bus() {
  const listeners = []; const sent = [];
  return { sent, broadcast(m) { sent.push(m); for (const f of listeners) f(m); }, onBroadcast(f) { listeners.push(f); } };
}
const idleStatus = (b, s) => b.broadcast({ type: 'sdk:event', sessId: s.sessId, ev: { platform: { kind: 'status', state: 'idle' } } });

module.exports = { fakeMgr, bus, idleStatus };
