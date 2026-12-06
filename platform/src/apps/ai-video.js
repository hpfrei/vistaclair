// Video generation (ai.video.generate) — the one engine behind ctx.video.generate
// and the Bridge job `ai.video.generate`. Text- or image-to-video through an
// adapter (media/adapters/video-omni.js: Gemini Interactions API;
// video-xai.js: xAI Grok Imagine Video). The model comes from the media
// resolution chain (ai-media.resolveMediaModel: call `model` / `provider` > the
// platform default `mediaDefaults['ai.video.generate']` > the built-in default,
// gemini-omni-1.2-flash). The limits (durations, resolutions, aspect ratios,
// frames, audio) are the resolved adapter's describe(model), not constants here. Gated and ledgered per generated
// second (spend-gate, unit `second`, price by resolution in spend-pricing):
// authorize in prepare(), settle only after a delivered video — a block, a
// cancel or a failure adds no ledger row.
// prepare() validates synchronously (a bad value throws before a job starts or
// a cent is spent); execute() generates into an absolute outFile and measures
// the result with ffprobe. Every error carries a typed `err.code`. docs/video.md.

const fs = require('fs');
const path = require('path');
const media = require('./media');
const spendGate = require('./spend-gate');
const spendPricing = require('./spend-pricing');
const mediaFfmpeg = require('./media-ffmpeg');
const netRetry = require('./net-retry');

const METHOD = 'ai.video.generate';
const TIMEOUT_MS = 600000;
const POLL_MS = 4000;
const MAX_FRAME_BYTES = 10 * 1024 * 1024;
const BASE64_RE = /^[A-Za-z0-9+/\s]+={0,2}$/;
const IMAGE_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

const given = (v) => v !== undefined && v !== null && v !== '';
const aiMedia = () => require('./ai-media');

function fail(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}
const bad = (message) => fail('E_BAD_PARAMS', message);

// A short, single-line reason safe to hand to an app: the vendor's message
// when it has one, never the request.
function safeReason(detail) {
  return String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 200);
}
function blockedError(detail) {
  const reason = safeReason(detail);
  return fail('E_CONTENT_BLOCKED', `Video generation was blocked by the provider's safety filters${reason ? `: ${reason}` : ''}`, { reason });
}

// ---- frames ----------------------------------------------------------------------

function sniffImage(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

// A frame given as base64, a data: URI, { data, mimeType }, an app-relative
// path (confined by resolvePath) or a vc-artifact:// uri the app may read →
// { data (base64), mimeType }.
function loadFrame(appName, value, label, { resolvePath } = {}) {
  let buf;
  let mime = null;
  const v = value && typeof value === 'object' && !Buffer.isBuffer(value) ? value.data : value;
  if (value && typeof value === 'object' && value.mimeType) mime = String(value.mimeType);
  if (typeof v !== 'string' || !v.trim()) throw bad(`${label} must be base64, a data: URI, an app-relative path or a vc-artifact:// uri`);
  const s = v.trim();
  if (s.startsWith('vc-artifact://')) {
    const art = require('./app-artifacts');
    const view = art.get(s);
    if (!view) throw bad(`${label}: unknown artifact "${s}"`);
    const who = appName === 'platform' ? { type: 'owner' } : { type: 'app', app: appName };
    if (!art.canRead(who, s)) throw bad(`${label}: no read access to artifact ${view.uri}`);
    buf = fs.readFileSync(art.blobPath(s));
    mime = view.mime || null;
  } else if (s.startsWith('data:')) {
    const comma = s.indexOf(',');
    if (comma < 0 || !/;base64$/i.test(s.slice(0, comma))) throw bad(`${label}: a data: URI must be base64`);
    buf = Buffer.from(s.slice(comma + 1), 'base64');
    mime = s.slice(5, comma).split(';')[0] || mime;
  } else if (s.length >= 128 && BASE64_RE.test(s)) {
    buf = Buffer.from(s.replace(/\s+/g, ''), 'base64');
  } else {
    if (typeof resolvePath !== 'function') throw bad(`${label}: a path needs an app to resolve it in`);
    let file;
    try { file = resolvePath(s); } catch (err) { throw bad(`${label}: ${err.message}`); }
    try { buf = fs.readFileSync(file); } catch { throw bad(`${label}: cannot read "${s}"`); }
    mime = IMAGE_EXT[path.extname(s).toLowerCase()] || mime;
  }
  if (!buf.length) throw bad(`${label} is empty`);
  if (buf.length > MAX_FRAME_BYTES) throw bad(`${label} is larger than ${MAX_FRAME_BYTES / 1048576} MB`);
  const sniffed = sniffImage(buf);
  if (!sniffed) throw bad(`${label} must be a PNG, JPEG or WebP image`);
  return { data: buf.toString('base64'), mimeType: sniffed };
}

// ---- values ----------------------------------------------------------------------

function wholeSeconds(v, min, max, what) {
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) throw bad(`${what} must be a whole number of seconds between ${min} and ${max} (got ${v})`);
  return n;
}

function estimateFor(plan) {
  const { model, g } = plan;
  const r = spendPricing.rateFor(METHOD, model, g.resolution);
  const priced = r.priced && r.rate != null;
  return {
    estimateUsd: priced ? Math.round(r.rate * g.durationSeconds * 1e6) / 1e6 : null,
    model,
    provider: plan.adapter.provider,
    durationSeconds: g.durationSeconds,
    resolution: g.resolution,
    rateUsdPerSecond: priced ? r.rate : null,
    pricedBy: r.source,
  };
}

// The plan of one call: { appName, adapter, model, desc, g, ignored, out?, estimate, estimateOnly, key?, auth? }.
// `outHint` (the out path) is checked for its extension. `resolvePath` confines
// a path frame to the app.
function prepare(appName, params = {}, { outHint, resolvePath } = {}) {
  const prompt = params.prompt;
  if (!prompt || typeof prompt !== 'string' || !prompt.trim()) throw bad('prompt is required');
  let r;
  try {
    r = aiMedia().resolveMediaModel(appName, METHOD, params);
  } catch (err) {
    if (!err.code) err.code = 'E_BAD_PARAMS';
    throw err;
  }
  const { adapter: a, model } = r;
  const desc = a.describe(model);
  const merged = aiMedia().withDefaults(METHOD, r, params);

  if (given(outHint) && typeof outHint === 'string') {
    const ext = path.extname(outHint).toLowerCase();
    if (ext && ext !== '.mp4') throw bad(`out must end in .mp4 (the video is delivered as MP4; got ${ext})`);
  }

  const aspectRatio = given(merged.aspectRatio) ? String(merged.aspectRatio) : '16:9';
  if (!desc.aspectRatios.includes(aspectRatio)) throw bad(`aspectRatio must be one of ${desc.aspectRatios.join(', ')} (got ${aspectRatio})`);
  const resolution = given(merged.resolution) ? String(merged.resolution).toLowerCase() : desc.defaultResolution;
  if (!desc.resolutions.includes(resolution)) throw bad(`resolution must be one of ${desc.resolutions.join(', ')} (got ${merged.resolution})`);
  if (given(merged.audio) && typeof merged.audio !== 'boolean') throw bad('audio must be true or false');
  if (given(params.maxUsd) && !(Number.isFinite(Number(params.maxUsd)) && Number(params.maxUsd) >= 0)) throw bad('maxUsd must be a number of US dollars, 0 or more');
  if (given(params.estimateOnly) && typeof params.estimateOnly !== 'boolean') throw bad('estimateOnly must be true or false');

  const hasFirst = given(params.image);
  const hasLast = given(params.lastImage);
  if (hasFirst && !desc.imageToVideo) throw bad(`${model} takes no image (text-to-video only)`);
  if (hasLast && !hasFirst) throw bad('lastImage needs image (the first frame)');
  if (hasLast && !desc.lastFrame) throw bad(`${model} takes no lastImage (no last-frame control)`);
  const maxSeconds = hasLast ? desc.lastFrame.maxDurationSeconds : desc.maxDurationSeconds;
  const durationSeconds = wholeSeconds(given(merged.durationSeconds) ? merged.durationSeconds : desc.defaultDurationSeconds, desc.minDurationSeconds, maxSeconds,
    hasLast ? 'durationSeconds with a first and a last frame' : 'durationSeconds');

  const g = { prompt: prompt.trim(), durationSeconds, aspectRatio, resolution, audio: given(merged.audio) ? merged.audio : true };
  if (hasFirst) g.image = loadFrame(appName, params.image, 'image', { resolvePath });
  if (hasLast) g.lastImage = loadFrame(appName, params.lastImage, 'lastImage', { resolvePath });

  const ignored = media.ignoredParams(METHOD, a, model, params);
  const plan = { appName, adapter: a, model, desc, g, ignored, source: r.source, meterKey: params.meterKey };
  plan.estimate = estimateFor(plan);
  if (params.estimateOnly === true) { plan.estimateOnly = true; return plan; }

  // A cap below the estimate (or one that cannot be checked) ends the call
  // before the key is read, the gate asked or the vendor called.
  if (given(params.maxUsd)) {
    const cap = Number(params.maxUsd);
    if (plan.estimate.estimateUsd == null) throw fail('E_COST_EXCEEDS_MAX', `maxUsd ${cap} cannot be checked: ${model} has no price for ${resolution}`, { estimateUsd: null, maxUsd: cap });
    if (plan.estimate.estimateUsd > cap) throw fail('E_COST_EXCEEDS_MAX', `The estimated cost $${plan.estimate.estimateUsd} (${durationSeconds} s at ${resolution}) is above maxUsd $${cap}`, { estimateUsd: plan.estimate.estimateUsd, maxUsd: cap });
  }
  try {
    plan.key = aiMedia().requireKey(a);
  } catch (err) {
    throw fail('E_PROVIDER_UNAVAILABLE', err.message, { reason: 'no-credential' });
  }
  // The spend gate decides before anything is generated (E_PAUSED, E_NO_CREDITS, E_RATE_LIMIT).
  plan.auth = spendGate.authorize(appName, METHOD, { via: 'ctx', meterKey: params.meterKey });
  return plan;
}

// ---- the call --------------------------------------------------------------------

const cancelled = () => fail('E_CANCELLED', 'cancelled');

// fetch with the cancel signal and the deadline; maps what goes wrong to a code.
// A transient network failure is repeated with backoff until the deadline
// (net-retry.js): any failure of an `idempotent` request (a poll, the
// download), only a `not-sent` one of the create (a create that may have
// reached the vendor is never sent again: a second video, a second bill).
// `retryStatus(status)`: an HTTP answer worth asking again. `attemptMs` caps
// one attempt (a hung poll is dropped and asked again); `onRetry(n, why)`.
async function request(url, init, { signal, deadline, idempotent = false, retryStatus = null, attemptMs = 0, retryMs = 1000, onRetry = null, what = 'Video request' }) {
  for (let n = 1; ; n++) {
    const left = Math.max(1, deadline - Date.now());
    const sig = AbortSignal.any([AbortSignal.timeout(attemptMs ? Math.min(attemptMs, left) : left), ...(signal ? [signal] : [])]);
    let res = null;
    let failure = null;
    try {
      res = await fetch(url, { ...init, signal: sig });
    } catch (err) {
      if (signal && signal.aborted) throw cancelled();
      if (Date.now() >= deadline - 5) throw fail('E_TIMEOUT', 'Video generation timed out');
      failure = err;
    }
    let why;
    if (failure) {
      const kind = netRetry.classify(failure);
      const code = netRetry.codeOf(failure);
      const detail = `${failure.message}${code && !String(failure.message).includes(code) ? ` (${code})` : ''}`;
      if (!netRetry.canRetry(failure, { idempotent })) {
        if (failure.name === 'TimeoutError' || /timed? ?out/i.test(failure.message)) throw fail('E_TIMEOUT', 'Video generation timed out');
        const unsure = kind === 'ambiguous' && !idempotent
          ? ' — the connection dropped after the request was sent; it is not sent again (it may have been accepted, a second request could bill twice)'
          : '';
        throw fail('E_PROVIDER_UNAVAILABLE', `${what} failed: ${detail}${unsure}`, { network: kind || 'error' });
      }
      why = `network: ${detail}`;
    } else if (!res.ok && retryStatus && retryStatus(res.status, n)) {
      why = `HTTP ${res.status}`;
    } else {
      return res;
    }
    const wait = netRetry.backoffMs(n, { baseMs: retryMs, maxMs: Math.max(retryMs, 30 * retryMs) });
    if (Date.now() + wait >= deadline) {
      if (failure) throw fail('E_PROVIDER_UNAVAILABLE', `${what} failed: ${why} (retried until the deadline)`, { network: netRetry.classify(failure) || 'error' });
      return res; // the vendor's last answer: failedStatus names it
    }
    if (res) await res.arrayBuffer().catch(() => null);
    if (onRetry) onRetry(n, why);
    try { await netRetry.sleep(wait, signal); } catch { throw cancelled(); }
  }
}

// HTTP answers worth asking again: the create only when the vendor says it did
// nothing and asks to come back (503), a few times; a poll or the download on
// any gateway / overload / rate answer until the deadline.
const CREATE_RETRY_STATUS = (status, n) => status === 503 && n <= 4;
const POLL_RETRY_STATUS = (status) => netRetry.retryableStatus(status) || status === 500;
const POLL_ATTEMPT_MS = 60000;
const DOWNLOAD_ATTEMPT_MS = 180000;

async function failedStatus(plan, res) {
  const { adapter: a, model, appName } = plan;
  const errText = await res.text().catch(() => '');
  let detail = errText;
  try { const j = JSON.parse(errText); if (j && j.error && j.error.message) detail = j.error.message; } catch { /* plain text */ }
  detail = safeReason(detail) || res.statusText;
  if (a.isBlocked(res.status, errText)) return blockedError(detail);
  if (aiMedia().isModelNotFound(res.status, errText)) {
    const e = aiMedia().failModelGone(appName, METHOD, a, model, res.status, detail);
    e.code = 'E_PROVIDER_UNAVAILABLE'; e.status = res.status;
    return e;
  }
  let why = `Video generation failed (${res.status}): ${detail}`;
  if (res.status === 401 || res.status === 403) why = `Video generation failed (${res.status}): ${a.label} refused the API key: ${detail}`;
  else if (res.status === 429 || res.status === 402 || /billing|free tier|quota/i.test(errText)) why = `Video generation failed (${res.status}): ${a.label} quota, billing or rate limit (the key's project needs billing): ${detail}`;
  return fail('E_PROVIDER_UNAVAILABLE', why, { status: res.status });
}

// opts: { outFile (absolute), signal, onProgress(pct, msg), onSubmitted(vendorId),
//         timeout, pollMs, retryMs (the backoff base, tests) }
async function execute(plan, opts = {}) {
  if (plan.estimateOnly) throw bad('an estimateOnly call generates nothing');
  if (!opts.outFile) throw bad('video generation needs an output file');
  const { appName, adapter: a, model, g } = plan;
  const { signal, outFile } = opts;
  const progress = opts.onProgress || (() => {});
  const deadline = Date.now() + (opts.timeout || TIMEOUT_MS);
  if (signal && signal.aborted) throw cancelled();

  const retryMs = opts.retryMs != null ? opts.retryMs : 1000;
  let lastPct = 1;
  const note = (pct, msg) => { lastPct = pct; progress(pct, msg); };
  const onRetry = (n, why) => progress(lastPct, `waiting for ${a.label} (retry ${n}: ${safeReason(why).slice(0, 80)})`);
  const net = { signal, deadline, retryMs, onRetry };

  // The create: sent again only when it provably never left (net-retry.js).
  const req = a.buildRequest(g, model, plan.key);
  let res = await request(req.url, req.init, { ...net, retryStatus: CREATE_RETRY_STATUS, what: 'Video request' });
  if (!res.ok) throw await failedStatus(plan, res);
  let body;
  try { body = await res.json(); } catch (err) {
    if (signal && signal.aborted) throw cancelled();
    throw fail('E_PROVIDER_UNAVAILABLE', `${a.label} sent an unreadable answer: ${err.message}`);
  }
  let answer = a.readAnswer(body);
  // The vendor's id of the accepted request: kept on the job and in the log so
  // a lost video can be found in the vendor's billing.
  const vendorId = answer.id || (body && (body.request_id || body.id)) || null;
  if (vendorId) {
    console.log(`[ai-video] ${a.provider} accepted ${model} request ${vendorId} (${g.durationSeconds} s, ${g.resolution}) for ${appName}`);
    if (opts.onSubmitted) { try { opts.onSubmitted(String(vendorId)); } catch { /* bookkeeping only */ } }
  }
  let jobId = null;
  while (answer.state === 'pending') {
    jobId = answer.id || jobId;
    if (!jobId) throw fail('E_PROVIDER_UNAVAILABLE', `${a.label} sent no id to ask for the video again`);
    // Not finished yet: ask again until it is, the deadline passes or the job
    // is cancelled. The video is already paid for at the vendor: a dropped
    // connection, a gateway error or a body cut off mid-read asks again.
    note(30, 'generating');
    try { await netRetry.sleep(opts.pollMs != null ? opts.pollMs : a.pollMs || POLL_MS, signal); } catch { throw cancelled(); }
    if (Date.now() >= deadline) throw fail('E_TIMEOUT', 'Video generation timed out');
    const poll = a.pollRequest(jobId, plan.key);
    res = await request(poll.url, poll.init, { ...net, idempotent: true, retryStatus: POLL_RETRY_STATUS, attemptMs: POLL_ATTEMPT_MS, what: 'Asking for the video' });
    if (!res.ok) throw await failedStatus(plan, res);
    try { body = await res.json(); } catch (err) {
      if (signal && signal.aborted) throw cancelled();
      if (!netRetry.canRetry(err, { idempotent: true })) throw fail('E_PROVIDER_UNAVAILABLE', `${a.label} sent an unreadable answer: ${err.message}`);
      onRetry(0, `answer cut off: ${err.message}`);
      continue; // the same job is asked again after the poll interval
    }
    answer = a.readAnswer(body);
  }
  if (answer.state === 'blocked') throw blockedError(answer.reason);
  if (answer.state === 'invalid') throw bad(`${a.label} refused the request: ${safeReason(answer.reason)}`);
  if (answer.state !== 'done') throw fail('E_PROVIDER_UNAVAILABLE', `${a.label} returned no video (${safeReason(answer.reason)})`);

  note(70, 'downloading');
  let buf;
  if (answer.video.data) {
    buf = Buffer.from(answer.video.data, 'base64');
  } else {
    // delivery 'uri': fetch it now, with the key, before it expires; a drop
    // mid-download fetches it again.
    for (let n = 1; ; n++) {
      const dl = await request(answer.video.uri, { method: 'GET', headers: a.downloadHeaders(plan.key) }, { ...net, idempotent: true, retryStatus: POLL_RETRY_STATUS, attemptMs: DOWNLOAD_ATTEMPT_MS, what: 'Downloading the video' });
      if (!dl.ok) throw fail('E_PROVIDER_UNAVAILABLE', `Downloading the video failed (${dl.status})`, { status: dl.status });
      try { buf = Buffer.from(await dl.arrayBuffer()); break; } catch (err) {
        if (signal && signal.aborted) throw cancelled();
        const wait = netRetry.backoffMs(n, { baseMs: retryMs, maxMs: 30 * retryMs });
        if (!netRetry.canRetry(err, { idempotent: true }) || Date.now() + wait >= deadline) throw fail('E_PROVIDER_UNAVAILABLE', `Downloading the video failed: ${err.message}`);
        onRetry(n, `download cut off: ${err.message}`);
        try { await netRetry.sleep(wait, signal); } catch { throw cancelled(); }
      }
    }
  }
  if (!buf.length) throw fail('E_PROVIDER_UNAVAILABLE', `${a.label} returned an empty video`);
  if (signal && signal.aborted) throw cancelled();

  note(85, 'processing');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const ignored = plan.ignored.slice();
  let stripped = false;
  if (g.audio === false && !plan.desc.audioToggle) {
    // The model cannot be told to make no sound (Omni always has it); the track
    // is dropped without re-encoding the picture. A model with `audioToggle`
    // (xAI: generate_audio) is asked for a silent video instead.
    const raw = `${outFile}.full.mp4`;
    fs.writeFileSync(raw, buf);
    try {
      await mediaFfmpeg.stripAudioTrack(raw, outFile);
      stripped = true;
    } catch {
      fs.copyFileSync(raw, outFile);
      ignored.push('audio'); // ffmpeg is missing: the video keeps its sound, and says so
    } finally {
      fs.rmSync(raw, { force: true });
    }
  } else {
    fs.writeFileSync(outFile, buf);
  }
  const facts = await mediaFfmpeg.probeMedia(outFile);

  // Ledger only a delivered video, at the requested length and resolution.
  const p = spendPricing.price(METHOD, model, g.durationSeconds, g.resolution);
  const cost = Math.round(p.costUsd * 1e6) / 1e6;
  let costUsd = p.priced ? cost : null;
  try {
    const s = spendGate.settle(appName, METHOD, { model, units: g.durationSeconds, costUsd: cost, priced: p.priced, meterKey: plan.meterKey });
    costUsd = s.priced ? s.costUsd : null;
  } catch { /* the file is delivered; the price stands */ }
  note(100, 'done');
  return {
    ok: true,
    out: outFile,
    mimeType: 'video/mp4',
    durationSeconds: facts ? facts.durationSeconds : null,
    width: facts ? facts.width : null,
    height: facts ? facts.height : null,
    fps: facts ? facts.fps : null,
    hasAudio: stripped ? false : facts ? facts.hasAudio : null,
    measured: !!facts,
    model,
    provider: a.provider,
    resolution: g.resolution,
    aspectRatio: g.aspectRatio,
    requestedDurationSeconds: g.durationSeconds,
    bytes: fs.statSync(outFile).size,
    costUsd,
    ...(ignored.length ? { ignored } : {}),
    licence: a.licence(model),
  };
}

// One call, start to end (ctx.video.generate). An estimateOnly call returns the
// estimate and generates nothing.
async function generate(appName, params = {}, opts = {}) {
  const plan = prepare(appName, params, { outHint: opts.outHint, resolvePath: opts.resolvePath });
  if (plan.estimateOnly) return plan.estimate;
  return execute(plan, opts);
}

module.exports = { METHOD, prepare, execute, generate, blockedError };
