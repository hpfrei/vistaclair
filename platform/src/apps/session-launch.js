// The `session.launch` kind (docs/horst-surfaces.md "Voice session card"): the
// owner asks Horst, in the Horst tab or the Telegram control chat, for a VOICE
// session on an installed app. Horst only chooses the app (and a model); the
// `request` is the owner's own words of the turn that staged it, set by code
// (stage), never model text. The card is ceiling-pinned to propose; only the
// owner's approval launches. capabilities/apps.js declares the kind and
// delegates here.
//
//   executor  launches ONE simple Agent SDK session through the dashboard's
//             launcher (launchChangeSession: the app's standard prompt, no
//             task), turns the voice middleman on in text mode and hands it
//             the request with ctx.voice.text — the middleman pre-processes
//             the owner's words ("makes sure it makes sense") before they
//             reach the session. The Mini App attaches as its audio client.
//   approval  Mini App (one tap grants the microphone and unlocks audio), the
//             Horst tab; Telegram's callback only when there is no Mini App.
//   view      the Mini App's launch API (platform-tg-session.js).

const path = require('path');

const KIND = 'session.launch';
const REQUEST_CAP = 4000;          // the voice middleman's typed-text cap (docs/voice-clients.md)
const APP_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MODEL_RE = /^[A-Za-z0-9._-]{1,80}(\[1m\])?$/;
const OWNER_SURFACES = new Set(['ui', 'telegram']);
const VIA = 'telegram-launch';     // the `via` of the request's first text()
const PAYLOAD_KEYS = new Set(['app', 'mode', 'model', 'request', 'voice', 'origin']);

// init({ launchChangeSession(app, params), voice (ctx.voice, or () => it), appendMessage(conversationId, text),
//        sendControlMessage(chatId, text), controlChatId(), miniAppLaunchUrl?(id) → url|null, appManager?, cliSessionManager })
let deps = {};
function init(options = {}) { deps = options; }

// The Mini App's launch view for one proposal, or null without a public URL.
function miniAppLaunchUrl(id) {
  if (deps.miniAppLaunchUrl) return deps.miniAppLaunchUrl(id);
  let base = null;
  try { base = require('./platform-tg-session').miniAppUrl(); } catch { return null; }
  return base ? `${base}?launch=${encodeURIComponent(id)}` : null;
}

const isPlain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const tgLimit = () => require('./governance/horst-cards').TEXT_BODY_LIMIT;
const governance = () => require('./governance/horst-governance');
const appManager = () => deps.appManager || require('./app-manager');
const voiceApi = () => (typeof deps.voice === 'function' ? deps.voice() : deps.voice) || null;

function checkPayload(p) {
  if (!isPlain(p)) throw new Error('payload must be an object');
  for (const k of Object.keys(p)) if (!PAYLOAD_KEYS.has(k)) throw new Error(`unknown field "${k}"`);
  if (typeof p.app !== 'string' || !APP_RE.test(p.app)) throw new Error('app must be an app name');
  if (!appManager().readManifest(p.app)) throw new Error(`unknown app "${p.app}": only an installed app gets a session`);
  if (p.mode !== 'simple') throw new Error('mode must be "simple"');
  if (p.model != null && (typeof p.model !== 'string' || !MODEL_RE.test(p.model))) throw new Error('bad model name');
  if (typeof p.request !== 'string' || !p.request.trim()) throw new Error('request must be the owner\'s words (non-empty text)');
  if (p.request.length > REQUEST_CAP) throw new Error(`request is ${p.request.length} characters; the limit is ${REQUEST_CAP}`);
  if (p.voice !== true) throw new Error('voice must be true');
  const o = p.origin;
  if (!isPlain(o) || o.kind !== 'horst') throw new Error('origin.kind must be "horst"');
  for (const k of Object.keys(o)) if (!['kind', 'conversationId', 'chatId'].includes(k)) throw new Error(`unknown field "origin.${k}"`);
  if (typeof o.conversationId !== 'string' || !o.conversationId || o.conversationId.length > 200) throw new Error('origin.conversationId must be the staging conversation');
  if (o.chatId != null && !['string', 'number'].includes(typeof o.chatId)) throw new Error('origin.chatId must be a chat id');
}

// The payload of one staged marker. `args` is what Horst wrote (app, mode?,
// model?: anything else, a `request` included, is dropped); `turn` is what code
// knows of the turn: { surface, conversationId, chatId?, userText }.
function stage(args, turn) {
  if (!turn || !OWNER_SURFACES.has(turn.surface)) {
    throw new Error('a voice session is staged only from the owner\'s own chat (the Horst tab or the Telegram control chat)');
  }
  const a = isPlain(args) ? args : {};
  if (a.mode != null && a.mode !== 'simple') throw new Error('mode must be "simple"');
  const request = String(turn.userText || '').trim();
  if (!request) throw new Error('the owner\'s message of this turn is empty: nothing to hand to the session');
  const payload = {
    app: typeof a.app === 'string' ? a.app.trim() : a.app,
    mode: 'simple',
    model: a.model == null || a.model === '' ? null : a.model,
    request,
    voice: true,
    origin: { kind: 'horst', conversationId: String(turn.conversationId || ''), ...(turn.chatId != null ? { chatId: turn.chatId } : {}) },
  };
  checkPayload(payload);
  return payload;
}

const describe = (p) => `Start a voice session on app "${p.app}" — ${p.request.length > 60 ? `${p.request.slice(0, 57)}…` : p.request}`;

function card(p) {
  const long = p.request.length > tgLimit();
  return {
    render: 'generic',
    icon: '🎧',
    title: `Voice session on "${p.app}"`,
    subtitle: 'Agent SDK session with the voice middleman',
    fields: [
      { label: 'App', kind: 'text', value: p.app },
      { label: 'Mode', kind: 'text', value: 'simple · voice' },
      { label: 'Model', kind: 'text', value: p.model || '' },
      { label: 'Your request', kind: 'code', value: p.request, chars: p.request.length, verbatim: true },
    ],
    warn: long ? `The request is longer than a Telegram card shows (${tgLimit()} characters): open it in the Mini App, where it is shown in full.` : null,
    footer: 'Approving starts the app\'s standard session with no task. Your words above go in through the voice middleman, which checks they make sense before the session gets them; Horst writes nothing into it.',
  };
}

// The Mini App is where a voice session is approved (one tap also grants the
// microphone and unlocks audio). Telegram's own callback only without one.
function approveFrom(proposal, via) {
  if (via === 'miniapp' || via === 'ui' || via === 'ui-full') return null;
  if (via === 'telegram') {
    const id = proposal && proposal.id;
    return miniAppLaunchUrl(id)
      ? 'Open the card\'s 🎧 Open button: a voice session is started in the Mini App, where one tap also grants the microphone.'
      : null;
  }
  return `A voice session is started only from the Mini App or the Horst tab, not via "${via}".`;
}

// Where an owner is told how it went: the staging conversation, and for a
// Telegram turn the control chat.
async function reportBack(p, text) {
  const o = (p && p.origin) || {};
  try { if (o.conversationId && deps.appendMessage) deps.appendMessage(o.conversationId, text); } catch {}
  try {
    const chat = o.chatId != null ? o.chatId : null;
    const control = deps.controlChatId ? deps.controlChatId() : null;
    if (chat != null && control != null && String(chat) === String(control) && deps.sendControlMessage) await deps.sendControlMessage(chat, text);
  } catch {}
}

async function launch(p) {
  const voice = voiceApi();
  if (!voice || typeof voice.on !== 'function' || typeof voice.text !== 'function') throw new Error('the voice middleman is not available on this core');
  if (typeof deps.launchChangeSession !== 'function') throw new Error('the session launcher is not available');
  const am = appManager();
  if (!am.readManifest(p.app)) throw new Error(`app "${p.app}" is no longer installed`);
  // A doc-less app first opens its APP.md recreate session (launchChangeSession
  // chains the real one after it): the voice would attach to the wrong one.
  const hasContent = (am.listAppFiles(p.app) || []).some((f) => f !== 'manifest.json');
  if (hasContent && !require('fs').existsSync(path.join(am.APPS_DIR, p.app, 'APP.md'))) {
    throw new Error(`"${p.app}" has no APP.md yet: run a change session on it once (it recreates the file first), then ask again`);
  }
  const tabId = `app-${p.app}`;
  const live = deps.cliSessionManager && deps.cliSessionManager.get && deps.cliSessionManager.get(tabId);
  if (live) throw new Error(`a session is already open on "${p.app}" (tab ${tabId}): close it, or talk to it there`);
  const res = await deps.launchChangeSession(p.app, { mode: 'simple', ...(p.model ? { model: p.model } : {}) });
  if (!res || res.cancelled) throw new Error('not started: API-key billing was declined');
  if (res.hidden) throw new Error('the session opened hidden: no voice');
  if (res.engine !== 'sdk') throw new Error('the session opened as a terminal (no Claude sign-in for the Agent SDK): voice needs an Agent SDK session');
  const session = deps.cliSessionManager && deps.cliSessionManager.get && deps.cliSessionManager.get(res.tabId || tabId);
  const sessId = session && session.sessId;
  if (!sessId) throw new Error('the session did not report its id');
  const on = voice.on(sessId, null);   // text mode: the Mini App attaches as the audio client
  if (!on || !on.ok) throw new Error(`the voice middleman did not start: ${(on && on.error) || 'unknown reason'} (the session on tab ${res.tabId || tabId} is open)`);
  await voice.text(sessId, p.request, { via: VIA });
  return { ok: true, session: { tabId: res.tabId || tabId, sessId }, summary: `Voice session on "${p.app}" started (tab ${res.tabId || tabId})` };
}

async function execute(p) {
  try {
    const r = await launch(p);
    reportBack(p, `🎧 Voice session started on "${p.app}" (tab ${r.session.tabId}); your request went in through the voice middleman.`);
    return r;
  } catch (err) {
    await reportBack(p, `❌ The voice session on "${p.app}" did not start: ${err.message}`);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// The Mini App's launch view (platform-tg-session.js mounts the routes)
// ---------------------------------------------------------------------------

function view(proposalId) {
  const p = governance().getProposal(String(proposalId || ''));
  if (!p || p.kind !== KIND) return null;
  const s = p.result && p.result.session;
  return {
    id: p.id,
    version: governance().payloadVersion(p),
    status: p.status,
    payload: { app: p.payload.app, mode: p.payload.mode, model: p.payload.model || null, request: p.payload.request },
    result: s ? { tabId: s.tabId, sessId: s.sessId } : null,
    ...(p.error ? { error: String(p.error) } : {}),
  };
}

// → { code, body }. `decide` is platform-horst's decideProposal (also closes the Telegram card).
async function approveFromMiniApp(proposalId, version, decide) {
  const v = view(proposalId);
  if (!v) return { code: 404, body: { error: 'unknown launch' } };
  try {
    const out = await decide(v.id, 'approve', 'miniapp', { version: version ?? null });
    return { code: 200, body: { ok: out.status === 'executed', status: out.status, ...(out.error ? { error: String(out.error) } : {}) } };
  } catch (err) {
    return { code: err && err.code === 'STALE_VERSION' ? 409 : 400, body: { ok: false, error: err.message } };
  }
}

module.exports = {
  KIND, REQUEST_CAP, VIA, init, miniAppLaunchUrl, checkPayload, stage, describe, card, approveFrom, execute, view, approveFromMiniApp,
};
