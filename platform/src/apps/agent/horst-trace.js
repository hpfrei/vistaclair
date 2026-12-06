// Live hops for the Horst Map (docs/horst-surfaces.md, "Map"): each step of a
// real path — a Telegram message reaching the router, a turn calling
// platform_call, a card approved, a session started, a voice line heard — as
// { seq, trace, from, to, kind, at }. `from` / `to` are Map box ids
// (public/horst/horst-map-data.js); `trace` groups the steps of one path (a
// conversation, a job, a session); `kind` names the step. Ids only: never
// message text, prompts, mail content or secrets.
//
// Cost: every hop goes into a small ring (for the catch-up after a hidden
// tab); it is broadcast as `horst:hop` only while a Map viewer is watching
// (POST /pro/horst/api/map/watch every 20 s, WATCH_MS lease). No viewer: one
// array push. A leaf: requires nothing of Horst, so every module may emit.
'use strict';

const RING_MAX = 500;
const WATCH_MS = 45_000;
const VIEWERS_MAX = 32;
const NODE_RE = /^[a-z][\w:.-]{0,47}$/i;
const ID_RE = /^[\w:.@-]{1,80}$/;

let broadcaster = null;
let clock = () => Date.now();
let seq = 0;
const ring = [];
const viewers = new Map(); // viewer id → lease end

function init({ broadcaster: bc, now } = {}) {
  if (bc) broadcaster = bc;
  if (typeof now === 'function') clock = now;
}

function watch(viewer = 'default', { stop = false } = {}) {
  const id = ID_RE.test(String(viewer)) ? String(viewer) : 'default';
  if (stop) viewers.delete(id);
  else {
    viewers.set(id, clock() + WATCH_MS);
    if (viewers.size > VIEWERS_MAX) viewers.delete(viewers.keys().next().value);
  }
  return { seq, watchMs: WATCH_MS };
}

function watching() {
  const t = clock();
  for (const [id, until] of viewers) if (until <= t) viewers.delete(id);
  return viewers.size > 0;
}

// An id as the trace: kept when id-shaped, else a short stable digest, so a
// caller can never smuggle text into the feed.
function safeId(x) {
  const s = String(x ?? '');
  if (ID_RE.test(s)) return s;
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return `t${(h >>> 0).toString(36)}`;
}

// One step. A `from` of null lights `to` up without a line. Never throws.
function hop(trace, from, to, kind) {
  try {
    if (typeof to !== 'string' || !NODE_RE.test(to)) return null;
    if (from != null && (typeof from !== 'string' || !NODE_RE.test(from))) return null;
    const entry = {
      seq: ++seq, trace: safeId(trace), from: from || null, to,
      kind: NODE_RE.test(String(kind || '')) ? String(kind) : 'step', at: clock(),
    };
    ring.push(entry);
    if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
    if (broadcaster && watching()) broadcaster.broadcast({ type: 'horst:hop', hop: entry });
    return entry;
  } catch { return null; }
}

// Consecutive hops along `nodes`.
function path(trace, nodes, kind) {
  for (let i = 1; i < nodes.length; i++) hop(trace, nodes[i - 1], nodes[i], kind);
}

// The ring after `after` (the catch-up of a Map that was hidden).
function since(after = 0, limit = RING_MAX) {
  const a = Number(after) || 0;
  const hops = ring.filter((h) => h.seq > a);
  return { seq, hops: hops.slice(-Math.max(1, Math.min(RING_MAX, Number(limit) || RING_MAX))), missed: Math.max(0, (ring[0]?.seq ?? seq + 1) - a - 1) };
}

// --- what the Map data says ------------------------------------------------

let mapData = null;
function data() {
  if (!mapData) {
    try { mapData = require('../../../public/horst/horst-map-data.js'); } catch { mapData = { NODES: [], AFTER_EXECUTE: {} }; }
  }
  return mapData;
}

let toolIndex = null;
// The box a chat tool call travels to: the box whose `tools` names it; an app's
// own tool → a job tool is staged (`t:jobs`), anything else is a read.
function toolNode(app, tool, { job = false } = {}) {
  if (!toolIndex) {
    toolIndex = new Map();
    for (const n of data().NODES) for (const t of n.tools || []) toolIndex.set(t, n.id);
  }
  if (app === '__platform__' && toolIndex.has(tool)) return toolIndex.get(tool);
  return job ? 't:jobs' : 't:read';
}

// --- the broadcast tap: proposals and the voice middleman -------------------
// Proposals already broadcast `horst:proposal` on every change, and the voice
// middleman (core, src/voice) broadcasts `voice:lane` for each line it records;
// both are read here off `broadcaster.onBroadcast` (a seam member), so neither
// governance nor core needs to know about the Map.

const seen = new Map(); // proposal id → last status hopped
const SEEN_MAX = 600;

// Where a fresh proposal came from, as a Map box.
function proposalFrom(p) {
  const origin = p.origin || '';
  const source = String(p.source || '');
  if (origin === 'chat') {
    if (p.kind === 'platform.call') return 'quote';
    if (p.kind === 'app.tool.job') return 't:jobs';
    return 'parse';
  }
  if (origin === 'triage') return 'run:triage';
  if (origin === 'mission') return 'run:heartbeat';
  if (source.startsWith('app:crashloop')) return 'run:app-triage';
  if (source.startsWith('model-review')) return 'run:model-review';
  if (source.startsWith('cron:failed')) return 'run:cron-retry';
  if (source.startsWith('job:failed')) return 'run:job-retry';
  if (source.startsWith('email:sync:failed')) return 'run:mail-reconnect';
  if (p.app) return 'ctx.governance';
  return null;
}

function proposalTrace(p) {
  return p.payload?.conversationId || p.payload?.origin?.conversationId || p.id;
}

function onProposal(p) {
  if (!p || !p.id || !p.status) return;
  const before = seen.get(p.id);
  if (before === p.status) return;
  seen.set(p.id, p.status);
  if (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value);
  const t = proposalTrace(p);
  const kind = `proposal.${p.status}`;
  if (p.status === 'pending' && !before) {
    const from = proposalFrom(p);
    // a marker's proposal is hopped by createChatProposals, under its conversation
    if (from !== 'parse') hop(t, from, 'approvals', kind);
  } else if (p.status === 'approved' || (p.status === 'executed' && before !== 'approved')) {
    path(t, ['approvals', 'you', 'done'], kind);
    if (p.status === 'executed') afterExecute(t, p.kind);
  } else if (p.status === 'executed') {
    afterExecute(t, p.kind);
  } else if (p.status === 'denied') {
    hop(t, 'approvals', 'you', kind);
  }
}

function afterExecute(t, kind) {
  const next = data().AFTER_EXECUTE?.[kind];
  if (next) hop(t, 'done', next, 'executed');
}

const VOICE_HOPS = {
  heard: ['miniapp', 'middleman'],
  sent: ['middleman', 'session'],
  answered: ['middleman', 'session'],
  said: ['middleman', 'miniapp'],
  asked: ['middleman', 'miniapp'],
};

function onVoiceLane(sessId, entry) {
  let step = VOICE_HOPS[entry?.kind];
  // session.launch hands the owner's request in as typed text (session-launch.js)
  if (entry?.kind === 'heard' && entry.via === 'telegram-launch') step = ['session', 'middleman'];
  if (step) hop(sessId || 'voice', step[0], step[1], `voice.${entry.kind}`);
}

function observe(msg) {
  if (!msg || typeof msg.type !== 'string') return;
  if (msg.type === 'horst:proposal') onProposal(msg.proposal);
  else if (msg.type === 'voice:lane') onVoiceLane(msg.sessId, msg.entry);
}

function _reset() {
  seq = 0; ring.length = 0; viewers.clear(); seen.clear();
  broadcaster = null; clock = () => Date.now(); toolIndex = null;
}

module.exports = {
  init, watch, watching, hop, path, since, toolNode, observe, proposalFrom,
  RING_MAX, WATCH_MS, _reset,
};
