// Text fallback of the voice middleman (docs/horst-surfaces.md "Voice text
// fallback", docs/voice-clients.md "Text mode"): while no Mini App listens to a
// session, core hands each line of the middleman to the ONE `ctx.voice.onTextOut`
// consumer — this module posts it to the control chat as plain text, no TTS and
// no buttons ("only output the text of the audio instead, same text though, just
// not tts-ed"), and a Telegram TEXT reply to such a message goes back into that
// session through the middleman (`ctx.voice.text`, via 'telegram'). No voice
// messages out, no voice-note replies in.
//
// message → session map: <dir>/voice-tg.json, written atomically, entries kept
// 24 hours, so a reply still routes after a restart.

const fs = require('fs');
const path = require('path');

const KEEP_MS = 24 * 3600 * 1000;
const TEXT_CAP = 3900;           // Telegram's message limit is 4096
const MAX_ENTRIES = 500;

let deps = {};
let state = null;
let unsubscribe = null;

// init({ dir, voice (ctx.voice or () => it), controlChatId(), telegram: { call(method, params) },
//        isOwnerAct?(chat, from), appOf?(tabId) → name|null, now? })
function init(options = {}) {
  deps = options;
  state = null;
  if (unsubscribe) { try { unsubscribe(); } catch {} unsubscribe = null; }
  const voice = voiceApi();
  if (voice && typeof voice.onTextOut === 'function') {
    const off = voice.onTextOut((line) => post(line));
    unsubscribe = typeof off === 'function' ? off : null;
  }
}

const now = () => (deps.now ? deps.now() : Date.now());
const voiceApi = () => (typeof deps.voice === 'function' ? deps.voice() : deps.voice) || null;
const statePath = () => path.join(deps.dir, 'voice-tg.json');

function load() {
  if (state) return state;
  try { state = JSON.parse(fs.readFileSync(statePath(), 'utf8')); } catch { state = null; }
  if (!state || typeof state !== 'object') state = {};
  if (!state.messages || typeof state.messages !== 'object') state.messages = {};
  return state;
}

function prune() {
  const m = load().messages;
  const cutoff = now() - KEEP_MS;
  const keys = Object.keys(m);
  for (const k of keys) if (!(m[k].at > cutoff)) delete m[k];
  const rest = Object.keys(m);
  if (rest.length > MAX_ENTRIES) {
    rest.sort((a, b) => m[a].at - m[b].at).slice(0, rest.length - MAX_ENTRIES).forEach((k) => delete m[k]);
  }
}

function save() {
  if (!deps.dir) return;
  try {
    prune();
    const tmp = `${statePath()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(load()));
    fs.renameSync(tmp, statePath());
  } catch (err) {
    console.warn('[horst-voice-tg] state write failed:', err.message);
  }
}

function appName(line) {
  let name = null;
  try { if (deps.appOf) name = deps.appOf(line.tabId); } catch {}
  if (!name && typeof line.tabId === 'string') { const m = /^app-(.+)$/.exec(line.tabId); if (m) name = m[1]; }
  return name || line.tabId || 'session';
}

// One line of the middleman → the control chat. Never throws (core logs a throwing consumer, but a
// failed post must not look like a failed middleman).
async function post(line) {
  try {
    if (!line || !line.sessId || !line.text) return;
    const chatId = deps.controlChatId ? deps.controlChatId() : null;
    if (chatId == null) return;
    const prefix = `🎧 ${appName(line)}${line.kind === 'ask' ? ' asks' : ''} · `;
    const text = `${prefix}${String(line.text)}`.slice(0, TEXT_CAP);
    const sent = await deps.telegram.call('sendMessage', { chat_id: chatId, text });
    const id = sent && sent.ok && sent.result ? sent.result.message_id : null;
    if (id == null) return;
    load().messages[`${chatId}:${id}`] = { sessId: String(line.sessId), at: now() };
    save();
  } catch (err) {
    console.warn('[horst-voice-tg] post failed:', err.message);
  }
}

// A reply (reply_to) to one of those messages. → null when it is not one of ours (the caller goes on to
// the next route), else { ok, text } for the chat. `msg` is the inbound message (chat, from, text, …).
async function replyFromTelegram(msg) {
  const rt = msg && msg.reply_to_message;
  const chatId = msg && msg.chat && msg.chat.id;
  if (!rt || chatId == null) return null;
  if (deps.isOwnerAct && !deps.isOwnerAct(msg.chat, msg.from)) return null;
  const key = `${chatId}:${rt.message_id}`;
  const entry = load().messages[key];
  if (!entry || !(entry.at > now() - KEEP_MS)) return null;
  const text = String(msg.text || '').trim();
  // Not a text reply (a voice note, a picture, a file): never passed into the session.
  if (!text) return { ok: false, text: 'Reply with text: voice notes and files are not passed into the session.' };
  const voice = voiceApi();
  if (!voice || typeof voice.text !== 'function') return { ok: false, text: 'The voice middleman is not available.' };
  try {
    await voice.text(entry.sessId, text, { via: 'telegram' });
    return { ok: true, text: '→ Sent to the session.' };
  } catch (err) {
    return { ok: false, text: `Not sent: ${err && err.message ? err.message : err}` };
  }
}

module.exports = { init, post, replyFromTelegram, KEEP_MS, _state: () => load() };
