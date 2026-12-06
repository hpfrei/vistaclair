// ai.video.generate through a stubbed fetch and a stubbed ffprobe/ffmpeg (no
// vendor call, no spend, no ffmpeg run): estimateOnly (no fetch, no ledger row),
// maxUsd before any fetch, bad values, the ignored list, audio:false, success
// (file, licence, costUsd, one ledger row, request body), frames (path, data:
// URI, artifact), the uri delivery, a block (no ledger row), abort, timeouts and
// provider errors, the spend gate, the bridge job, the catalog and the pricing.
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
const mediaFfmpeg = require('../src/apps/media-ffmpeg');
const spendPricing = require('../src/apps/spend-pricing');
const video = require('../src/apps/ai-video');
const capability = require('../src/apps/capabilities/audio');
const art = require('../src/apps/app-artifacts');
const { safeJoin } = require('../src/utils');

const APP = 'v-app';
const appsDir = makeAppsDir({ [APP]: { capabilities: { audio: true } } });
appManager.setAppsDir(appsDir);
platformSettings.init(appsDir);
appJobs.init({ appsDir, broadcaster: { broadcast() {} } });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-video-'));
spendPolicy.init({ dataHome: tmp });
spendLedger.init({ dataHome: tmp });
deploymentMode.init({ hostConfig: { isSlave: () => false }, appManager: { list: () => [] } });
spendPolicy.saveHost({ mode: 'local' });
deploymentMode.invalidate();
art.init({ dir: path.join(tmp, 'artifacts') });

const dir = path.join(appsDir, APP);
const appRef = { name: APP, dir, resolvePath: (rel) => safeJoin(dir, rel) };
const ctx = capability.buildCtx(appRef);

const saved = { fetch: global.fetch, resolve: core.resolveProviderKey, native: core.listNativeModels, probe: mediaFfmpeg.probeMedia, strip: mediaFfmpeg.stripAudioTrack };
let keys = { google: 'g-test-key' };
core.resolveProviderKey = (k) => keys[k] || '';
core.listNativeModels = undefined; // the adapter's seed carries the video model
test.after(() => {
  global.fetch = saved.fetch; core.resolveProviderKey = saved.resolve; core.listNativeModels = saved.native;
  mediaFfmpeg.probeMedia = saved.probe; mediaFfmpeg.stripAudioTrack = saved.strip;
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ---- stubs -----------------------------------------------------------------------
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(600, 7)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 1)]);
const interaction = (data, extra = {}) => ({
  id: 'v1_x', status: 'completed', object: 'interaction', model: 'gemini-omni-1.2-flash',
  steps: [{ type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', ...(data ? { data: data.toString('base64') } : {}), ...extra }] }],
});
const json = (body, status = 200) => ({ ok: status < 300, status, statusText: 'x', headers: new Map(), json: async () => body, text: async () => JSON.stringify(body), arrayBuffer: async () => Buffer.from(JSON.stringify(body)) });
let calls = [];
let reply = null;
global.fetch = async (url, init) => {
  calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null, signal: init.signal });
  if (reply) return reply(url, init);
  return json(interaction(MP4));
};
let probeFacts;
let stripped;
test.beforeEach(() => {
  calls = []; reply = null; keys = { google: 'g-test-key' }; stripped = [];
  platformSettings.set('mediaDefaults', '');
  probeFacts = { durationSeconds: 10.02, width: 1280, height: 720, fps: 24, hasAudio: true };
  mediaFfmpeg.probeMedia = async () => (probeFacts ? { ...probeFacts } : null);
  mediaFfmpeg.stripAudioTrack = async (inFile, outFile) => { stripped.push(inFile); fs.writeFileSync(outFile, Buffer.concat([MP4, Buffer.from('noaudio')])); };
});

const ledgerOf = (app) => spendLedger.summary(app, { days: 1 }).byMethod['ai.video.generate'] || { calls: 0, costUsd: 0 };
const codeIs = (code) => (e) => e.code === code;
async function jobResult(jobId) {
  for (let i = 0; i < 200; i++) {
    const j = appJobs.getJob(APP, jobId);
    if (j && j.status !== 'running') return j;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('job did not finish');
}

// ---- estimateOnly, maxUsd ----------------------------------------------------------
test('estimateOnly: the price at once, no fetch, no ledger row, no out needed (bridge and ctx)', async () => {
  const before = ledgerOf(APP).calls;
  const viaBridge = await capability.bridge['ai.video.generate'](appRef, { prompt: 'a fox', durationSeconds: 8, resolution: '1080p', estimateOnly: true });
  assert.deepEqual(viaBridge, { estimateUsd: 0.832, model: 'gemini-omni-1.2-flash', provider: 'google', durationSeconds: 8, resolution: '1080p', rateUsdPerSecond: 0.104, pricedBy: 'default' });
  const viaCtx = await ctx.video.generate({ prompt: 'a fox', estimateOnly: true });
  assert.equal(viaCtx.estimateUsd, 0.7); // 10 s at 720p (defaults), $0.07/s
  assert.equal(viaCtx.resolution, '720p');
  assert.equal(calls.length, 0);
  assert.equal(ledgerOf(APP).calls, before);
  keys = {};
  assert.equal((await ctx.video.generate({ prompt: 'x', estimateOnly: true })).estimateUsd, 0.7, 'a price needs no key');
});

test('the per-second price by resolution, and an admin override', () => {
  const at = (r) => video.prepare(APP, { prompt: 'x', resolution: r, durationSeconds: 10, estimateOnly: true }).estimate.estimateUsd;
  assert.deepEqual(['360p', '720p', '1080p', '4k'].map(at), [0.23, 0.7, 1.04, 2.09]);
  spendPolicy.saveHost({ mode: 'local', unitPrices: { 'ai.video.generate@gemini-omni-1.2-flash@1080p': 0.5 } });
  try {
    const e = video.prepare(APP, { prompt: 'x', resolution: '1080p', durationSeconds: 10, estimateOnly: true }).estimate;
    assert.equal(e.estimateUsd, 5);
    assert.equal(e.pricedBy, 'admin');
    assert.equal(at('720p'), 0.7);
  } finally { spendPolicy.saveHost({ mode: 'local', unitPrices: {} }); }
});

test('maxUsd below the estimate throws E_COST_EXCEEDS_MAX before any fetch, gate or ledger row', async () => {
  const before = ledgerOf(APP).calls;
  await assert.rejects(ctx.video.generate({ prompt: 'x', out: 'a.mp4', maxUsd: 0.5 }), (e) => e.code === 'E_COST_EXCEEDS_MAX' && e.estimateUsd === 0.7 && e.maxUsd === 0.5);
  await assert.rejects(capability.bridge['ai.video.generate'](appRef, { prompt: 'x', maxUsd: 0.1 }), codeIs('E_COST_EXCEEDS_MAX'));
  assert.equal(calls.length, 0);
  assert.equal(ledgerOf(APP).calls, before);
  const r = await ctx.video.generate({ prompt: 'x', out: 'a.mp4', maxUsd: 0.7 });
  assert.equal(r.costUsd, 0.7, 'a cap equal to the estimate passes');
});

// ---- validation ----------------------------------------------------------------------
test('bad values are E_BAD_PARAMS before a job, a key or a fetch', async () => {
  const bad = (p) => assert.throws(() => video.prepare(APP, { prompt: 'x', ...p }), codeIs('E_BAD_PARAMS'));
  assert.throws(() => video.prepare(APP, {}), codeIs('E_BAD_PARAMS'));
  assert.throws(() => video.prepare(APP, { prompt: '   ' }), /prompt is required/);
  bad({ durationSeconds: 2 });
  bad({ durationSeconds: 16 });
  bad({ durationSeconds: 5.5 });
  bad({ durationSeconds: 'ten' });
  bad({ aspectRatio: '1:1' });
  bad({ resolution: '8k' });
  bad({ audio: 'yes' });
  bad({ maxUsd: -1 });
  bad({ estimateOnly: 'yes' });
  bad({ model: 'veo-9' });
  bad({ lastImage: PNG.toString('base64') + 'A'.repeat(200) });
  const img = 'data:image/png;base64,' + PNG.toString('base64');
  bad({ image: img, lastImage: img, durationSeconds: 11 }); // first + last frame: at most 10 s
  assert.equal(video.prepare(APP, { prompt: 'x', image: img, lastImage: img, durationSeconds: 10, estimateOnly: true }).g.durationSeconds, 10);
  assert.equal(video.prepare(APP, { prompt: 'x', image: img, durationSeconds: 15, estimateOnly: true }).g.durationSeconds, 15);
  assert.throws(() => video.prepare(APP, { prompt: 'x', image: 'data:text/plain;base64,aGk=', estimateOnly: true }), /PNG, JPEG or WebP/);
  assert.throws(() => ctx.video.generate({ prompt: 'x' }), codeIs('E_BAD_PARAMS'), 'out is required');
  assert.throws(() => video.prepare(APP, { prompt: 'x', durationSeconds: 5 }, { outHint: 'clip.webm' }), /out must end in \.mp4/);
  await assert.rejects(capability.bridge['ai.video.generate'](appRef, { prompt: 'x', durationSeconds: 99 }), codeIs('E_BAD_PARAMS'));
  assert.equal(calls.length, 0);
});

test('a missing key is E_PROVIDER_UNAVAILABLE before any fetch', () => {
  keys = {};
  assert.throws(() => video.prepare(APP, { prompt: 'x' }), (e) => e.code === 'E_PROVIDER_UNAVAILABLE' && /API key not configured/.test(e.message));
  assert.equal(calls.length, 0);
});

// ---- success ---------------------------------------------------------------------------
test('success: request body, file written, measured facts, licence, costUsd, ignored, one ledger row', async () => {
  const before = ledgerOf(APP);
  const r = await ctx.video.generate({ prompt: ' a fox in snow ', out: 'v/fox.mp4', durationSeconds: 10, aspectRatio: '9:16', resolution: '720p', fps: 60, seed: 3, negativePrompt: 'blur' });
  assert.equal(calls.length, 1);
  const c = calls[0];
  assert.equal(c.url, 'https://generativelanguage.googleapis.com/v1beta/interactions');
  assert.equal(c.headers['x-goog-api-key'], 'g-test-key');
  assert.deepEqual(c.body, { model: 'gemini-omni-1.2-flash', input: 'a fox in snow', response_format: { type: 'video', aspect_ratio: '9:16', resolution: '720p', duration: '10s' } });
  assert.deepEqual(fs.readFileSync(path.join(dir, 'v/fox.mp4')), MP4);
  assert.equal(r.out, path.join(dir, 'v/fox.mp4'));
  assert.deepEqual([r.mimeType, r.durationSeconds, r.width, r.height, r.fps, r.hasAudio, r.measured], ['video/mp4', 10.02, 1280, 720, 24, true, true]);
  assert.deepEqual([r.model, r.provider, r.costUsd, r.resolution, r.aspectRatio], ['gemini-omni-1.2-flash', 'google', 0.7, '720p', '9:16']);
  assert.deepEqual(r.ignored, ['negativePrompt', 'seed', 'fps']);
  assert.deepEqual(r.licence, { licence: 'Google Gemini API terms', commercialUse: 'unknown', attributionRequired: false, termsUrl: 'https://aistudio.google.com/docs/terms', watermark: 'synthid' });
  assert.equal(stripped.length, 0, 'audio stays unless asked');
  const after = ledgerOf(APP);
  assert.equal(after.calls, before.calls + 1);
  assert.ok(Math.abs(after.costUsd - before.costUsd - 0.7) < 1e-9);
});

test('audio:false strips the track with ffmpeg and reports hasAudio false; without ffmpeg the video keeps its sound and says so', async () => {
  const r = await ctx.video.generate({ prompt: 'x', out: 'q.mp4', audio: false, resolution: '360p', durationSeconds: 4 });
  assert.equal(stripped.length, 1);
  assert.equal(r.hasAudio, false);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'q.mp4')), Buffer.concat([MP4, Buffer.from('noaudio')]));
  assert.equal(r.ignored, undefined);
  assert.equal(r.costUsd, 0.092);
  assert.equal(fs.existsSync(path.join(dir, 'q.mp4.full.mp4')), false, 'the temporary copy is removed');

  mediaFfmpeg.stripAudioTrack = async () => { throw new Error('no ffmpeg'); };
  const r2 = await ctx.video.generate({ prompt: 'x', out: 'q2.mp4', audio: false, durationSeconds: 3 });
  assert.equal(r2.hasAudio, true);
  assert.deepEqual(r2.ignored, ['audio']);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'q2.mp4')), MP4);
});

test('without ffprobe the measured fields are null and `measured` is false', async () => {
  probeFacts = null;
  const r = await ctx.video.generate({ prompt: 'x', out: 'n.mp4', durationSeconds: 3 });
  assert.deepEqual([r.durationSeconds, r.width, r.height, r.fps, r.hasAudio, r.measured], [null, null, null, null, null, false]);
  assert.equal(r.requestedDurationSeconds, 3);
  assert.equal(r.bytes, MP4.length);
});

test('frames: an app path, a data: URI and an artifact reach the request as image parts; the last frame comes second', async () => {
  fs.mkdirSync(path.join(dir, 'frames'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'frames/first.png'), PNG);
  const view = await art.putPlatform(PNG, { mime: 'image/png', name: 'last.png' }, { producer: { platform: 'horst', tool: 'image_generate' } });
  // not readable by the app yet
  assert.throws(() => video.prepare(APP, { prompt: 'x', image: view.uri, estimateOnly: true }), (e) => e.code === 'E_BAD_PARAMS' && /no read access/.test(e.message));
  art.grant(view.uri, { type: 'app', app: APP });
  await ctx.video.generate({ prompt: 'move', out: 'f.mp4', image: 'frames/first.png', lastImage: view.uri, durationSeconds: 6 });
  const input = calls[0].body.input;
  assert.equal(input.length, 3);
  assert.deepEqual([input[0].type, input[0].mime_type, input[0].role, input[0].data], ['image', 'image/png', undefined, PNG.toString('base64')]);
  assert.deepEqual([input[1].type, input[1].role, input[1].data], ['image', undefined, PNG.toString('base64')], 'the order says first and last frame (Google docs: no role)');
  assert.deepEqual(input[2], { type: 'text', text: 'move' });

  await ctx.video.generate({ prompt: 'move', out: 'f2.mp4', image: 'data:image/png;base64,' + PNG.toString('base64') });
  const one = calls[1].body.input;
  assert.equal(one.length, 2);
  assert.equal(one[0].role, undefined, 'a lone first frame is a plain image part');

  assert.throws(() => video.prepare(APP, { prompt: 'x', image: '../../etc/passwd.png', estimateOnly: true }), codeIs('E_BAD_PARAMS'));
  assert.throws(() => video.prepare(APP, { prompt: 'x', image: 'vc-artifact://art_0000000000000000-0000', estimateOnly: true }), /unknown artifact/);
});

test('a larger answer is asked for as a uri and downloaded at once with the key', async () => {
  reply = (url) => (url.includes('/interactions')
    ? json(interaction(null, { uri: 'https://files.example/v/abc' }))
    : { ok: true, status: 200, arrayBuffer: async () => MP4, text: async () => '' });
  const r = await ctx.video.generate({ prompt: 'x', out: 'big.mp4', resolution: '1080p', durationSeconds: 15 });
  assert.equal(calls[0].body.response_format.delivery, 'uri');
  assert.equal(calls[1].url, 'https://files.example/v/abc');
  assert.equal(calls[1].headers['x-goog-api-key'], 'g-test-key');
  assert.deepEqual(fs.readFileSync(path.join(dir, 'big.mp4')), MP4);
  assert.equal(r.costUsd, 1.56);
});

test('an answer still in progress is polled until the video is there', async () => {
  let n = 0;
  reply = (url) => {
    if (n++ === 0) return json({ id: 'v1_p', status: 'in_progress', steps: [] });
    assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/interactions/v1_p');
    return json(interaction(MP4));
  };
  const plan = video.prepare(APP, { prompt: 'x' });
  const r = await video.execute(plan, { outFile: path.join(dir, 'p.mp4'), pollMs: 1 });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, 'GET');
});

// ---- failures: no ledger row ---------------------------------------------------------------
test('a safety block is E_CONTENT_BLOCKED with a short reason and no ledger row, file or cost', async () => {
  const before = ledgerOf(APP).calls;
  reply = () => json({ error: { message: 'Input blocked: The prompt could not be submitted.\nSee policy.', code: 'prohibited_content' } }, 400);
  await assert.rejects(ctx.video.generate({ prompt: 'x', out: 'e.mp4' }), (e) => e.code === 'E_CONTENT_BLOCKED' && e.reason === 'Input blocked: The prompt could not be submitted. See policy.');
  reply = () => json({ id: 'x', status: 'failed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Output blocked by safety filters' }] }] });
  await assert.rejects(ctx.video.generate({ prompt: 'x', out: 'e.mp4' }), codeIs('E_CONTENT_BLOCKED'));
  assert.equal(fs.existsSync(path.join(dir, 'e.mp4')), false);
  assert.equal(ledgerOf(APP).calls, before);
});

test('network, 5xx, key, quota and model-gone answers are E_PROVIDER_UNAVAILABLE; no ledger row', async () => {
  const before = ledgerOf(APP).calls;
  const status = (s, body) => { reply = () => json(body || { error: { message: 'nope' } }, s); };
  status(503); await assert.rejects(ctx.video.generate({ prompt: 'x', out: 'e.mp4' }), (e) => e.code === 'E_PROVIDER_UNAVAILABLE' && e.status === 503);
  status(401); await assert.rejects(ctx.video.generate({ prompt: 'x', out: 'e.mp4' }), (e) => e.code === 'E_PROVIDER_UNAVAILABLE' && /refused the API key/.test(e.message));
  status(429); await assert.rejects(ctx.video.generate({ prompt: 'x', out: 'e.mp4' }), (e) => e.code === 'E_PROVIDER_UNAVAILABLE' && /quota, billing or rate limit/.test(e.message));
  status(404); await assert.rejects(ctx.video.generate({ prompt: 'x', out: 'e.mp4' }), (e) => e.code === 'E_PROVIDER_UNAVAILABLE' && /not available/.test(e.message));
  reply = () => { throw new Error('socket hang up'); };
  await assert.rejects(ctx.video.generate({ prompt: 'x', out: 'e.mp4' }), (e) => e.code === 'E_PROVIDER_UNAVAILABLE' && /socket hang up/.test(e.message));
  reply = () => json({ id: 'x', status: 'completed', steps: [] });
  await assert.rejects(ctx.video.generate({ prompt: 'x', out: 'e.mp4' }), (e) => e.code === 'E_PROVIDER_UNAVAILABLE' && /no video/.test(e.message));
  assert.equal(ledgerOf(APP).calls, before);
});

test('a request past the deadline is E_TIMEOUT', async () => {
  reply = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })), { once: true });
  });
  const before = ledgerOf(APP).calls;
  await assert.rejects(video.execute(video.prepare(APP, { prompt: 'x' }), { outFile: path.join(dir, 't.mp4'), timeout: 20 }), codeIs('E_TIMEOUT'));
  assert.equal(ledgerOf(APP).calls, before);
});

test('cancelling aborts the fetch: E_CANCELLED, no file, no ledger row (direct signal and bridge job cancel)', async () => {
  const before = ledgerOf(APP).calls;
  let seen = null;
  reply = (url, init) => new Promise((resolve, reject) => {
    seen = init.signal;
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
  });
  const ac = new AbortController();
  const p = ctx.video.generate({ prompt: 'x', out: 'z.mp4', signal: ac.signal });
  await new Promise((r) => setImmediate(r));
  ac.abort();
  await assert.rejects(p, codeIs('E_CANCELLED'));
  assert.equal(seen.aborted, true);
  await assert.rejects(ctx.video.generate({ prompt: 'x', out: 'z.mp4', signal: AbortSignal.abort() }), codeIs('E_CANCELLED'));

  seen = null;
  const { jobId } = await capability.bridge['ai.video.generate'](appRef, { prompt: 'x' });
  await new Promise((r) => setImmediate(r));
  assert.ok(seen && !seen.aborted);
  appJobs.cancelJob(APP, jobId);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(seen.aborted, true);
  assert.equal(appJobs.getJob(APP, jobId).status, 'cancelled');
  assert.equal(fs.existsSync(path.join(dir, 'z.mp4')), false);
  assert.equal(ledgerOf(APP).calls, before);
});

// ---- the gate, the bridge job ----------------------------------------------------------------
test('a spend refusal throws its gate code before any request', () => {
  const app = 'v-capped';
  spendPolicy.saveHost({ mode: 'local' });
  const spendGate = require('../src/apps/spend-gate');
  const orig = spendGate.authorize;
  spendGate.authorize = () => { const e = new Error('no credits'); e.code = 'E_NO_CREDITS'; throw e; };
  try {
    assert.throws(() => video.prepare(app, { prompt: 'x' }), codeIs('E_NO_CREDITS'));
  } finally { spendGate.authorize = orig; }
  assert.equal(calls.length, 0);
});

test('the bridge runs a job: { jobId }, progress, a result with an app-relative out, never base64', async () => {
  const before = ledgerOf(APP).calls;
  const { jobId } = await capability.bridge['ai.video.generate'](appRef, { prompt: 'a fox', durationSeconds: 5, resolution: '360p' });
  assert.match(jobId, /./);
  const job = await jobResult(jobId);
  assert.equal(job.status, 'done');
  assert.equal(job.meta.model, 'gemini-omni-1.2-flash');
  assert.match(job.result.out, /^\.data\/video\/[a-z0-9]+\.mp4$/);
  assert.ok(fs.existsSync(path.join(dir, job.result.out)));
  assert.equal(job.result.costUsd, 0.115);
  assert.equal(job.result.licence.watermark, 'synthid');
  assert.equal(job.result.ok, undefined);
  assert.ok(JSON.stringify(job.result).length < 2000, 'no bytes in the result');
  assert.equal(ledgerOf(APP).calls, before + 1);
});

test('a failing job ends in error and keeps the code on the record', async () => {
  reply = () => json({ error: { message: 'Input blocked: x', code: 'prohibited_content' } }, 400);
  const { jobId } = await capability.bridge['ai.video.generate'](appRef, { prompt: 'x' });
  const job = await jobResult(jobId);
  assert.equal(job.status, 'error');
  assert.match(job.error, /safety filters/);
});

// ---- model chain, catalog, surface -----------------------------------------------------------------
test('the owner\'s video default fills the gaps a call leaves; the call wins', () => {
  platformSettings.set('mediaDefaults', { 'ai.video.generate': { model: 'gemini-omni-1.2-flash', resolution: '1080p', aspectRatio: '9:16', durationSeconds: 5, audio: false } });
  const g = video.prepare(APP, { prompt: 'x', estimateOnly: true }).g;
  assert.deepEqual([g.resolution, g.aspectRatio, g.durationSeconds, g.audio], ['1080p', '9:16', 5, false]);
  const h = video.prepare(APP, { prompt: 'x', resolution: '360p', estimateOnly: true }).g;
  assert.equal(h.resolution, '360p');
});

test('mediaModels({ kind: "video" }) lists the model with its price per second and resolution, params and licence', () => {
  const cat = mediaCatalog.list({ kind: 'video' });
  assert.deepEqual(cat.models.filter((m) => m.provider === 'google').map((m) => m.modelId), ['gemini-omni-1.2-flash']);
  assert.deepEqual(cat.models.filter((m) => m.provider === 'xai').map((m) => m.modelId), ['grok-imagine-video-1.5', 'grok-imagine-video-1.5-lite', 'grok-imagine-video']);
  assert.deepEqual(cat, { ...mediaCatalog.list({ method: 'ai.video.generate' }), refreshing: cat.refreshing });
  assert.deepEqual(cat.defaults['ai.video.generate'], { model: 'gemini-omni-1.2-flash', provider: 'google' });
  const m = cat.models.find((x) => x.modelId === 'gemini-omni-1.2-flash');
  assert.deepEqual([m.kind, m.method, m.provider, m.usable, m.builtinDefault, m.isDefault], ['video', 'ai.video.generate', 'google', true, true, true]);
  assert.deepEqual(m.unitPrice, { unit: 'second', usd: 0.07, byResolution: { '360p': 0.023, '720p': 0.07, '1080p': 0.104, '4k': 0.209 } });
  const p = m.params;
  assert.deepEqual([p.minDurationSeconds, p.maxDurationSeconds, p.aspectRatios, p.resolutions, p.audio, p.imageToVideo, p.requiresImage, p.lastFrame, p.referenceImages, p.negativePrompt, p.seed],
    [3, 15, ['16:9', '9:16'], ['360p', '720p', '1080p', '4k'], 'native', true, false, { maxDurationSeconds: 10 }, 6, false, false]);
  assert.equal(p.licence.watermark, 'synthid');
  keys = {};
  assert.equal(mediaCatalog.list({ kind: 'video' }).models.find((x) => x.modelId === 'gemini-omni-1.2-flash').unusableReason, 'no-credential');
});

test('core\'s native catalog carries the row with its price', () => {
  core.listNativeModels = require('../../src/native-models').listNativeModels;
  try {
    const m = mediaCatalog.list({ kind: 'video' }).models;
    assert.deepEqual(m.map((x) => x.modelId), ['gemini-omni-1.2-flash', 'grok-imagine-video-1.5', 'grok-imagine-video-1.5-lite', 'grok-imagine-video']);
    assert.equal(m[0].price, '$0.07 / sec (720p)');
    assert.deepEqual(m.slice(1).map((x) => x.price), ['$0.08 / sec', '$0.02 / sec', '$0.05 / sec']);
  } finally { core.listNativeModels = undefined; }
});

test('the surface: the method, the ctx member, the unit, the flag; the other methods are untouched', () => {
  assert.ok(capability.methods.includes('ai.video.generate'));
  assert.equal(capability.spend.units['ai.video.generate'], 'second');
  assert.ok(capability.ctx.includes('video'));
  assert.equal(typeof ctx.video.generate, 'function');
  assert.ok(capability.aliases.includes('video'));
  assert.equal(capability.flags['audio.video'](), true);
  for (const m of ['ai.transcribe', 'ai.tts', 'ai.ttsRender', 'ai.image', 'ai.sfx', 'ai.translate', 'ai.detect', 'ai.mediaModels', 'ai.voiceSample']) assert.ok(capability.methods.includes(m));
  assert.equal(spendPricing.rateFor('ai.video.generate', 'gemini-omni-1.2-flash').rate, 0.07);
  assert.equal(spendPricing.rateFor('ai.video.generate', 'other-model').priced, false);
});
