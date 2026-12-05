// ai.stock.search / download / status (capability web-search): normalised hits with licence + credit +
// variants through a fake vendor (no network), the shared 24 h cache, the per-key rate limit, the
// download guards (registry, size cap, path guard) and the unchanged ai.webSearch surface.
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
const { core } = require('../src/apps/core-services');
const stock = require('../src/apps/stock-media');
const capability = require('../src/apps/capabilities/web-search');
const { safeJoin } = require('../src/utils');

const APP = 'stock-app';
const appsDir = makeAppsDir({ [APP]: { capabilities: { 'web-search': true } } });
appManager.setAppsDir(appsDir);
platformSettings.init(appsDir);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-stock-'));
spendPolicy.init({ dataHome: tmp });
spendLedger.init({ dataHome: tmp });
deploymentMode.init({ hostConfig: { isSlave: () => false }, appManager: { list: () => [] } });
spendPolicy.saveHost({ mode: 'local' });
deploymentMode.invalidate();

const dir = path.join(appsDir, APP);
const appRef = { name: APP, dir, resolvePath: (rel) => safeJoin(dir, rel) };
const ctx = capability.buildCtx(appRef);

const saved = { resolve: core.resolveProviderKey };
let keys = {};
core.resolveProviderKey = (k) => keys[k] || '';
test.after(() => { core.resolveProviderKey = saved.resolve; stock.flushState(); fs.rmSync(tmp, { recursive: true, force: true }); });

// ---- fake vendors ---------------------------------------------------------------------------
const PEXELS_VIDEO = { total_results: 2, videos: [
  { id: 11, url: 'https://www.pexels.com/video/ocean-waves-11/', image: 'https://images.pexels.com/videos/11/pic.jpeg', duration: 12, user: { name: 'Ann', url: 'https://www.pexels.com/@ann' },
    video_files: [
      { quality: 'sd', file_type: 'video/mp4', width: 640, height: 360, fps: 25, link: 'https://videos.pexels.com/video-files/11/sd.mp4' },
      { quality: 'hd', file_type: 'video/mp4', width: 1920, height: 1080, fps: 29.97, link: 'https://videos.pexels.com/video-files/11/hd.mp4' },
      { quality: 'hls', file_type: 'application/x-mpegURL', width: null, height: null, link: 'https://videos.pexels.com/video-files/11/x.m3u8' },
    ] },
  { id: 12, url: 'https://www.pexels.com/video/short-12/', image: 'https://images.pexels.com/videos/12/pic.jpeg', duration: 3, user: { name: 'Bo', url: 'https://www.pexels.com/@bo' },
    video_files: [{ quality: 'hd', file_type: 'video/mp4', width: 1080, height: 1920, fps: 30, link: 'https://videos.pexels.com/video-files/12/hd.mp4' }] },
] };
const PIXABAY_VIDEO = { totalHits: 1, hits: [
  { id: 21, pageURL: 'https://pixabay.com/videos/sea-21/', tags: 'sea, wave, blue', duration: 20, picture_id: 'abc', user: 'Cy', user_id: 77,
    videos: { large: { url: '', width: 3840, height: 2160, size: 0 }, medium: { url: 'https://cdn.pixabay.com/video/21/m.mp4', width: 1920, height: 1080, size: 5000000, thumbnail: 'https://cdn.pixabay.com/video/21/m.jpg' }, small: { url: 'https://cdn.pixabay.com/video/21/s.mp4', width: 1280, height: 720, size: 2000000 } } },
] };
const calls = [];
let blocked = null; // status override for the next vendor call
function installVendor() {
  calls.length = 0;
  global.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    calls.push({ host: u.hostname, path: u.pathname, q: Object.fromEntries(u.searchParams), headers: opts.headers || {} });
    if (blocked) { const b = blocked; blocked = null; return new Response('limit', { status: b.status, headers: b.headers || {} }); }
    if (u.hostname === 'api.pexels.com') return Response.json(PEXELS_VIDEO);
    if (u.hostname === 'pixabay.com' && u.pathname === '/api/videos/') return Response.json(PIXABAY_VIDEO);
    if (u.hostname === 'pixabay.com' && u.pathname === '/api/') return Response.json({ totalHits: 1, hits: [{ id: 31, pageURL: 'https://pixabay.com/photos/x-31/', tags: 'a, b', user: 'Di', user_id: 5, imageWidth: 4000, imageHeight: 3000, webformatURL: 'https://pixabay.com/get/w.jpg', webformatWidth: 640, webformatHeight: 480, largeImageURL: 'https://pixabay.com/get/l.jpg' }] });
    if (u.hostname === 'videos.pexels.com') return new Response(Buffer.alloc(4096, 7), { headers: { 'content-type': 'video/mp4', 'content-length': '4096' } });
    if (u.hostname === 'cdn.pixabay.com' && u.pathname.endsWith('/m.mp4')) return new Response(Buffer.alloc(4096, 7), { headers: { 'content-type': 'video/mp4' } });
    return new Response('nope', { status: 404 });
  };
}
const realFetch = global.fetch;
test.after(() => { global.fetch = realFetch; });
function reset(withKeys) {
  keys = withKeys || {};
  stock.init({ dataHome: path.join(tmp, 'sm-' + Math.random().toString(36).slice(2)) });
  stock.test.deps.validateUrl = async () => {};
  installVendor();
}
const rejectsWith = (p, code) => assert.rejects(p, (e) => { assert.equal(e.code, code, e.message); return true; });

test('capability surface: ai.webSearch unchanged, stock added', () => {
  assert.deepEqual(capability.methods.slice(0, 1), ['ai.webSearch']);
  for (const m of ['ai.stock.search', 'ai.stock.download', 'ai.stock.status']) { assert.ok(capability.methods.includes(m)); assert.equal(typeof capability.bridge[m], 'function'); }
  assert.equal(typeof capability.bridge['ai.webSearch'], 'function');
  assert.equal(typeof ctx.webSearch, 'function');
  assert.deepEqual(Object.keys(ctx.stock).sort(), ['download', 'search', 'status']);
  assert.deepEqual(capability.ctx, ['webSearch', 'stock']);
  assert.deepEqual(capability.runtime, ['webSearch']);
});

test('no keys: status lists both providers unusable; search throws E_NO_CREDENTIAL', async () => {
  reset({});
  const st = await capability.bridge['ai.stock.status'](appRef);
  assert.deepEqual(st.providers.map((p) => [p.provider, p.usable, p.unusableReason]), [['pexels', false, 'no-credential'], ['pixabay', false, 'no-credential']]);
  await rejectsWith(ctx.stock.search({ query: 'sea', kind: 'video' }), 'E_NO_CREDENTIAL');
  await rejectsWith(ctx.stock.search({ query: 'sea', kind: 'video', provider: 'pexels' }), 'E_NO_CREDENTIAL');
  assert.equal(calls.length, 0);
});

test('search: normalised hits with licence, credit and variants; merged across providers', async () => {
  reset({ pexels: 'PK', pixabay: 'XK' });
  const r = await ctx.stock.search({ query: 'Sea', kind: 'video', perPage: 10 });
  assert.equal(r.cached, false);
  assert.equal(r.hits.length, 3);
  assert.deepEqual(r.hits.map((h) => h.provider), ['pexels', 'pixabay', 'pexels']);   // interleaved
  const px = r.hits.find((h) => h.id === 'pexels:video:11');
  assert.equal(px.providerId, '11');
  assert.equal(px.kind, 'video');
  assert.equal(px.author, 'Ann');
  assert.equal(px.durationSeconds, 12);
  assert.equal(px.credit, 'Video by Ann on Pexels');
  assert.deepEqual(px.licence, { licence: 'Pexels License', commercialUse: true, attributionRequired: false, termsUrl: 'https://www.pexels.com/license/', watermark: null });
  assert.deepEqual(px.variants.map((v) => v.width), [1920, 640]);      // hls dropped, widest first
  assert.equal(px.variants[0].url, 'https://videos.pexels.com/video-files/11/hd.mp4');
  const pb = r.hits.find((h) => h.provider === 'pixabay');
  assert.equal(pb.credit, 'Video by Cy from Pixabay');
  assert.equal(pb.licence.attributionRequired, true);
  assert.equal(pb.authorUrl, 'https://pixabay.com/users/Cy-77/');
  assert.deepEqual(pb.tags, ['sea', 'wave', 'blue']);
  assert.equal(pb.variants.length, 2);                                  // empty large url dropped
  assert.equal(pb.variants[0].bytes, 5000000);
  assert.equal(r.total, 3);
  const pexelsCall = calls.find((c) => c.host === 'api.pexels.com');
  assert.equal(pexelsCall.headers.Authorization, 'PK');
  assert.equal(pexelsCall.q.query, 'Sea');
  assert.equal(calls.find((c) => c.host === 'pixabay.com').q.key, 'XK');
  assert.equal(calls.find((c) => c.host === 'pixabay.com').q.safesearch, 'true');
});

test('search: filters (duration, orientation, minWidth) and ignored params', async () => {
  reset({ pexels: 'PK', pixabay: 'XK' });
  const r = await ctx.stock.search({ query: 'sea', kind: 'video', minDurationSeconds: 10 });
  assert.deepEqual(r.hits.map((h) => h.providerId).sort(), ['11', '21']);
  const o = await ctx.stock.search({ query: 'sea', kind: 'video', orientation: 'portrait', provider: 'pexels' });
  assert.equal(calls[calls.length - 1].q.orientation, 'portrait');
  assert.ok(o.hits.length >= 1);
  const pv = await ctx.stock.search({ query: 'sea', kind: 'video', orientation: 'portrait', provider: 'pixabay' });   // pixabay videos: filtered here
  assert.equal(pv.hits.length, 0);
  const w = await ctx.stock.search({ query: 'sea', kind: 'video', minWidth: 1900, provider: 'pexels' });
  assert.deepEqual(w.hits.map((h) => h.providerId), ['11']);
  const im = await ctx.stock.search({ query: 'cat', kind: 'image', provider: 'pixabay', minDurationSeconds: 5, bogus: 1 });
  assert.deepEqual(im.ignored.sort(), ['bogus', 'minDurationSeconds']);
  assert.equal(im.hits[0].credit, 'Image by Di from Pixabay');
  assert.deepEqual(im.hits[0].variants.map((v) => [v.width, v.height]), [[1280, 960], [640, 480]]);
  assert.equal(calls[calls.length - 1].q.per_page, '15');
});

test('search: validation throws typed E_BAD_PARAMS', async () => {
  reset({ pexels: 'PK' });
  const bads = [
    {}, { query: 'x' }, { query: 'x', kind: 'audio' }, { query: ' ', kind: 'video' }, { query: 'x'.repeat(101), kind: 'video' },
    { query: 'x', kind: 'video', perPage: 0 }, { query: 'x', kind: 'video', perPage: 81 }, { query: 'x', kind: 'video', page: 0 },
    { query: 'x', kind: 'video', orientation: 'diagonal' }, { query: 'x', kind: 'video', minDurationSeconds: -1 },
    { query: 'x', kind: 'video', minDurationSeconds: 9, maxDurationSeconds: 3 }, { query: 'x', kind: 'video', provider: 'shutterstock' },
  ];
  for (const b of bads) await rejectsWith(ctx.stock.search(b), 'E_BAD_PARAMS');
  assert.equal(calls.length, 0);
});

test('same query again → cached:true with no vendor call; cache survives a reload', async () => {
  reset({ pexels: 'PK' });
  const dh = path.join(tmp, 'persist');
  stock.init({ dataHome: dh });
  const a = await ctx.stock.search({ query: '  SEA  waves ', kind: 'video', provider: 'pexels' });
  assert.equal(a.cached, false);
  assert.equal(calls.length, 1);
  const b = await ctx.stock.search({ query: 'sea waves', kind: 'video', provider: 'pexels', minDurationSeconds: 1 });   // filters are not part of the key
  assert.equal(b.cached, true);
  assert.equal(calls.length, 1);
  stock.init({ dataHome: dh });                                         // "reload"
  const c = await ctx.stock.search({ query: 'sea waves', kind: 'video', provider: 'pexels' });
  assert.equal(c.cached, true);
  assert.equal(calls.length, 1);
  // the registry is derived from the cache: a returned id downloads after the reload
  const out = await ctx.stock.download({ id: c.hits[0].id, out: '.data/stock/reload.mp4' });
  assert.equal(out.bytes, 4096);
});

test('rate limit: the 101st pixabay request within 60 s is refused locally', async () => {
  reset({ pixabay: 'XK' });
  for (let i = 0; i < 100; i++) await ctx.stock.search({ query: 'q' + i, kind: 'video', provider: 'pixabay' });
  assert.equal(calls.length, 100);
  const st = await ctx.stock.status();
  assert.equal(st.providers.find((p) => p.provider === 'pixabay').unusableReason, 'rate-limited');
  await assert.rejects(ctx.stock.search({ query: 'one more', kind: 'video', provider: 'pixabay' }), (e) => {
    assert.equal(e.code, 'E_RATE_LIMITED');
    assert.ok(e.retryAfterSeconds > 0 && e.retryAfterSeconds <= 60);
    return true;
  });
  assert.equal(calls.length, 100);
  const cachedAgain = await ctx.stock.search({ query: 'q5', kind: 'video', provider: 'pixabay' });   // cached hits do not count
  assert.equal(cachedAgain.cached, true);
  // merged search with one provider limited still answers from the other
  keys.pexels = 'PK';
  const m = await ctx.stock.search({ query: 'merge', kind: 'video' });
  assert.ok(m.hits.every((h) => h.provider === 'pexels'));
  assert.equal(m.errors[0].code, 'E_RATE_LIMITED');
});

test('a vendor 429 becomes E_RATE_LIMITED with retryAfterSeconds and a cooldown', async () => {
  reset({ pexels: 'PK' });
  blocked = { status: 429, headers: { 'retry-after': '120' } };
  await assert.rejects(ctx.stock.search({ query: 'x', kind: 'video' }), (e) => { assert.equal(e.code, 'E_RATE_LIMITED'); assert.equal(e.retryAfterSeconds, 120); return true; });
  await rejectsWith(ctx.stock.search({ query: 'y', kind: 'video' }), 'E_RATE_LIMITED');
  assert.equal(calls.length, 1);
  blocked = null;
});

test('download: only urls the platform returned; host allowlist; typed errors', async () => {
  reset({ pexels: 'PK', pixabay: 'XK' });
  await rejectsWith(ctx.stock.download({ url: 'https://videos.pexels.com/video-files/99/other.mp4', out: 'a.mp4' }), 'E_URL_NOT_ALLOWED');   // allowed host, never returned
  await rejectsWith(ctx.stock.download({ url: 'http://169.254.169.254/latest', out: 'a.mp4' }), 'E_URL_NOT_ALLOWED');
  await rejectsWith(ctx.stock.download({ id: 'pexels:video:11', out: 'a.mp4' }), 'E_NOT_FOUND');                                             // not searched yet
  await rejectsWith(ctx.stock.download({ out: 'a.mp4' }), 'E_BAD_PARAMS');
  const r = await ctx.stock.search({ query: 'sea', kind: 'video', provider: 'pexels' });
  await rejectsWith(ctx.stock.download({ url: 'https://videos.pexels.com/video-files/11/hd.mp4' }), 'E_BAD_PARAMS');                          // out missing
  await rejectsWith(ctx.stock.download({ id: r.hits[0].id, out: 'a.mp4', variant: 'gigantic' }), 'E_BAD_PARAMS');
  assert.ok(!calls.some((c) => c.host === 'videos.pexels.com'));
});

test('download: success writes the file and returns the metadata; out cannot escape the app', async () => {
  reset({ pexels: 'PK', pixabay: 'XK' });
  const r = await ctx.stock.search({ query: 'sea', kind: 'video' });
  const px = r.hits.find((h) => h.provider === 'pexels');
  const res = await ctx.stock.download({ id: px.id, out: '.data/stock/a.mp4' });
  assert.equal(res.out, '.data/stock/a.mp4');
  assert.equal(res.mimeType, 'video/mp4');
  assert.equal(res.bytes, 4096);
  assert.equal(res.width, 1920); assert.equal(res.height, 1080);
  assert.equal(res.durationSeconds, 12);
  assert.equal(res.credit, 'Video by Ann on Pexels');
  assert.equal(res.licence.licence, 'Pexels License');
  assert.equal(fs.statSync(path.join(dir, '.data/stock/a.mp4')).size, 4096);
  assert.deepEqual(fs.readdirSync(path.join(dir, '.data/stock')).filter((n) => n.includes('.part')), []);
  // by url + a named variant, through the bridge method
  const small = await capability.bridge['ai.stock.download'](appRef, { url: px.variants[1].url, out: 'clips/small.mp4' });
  assert.equal(small.width, 640);
  // pixabay variant by quality name, no content-length header
  const pb = r.hits.find((h) => h.provider === 'pixabay');
  const p2 = await ctx.stock.download({ id: pb.id, variant: 'medium', out: 'clips/pb.mp4' });
  assert.equal(p2.bytes, 4096);
  await assert.rejects(ctx.stock.download({ id: px.id, out: '../../escape.mp4' }), (e) => { assert.equal(e.code, 'E_BAD_PARAMS'); return true; });
  await assert.rejects(capability.bridge['ai.stock.download'](appRef, { id: px.id, out: '/etc/passwd' }), (e) => { assert.equal(e.code, 'E_BAD_PARAMS'); return true; });
  assert.ok(!fs.existsSync(path.join(path.dirname(dir), 'escape.mp4')));
});

test('download over the size cap: E_TOO_LARGE and no file (header and streamed)', async () => {
  reset({ pexels: 'PK', pixabay: 'XK' });
  const r = await ctx.stock.search({ query: 'sea', kind: 'video' });
  const px = r.hits.find((h) => h.provider === 'pexels');
  const pb = r.hits.find((h) => h.provider === 'pixabay');
  const was = stock.test.LIMITS.videoBytes;
  stock.test.LIMITS.videoBytes = 1000;
  try {
    await rejectsWith(ctx.stock.download({ id: px.id, out: 'big/h.mp4' }), 'E_TOO_LARGE');          // content-length 4096 > 1000
    await rejectsWith(ctx.stock.download({ id: pb.id, variant: 'medium', out: 'big/s.mp4' }), 'E_TOO_LARGE');   // no content-length: the stream gate
  } finally { stock.test.LIMITS.videoBytes = was; }
  for (const n of ['h.mp4', 's.mp4']) assert.ok(!fs.existsSync(path.join(dir, 'big', n)));
  assert.deepEqual(fs.existsSync(path.join(dir, 'big')) ? fs.readdirSync(path.join(dir, 'big')) : [], []);
});

test('download: a redirect out of the allowlist is refused; the SSRF guard is consulted', async () => {
  reset({ pexels: 'PK' });
  const r = await ctx.stock.search({ query: 'sea', kind: 'video', provider: 'pexels' });
  const id = r.hits[0].id;
  const f = global.fetch;
  global.fetch = async (url, o) => (String(url).includes('videos.pexels.com') ? new Response(null, { status: 302, headers: { location: 'https://evil.example.com/x.mp4' } }) : f(url, o));
  await rejectsWith(ctx.stock.download({ id, out: 'r.mp4' }), 'E_URL_NOT_ALLOWED');
  global.fetch = f;
  stock.test.deps.validateUrl = async () => { throw new Error('Requests to private/loopback addresses are blocked'); };
  await rejectsWith(ctx.stock.download({ id, out: 'r.mp4' }), 'E_URL_NOT_ALLOWED');
  assert.ok(!fs.existsSync(path.join(dir, 'r.mp4')));
});

test('metering: search and download are ledgered at cost 0', async () => {
  reset({ pexels: 'PK' });
  const u0 = (m) => (spendLedger.summary(APP, {}, dir).byMethod[m] || { units: 0 }).units;
  const s0 = u0('ai.stock.search'); const d0 = u0('ai.stock.download');
  await ctx.stock.search({ query: 'meter', kind: 'video', provider: 'pexels' });
  const r = await ctx.stock.search({ query: 'meter', kind: 'video', provider: 'pexels' });   // cached: no vendor call
  await ctx.stock.download({ id: r.hits[0].id, out: 'm.mp4' });
  const by = spendLedger.summary(APP, {}, dir).byMethod;
  assert.ok(by['ai.stock.search'] && by['ai.stock.search'].costUsd === 0, JSON.stringify(Object.keys(by)));
  assert.ok(by['ai.stock.download'] && by['ai.stock.download'].costUsd === 0);
  assert.equal(by['ai.stock.search'].units - s0, 1);            // two searches, one vendor call
  assert.equal(by['ai.stock.download'].units - d0, 1);
});

test('download cap: one app may fetch DL_PER_APP_HOUR files per hour', async () => {
  reset({ pexels: 'PK' });
  const r = await ctx.stock.search({ query: 'cap', kind: 'video', provider: 'pexels' });
  for (let i = 0; i < stock.DL_PER_APP_HOUR; i++) await ctx.stock.download({ id: r.hits[0].id, variant: 'smallest', out: `cap/${i}.mp4` });
  await assert.rejects(ctx.stock.download({ id: r.hits[0].id, out: 'cap/over.mp4' }), (e) => { assert.equal(e.code, 'E_RATE_LIMITED'); assert.ok(e.retryAfterSeconds > 0); return true; });
  assert.ok(!fs.existsSync(path.join(dir, 'cap/over.mp4')));
});
