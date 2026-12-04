// Music generation (ai.music.generate) — the one engine behind ctx.music.generate,
// the Bridge job `ai.music.generate` and the broker built-in `music_generate`.
// The model comes from the media resolution chain (ai-media.resolveMediaModel:
// call `model` / `provider` > the platform default `mediaDefaults['ai.music.generate']`
// > the built-in default, local MusicGen). Two adapters (src/apps/media):
//   local  (music-local.js) — music-ml.js, the platform-wide MusicGen queue;
//                             never gated, costs nothing (as before the catalog)
//   google (music-lyria.js) — Lyria over the Gemini Interactions API; gated and
//                             ledgered per song (spend-gate, unit `song`); never
//                             enters the MusicGen queue
// prepare() validates and resolves synchronously (a bad value throws before a
// job starts or a cent is spent); execute() generates into an absolute outFile.
// Every result carries the measured audio facts, `costUsd` and `licence`.
// docs/music.md.

const fs = require('fs');
const path = require('path');
const media = require('./media');
const spendGate = require('./spend-gate');
const { wavInfo } = require('./media/audio-container');

const METHOD = 'ai.music.generate';
const FORMATS = ['wav', 'mp3'];
const MIME = { wav: 'audio/wav', mp3: 'audio/mpeg' };
const BPM = [20, 300];
const KEY_RE = /^[A-G](#|b|♯|♭|-sharp|-flat| sharp| flat)?(\s*(major|minor|maj|min|m|dorian|phrygian|lydian|mixolydian|aeolian|locrian))?$/i;
const MAX_LYRICS = 5000;
const CLOUD_TIMEOUT_MS = 300000;

const given = (v) => v !== undefined && v !== null && v !== '';
const aiMedia = () => require('./ai-media');

function blockedError(detail) {
  const err = new Error(`Music generation was blocked by the provider's safety filters: ${String(detail || '').slice(0, 400)}`);
  err.code = 'E_CONTENT_BLOCKED';
  return err;
}

// `small` / `medium` (and the Hugging Face ids) name the MusicGen catalog rows.
function canonicalModel(model) {
  if (!given(model)) return model;
  const raw = String(model).trim();
  const local = media.adapter(METHOD, 'local');
  const pre = raw.startsWith('local/') ? 'local/' : '';
  return pre + local.canonical(raw.slice(pre.length));
}

// The plan of one call: { appName, adapter, model, desc, g, ignored, format, ext, cloud, key? }.
// `outHint` (an out path) picks the format when the call names none and the
// model offers the path's extension.
function prepare(appName, params = {}, { outHint } = {}) {
  const prompt = params.prompt;
  if (!prompt || typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt is required');
  const p = { ...params, model: canonicalModel(params.model) };
  const r = aiMedia().resolveMediaModel(appName, METHOD, p);
  const { adapter: a, model } = r;
  const desc = a.describe(model);
  const merged = aiMedia().withDefaults(METHOD, r, p);

  // format: call > the out path's extension (when offered) > platform default (when offered) > the model's.
  let format;
  if (given(params.format)) {
    format = String(params.format).toLowerCase();
    if (!FORMATS.includes(format)) throw new Error(`format must be one of ${FORMATS.join(', ')} (got ${params.format})`);
    if (!desc.formats.includes(format)) throw new Error(`format "${format}" is not offered by ${model} (${desc.formats.join(', ')})`);
  } else {
    const ext = outHint ? path.extname(String(outHint)).slice(1).toLowerCase() : '';
    const conf = given(merged.format) ? String(merged.format).toLowerCase() : '';
    format = desc.formats.includes(ext) ? ext : desc.formats.includes(conf) ? conf : desc.defaultFormat;
  }

  const g = { prompt: prompt.trim(), format };
  if (given(params.bpm)) {
    const n = Number(params.bpm);
    if (!Number.isFinite(n) || n < BPM[0] || n > BPM[1]) throw new Error(`bpm must be a number between ${BPM[0]} and ${BPM[1]} (got ${params.bpm})`);
    g.bpm = Math.round(n);
  }
  if (given(params.key)) {
    const k = String(params.key).trim();
    if (!KEY_RE.test(k)) throw new Error(`key must name a musical key such as "A minor" or "F# major" (got ${params.key})`);
    g.key = k;
  }
  if (given(params.lyrics)) {
    if (typeof params.lyrics !== 'string') throw new Error('lyrics must be a string');
    if (params.lyrics.length > MAX_LYRICS) throw new Error(`lyrics must be at most ${MAX_LYRICS} characters`);
    g.lyrics = params.lyrics;
  }
  if (given(params.negativePrompt) && typeof params.negativePrompt !== 'string') throw new Error('negativePrompt must be a string');
  if (given(params.instrumental) && typeof params.instrumental !== 'boolean') throw new Error('instrumental must be true or false');
  const instrumentalSet = given(params.instrumental) ? params.instrumental : given(merged.instrumental) && typeof merged.instrumental === 'boolean' && !g.lyrics ? merged.instrumental : undefined;
  if (params.instrumental === true && g.lyrics) throw new Error('instrumental: true and lyrics contradict each other');
  g.instrumental = instrumentalSet !== undefined ? instrumentalSet : !g.lyrics;
  if (given(params.duration)) g.duration = params.duration;
  if (given(params.seed)) g.seed = params.seed;

  const ignored = media.ignoredParams(METHOD, a, model, params);
  // MusicGen is always instrumental: `instrumental: false` cannot be honoured.
  if (desc.instrumentalControl === 'always' && params.instrumental === false && !ignored.includes('instrumental')) ignored.push('instrumental');

  const cloud = !a.local;
  const plan = { appName, adapter: a, model, desc, g, ignored, format, ext: format, cloud, source: r.source };
  if (cloud) {
    plan.key = aiMedia().requireKey(a);
    // The spend gate decides before anything is generated (E_PAUSED, E_NO_CREDITS, E_RATE_LIMIT).
    plan.auth = spendGate.authorize(appName, METHOD, { via: 'ctx', meterKey: params.meterKey });
    plan.meterKey = params.meterKey;
  }
  return plan;
}

function base(plan, out) {
  return {
    provider: plan.adapter.provider,
    format: out.format,
    mime: MIME[out.format] || out.mime,
    ext: out.ext || out.format,
    sampleRate: out.sampleRate,
    channels: out.channels,
    durationSeconds: out.durationSeconds != null ? Math.round(out.durationSeconds * 1000) / 1000 : null,
    bytes: out.bytes,
    licence: plan.adapter.licence(plan.model),
    ...(plan.ignored.length ? { ignored: plan.ignored.slice() } : {}),
  };
}

// opts: { outFile (absolute), continueFrom (absolute), signal, onQueue, onStart, timeout }
async function execute(plan, opts = {}) {
  if (!opts.outFile) throw new Error('music generation needs an output file');
  return plan.cloud ? executeCloud(plan, opts) : executeLocal(plan, opts);
}

async function executeLocal(plan, { outFile, continueFrom, signal, onQueue, onStart }) {
  const { adapter: a, model, g } = plan;
  const res = await require('./music-ml').generate({
    prompt: a.prompt(g),
    duration: g.duration,
    seed: g.seed,
    model: a.SIZE[model],
    continueFrom,
    outFile,
    signal,
    onQueue,
    onStart,
  });
  let info = null;
  let bytes = null;
  try { const buf = fs.readFileSync(outFile); bytes = buf.length; info = wavInfo(buf); } catch { /* measured where readable */ }
  const out = {
    format: 'wav', ext: 'wav', bytes,
    sampleRate: info ? info.sampleRate : plan.desc.sampleRate,
    channels: info ? info.channels : plan.desc.channels,
    durationSeconds: info ? info.durationSeconds : Number(res.duration) || null,
  };
  // The wrapper's own fields (ok, out, duration, model, seed, device) stay as they were.
  return { ...res, ...base(plan, out), costUsd: 0 };
}

async function executeCloud(plan, { outFile, signal, timeout }) {
  const { appName, adapter: a, model, g } = plan;
  const req = a.buildRequest(g, model, plan.key);
  const sig = AbortSignal.any([AbortSignal.timeout(timeout || CLOUD_TIMEOUT_MS), ...(signal ? [signal] : [])]);
  let res;
  try {
    res = await fetch(req.url, { ...req.init, signal: sig });
  } catch (err) {
    if (signal && signal.aborted) throw new Error('cancelled');
    throw new Error(`Music request failed: ${err.message}`);
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const detail = errText.slice(0, 500) || res.statusText;
    if (a.isBlocked && a.isBlocked(res.status, errText)) throw blockedError(detail);
    if (aiMedia().isModelNotFound(res.status, errText)) throw aiMedia().failModelGone(appName, METHOD, a, model, res.status, detail);
    if (res.status === 401 || res.status === 403) throw new Error(`Music generation failed (${res.status}): ${a.label} refused the API key: ${detail}`);
    if (res.status === 429 || res.status === 402 || /billing|free tier|quota/i.test(errText)) {
      throw new Error(`Music generation failed (${res.status}): ${a.label} quota, billing or rate limit (Lyria has no free tier; the key's project needs billing): ${detail}`);
    }
    throw new Error(`Music generation failed (${res.status}): ${detail}`);
  }
  let out;
  try {
    out = await a.parseResponse(res, g, model);
  } catch (err) {
    if (signal && signal.aborted) throw new Error('cancelled');
    throw err;
  }
  if (!out.buf) {
    if (out.blocked) throw blockedError(out.reason);
    throw new Error(`${a.label} returned no audio (${out.reason})`);
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, out.buf);
  // Ledger only a delivered song.
  let costUsd = null;
  try {
    const s = spendGate.settle(appName, METHOD, { model, units: 1, meterKey: plan.meterKey });
    costUsd = s.priced ? s.costUsd : null;
  } catch {
    const p = require('./spend-pricing').price(METHOD, model, 1);
    costUsd = p.priced ? p.costUsd : null;
  }
  const facts = base(plan, { ...out, bytes: out.buf.length });
  return {
    ok: true,
    out: outFile,
    duration: facts.durationSeconds,
    model,
    seed: null,
    ...facts,
    costUsd,
    ...(out.text ? { lyrics: out.text } : {}),
  };
}

// One call, start to end (ctx.music.generate, the broker tool).
async function generate(appName, params = {}, opts = {}) {
  const plan = prepare(appName, params, { outHint: opts.outHint });
  return execute(plan, opts);
}

// `ai.music.status`: MusicGen's install + queue (unchanged) and, per provider,
// whether it can run now.
function status() {
  const mediaCatalog = require('./media-catalog');
  const st = require('./music-ml').status();
  const providers = media.adaptersFor(METHOD).map((a) => {
    const unusableReason = mediaCatalog.unusableOf(a, null);
    return { provider: a.provider, label: a.label, usable: !unusableReason, unusableReason };
  });
  return { ...st, providers };
}

module.exports = { METHOD, FORMATS, prepare, execute, generate, status, canonicalModel, blockedError };
