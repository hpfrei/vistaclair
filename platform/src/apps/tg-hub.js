// The Mini App's sessions hub (docs/miniapp-voice.md "Sessions hub"): one list of
// the live agent sessions — plain Agent SDK sessions and orchestration runs (by
// their orchestrator) — with state, voice state, badges and the last lane line;
// the presence of the Mini App; and the Telegram policy for agent sessions:
//
//   present  (a Mini App page showed a sign of life in the last PRESENCE_MS)
//            → no Telegram message at all, the hub's badges say it;
//   absent   → ONE message per event, only for (a) a question of a session and
//            (b) a session that stopped its work (idle, nothing running, held
//            SETTLE_MS), with a web_app "Open" button on that session.
//
// A run followed in the chat (platform-tg-runs.js, its card) gets its pushes
// from there, under the same presence rule; this module stays quiet about it.
// Seen marks, stop marks and the asks already announced persist in the
// tg-session state file (`hub`), so a restart neither loses a badge nor
// announces twice.

const telegram = require('./telegram');
const miniAppAuth = require('./tg-miniapp-auth');

const KEY = '__platform__';
const MINIAPP_PATH = '/pro/tg-session/';
const PRESENCE_MS = 30 * 1000;
const SETTLE_MS = 10 * 1000;
const ASKED_KEEP_MS = 24 * 3600 * 1000;
const TEXT_CAP = 600;
const BUSY = new Set(['busy', 'awaiting']);
const LANE_KINDS = new Set(['heard', 'said', 'sent', 'asked', 'answered']);

let deps = {};
let lastSign = 0;                    // presence: the last sign of life of a Mini App page
const timers = new Map();            // key → settle timer of a stop candidate

// init({ cliSessionManager, orchestration?, voice?() → ctx.voice, pendingQuestions, broadcaster?,
//        state: { get() → state object, save() }, runs (platform-tg-runs.js), controlChatId?(),
//        tgCall?(method, params), now?, settleMs?, presenceMs? })
function init(options = {}) {
  deps = options;
  lastSign = 0;
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
}

const now = () => (deps.now ? deps.now() : Date.now());
const clip = (s, n) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

function hubState() {
  const st = deps.state.get();
  if (!st.hub || typeof st.hub !== 'object') st.hub = {};
  for (const k of ['seen', 'stopped', 'working', 'asked']) if (!st.hub[k] || typeof st.hub[k] !== 'object') st.hub[k] = {};
  return st.hub;
}
function save() { try { deps.state.save(); } catch (err) { console.error('[tg-hub] save failed:', err.message); } }

// ---------------------------------------------------------------------------
// Presence
// ---------------------------------------------------------------------------

// The Map's live feed (agent/horst-trace.js): a page coming back lights the Mini App box.
function touch() {
  if (!present()) require('./agent/horst-trace').hop('miniapp', null, 'miniapp', 'presence');
  lastSign = now();
}
function away() { lastSign = 0; }
function present() { return lastSign > 0 && now() - lastSign < (deps.presenceMs ?? PRESENCE_MS); }

// ---------------------------------------------------------------------------
// Sessions and runs
// ---------------------------------------------------------------------------

const mgr = () => deps.cliSessionManager || null;
function settingsOf(s) { try { return (s && s.getSettings && s.getSettings()) || {}; } catch { return {}; } }
const roleOf = (s) => settingsOf(s).orchestration || null;
const isAgent = (s) => !!s && !s.hidden && typeof s.state === 'string' && !!s.sessId && s.running !== false && s.status !== 'exited';

function bySessId(sessId) {
  const m = mgr();
  try { return (m && m.getBySessId && m.getBySessId(sessId)) || null; } catch { return null; }
}

function byTab(tabId) {
  const m = mgr();
  try { return (tabId && m && m.get && m.get(tabId)) || null; } catch { return null; }
}

// The plain agent sessions: own Agent SDK sessions, not a run's, not hidden, not remote.
function plainSessions() {
  const m = mgr();
  const out = [];
  if (!m || !m.sessions) return out;
  for (const [tabId, s] of m.sessions) {
    if (!isAgent(s) || roleOf(s)) continue;
    out.push({ tabId, s });
  }
  return out;
}

const appOf = (tabId, s) => {
  const m = /^app-(.+)$/.exec(String(tabId || ''));
  return (m && m[1]) || settingsOf(s).app || null;
};

// The hub key of a session or a run.
const sessionKey = (sessId) => `s:${sessId}`;
const runKey = (runId) => `r:${runId}`;

// The key an ask belongs to: its run (a run's member, or a remote ask a run
// requested), else its plain session; null for anything else.
function keyOfAsk(p) {
  if (!p) return null;
  const runId = deps.runs && deps.runs.askRun ? deps.runs.askRun(p) : null;
  if (runId) return runKey(runId);
  if (p.host || p.remote) return null;                 // a relayed ask of no run: the remote list
  const s = byTab((p.ctx && p.ctx.tabId) || (p.message && p.message.tabId) || p.tabId);
  return isAgent(s) && !roleOf(s) ? sessionKey(s.sessId) : null;
}

function questionCounts() {
  const counts = new Map();
  const pq = deps.pendingQuestions;
  if (pq) for (const [, p] of pq) { const k = keyOfAsk(p); if (k) counts.set(k, (counts.get(k) || 0) + 1); }
  return counts;
}

function voiceOf(sessId) {
  const v = deps.voice ? deps.voice() : null;
  if (!sessId || !v || typeof v.state !== 'function') return { voice: 'unavailable', last: null, at: null };
  let st = null;
  try { st = v.state(sessId); } catch { st = null; }
  if (!st) return { voice: 'unavailable', last: null, at: null };
  const lane = Array.isArray(st.lane) ? st.lane : [];
  let e = null;
  for (let i = lane.length - 1; i >= 0; i--) if (LANE_KINDS.has(lane[i] && lane[i].kind)) { e = lane[i]; break; }
  return {
    voice: st.available === false ? 'unavailable' : (st.mode || 'off'),
    reason: st.available === false ? st.reason || null : null,
    last: e ? { kind: e.kind, text: clip(e.text, 160), at: e.at || null } : null,
  };
}

const sessionState = (s) => (BUSY.has(s.state) ? s.state : 'idle');

async function liveRuns() {
  const r = deps.runs;
  if (!r || !r.enabled || !r.enabled()) return [];
  try { return await r.listRuns(); } catch { return []; }
}

async function describe(runId) {
  try { return (await deps.runs.describe(runId)) || null; } catch { return null; }
}

// The hub's list: newest need first (a question, a finished session, busy, then by recency).
async function list() {
  const hub = hubState();
  const counts = questionCounts();
  const items = [];
  const finished = (key, state) => state === 'idle' && (hub.stopped[key] || 0) > (hub.seen[key] || 0);

  for (const { tabId, s } of plainSessions()) {
    const key = sessionKey(s.sessId);
    const state = sessionState(s);
    const v = voiceOf(s.sessId);
    const set = settingsOf(s);
    items.push({
      key, kind: 'session', sessId: s.sessId, tabId, runId: null, app: appOf(tabId, s),
      title: clip(set.name || s.title || appOf(tabId, s) || tabId, 80), state, ...v,
      question: counts.get(key) || 0, finished: finished(key, state), stoppedAt: hub.stopped[key] || null,
    });
  }

  for (const r of await liveRuns()) {
    const d = await describe(r.runId);
    if (!d) continue;
    const phase = deps.runs.phaseOf(d);
    if (phase === 'ended') continue;
    const key = runKey(r.runId);
    const tabId = deps.runs.orchestratorTabOf(r.runId, d);
    const orch = byTab(tabId);
    const sessId = (orch && orch.sessId) || null;
    const v = sessId ? voiceOf(sessId) : { voice: 'off', last: null };
    const state = phase === 'idle' && !deps.runs.trulyIdle(d) ? 'busy' : phase;
    const workers = (d.workers || []).filter((w) => !w.closed);
    items.push({
      key, kind: 'run', sessId, tabId: tabId || null, runId: r.runId, app: null,
      title: clip(r.title || d.title || r.name || d.orchestrator || r.runId, 80), state, ...v,
      question: counts.get(key) || 0, finished: finished(key, state), stoppedAt: hub.stopped[key] || null,
      followed: !!(deps.runs.followOf && deps.runs.followOf(r.runId)),
      workers: { total: workers.length, busy: workers.filter((w) => w.running && BUSY.has(w.state)).length },
    });
  }

  const rank = (i) => (i.question ? 0 : i.finished ? 1 : BUSY.has(i.state) ? 2 : 3);
  const recency = (i) => Math.max((i.last && i.last.at) || 0, i.stoppedAt || 0);
  items.sort((a, b) => rank(a) - rank(b) || recency(b) - recency(a) || a.title.localeCompare(b.title));
  const listed = new Set(items.filter((i) => i.runId).map((i) => i.runId));
  const remote = deps.runs && deps.runs.remoteSessions ? deps.runs.remoteSessions(listed) : [];
  return { sessions: items, remote };
}

// The owner looked at a session (opened it, or it is in view): its "finished" badge clears.
function seen(key) {
  if (typeof key !== 'string' || !/^[sr]:[A-Za-z0-9._:-]{1,100}$/.test(key)) return false;
  hubState().seen[key] = now();
  save();
  return true;
}

// ---------------------------------------------------------------------------
// Stopped work: busy → idle, held SETTLE_MS
// ---------------------------------------------------------------------------

// The key a session belongs to, and whether that key is at work now.
function keyOfSession(s) {
  const o = roleOf(s);
  if (o && o.runId) return runKey(o.runId);
  return isAgent(s) ? sessionKey(s.sessId) : null;
}

async function workingNow(key) {
  if (key.startsWith('s:')) {
    const s = bySessId(key.slice(2));
    if (!isAgent(s)) return null;                         // gone: neither
    return BUSY.has(s.state);
  }
  const d = await describe(key.slice(2));
  if (!d) return null;
  const phase = deps.runs.phaseOf(d);
  if (phase === 'paused' || phase === 'ended' || phase === 'exited' || phase === 'pausing') return null;
  return !deps.runs.trulyIdle(d);
}

async function poke(key) {
  if (!key) return;
  const hub = hubState();
  const w = await workingNow(key);
  if (w === true) {
    if (timers.has(key)) { clearTimeout(timers.get(key)); timers.delete(key); }
    if (!hub.working[key]) { hub.working[key] = now(); save(); }
    return;
  }
  if (w === null) {
    if (timers.has(key)) { clearTimeout(timers.get(key)); timers.delete(key); }
    if (hub.working[key]) { delete hub.working[key]; save(); }
    return;
  }
  if (!hub.working[key] || timers.has(key)) return;
  const settle = deps.settleMs ?? SETTLE_MS;
  const t = setTimeout(() => { timers.delete(key); confirmStop(key).catch((e) => console.error('[tg-hub] stop:', e.message)); }, settle);
  if (t.unref) t.unref();
  timers.set(key, t);
}

async function confirmStop(key) {
  const hub = hubState();
  if (!hub.working[key] || (await workingNow(key)) !== false) return;
  delete hub.working[key];
  hub.stopped[key] = now();
  save();
  await announce(key, 'stopped');
}

// ---------------------------------------------------------------------------
// Telegram
// ---------------------------------------------------------------------------

function openUrl(key, sessId) {
  const base = miniAppAuth.miniAppUrl(MINIAPP_PATH);
  if (!base) return null;
  if (key.startsWith('r:')) return `${base}?run=${encodeURIComponent(key.slice(2))}`;
  return `${base}?voice=${encodeURIComponent(sessId || key.slice(2))}`;
}

async function tg(method, params) {
  try { return await (deps.tgCall ? deps.tgCall(method, params) : telegram.call(KEY, method, params)); } catch (err) { return { ok: false, description: err.message }; }
}

async function titleOfKey(key) {
  if (key.startsWith('s:')) {
    const s = bySessId(key.slice(2));
    const set = settingsOf(s);
    return clip((s && (set.name || s.title || appOf(s.tabId, s))) || 'A session', 80);
  }
  const d = await describe(key.slice(2));
  return clip((d && (d.title || d.name || d.orchestrator)) || `Run ${key.slice(2)}`, 80);
}

// One message for one event, only while no Mini App is open, never for a run
// the chat follows (its card and pushes are platform-tg-runs.js).
async function announce(key, kind, { question = '' } = {}) {
  const trace = require('./agent/horst-trace');
  if (present()) { trace.hop(key, null, 'miniapp', `hub.${kind}`); return false; }
  if (key.startsWith('r:') && deps.runs && deps.runs.followOf && deps.runs.followOf(key.slice(2))) return false;
  const chatId = deps.controlChatId ? deps.controlChatId() : null;
  if (chatId == null) return false;
  const title = await titleOfKey(key);
  const text = kind === 'question'
    ? `❓ ${title} asks: ${clip(question, 300) || 'a question'}`
    : `✅ ${title} has finished — waiting for you.`;
  const url = openUrl(key, key.startsWith('s:') ? key.slice(2) : null);
  trace.hop(key, 'session', 'tg:out', `hub.${kind}`);
  await tg('sendMessage', {
    chat_id: chatId, text: text.slice(0, TEXT_CAP),
    ...(url ? { reply_markup: { inline_keyboard: [[{ text: 'Open', web_app: { url } }]] } } : {}),
  });
  return true;
}

function firstQuestion(p, msg) {
  const qs = (p && (p.questions || (p.formData && p.formData.questions)))
    || (msg && Array.isArray(msg.forms) && msg.forms[0] && (msg.forms[0].questions || (msg.forms[0].formData && msg.forms[0].formData.questions)))
    || [];
  const q = Array.isArray(qs) ? qs[0] : null;
  return q ? String(q.question || q.header || '') : '';
}

async function onQuestion(msg) {
  const p = (deps.pendingQuestions && deps.pendingQuestions.get(msg.askId)) || { ctx: { tabId: msg.tabId }, host: msg.host, remote: msg.remote };
  const key = keyOfAsk(p);
  if (!key) return;
  const hub = hubState();
  if (hub.asked[msg.askId]) return;                    // one message per ask, also across a restart
  for (const [id, at] of Object.entries(hub.asked)) if (!(at > now() - ASKED_KEEP_MS)) delete hub.asked[id];
  hub.asked[msg.askId] = now();
  save();
  await announce(key, 'question', { question: firstQuestion(p, msg) });
}

// The broadcast tap: questions, and every state change that may start or end a stretch of work.
function handleBroadcast(msg) {
  try {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'ask:question' && msg.askId) {
      onQuestion(msg).catch((e) => console.error('[tg-hub] question:', e.message));
    } else if (msg.type === 'sdk:event' && msg.ev && msg.ev.platform && msg.ev.platform.kind === 'status') {
      const s = bySessId(msg.sessId);
      if (s) poke(keyOfSession(s)).catch((e) => console.error('[tg-hub] poke:', e.message));
    } else if (msg.type === 'orchestration:run' && msg.runId) {
      poke(runKey(msg.runId)).catch((e) => console.error('[tg-hub] poke:', e.message));
    }
  } catch (err) {
    console.error('[tg-hub] broadcast:', err.message);
  }
}

// Tests: wait for the timers armed so far to fire (settleMs 0) and their work to end.
async function _settled() { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); }

module.exports = {
  init, list, seen, touch, away, present, handleBroadcast, poke, announce, openUrl,
  PRESENCE_MS, SETTLE_MS, _settled,
};
