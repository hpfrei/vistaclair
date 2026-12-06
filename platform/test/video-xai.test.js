// ai.video.generate with the xAI adapter (media/adapters/video-xai.js) through a
// stubbed fetch and ffprobe (no vendor call, no spend): model resolution
// (provider 'xai', model, the platform default), the request shape, the async
// create → poll → download flow (the shapes of one measured call), estimateOnly
// without any fetch, per-model limits, audio:false as generate_audio, frames,
// blocks, 401/429, timeout and cancel, the catalog and the listing.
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
const media = require('../src/apps/media');
const video = require('../src/apps/ai-video');
const capability = require('../src/apps/capabilities/audio');
const { safeJoin } = require('../src/utils');

const APP = 'vx-app';
const appsDir = makeAppsDir({ [APP]: { capabilities: { audio: true } } });
appManager.setAppsDir(appsDir);
platformSettings.init(appsDir);
appJobs.init({ appsDir, broadcaster: { broadcast() {} } });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-video-xai-'));
spendPolicy.init({ dataHome: tmp });
spendLedger.init({ dataHome: tmp });
deploymentMode.init({ hostConfig: { isSlave: () => false }, appManager: { list: () => [] } });
spendPolicy.saveHost({ mode: 'local' });
deploymentMode.invalidate();

const dir = path.join(appsDir, APP);
const appRef = { name: APP, dir, resolvePath: (rel) => safeJoin(dir, rel) };
const ctx = capability.buildCtx(appRef);

const saved = { fetch: global.fetch, resolve: core.resolveProviderKey, native: core.listNativeModels, probe: mediaFfmpeg.probeMedia, strip: mediaFfmpeg.stripAudioTrack };
let keys = { xai: 'x-test-key', google: 'g-test-key' };
core.resolveProviderKey = (k) => keys[k] || '';
core.listNativeModels = undefined; // the adapters' seeds carry the models
test.after(() => {
  global.fetch = saved.fetch; core.resolveProviderKey = saved.resolve; core.listNativeModels = saved.native;
  mediaFfmpeg.probeMedia = saved.probe; mediaFfmpeg.stripAudioTrack = saved.strip;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(600, 7)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 1)]);
const VURL = 'https://vidgen.x.ai/xai-vidgen-bucket/xai-video-r1.mp4';
const json = (body, status = 200) => ({ ok: status < 300, status, statusText: 'x', headers: new Map(), json: async () => body, text: async () => JSON.stringify(body), arrayBuffer: async () => Buffer.from(JSON.stringify(body)) });
const bytes = (buf) => ({ ok: true, status: 200, statusText: 'OK', headers: new Map(), arrayBuffer: async () => buf, text: async () => '' });
const done = (extra = {}) => ({ status: 'done', video: { url: VURL, duration: 1, respect_moderation: true, ...extra }, model: 'grok-imagine-video-1.5', usage: { cost_in_usd_ticks: 1 }, progress: 100 });

let calls = [];
let reply = null;
// Default: create → { request_id }, one pending poll (202, no request_id — as measured), then done, then the file.
let polls = 0;
global.fetch = async (url, init) => {
  calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null, signal: init.signal });
  if (reply) return reply(url, init);
  if (url === 'https://api.x.ai/v1/videos/generations') return json({ request_id: 'r1' });
  if (url === 'https://api.x.ai/v1/videos/r1') return polls++ === 0 ? json({ status: 'pending', progress: 10 }, 202) : json(done());
  if (url === VURL) return bytes(MP4);
  throw new Error(`unexpected fetch ${url}`);
};
let probeFacts;
test.beforeEach(() => {
  calls = []; reply = null; polls = 0; keys = { xai: 'x-test-key', google: 'g-test-key' };
  platformSettings.set('mediaDefaults', '');
  probeFacts = { durationSeconds: 8.02, width: 848, height: 480, fps: 24, hasAudio: true };
  mediaFfmpeg.probeMedia = async () => (probeFacts ? { ...probeFacts } : null);
  mediaFfmpeg.stripAudioTrack = async () => { throw new Error('xAI audio:false must not strip'); };
});

const ledgerOf = (app) => spendLedger.summary(app, { days: 1 }).byMethod['ai.video.generate'] || { calls: 0, costUsd: 0 };
const codeIs = (code) => (e) => e.code === code;
// prepare + execute directly: ctx.video.generate cannot shorten the 5 s poll.
async function run(params, opts = {}) {
  const { signal, out = 'x.mp4', ...rest } = params;
  const plan = video.prepare(APP, { prompt: 'a red ball rolls', provider: 'xai', ...rest }, { outHint: out, resolvePath: appRef.resolvePath });
  return video.execute(plan, { outFile: path.join(dir, out), pollMs: 1, signal, ...opts });
}

test('the adapter is registered and served by the catalog; provider "xai" and the model name both pick it', () => {
  assert.equal(media.adapter('ai.video.generate', 'xai').keyProvider, 'xai');
  assert.ok(media.adaptersFor('ai.video.generate').some((a) => a.provider === 'xai'));
  const byProvider = video.prepare(APP, { prompt: 'x', provider: 'xai', estimateOnly: true });
  assert.deepEqual([byProvider.model, byProvider.adapter.provider], ['grok-imagine-video-1.5', 'xai']);
  const byModel = video.prepare(APP, { prompt: 'x', model: 'grok-imagine-video-1.5-lite', estimateOnly: true });
  assert.deepEqual([byModel.model, byModel.adapter.provider], ['grok-imagine-video-1.5-lite', 'xai']);
  const prefixed = video.prepare(APP, { prompt: 'x', model: 'xai/grok-imagine-video', estimateOnly: true });
  assert.deepEqual([prefixed.model, prefixed.adapter.provider], ['grok-imagine-video', 'xai']);
  assert.equal(video.prepare(APP, { prompt: 'x', estimateOnly: true }).adapter.provider, 'google', 'the built-in default stays Omni');
  platformSettings.set('mediaDefaults', { 'ai.video.generate': { model: 'grok-imagine-video-1.5-lite', resolution: '720p' } });
  const conf = video.prepare(APP, { prompt: 'x', estimateOnly: true });
  assert.deepEqual([conf.model, conf.g.resolution], ['grok-imagine-video-1.5-lite', '720p']);
  assert.throws(() => video.prepare(APP, { prompt: 'x', model: 'gemini-omni-1.2-flash', provider: 'xai', estimateOnly: true }), /belongs to provider/);
});

test('estimateOnly prices every xAI model without a fetch, a key or a ledger row', async () => {
  keys = {};
  const before = ledgerOf(APP).calls;
  const est = (model, extra = {}) => ctx.video.generate({ prompt: 'x', model, estimateOnly: true, ...extra });
  assert.deepEqual(await est('grok-imagine-video-1.5', { durationSeconds: 10, resolution: '1080p' }),
    { estimateUsd: 0.8, model: 'grok-imagine-video-1.5', provider: 'xai', durationSeconds: 10, resolution: '1080p', rateUsdPerSecond: 0.08, pricedBy: 'default' });
  assert.equal((await est('grok-imagine-video-1.5-lite', { durationSeconds: 5 })).estimateUsd, 0.1);
  const classic = await est('grok-imagine-video');
  assert.deepEqual([classic.estimateUsd, classic.durationSeconds, classic.resolution], [0.4, 8, '480p']); // defaults: 8 s at 480p, $0.05/s
  assert.equal(calls.length, 0);
  assert.equal(ledgerOf(APP).calls, before);
});

test('maxUsd below the estimate is E_COST_EXCEEDS_MAX before any fetch', async () => {
  await assert.rejects(run({ model: 'grok-imagine-video-1.5', durationSeconds: 10, maxUsd: 0.5 }), (e) => e.code === 'E_COST_EXCEEDS_MAX' && e.estimateUsd === 0.8);
  assert.equal(calls.length, 0);
});

test('limits come from the model: 1–15 s, ratios, resolutions per model, lastImage only on the 1.5 models', () => {
  const bad = (p, re) => assert.throws(() => video.prepare(APP, { prompt: 'x', provider: 'xai', estimateOnly: true, ...p }), (e) => e.code === 'E_BAD_PARAMS' && (!re || re.test(e.message)));
  bad({ durationSeconds: 0 }, /between 1 and 15/);
  bad({ durationSeconds: 16 });
  bad({ aspectRatio: '7:1' });
  bad({ resolution: '4k' });
  bad({ model: 'grok-imagine-video', resolution: '1080p' }, /480p, 720p/);
  const ok = (p) => video.prepare(APP, { prompt: 'x', provider: 'xai', estimateOnly: true, ...p }).g;
  assert.equal(ok({ durationSeconds: 1 }).durationSeconds, 1);
  assert.equal(ok({ durationSeconds: 15 }).durationSeconds, 15);
  assert.equal(ok({ aspectRatio: '21:9' }).aspectRatio, '21:9');
  assert.equal(ok({ model: 'grok-imagine-video-1.5-lite', resolution: '1080p' }).resolution, '1080p');
  const img = 'data:image/png;base64,' + PNG.toString('base64');
  assert.equal(ok({ image: img, lastImage: img, durationSeconds: 15 }).durationSeconds, 15, 'a last frame does not shorten the 1.5 models');
  bad({ model: 'grok-imagine-video', image: img, lastImage: img }, /no lastImage/);
  // Omni is unchanged next to it
  assert.throws(() => video.prepare(APP, { prompt: 'x', durationSeconds: 1, estimateOnly: true }), /between 3 and 15/);
});

test('the request: bearer key, model, prompt, duration, resolution, aspect ratio; no Omni fields; unsupported params are ignored', async () => {
  const r = await run({ prompt: ' a fox ', model: 'grok-imagine-video-1.5-lite', durationSeconds: 1, aspectRatio: '9:16', resolution: '480p', fps: 60, seed: 3, negativePrompt: 'blur' });
  const c = calls[0];
  assert.equal(c.url, 'https://api.x.ai/v1/videos/generations');
  assert.equal(c.method, 'POST');
  assert.equal(c.headers.Authorization, 'Bearer x-test-key');
  assert.deepEqual(c.body, { model: 'grok-imagine-video-1.5-lite', prompt: 'a fox', duration: 1, resolution: '480p', aspect_ratio: '9:16' });
  assert.deepEqual(r.ignored, ['negativePrompt', 'seed', 'fps']);
  assert.deepEqual([r.provider, r.model, r.resolution, r.aspectRatio, r.costUsd], ['xai', 'grok-imagine-video-1.5-lite', '480p', '9:16', 0.02]);
  assert.deepEqual(r.licence, { licence: 'xAI Terms of Service', commercialUse: 'unknown', attributionRequired: false, termsUrl: 'https://x.ai/legal/terms-of-service', watermark: null });
});

test('async flow: create → poll (202 without an id) → done → download without the key; file, facts, one ledger row', async () => {
  const before = ledgerOf(APP);
  const r = await run({ model: 'grok-imagine-video-1.5', durationSeconds: 8, resolution: '720p', out: 'v/ball.mp4' });
  assert.deepEqual(calls.map((c) => [c.method, c.url]), [
    ['POST', 'https://api.x.ai/v1/videos/generations'],
    ['GET', 'https://api.x.ai/v1/videos/r1'],
    ['GET', 'https://api.x.ai/v1/videos/r1'],
    ['GET', VURL],
  ]);
  assert.equal(calls[1].headers.Authorization, 'Bearer x-test-key');
  assert.equal(calls[3].headers.Authorization, undefined, 'the key is not sent to the result url');
  assert.deepEqual(fs.readFileSync(path.join(dir, 'v/ball.mp4')), MP4);
  assert.deepEqual([r.out, r.mimeType, r.width, r.height, r.hasAudio, r.measured, r.requestedDurationSeconds], [path.join(dir, 'v/ball.mp4'), 'video/mp4', 848, 480, true, true, 8]);
  assert.equal(r.costUsd, 0.64); // 8 s × $0.08
  const after = ledgerOf(APP);
  assert.equal(after.calls, before.calls + 1);
  assert.ok(Math.abs(after.costUsd - before.costUsd - 0.64) < 1e-9);
});

test('audio:false is sent as generate_audio:false and the file is not stripped; audio on sends nothing', async () => {
  const r = await run({ audio: false, durationSeconds: 2 });
  assert.equal(calls[0].body.generate_audio, false);
  assert.equal(r.ignored, undefined);
  calls = []; polls = 0;
  await run({ durationSeconds: 2 });
  assert.equal('generate_audio' in calls[0].body, false);
});

test('frames go out as { url: data URI }; with a first frame no aspect_ratio is sent; the last frame is last_frame', async () => {
  fs.mkdirSync(path.join(dir, 'frames'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'frames/first.png'), PNG);
  const uri = 'data:image/png;base64,' + PNG.toString('base64');
  await run({ model: 'grok-imagine-video-1.5', image: 'frames/first.png', lastImage: uri, durationSeconds: 6 });
  const b = calls[0].body;
  assert.deepEqual(b.image, { url: uri });
  assert.deepEqual(b.last_frame, { url: uri });
  assert.equal('aspect_ratio' in b, false);
  calls = []; polls = 0;
  await run({ model: 'grok-imagine-video', image: uri, durationSeconds: 2 });
  assert.deepEqual([calls[0].body.image, 'last_frame' in calls[0].body], [{ url: uri }, false]);
});

test('a moderation block (a failed job, a filtered video, a 400 refusal) is E_CONTENT_BLOCKED: no file, no ledger row', async () => {
  const before = ledgerOf(APP).calls;
  const create = (url) => (url.endsWith('/generations') ? json({ request_id: 'r1' }) : null);
  reply = (url) => create(url) || json({ status: 'failed', error: { code: 'invalid_argument', message: 'Generated video rejected by content moderation.' } });
  await assert.rejects(run({ out: 'e1.mp4' }), (e) => e.code === 'E_CONTENT_BLOCKED' && /moderation/.test(e.reason));
  reply = (url) => create(url) || json(done({ respect_moderation: false }));
  await assert.rejects(run({ out: 'e2.mp4' }), codeIs('E_CONTENT_BLOCKED'));
  reply = () => json({ error: 'Content violates the usage guidelines and was blocked by moderation' }, 400);
  await assert.rejects(run({ out: 'e3.mp4' }), codeIs('E_CONTENT_BLOCKED'));
  assert.equal(fs.existsSync(path.join(dir, 'e1.mp4')), false);
  assert.equal(ledgerOf(APP).calls, before);
});

test('other failed jobs: bad input is E_BAD_PARAMS, expired / unknown is E_PROVIDER_UNAVAILABLE; no ledger row', async () => {
  const before = ledgerOf(APP).calls;
  const answer = (body) => { reply = (url) => (url.endsWith('/generations') ? json({ request_id: 'r1' }) : json(body)); };
  answer({ status: 'failed', error: { code: 'invalid_argument', message: 'Prompt cannot be empty. Please provide a prompt.' } });
  await assert.rejects(run({ out: 'e.mp4' }), (e) => e.code === 'E_BAD_PARAMS' && /Prompt cannot be empty/.test(e.message));
  answer({ status: 'expired' });
  await assert.rejects(run({ out: 'e.mp4' }), codeIs('E_PROVIDER_UNAVAILABLE'));
  answer({ status: 'failed', error: { code: 'service_unavailable', message: 'retry later' } });
  await assert.rejects(run({ out: 'e.mp4' }), (e) => e.code === 'E_PROVIDER_UNAVAILABLE' && /service_unavailable/.test(e.message));
  answer({ status: 'done' });
  await assert.rejects(run({ out: 'e.mp4' }), (e) => e.code === 'E_PROVIDER_UNAVAILABLE' && /no video/.test(e.message));
  assert.equal(ledgerOf(APP).calls, before);
});

test('401 / 403 and 429 are E_PROVIDER_UNAVAILABLE with the vendor named; 404 is model-gone; a failed download too', async () => {
  const before = ledgerOf(APP).calls;
  const status = (s, body) => { reply = () => json(body || { error: 'nope' }, s); };
  status(401); await assert.rejects(run({ out: 'e.mp4' }), (e) => e.code === 'E_PROVIDER_UNAVAILABLE' && e.status === 401 && /xAI refused the API key/.test(e.message));
  status(403); await assert.rejects(run({ out: 'e.mp4' }), (e) => e.code === 'E_PROVIDER_UNAVAILABLE' && /refused the API key/.test(e.message));
  status(429); await assert.rejects(run({ out: 'e.mp4' }), (e) => e.code === 'E_PROVIDER_UNAVAILABLE' && e.status === 429 && /quota, billing or rate limit/.test(e.message));
  status(404); await assert.rejects(run({ out: 'e.mp4' }), (e) => e.code === 'E_PROVIDER_UNAVAILABLE' && /not available/.test(e.message));
  reply = (url) => (url.endsWith('/generations') ? json({ request_id: 'r1' }) : url === VURL ? json({}, 410) : json(done()));
  await assert.rejects(run({ out: 'e.mp4' }), (e) => e.code === 'E_PROVIDER_UNAVAILABLE' && /Downloading the video failed \(410\)/.test(e.message));
  keys = {};
  assert.throws(() => video.prepare(APP, { prompt: 'x', provider: 'xai' }), (e) => e.code === 'E_PROVIDER_UNAVAILABLE' && /xAI API key not configured/.test(e.message));
  assert.equal(ledgerOf(APP).calls, before);
});

test('a job that stays pending past the deadline is E_TIMEOUT; a request past it too', async () => {
  reply = (url) => (url.endsWith('/generations') ? json({ request_id: 'r1' }) : json({ status: 'pending' }, 202));
  await assert.rejects(video.execute(video.prepare(APP, { prompt: 'x', provider: 'xai' }), { outFile: path.join(dir, 't.mp4'), timeout: 40, pollMs: 5 }), codeIs('E_TIMEOUT'));
  reply = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })), { once: true });
  });
  await assert.rejects(video.execute(video.prepare(APP, { prompt: 'x', provider: 'xai' }), { outFile: path.join(dir, 't.mp4'), timeout: 20 }), codeIs('E_TIMEOUT'));
});

test('cancelling while the job is pending is E_CANCELLED: no file, no ledger row', async () => {
  const before = ledgerOf(APP).calls;
  reply = (url) => (url.endsWith('/generations') ? json({ request_id: 'r1' }) : json({ status: 'pending' }, 202));
  const ac = new AbortController();
  const p = run({ out: 'z.mp4', signal: ac.signal }, { pollMs: 50 });
  await new Promise((r) => setTimeout(r, 20));
  ac.abort();
  await assert.rejects(p, codeIs('E_CANCELLED'));
  await assert.rejects(run({ out: 'z.mp4', signal: AbortSignal.abort() }), codeIs('E_CANCELLED'));
  assert.equal(fs.existsSync(path.join(dir, 'z.mp4')), false);
  assert.equal(ledgerOf(APP).calls, before);
});

test('the bridge job runs the xAI model end to end', async () => {
  const a = media.adapter('ai.video.generate', 'xai');
  const interval = a.pollMs;
  a.pollMs = 1; // the real interval is 5 s
  test.after(() => { a.pollMs = interval; });
  const { jobId } = await capability.bridge['ai.video.generate'](appRef, { prompt: 'a fox', provider: 'xai', model: 'grok-imagine-video-1.5-lite', durationSeconds: 3 });
  let job;
  for (let i = 0; i < 400; i++) {
    job = appJobs.getJob(APP, jobId);
    if (job && job.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(job.status, 'done', job.error);
  assert.deepEqual([job.meta.model, job.meta.provider], ['grok-imagine-video-1.5-lite', 'xai']);
  assert.equal(job.result.costUsd, 0.06);
});

test('the catalog lists the xAI models with their price, limits per model and licence; the listing feeds existence', async () => {
  const cat = mediaCatalog.list({ kind: 'video' });
  const xai = cat.models.filter((m) => m.provider === 'xai');
  assert.deepEqual(xai.map((m) => m.modelId), ['grok-imagine-video-1.5', 'grok-imagine-video-1.5-lite', 'grok-imagine-video']);
  assert.deepEqual(xai.map((m) => m.unitPrice), [{ unit: 'second', usd: 0.08 }, { unit: 'second', usd: 0.02 }, { unit: 'second', usd: 0.05 }]);
  const p = xai[0].params;
  assert.deepEqual([p.minDurationSeconds, p.maxDurationSeconds, p.defaultResolution, p.resolutions, p.audio, p.imageToVideo, p.lastFrame, p.negativePrompt, p.seed],
    [1, 15, '480p', ['480p', '720p', '1080p'], 'native', true, { maxDurationSeconds: 15 }, false, false]);
  assert.deepEqual(xai[2].params.resolutions, ['480p', '720p']);
  assert.equal(xai[2].params.lastFrame, null);
  assert.equal(p.licence.licence, 'xAI Terms of Service');
  assert.equal(xai[0].usable, true);
  keys = {};
  assert.equal(mediaCatalog.list({ kind: 'video' }).models.find((m) => m.modelId === 'grok-imagine-video').unusableReason, 'no-credential');

  const a = media.adapter('ai.video.generate', 'xai');
  reply = (url) => {
    assert.equal(url, 'https://api.x.ai/v1/video-generation-models');
    return json({ models: [{ id: 'grok-imagine-video', aliases: [] }, { id: 'grok-imagine-video-1.5', aliases: ['grok-imagine-video-1.5-preview'] }] });
  };
  const l = await a.listModels('x-test-key');
  assert.deepEqual(l.ids, ['grok-imagine-video', 'grok-imagine-video-1.5', 'grok-imagine-video-1.5-preview']);
  assert.ok(l.ids.every((id) => a.classify(id)));
});
