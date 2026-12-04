// ai.music.generate: the default path (local MusicGen) unchanged plus the new
// fields; Google Lyria through a stubbed fetch (request body, measured audio,
// ignored params, licence, per-song price, one ledger row); a safety block
// (E_CONTENT_BLOCKED, no ledger row); a spend refusal before any request; bad
// values; an unknown model; abort; the catalog (kind 'music'); status().providers;
// the broker and Horst tools. No Lyria call and no MusicGen run is ever made.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { makeAppsDir } = require('./helpers');
const appManager = require('../src/apps/app-manager');
const platformSettings = require('../src/apps/platform-settings');
const spendPolicy = require('../src/apps/spend-policy');
const spendLedger = require('../src/apps/spend-ledger');
const deploymentMode = require('../src/apps/deployment-mode');
const appJobs = require('../src/apps/app-jobs');
const { core } = require('../src/apps/core-services');
const mediaCatalog = require('../src/apps/media-catalog');
const musicMl = require('../src/apps/music-ml');
const music = require('../src/apps/ai-music');
const capability = require('../src/apps/capabilities/music');
const capabilities = require('../src/apps/capabilities');
const container = require('../src/apps/media/audio-container');
const lyria = require('../src/apps/media/adapters/music-lyria');
const art = require('../src/apps/app-artifacts');
const { builtinTools } = require('../src/apps/sound-tools');
const { safeJoin } = require('../src/utils');

const APP = 'm-app';
const appsDir = makeAppsDir({ [APP]: { capabilities: { music: true, audio: true } } });
appManager.setAppsDir(appsDir);
platformSettings.init(appsDir);
appJobs.init({ appsDir, broadcaster: { broadcast() {} } });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-music-'));
spendPolicy.init({ dataHome: tmp });
spendLedger.init({ dataHome: tmp });
deploymentMode.init({ hostConfig: { isSlave: () => false }, appManager: { list: () => [] } });
spendPolicy.saveHost({ mode: 'local' });
deploymentMode.invalidate();
art.init({ dir: path.join(tmp, 'artifacts') });

const dir = path.join(appsDir, APP);
const appRef = { name: APP, dir, resolvePath: (rel) => safeJoin(dir, rel) };
const ctx = capability.buildCtx(appRef);

const saved = { fetch: global.fetch, resolve: core.resolveProviderKey, native: core.listNativeModels, gen: musicMl.generate, inst: musicMl.installed };
let keys = { google: 'g-test-key' };
core.resolveProviderKey = (k) => keys[k] || '';
core.listNativeModels = undefined; // the adapters' seeds carry the music models
test.after(() => {
  global.fetch = saved.fetch; core.resolveProviderKey = saved.resolve; core.listNativeModels = saved.native;
  musicMl.generate = saved.gen; musicMl.installed = saved.inst;
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ---- stubs ---------------------------------------------------------------------
const wav = (seconds, rate, channels) => container.wavFromPcm(Buffer.alloc(Math.round(seconds * rate) * 2 * channels, 1), rate, { channels });
// MPEG-1 Layer III, 128 kbps, 44.1 kHz, joint stereo: 417-byte frames of 1152 samples.
function mp3(seconds) {
  const frame = Buffer.alloc(417); frame[0] = 0xff; frame[1] = 0xfb; frame[2] = 0x90; frame[3] = 0x44;
  const n = Math.round(seconds * 44100 / 1152);
  return Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]), ...Array(n).fill(frame)]);
}
const interaction = (audio, mime, text) => ({
  id: 'v1_x', status: 'completed', object: 'interaction', model: 'lyria-3.5',
  steps: [
    ...(text ? [{ type: 'model_output', content: [{ type: 'text', text }] }] : []),
    ...(audio ? [{ type: 'model_output', content: [{ type: 'audio', mime_type: mime, data: audio.toString('base64') }] }] : []),
  ],
});
const json = (body, status = 200) => ({ ok: status < 300, status, statusText: 'x', headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) });
let calls = [];
let reply = null;
global.fetch = async (url, init) => {
  calls.push({ url, headers: init.headers, body: init.body ? JSON.parse(init.body) : null, signal: init.signal });
  if (reply) return reply(url, init);
  const body = JSON.parse(init.body);
  const wantWav = body.response_format && body.response_format.mime_type === 'audio/wav';
  return json(interaction(wantWav ? wav(3, 48000, 2) : mp3(30), wantWav ? 'audio/wav' : 'audio/mpeg', '[0.0:4.8] la la'));
};
let genCalls = [];
musicMl.installed = () => true;
musicMl.generate = async (o) => {
  genCalls.push(o);
  fs.mkdirSync(path.dirname(o.outFile), { recursive: true });
  fs.writeFileSync(o.outFile, wav(2, 32000, 1));
  return { ok: true, out: o.outFile, duration: 2, model: `facebook/musicgen-${o.model || 'small'}`, seed: o.seed ?? 42, device: 'cpu' };
};
test.beforeEach(() => {
  calls = []; reply = null; genCalls = []; keys = { google: 'g-test-key' };
  musicMl.installed = () => true;
  platformSettings.set('mediaDefaults', '');
});

const ledgerOf = (app) => spendLedger.summary(app, { days: 1 }).byMethod['ai.music.generate'] || { calls: 0, costUsd: 0 };
async function jobResult(jobId) {
  for (let i = 0; i < 200; i++) {
    const j = appJobs.getJob(APP, jobId);
    if (j && j.status !== 'running') return j;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('job did not finish');
}

// ---- the default path ------------------------------------------------------------
test('default path: no model, no default → local MusicGen exactly as before, plus the new fields', async () => {
  const before = ledgerOf(APP).calls;
  const r = await ctx.music.generate({ prompt: 'calm piano', out: 'a.wav', seed: 7, duration: 12 });
  assert.equal(genCalls.length, 1);
  const g = genCalls[0];
  assert.deepEqual({ prompt: g.prompt, duration: g.duration, seed: g.seed, model: g.model, outFile: g.outFile, continueFrom: g.continueFrom },
    { prompt: 'calm piano', duration: 12, seed: 7, model: 'small', outFile: path.join(dir, 'a.wav'), continueFrom: undefined });
  // the wrapper's fields as they were
  assert.equal(r.ok, true);
  assert.equal(r.out, path.join(dir, 'a.wav'));
  assert.equal(r.duration, 2);
  assert.equal(r.model, 'facebook/musicgen-small');
  assert.equal(r.seed, 7);
  // the new ones
  assert.equal(r.provider, 'local');
  assert.deepEqual([r.format, r.mime, r.ext, r.sampleRate, r.channels, r.durationSeconds], ['wav', 'audio/wav', 'wav', 32000, 1, 2]);
  assert.equal(r.costUsd, 0);
  assert.deepEqual(r.licence, { licence: 'CC-BY-NC-4.0', commercialUse: false, attributionRequired: true, termsUrl: 'https://creativecommons.org/licenses/by-nc/4.0/', watermark: null });
  assert.equal(r.ignored, undefined);
  assert.equal(calls.length, 0, 'no cloud request');
  assert.equal(ledgerOf(APP).calls, before, 'local MusicGen is not metered');

  // model 'small' / 'medium' still mean MusicGen
  await ctx.music.generate({ prompt: 'x', out: 'b.wav', model: 'medium' });
  assert.equal(genCalls[1].model, 'medium');
  await assert.rejects(() => Promise.resolve().then(() => ctx.music.generate({ prompt: 'x' })), /requires an app-relative "out" path/);
});

test('default path through the bridge: the same job shape, result a superset', async () => {
  const { jobId } = await capability.bridge['ai.music.generate'](appRef, { prompt: 'lofi', duration: 30 });
  const job = await jobResult(jobId);
  assert.equal(job.status, 'done', job.error);
  const r = job.result;
  assert.match(r.out, /^\.data\/music\/[a-z0-9]+\.wav$/);
  assert.equal(r.duration, 2);
  assert.equal(r.model, 'facebook/musicgen-small');
  assert.equal(r.seed, 42);
  assert.equal(r.provider, 'local');
  assert.equal(r.costUsd, 0);
  assert.equal(r.licence.commercialUse, false);
  assert.equal(r.ok, undefined);
  assert.equal(r.device, undefined);
  assert.equal(genCalls[0].prompt, 'lofi');
});

test('MusicGen: bpm / key become prompt hints; lyrics, negativePrompt and instrumental:false are ignored; mp3 throws', async () => {
  const r = await ctx.music.generate({ prompt: 'jazz', out: 'c.wav', bpm: 96, key: 'D minor', lyrics: '[Verse] hi', negativePrompt: 'drums', instrumental: false });
  assert.equal(genCalls[0].prompt, 'jazz, 96 BPM, in D minor');
  assert.deepEqual(r.ignored.sort(), ['instrumental', 'lyrics', 'negativePrompt']);
  assert.throws(() => music.prepare(APP, { prompt: 'x', format: 'mp3' }), /format "mp3" is not offered by musicgen-small \(wav\)/);
  // an .mp3 out with no format keeps today's behaviour (MusicGen writes wav)
  assert.equal(music.prepare(APP, { prompt: 'x' }, { outHint: 'x.mp3' }).format, 'wav');
});

// ---- Lyria ----------------------------------------------------------------------
test('Lyria: request body, measured audio, ignored, licence, catalog price, one ledger row', async () => {
  const before = ledgerOf(APP);
  const r = await ctx.music.generate({ prompt: 'epic orchestral', out: 'song.wav', model: 'lyria-3.5', format: 'wav', bpm: 90, key: 'A minor', seed: 5, duration: 60, negativePrompt: 'no drums', continueFrom: 'a.wav' });
  assert.equal(calls.length, 1);
  const c = calls[0];
  assert.equal(c.url, 'https://generativelanguage.googleapis.com/v1beta/interactions');
  assert.equal(c.headers['x-goog-api-key'], 'g-test-key');
  assert.equal(c.headers['Api-Revision'], '2026-05-20');
  assert.equal(c.body.model, 'lyria-3.5');
  assert.deepEqual(c.body.response_format, { type: 'audio', mime_type: 'audio/wav' });
  assert.equal(c.body.input, 'epic orchestral\nInstrumental only, no vocals.\nTempo: 90 BPM.\nKey: A minor.\nLength: about 60 seconds.');
  assert.equal(genCalls.length, 0, 'never enters the MusicGen queue');

  assert.equal(r.provider, 'google');
  assert.equal(r.model, 'lyria-3.5');
  assert.equal(r.seed, null);
  assert.deepEqual([r.format, r.mime, r.ext, r.sampleRate, r.channels, r.durationSeconds, r.duration], ['wav', 'audio/wav', 'wav', 48000, 2, 3, 3]);
  assert.equal(fs.statSync(path.join(dir, 'song.wav')).size, r.bytes);
  assert.deepEqual(r.ignored.sort(), ['continueFrom', 'duration', 'negativePrompt', 'seed']);
  assert.equal(r.lyrics, '[0.0:4.8] la la');
  assert.deepEqual(r.licence, { licence: 'Google Gemini API terms', commercialUse: 'unknown', attributionRequired: false, termsUrl: 'https://aistudio.google.com/docs/terms', watermark: 'synthid' });
  assert.equal(r.costUsd, 0.08);
  const after = ledgerOf(APP);
  assert.equal(after.calls - before.calls, 1);
  assert.ok(Math.abs(after.costUsd - before.costUsd - 0.08) < 1e-9);
});

test('Lyria: mp3 default (the out extension decides when offered), lyrics apart from the direction, clip length fixed', async () => {
  const r = await ctx.music.generate({ prompt: 'folk', out: 'f.mp3', model: 'google/lyria-3-clip-preview', lyrics: '[Verse]\nMorning light', duration: 90 });
  const body = calls[0].body;
  assert.deepEqual(body.response_format, { type: 'audio' });
  assert.equal(body.input, 'folk\n\nLyrics:\n[Verse]\nMorning light', 'no instrumental line; the clip model gets no length hint');
  assert.deepEqual([r.format, r.sampleRate, r.channels], ['mp3', 44100, 2]);
  assert.ok(Math.abs(r.durationSeconds - 30) < 0.1, String(r.durationSeconds));
  assert.deepEqual(r.ignored, ['duration']);
  assert.equal(r.costUsd, 0.04);
  assert.throws(() => music.prepare(APP, { prompt: 'x', model: 'lyria-3.5', instrumental: true, lyrics: 'la' }), /contradict/);
  assert.throws(() => music.prepare(APP, { prompt: 'x', model: 'lyria-3-clip-preview', format: 'wav' }), /not offered by lyria-3-clip-preview \(mp3\)/);
});

test('Lyria through the bridge: provider picks the default model; the result names the provider', async () => {
  const { jobId } = await capability.bridge['ai.music.generate'](appRef, { prompt: 'synthwave', provider: 'google' });
  const job = await jobResult(jobId);
  assert.equal(job.status, 'done', job.error);
  assert.match(job.result.out, /^\.data\/music\/[a-z0-9]+\.mp3$/);
  assert.equal(job.result.model, 'lyria-3.5');
  assert.equal(job.result.licence.watermark, 'synthid');
  assert.equal(job.meta.provider, 'google');
});

test('the owner\'s music default picks Lyria for a call that names nothing', async () => {
  platformSettings.set('mediaDefaults', { 'ai.music.generate': { model: 'lyria-3-pro-preview' } });
  const r = await ctx.music.generate({ prompt: 'x', out: 'd.mp3' });
  assert.equal(r.model, 'lyria-3-pro-preview');
  assert.equal(calls[0].body.model, 'lyria-3-pro-preview');
});

test('a safety block is E_CONTENT_BLOCKED and writes no ledger row', async () => {
  const before = ledgerOf(APP).calls;
  reply = () => json({ error: { message: 'Input blocked: The prompt could not be submitted. …', code: 'prohibited_content' } }, 400);
  await assert.rejects(ctx.music.generate({ prompt: 'x', out: 'e.mp3', model: 'lyria-3.5' }), (e) => e.code === 'E_CONTENT_BLOCKED' && /Input blocked/.test(e.message));
  reply = () => json({ id: 'x', status: 'failed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Output blocked by safety filters' }] }] });
  await assert.rejects(ctx.music.generate({ prompt: 'x', out: 'e.mp3', model: 'lyria-3.5' }), (e) => e.code === 'E_CONTENT_BLOCKED');
  assert.equal(ledgerOf(APP).calls, before);
  assert.ok(!fs.existsSync(path.join(dir, 'e.mp3')));
});

test('an exhausted cap refuses with E_NO_CREDITS before any request; MusicGen is not gated', async () => {
  const app = 'capped';
  spendPolicy.saveHost({ mode: 'local', enforce: true }); deploymentMode.invalidate();
  deploymentMode.setAppMode(app, 'deployed');
  spendPolicy.set(app, { profile: { preset: 'custom', caps: { app: { day: 0 }, principal: { day: 0 }, unattributed: { day: 0 } } } });
  try {
    assert.throws(() => music.prepare(app, { prompt: 'x', model: 'lyria-3.5' }), (e) => e.code === 'E_NO_CREDITS');
    assert.equal(calls.length, 0);
    assert.equal(music.prepare(app, { prompt: 'x' }).cloud, false, 'the local path never asks the gate');
  } finally {
    spendPolicy.remove(app);
    deploymentMode.setAppMode(app, 'default');
    spendPolicy.saveHost({ mode: 'local' }); deploymentMode.invalidate();
  }
});

test('bad values throw; an unknown model throws and names the valid ids', () => {
  assert.throws(() => music.prepare(APP, { prompt: 'x', format: 'ogg' }), /format must be one of wav, mp3/);
  assert.throws(() => music.prepare(APP, { prompt: 'x', model: 'lyria-3.5', bpm: 900 }), /bpm must be a number between 20 and 300/);
  assert.throws(() => music.prepare(APP, { prompt: 'x', model: 'lyria-3.5', key: 'banana' }), /key must name a musical key/);
  assert.throws(() => music.prepare(APP, { prompt: 'x', instrumental: 'yes' }), /instrumental must be true or false/);
  assert.throws(() => music.prepare(APP, { prompt: '' }), /prompt is required/);
  assert.throws(() => music.prepare(APP, { prompt: 'x', model: 'lyria-9' }), /unknown music model "lyria-9"\. Valid: .*musicgen-small.*lyria-3\.5/);
  assert.throws(() => music.prepare(APP, { prompt: 'x', provider: 'acme' }), /unknown music provider "acme"/);
  keys = {};
  assert.throws(() => music.prepare(APP, { prompt: 'x', model: 'lyria-3.5' }), /Google \(Lyria\) API key not configured/);
});

test('cancelling aborts the Lyria request (direct signal and bridge job cancel)', async () => {
  let seen = null;
  reply = (url, init) => new Promise((resolve, reject) => {
    seen = init.signal;
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
  });
  const ac = new AbortController();
  const plan = music.prepare(APP, { prompt: 'x', model: 'lyria-3.5' });
  const p = music.execute(plan, { outFile: path.join(dir, 'z.mp3'), signal: ac.signal });
  await new Promise((r) => setImmediate(r));
  ac.abort();
  await assert.rejects(p, /cancelled/);
  assert.equal(seen.aborted, true);

  seen = null;
  const { jobId } = await capability.bridge['ai.music.generate'](appRef, { prompt: 'x', model: 'lyria-3.5' });
  await new Promise((r) => setImmediate(r));
  assert.ok(seen && !seen.aborted);
  appJobs.cancelJob(APP, jobId);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(seen.aborted, true);
  assert.equal(appJobs.getJob(APP, jobId).status, 'cancelled');
});

// ---- catalog, status, pricing -------------------------------------------------------
test('mediaModels({ kind: "music" }) lists MusicGen and Lyria with the music params, price per song and licence', () => {
  musicMl.installed = () => false;
  const cat = mediaCatalog.list({ kind: 'music' });
  assert.deepEqual(cat.models.map((m) => m.modelId).sort(), ['lyria-3-clip-preview', 'lyria-3-pro-preview', 'lyria-3.5', 'musicgen-medium', 'musicgen-small']);
  assert.deepEqual(cat, { ...mediaCatalog.list({ method: 'ai.music.generate' }), refreshing: cat.refreshing });
  assert.deepEqual(cat.defaults['ai.music.generate'], { model: 'musicgen-small', provider: 'local' });
  const by = Object.fromEntries(cat.models.map((m) => [m.modelId, m]));
  const small = by['musicgen-small'];
  assert.deepEqual([small.kind, small.provider, small.usable, small.unusableReason, small.builtinDefault, small.isDefault], ['music', 'local', false, 'not-installed', true, true]);
  assert.deepEqual(small.unitPrice, { unit: 'song', usd: 0 });
  assert.equal(small.price, 'free (local)');
  assert.deepEqual([small.params.formats, small.params.maxDurationSeconds, small.params.sampleRate, small.params.channels, small.params.instrumentalControl, small.params.lyrics], [['wav'], 30, 32000, 1, 'always', false]);
  assert.equal(small.params.licence.commercialUse, false);
  const full = by['lyria-3.5'];
  assert.deepEqual([full.provider, full.usable, full.unusableReason], ['google', true, null]);
  assert.deepEqual(full.unitPrice, { unit: 'song', usd: 0.08 });
  assert.deepEqual(full.params.formats, ['mp3', 'wav']);
  assert.equal(full.params.instrumentalControl, 'prompt');
  assert.equal(full.params.licence.watermark, 'synthid');
  assert.equal(by['lyria-3-clip-preview'].params.fixedDurationSeconds, 30);
  assert.deepEqual(by['lyria-3-clip-preview'].unitPrice, { unit: 'song', usd: 0.04 });
  musicMl.installed = () => true;
  assert.equal(mediaCatalog.list({ kind: 'music' }).models.find((m) => m.modelId === 'musicgen-small').usable, true);
  keys = {};
  assert.equal(mediaCatalog.list({ kind: 'music' }).models.find((m) => m.modelId === 'lyria-3.5').unusableReason, 'no-credential');
});

test('core\'s native catalog carries the Lyria rows with their per-song price', () => {
  core.listNativeModels = require('../../src/native-models').listNativeModels;
  try {
    const m = mediaCatalog.list({ kind: 'music' }).models;
    assert.deepEqual(m.map((x) => x.modelId).sort(), ['lyria-3-clip-preview', 'lyria-3-pro-preview', 'lyria-3.5', 'musicgen-medium', 'musicgen-small']);
    assert.equal(m.find((x) => x.modelId === 'lyria-3.5').price, '$0.08 per song');
    assert.equal(m.find((x) => x.modelId === 'lyria-3-clip-preview').price, '$0.04 per song');
  } finally { core.listNativeModels = undefined; }
});

test('the refresh marks a Lyria id the listing lacks as missing, never the local models; realtime is not a song model', () => {
  assert.equal(lyria.classify('lyria-realtime-exp'), false);
  assert.equal(lyria.classify('lyria-4'), true);
  const state = { adapters: { 'ai.music.generate:google': { modelIds: ['lyria-3.5'] } }, voices: {} };
  assert.equal(mediaCatalog.existsAt({ method: 'ai.music.generate', provider: 'google', modelId: 'lyria-3-pro-preview' }, state), false);
  assert.equal(mediaCatalog.existsAt({ method: 'ai.music.generate', provider: 'local', modelId: 'musicgen-small' }, state), null);
});

test('status(): installed and queue unchanged, plus providers', () => {
  musicMl.installed = () => false;
  const st = music.status();
  const { providers, ...rest } = st;
  assert.deepEqual(rest, musicMl.status(), 'installed and queue are music-ml\'s, unchanged');
  assert.deepEqual(Object.keys(st.queue).sort(), ['pending', 'running', 'runningPrompt']);
  void providers;
  assert.deepEqual(st.providers.map(({ provider, usable, unusableReason }) => ({ provider, usable, unusableReason })), [
    { provider: 'local', usable: false, unusableReason: 'not-installed' },
    { provider: 'google', usable: true, unusableReason: null },
  ]);
  keys = {};
  assert.equal(ctx.music.status().providers[1].unusableReason, 'no-credential');
});

test('capability metadata: metered per song, the cloud path names its spend service', () => {
  const cap = capabilities.get('music');
  assert.equal(cap.cost, 'metered');
  assert.deepEqual(cap.spend.units, { 'ai.music.generate': 'song', 'ai.music.analyze': 'free', 'ai.music.status': 'free' });
  assert.deepEqual(cap.methods, ['ai.music.generate', 'ai.music.analyze', 'ai.music.status']);
  assert.deepEqual(cap.ctx, ['music']);
});

// ---- tools ------------------------------------------------------------------------
const session = (holder) => ({ id: 's1', mode: 'grant', toolNames: [], holder });
const textOf = (r) => r.content[0].text;

test('music_generate: a registered broker built-in beside sound_generate; writes into cwd; licence in the result', async () => {
  const tool = builtinTools.find((t) => t.name === 'music_generate');
  assert.ok(tool && builtinTools.some((t) => t.name === 'sound_generate'));
  const cwd = fs.mkdtempSync(path.join(tmp, 'cwd-'));
  const worker = session({ type: 'worker', runId: 'run-m', address: 'w1', instanceId: 'i1', cwd });
  assert.ok(tool.when(worker) && !tool.when({ id: 'x' }));

  const ok = await tool.handler({ prompt: 'ambient', model: 'lyria-3.5', dest: 'assets/bed.mp3', seed: 3 }, worker);
  assert.ok(!ok.isError, textOf(ok));
  const out = JSON.parse(textOf(ok));
  assert.equal(out.path, path.join(cwd, 'assets', 'bed.mp3'));
  assert.match(out.uri, /^vc-artifact:\/\//);
  assert.equal(ok.content[1].type, 'resource_link');
  assert.equal(out.licence.commercialUse, 'unknown');
  assert.equal(out.costUsd, 0.08);
  assert.deepEqual(out.ignored, ['seed']);
  assert.ok(!textOf(ok).includes(fs.readFileSync(out.path).toString('base64').slice(0, 40)), 'no base64 in the text');

  calls = [];
  const bad = await tool.handler({ prompt: 'x', model: 'lyria-3.5', dest: '../escape.mp3' }, worker);
  assert.equal(bad.isError, true);
  assert.equal(calls.length, 0, 'a bad dest is refused before anything is paid');

  const local = JSON.parse(textOf(await tool.handler({ prompt: 'x' }, worker)));
  assert.deepEqual([local.provider, local.format, local.costUsd, local.licence.commercialUse], ['local', 'wav', 0, false]);
});

test('Horst facet music_generate (__platform____music_generate): cloud only, artifact plus licence', async () => {
  const t = capabilities.horstTools().find((x) => x.def.name === 'music_generate');
  assert.equal(t.capability, 'music');
  const caller = { type: 'platform', origin: 'horst' };
  const r = await t.handler({ prompt: 'jingle' }, caller);
  assert.ok(!r.isError, textOf(r));
  assert.equal(calls[0].body.model, 'lyria-3.5', 'no model and a local default → Lyria');
  assert.match(textOf(r), /vc-artifact:\/\//);
  assert.match(textOf(r), /"commercialUse": "unknown"/);
  assert.equal(r.content[1].type, 'resource_link');
  const loc = await t.handler({ prompt: 'x', model: 'musicgen-small' }, caller);
  assert.equal(loc.isError, true);
  assert.match(textOf(loc), /local MusicGen/);
});

// ---- the measuring helpers ---------------------------------------------------------
test('container helpers: wavInfo and mp3Info read rate, channels and length from the bytes', () => {
  assert.deepEqual(container.wavInfo(wav(1.5, 48000, 2)), { channels: 2, sampleRate: 48000, bits: 16, durationSeconds: 1.5 });
  const m = container.mp3Info(mp3(10));
  assert.deepEqual([m.sampleRate, m.channels], [44100, 2]);
  assert.ok(Math.abs(m.durationSeconds - 10) < 0.03);
  assert.equal(container.wavInfo(Buffer.from('nope')), null);
  assert.equal(container.mp3Info(Buffer.alloc(100)), null);
});
