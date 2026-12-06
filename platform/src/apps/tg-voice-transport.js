// The Telegram Mini App as a voice client of core's voice middleman
// (docs/miniapp-voice.md): the platform half of the transport, mounted by
// platform-tg-session.js under /pro/tg-session/api/voice/*, owner-only through
// the Mini App's initData bearer like every route there.
//
//   POST voice/ticket {sessId}       → { k, exp }: the stream's ticket (below)
//   GET  voice/stream?sessId=&k=     SSE: one voice client { id, deliver } while open
//   POST voice/on|off|bargein {sessId}
//   POST voice/text {sessId, text}   → ctx.voice.text(…, { via: 'telegram-miniapp' })
//   POST voice/utterance?sessId=&language=   raw audio/* or video/* (iOS: audio/mp4), ≤ 25 MB
//
// EventSource cannot send the bearer header, so the stream takes a ticket
// instead (the Files pattern of platform-miniapp.js): `<exp>.<hmac>` over
// `<sessId>.<exp>` with a per-process key, minted by an authed POST, valid
// for TICKET_TTL_MS and for that session only. It is checked when the stream
// opens; an EventSource that reconnects after it expired gets 401 and the
// page mints a new one.
//
// Each open stream is ONE client with a random id: on open it attaches
// (ctx.voice.attach — the latest client takes the audio), on close it
// detaches (that session falls back to text mode, docs/voice-clients.md).
// Voice off when the stream opens: the stream stays open with the session's
// state, and `voice/on` turns voice on with that stream as the client.
const crypto = require('crypto');
const path = require('path');
const express = require('express');

const TICKET_TTL_MS = 2 * 60 * 1000;
const KEEPALIVE_MS = 15 * 1000;
const AUDIO_MAX = 25 * 1024 * 1024;          // the transcription providers' cap (core session-uploads.js)
const BACKLOG_MAX = 16 * 1024 * 1024;        // a stream that falls this far behind is closed
const SESS_RE = /^[A-Za-z0-9._:-]{1,100}$/;
const LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;
const VIA = 'telegram-miniapp';

const TICKET_KEY = crypto.randomBytes(32);
const sign = (sessId, exp) => crypto.createHmac('sha256', TICKET_KEY).update(`${sessId}.${exp}`).digest('base64url');

function ticketFor(sessId, now = Date.now()) {
  const exp = Math.ceil((now + TICKET_TTL_MS) / 1000);
  return `${exp}.${sign(sessId, exp)}`;
}

function ticketValid(sessId, k, now = Date.now()) {
  const m = /^(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(String(k || ''));
  if (!m || !SESS_RE.test(String(sessId || '')) || Number(m[1]) * 1000 < now) return false;
  const want = Buffer.from(sign(sessId, Number(m[1])));
  const got = Buffer.from(m[2]);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

// sessId → the streams open for it, newest last.
const streams = new Map();
const latestClient = (sessId) => {
  const set = streams.get(sessId);
  return set && set.size ? [...set].pop().client : null;
};

function sessIdOf(v) {
  const s = String(v || '');
  if (!SESS_RE.test(s)) throw Object.assign(new Error('sessId required'), { status: 400 });
  return s;
}

// A voice:state for one session from ctx.voice.state (what a client that is
// not attached cannot get from the engine's broadcasts).
function stateMessage(voice, sessId) {
  let s = null;
  try { s = voice.state(sessId); } catch { s = null; }
  const sess = s && typeof s === 'object' ? { ...s } : { sessId, on: false, mode: 'off' };
  delete sess.available; delete sess.reason;
  return { type: 'voice:state', available: !!(s && s.available), ...(s && s.reason ? { reason: s.reason } : {}), sessions: [{ client: 'none', ...sess, sessId }] };
}

// mount(router, base, { authed, voice }) — `authed` from tg-miniapp-auth.mountAuth;
// `voice` → ctx.voice or null (read per request: absent on a runner or an older core).
function mount(router, base, { authed, voice: voiceOf, keepaliveMs = KEEPALIVE_MS } = {}) {
  const b = `${base}/voice`;
  const json = express.json({ limit: '64kb' });
  const rawBody = express.raw({ type: () => true, limit: AUDIO_MAX });
  const raw = (req, res, next) => rawBody(req, res, (err) => {
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'the recording is too large (max 25 MB)' });
    next(err);
  });
  const getVoice = () => { const v = typeof voiceOf === 'function' ? voiceOf() : voiceOf; return v && typeof v.attach === 'function' ? v : null; };

  // An authed handler whose errors keep their status (ctx.voice rejects with .status 400 / 409 / 413).
  const route = (fn) => authed(async (req, res, rec) => {
    const voice = getVoice();
    if (!voice) return res.status(503).json({ error: 'voice is not available on this server' });
    try { await fn(req, res, voice, rec); } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  });

  router.post(`${b}/ticket`, json, route(async (req, res) => {
    const sessId = sessIdOf(req.body?.sessId);
    const k = ticketFor(sessId);
    res.json({ k, exp: Number(k.split('.')[0]) });
  }));

  router.get(`${b}/stream`, (req, res) => {
    const sessId = String(req.query?.sessId || '');
    if (!ticketValid(sessId, req.query?.k)) return res.status(401).json({ error: 'unauthorized' });
    const voice = getVoice();
    if (!voice) return res.status(503).json({ error: 'voice is not available on this server' });
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');   // nginx: pass each event through
    if (res.flushHeaders) res.flushHeaders();
    let open = true;
    const write = (s) => {
      if (!open) return;
      res.write(s);
      if (res.writableLength > BACKLOG_MAX) end();
    };
    const client = {
      id: `tg-miniapp:${crypto.randomBytes(8).toString('hex')}`,
      deliver: (msg) => write(`data: ${JSON.stringify(msg)}\n\n`),
    };
    const entry = { client };
    if (!streams.has(sessId)) streams.set(sessId, new Set());
    streams.get(sessId).add(entry);
    const timer = setInterval(() => write(': keep-alive\n\n'), keepaliveMs);
    if (timer.unref) timer.unref();
    function end() {
      if (!open) return;
      open = false;
      clearInterval(timer);
      const set = streams.get(sessId);
      if (set) { set.delete(entry); if (!set.size) streams.delete(sessId); }
      try { voice.detach(client.id); } catch (e) { console.error('[tg-voice] detach failed:', e.message); }
      try { res.end(); } catch { /* already gone */ }
    }
    req.on('close', end);
    res.on('close', end);
    write(`retry: 3000\n: ${client.id}\n\n`);
    let r = null;
    try { r = voice.attach(sessId, client); } catch (e) { r = { ok: false, error: e.message }; }
    // Attached: the engine sends the state itself. Not attached (voice off): this session's state from here.
    if (!r || !r.ok) client.deliver(stateMessage(voice, sessId));
  });

  router.post(`${b}/on`, json, route(async (req, res, voice) => {
    const sessId = sessIdOf(req.body?.sessId);
    const r = voice.on(sessId, latestClient(sessId));
    res.status(r && r.ok ? 200 : 409).json(r || { ok: false });
  }));

  router.post(`${b}/off`, json, route(async (req, res, voice) => {
    res.json(voice.off(sessIdOf(req.body?.sessId)) || { ok: false });
  }));

  router.post(`${b}/bargein`, json, route(async (req, res, voice) => {
    voice.bargein(sessIdOf(req.body?.sessId));
    res.json({ ok: true });
  }));

  router.post(`${b}/text`, json, route(async (req, res, voice) => {
    const sessId = sessIdOf(req.body?.sessId);
    if (typeof req.body?.text !== 'string') return res.status(400).json({ error: 'text required' });
    res.json(await voice.text(sessId, req.body.text, { via: VIA }));
  }));

  router.post(`${b}/utterance`, raw, route(async (req, res, voice) => {
    const sessId = sessIdOf(req.query?.sessId);
    const ctype = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!/^(audio|video)\/[a-z0-9.+-]+$/.test(ctype)) return res.status(415).json({ error: `not an audio recording (${ctype || 'no content type'})` });
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!buffer.length) return res.status(400).json({ error: 'the recording is empty' });
    const language = LANG_RE.test(String(req.query?.language || '')) ? String(req.query.language) : undefined;
    res.json(await voice.utterance(sessId, buffer, ctype, language ? { language } : {}));
  }));
}

// Core's pure browser modules the voice view reuses (never a second copy),
// read-only from ctx.coreDir/public, a fixed list:
//   voice-panel.js   VcVoicePure: play queue, mic model, lane, ask view, session mode
//   attach-files.js  VcAttach.pickRecorderMime
// Both are UMD and stay pure without the dashboard (no window.dashboard there).
const CORE_ASSETS = new Set(['voice-panel.js', 'attach-files.js']);
function mountCoreAssets(router, prefix, coreDirOf) {
  router.get(`${prefix}/:file`, (req, res) => {
    const dir = typeof coreDirOf === 'function' ? coreDirOf() : coreDirOf;
    if (!dir || !CORE_ASSETS.has(req.params.file)) return res.status(404).end();
    res.setHeader('Cache-Control', 'no-cache');
    res.type('application/javascript');
    res.sendFile(path.join(dir, 'public', req.params.file), (err) => { if (err && !res.headersSent) res.status(404).end(); });
  });
}

module.exports = { mount, mountCoreAssets, CORE_ASSETS, ticketFor, ticketValid, TICKET_TTL_MS, VIA, _streams: streams };
