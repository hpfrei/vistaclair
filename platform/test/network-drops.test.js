// Network drops during a video request (the owner's live test of 2026-12-06:
// the server's network dropped while Horst's platform_call ran; three xAI
// videos already submitted were lost on the first failed poll, Omni was refused
// with "Invalid input at 'response_format'", the Telegram sends were lost).
// Stubbed fetch only: no vendor call, no spend, no Telegram.
// - Omni's request: duration as "<n>s", no delivery 'inline', no frame roles.
// - A poll / download that hits a dropped connection or a gateway error asks
//   again (one create: no second vendor submit, no double charge).
// - A create that never left (DNS, refused) is sent again; one that may have
//   reached the vendor (a reset) is not.
// - Telegram: a send that never left is retried, a send that may have
//   arrived is not (no duplicate), an edit is, a 429 waits retry_after;
//   an update Telegram delivers twice is dispatched once.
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
const mediaFfmpeg = require('../src/apps/media-ffmpeg');
const video = require('../src/apps/ai-video');
const netRetry = require('../src/apps/net-retry');
const { safeJoin } = require('../src/utils');

const APP = 'nd-app';
const appsDir = makeAppsDir({ [APP]: { capabilities: { audio: true } } });
appManager.setAppsDir(appsDir);
platformSettings.init(appsDir);
appJobs.init({ appsDir, broadcaster: { broadcast() {} } });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-net-drops-'));
spendPolicy.init({ dataHome: tmp });
spendLedger.init({ dataHome: tmp });
deploymentMode.init({ hostConfig: { isSlave: () => false }, appManager: { list: () => [] } });
spendPolicy.saveHost({ mode: 'local' });
deploymentMode.invalidate();

const dir = path.join(appsDir, APP);
const appRef = { name: APP, dir, resolvePath: (rel) => safeJoin(dir, rel) };

const saved = { fetch: global.fetch, resolve: core.resolveProviderKey, native: core.listNativeModels, probe: mediaFfmpeg.probeMedia };
core.resolveProviderKey = (k) => ({ xai: 'x-test-key', google: 'g-test-key' })[k] || '';
core.listNativeModels = undefined;
mediaFfmpeg.probeMedia = async () => ({ durationSeconds: 8, width: 720, height: 1280, fps: 24, hasAudio: true });
test.after(() => {
  global.fetch = saved.fetch; core.resolveProviderKey = saved.resolve; core.listNativeModels = saved.native;
  mediaFfmpeg.probeMedia = saved.probe;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(600, 7)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 1)]);
const VURL = 'https://vidgen.x.ai/xai-video-r1.mp4';
const json = (body, status = 200) => ({ ok: status < 300, status, statusText: 'x', headers: new Map(), json: async () => body, text: async () => JSON.stringify(body), arrayBuffer: async () => Buffer.from(JSON.stringify(body)) });
const bytes = (buf) => ({ ok: true, status: 200, statusText: 'OK', headers: new Map(), arrayBuffer: async () => buf, text: async () => '' });
// What undici throws: TypeError('fetch failed') with the socket error as cause.
const drop = (code) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`${code} x`), { code }) });

let calls;
let script; // url → array of answers (a function throws or returns), the last one repeats
global.fetch = async (url, init) => {
  calls.push({ url, method: init.method, body: init.body && typeof init.body === 'string' ? JSON.parse(init.body) : null });
  const key = Object.keys(script).find((k) => url.startsWith(k));
  if (!key) throw new Error(`unexpected fetch ${url}`);
  const list = script[key];
  const next = list.length > 1 ? list.shift() : list[0];
  return next();
};
test.beforeEach(() => { calls = []; script = {}; });

const XAI_CREATE = 'https://api.x.ai/v1/videos/generations';
const XAI_POLL = 'https://api.x.ai/v1/videos/r1';
const runXai = (opts = {}) => {
  const plan = video.prepare(APP, { prompt: 'a red ball rolls', provider: 'xai', durationSeconds: 8, resolution: '720p', aspectRatio: '9:16' }, { outHint: 'x.mp4', resolvePath: appRef.resolvePath });
  return video.execute(plan, { outFile: path.join(dir, `x-${Date.now()}.mp4`), pollMs: 1, retryMs: 1, ...opts });
};
const creates = () => calls.filter((c) => c.url === XAI_CREATE).length;

test('net-retry: a refused / unresolved connect never left, a reset may have', () => {
  assert.equal(netRetry.classify(drop('EAI_AGAIN')), 'not-sent');
  assert.equal(netRetry.classify(drop('ECONNREFUSED')), 'not-sent');
  assert.equal(netRetry.classify(drop('UND_ERR_CONNECT_TIMEOUT')), 'not-sent');
  assert.equal(netRetry.classify(drop('ECONNRESET')), 'ambiguous');
  assert.equal(netRetry.classify(new TypeError('fetch failed')), 'ambiguous');
  assert.equal(netRetry.classify(Object.assign(new Error('x'), { name: 'AbortError' })), null);
  assert.equal(netRetry.canRetry(drop('ECONNRESET')), false);
  assert.equal(netRetry.canRetry(drop('ECONNRESET'), { idempotent: true }), true);
  assert.equal(netRetry.canRetry(drop('EAI_AGAIN')), true);
});

test('Omni request (Google docs): duration "8s", no delivery inline, frames without roles', () => {
  const omni = require('../src/apps/media/adapters/video-omni');
  const g = { prompt: 'p', durationSeconds: 8, aspectRatio: '9:16', resolution: '720p' };
  const body = JSON.parse(omni.buildRequest(g, 'gemini-omni-1.2-flash', 'k').init.body);
  assert.deepEqual(body.response_format, { type: 'video', aspect_ratio: '9:16', resolution: '720p', duration: '8s' });
  const big = JSON.parse(omni.buildRequest({ ...g, resolution: '4k', durationSeconds: 15 }, 'gemini-omni-1.2-flash', 'k').init.body);
  assert.equal(big.response_format.delivery, 'uri');
  assert.equal(big.response_format.duration, '15s');
  const im = { data: PNG.toString('base64'), mimeType: 'image/png' };
  const framed = JSON.parse(omni.buildRequest({ ...g, image: im, lastImage: im }, 'gemini-omni-1.2-flash', 'k').init.body);
  assert.deepEqual(framed.input.map((p) => [p.type, 'role' in p]), [['image', false], ['image', false], ['text', false]]);
});

test('xAI: a poll that hits a dropped connection asks again and delivers; one create, one ledger row', async () => {
  const before = (spendLedger.summary(APP, { days: 1 }).byMethod['ai.video.generate'] || { calls: 0 }).calls;
  script[XAI_CREATE] = [() => json({ request_id: 'r1' })];
  script[XAI_POLL] = [
    () => { throw drop('EAI_AGAIN'); }, // the live failure: DNS gone after the submit
    () => { throw drop('ECONNRESET'); }, // a poll is idempotent: a reset is asked again too
    () => json({ status: 'pending' }, 202),
    () => json({ error: 'bad gateway' }, 502),
    () => json({ status: 'done', video: { url: VURL, duration: 8, respect_moderation: true } }),
  ];
  script[VURL] = [() => bytes(MP4)];
  const retries = [];
  const r = await runXai({ onProgress: (pct, msg) => { if (/retry/.test(msg)) retries.push(msg); } });
  assert.equal(r.ok, true);
  assert.equal(creates(), 1, 'the video is submitted once: no second bill');
  assert.ok(retries.length >= 3, `the waits are shown as progress (${retries.length})`);
  const after = (spendLedger.summary(APP, { days: 1 }).byMethod['ai.video.generate'] || { calls: 0 }).calls;
  assert.equal(after, before + 1);
});

test('xAI: a download cut off mid-body is fetched again', async () => {
  script[XAI_CREATE] = [() => json({ request_id: 'r1' })];
  script[XAI_POLL] = [() => json({ status: 'done', video: { url: VURL, duration: 8, respect_moderation: true } })];
  script[VURL] = [
    () => { throw drop('ECONNRESET'); },
    () => ({ ok: true, status: 200, headers: new Map(), arrayBuffer: async () => { throw drop('ECONNRESET'); } }),
    () => bytes(MP4),
  ];
  const r = await runXai();
  assert.equal(r.ok, true);
  assert.equal(calls.filter((c) => c.url === VURL).length, 3);
  assert.equal(creates(), 1);
});

test('xAI: the network stays down past the deadline → E_PROVIDER_UNAVAILABLE after retries, still one create', async () => {
  script[XAI_CREATE] = [() => json({ request_id: 'r1' })];
  script[XAI_POLL] = [() => { throw drop('ENETUNREACH'); }];
  await assert.rejects(runXai({ timeout: 300 }), (e) => (e.code === 'E_PROVIDER_UNAVAILABLE' || e.code === 'E_TIMEOUT') && e.code !== undefined);
  assert.equal(creates(), 1);
  assert.ok(calls.filter((c) => c.url === XAI_POLL).length > 2, 'the poll was retried');
});

test('a create that never left (DNS, refused) is sent again; a 503 too', async () => {
  script[XAI_CREATE] = [() => { throw drop('EAI_AGAIN'); }, () => { throw drop('ECONNREFUSED'); }, () => json({ error: 'busy' }, 503), () => json({ request_id: 'r1' })];
  script[XAI_POLL] = [() => json({ status: 'done', video: { url: VURL, duration: 8, respect_moderation: true } })];
  script[VURL] = [() => bytes(MP4)];
  const r = await runXai();
  assert.equal(r.ok, true);
  assert.equal(creates(), 4);
});

test('a create that may have reached the vendor (reset) is NOT sent again: no double charge', async () => {
  script[XAI_CREATE] = [() => { throw drop('ECONNRESET'); }, () => json({ request_id: 'r1' })];
  await assert.rejects(runXai(), (e) => e.code === 'E_PROVIDER_UNAVAILABLE' && /not sent again/.test(e.message) && /ECONNRESET/.test(e.message));
  assert.equal(creates(), 1);
});

test('Omni (synchronous): a dropped connection before the request left is retried, a reset during generation is not', async () => {
  const OMNI = 'https://generativelanguage.googleapis.com/v1beta/interactions';
  const answer = { id: 'v1_x', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', data: MP4.toString('base64') }] }] };
  const plan = () => video.prepare(APP, { prompt: 'p', durationSeconds: 8, resolution: '720p', aspectRatio: '9:16' }, { outHint: 'o.mp4', resolvePath: appRef.resolvePath });
  script[OMNI] = [() => { throw drop('EAI_AGAIN'); }, () => json(answer)];
  const r = await video.execute(plan(), { outFile: path.join(dir, 'o1.mp4'), retryMs: 1 });
  assert.equal(r.ok, true);
  assert.equal(calls.filter((c) => c.url === OMNI).length, 2);
  assert.equal(calls[1].body.response_format.duration, '8s');
  calls = []; script = {};
  script[OMNI] = [() => { throw drop('UND_ERR_SOCKET'); }, () => json(answer)];
  await assert.rejects(video.execute(plan(), { outFile: path.join(dir, 'o2.mp4'), retryMs: 1 }), (e) => /not sent again/.test(e.message));
  assert.equal(calls.filter((c) => c.url === OMNI).length, 1);
});

// ---- Telegram ----------------------------------------------------------------------

const telegram = require('../src/apps/telegram');
const tgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-net-drops-tg-'));
fs.writeFileSync(path.join(tgDir, '.telegram.enc'), JSON.stringify({ publicUrl: '', apps: { 'nd-bot': { token: '123:abc', mode: 'poll' } } }));
telegram.init(tgDir, {
  readSecretFile: (p, _d, { fallback }) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } },
  writeSecretFile: (p, obj) => fs.writeFileSync(p, JSON.stringify(obj)),
}, null);
test.after(() => fs.rmSync(tgDir, { recursive: true, force: true }));
const withBot = async (fn) => fn();

const tg = (body) => () => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
const TG = 'https://api.telegram.org/bot';

test('Telegram: a send that never left is retried once delivered; a send that may have arrived is not repeated', async () => {
  telegram.setRetryPolicy({ budgetMs: 2000, baseMs: 1, maxMs: 5 });
  test.after(() => telegram.setRetryPolicy());
  await withBot(async () => {
    script[TG] = [() => { throw drop('EAI_AGAIN'); }, () => { throw drop('UND_ERR_CONNECT_TIMEOUT'); }, tg({ ok: true, result: { message_id: 7 } })];
    const res = await telegram.call('nd-bot', 'sendMessage', { chat_id: 1, text: 'hi' });
    assert.equal(res.ok, true);
    assert.equal(calls.filter((c) => /sendMessage$/.test(c.url)).length, 3);

    calls = []; script = {};
    script[TG] = [() => { throw drop('ECONNRESET'); }, tg({ ok: true, result: { message_id: 8 } })];
    await assert.rejects(telegram.call('nd-bot', 'sendMessage', { chat_id: 1, text: 'hi' }), /fetch failed/);
    assert.equal(calls.length, 1, 'no second copy of a message that may have arrived');

    calls = []; script = {};
    script[TG] = [() => { throw drop('ECONNRESET'); }, tg({ ok: true, result: true })];
    assert.equal((await telegram.call('nd-bot', 'editMessageText', { chat_id: 1, message_id: 7, text: 'x' })).ok, true);
    assert.equal(calls.length, 2, 'an edit is idempotent: retried');

    calls = []; script = {};
    script[TG] = [tg({ ok: false, error_code: 429, parameters: { retry_after: 0.01 } }), () => ({ ok: false, status: 502, text: async () => '<html>Bad Gateway</html>' }), tg({ ok: true, result: { message_id: 9 } })];
    assert.equal((await telegram.send('nd-bot', 1, 'hi')).ok, true);
    assert.equal(calls.length, 3);
  });
});

test('Telegram: an update delivered twice (a lost webhook 200, a webhook → poll move) is dispatched once', () => {
  const seen = [];
  telegram.registerUpdateHandler('nd-bot', (u) => seen.push(u.update_id));
  const u = { update_id: 4242, message: { message_id: 1, chat: { id: 1, type: 'private' }, from: { id: 1 }, text: 'make two videos' } };
  telegram.dispatchUpdate('nd-bot', u);
  telegram.dispatchUpdate('nd-bot', JSON.parse(JSON.stringify(u)));
  telegram.dispatchUpdate('nd-bot', { ...u, update_id: 4243 });
  return new Promise((r) => setImmediate(r)).then(() => assert.deepEqual(seen, [4242, 4243]));
});
