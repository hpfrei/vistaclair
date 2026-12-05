// Stock media for apps — `ai.stock.search` / `ai.stock.download` / `ai.stock.status`
// (capability `web-search`) and ctx.stock. Pexels + Pixabay with platform-held keys
// (provider keys 'pexels' / 'pixabay', Apps → AI Config). Apps never hold a key.
//
// The platform enforces the vendor terms in ONE place, for every app:
//   - responses are cached 24 h (Pixabay requires it) in <dataHome>/stock-media/cache,
//     shared across apps; a cached answer costs no vendor request;
//   - requests per key are rate-limited across all apps (Pixabay 100 / 60 s,
//     Pexels 200 / hour and 20 000 / month); over the limit → E_RATE_LIMITED, no vendor call;
//   - files are downloaded to the app (no hot-linking) and ONLY urls the platform itself
//     returned from a search are downloadable (the registry is the cache); host allowlist,
//     SSRF guard (app-http), redirects re-checked, size cap, timeout, streamed to disk;
//   - every hit carries a `licence` block (media/licences.js) and a ready `credit` line;
//   - downloads are capped per app and hour (Pexels: no systematic mass downloads).
// Every error carries a typed `err.code`. docs/capabilities.md, _api-reference.md "Stock media".

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable, Transform, pipeline } = require('stream');
const { core } = require('./core-services');
const spendGate = require('./spend-gate');
const licences = require('./media/licences');

const CACHE_TTL_MS = 24 * 3600 * 1000;
const MAX_CACHE_ENTRIES = 3000;
const PRUNE_EVERY_MS = 3600 * 1000;
const DL_PER_APP_HOUR = 60;
const DL_WINDOW_MS = 3600 * 1000;
const LIMITS = {
  videoBytes: 500 * 1024 * 1024,
  imageBytes: 50 * 1024 * 1024,
  downloadTimeoutMs: 10 * 60 * 1000,
  searchTimeoutMs: 20 * 1000,
  maxRedirects: 5,
};
const HOSTS = new Set([
  'videos.pexels.com', 'images.pexels.com', 'player.vimeo.com', 'i.vimeocdn.com',
  'cdn.pixabay.com', 'pixabay.com',
]);
const KINDS = ['video', 'image'];
const ORIENTATIONS = ['landscape', 'portrait', 'square'];
const KNOWN_PARAMS = new Set(['query', 'kind', 'orientation', 'minWidth', 'minDurationSeconds', 'maxDurationSeconds', 'perPage', 'page', 'provider', 'meterKey']);

const PROVIDERS = {
  pexels: {
    label: 'Pexels', licence: 'pexels',
    windows: [{ n: 200, ms: 3600 * 1000 }], monthly: 20000,
  },
  pixabay: {
    label: 'Pixabay', licence: 'pixabay',
    windows: [{ n: 100, ms: 60 * 1000 }], monthly: 0,
  },
};

function fail(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}
const bad = (message) => fail('E_BAD_PARAMS', message);

// ---- state: cache, registry, rate windows -------------------------------------------------

let baseDir = null;          // <dataHome>/stock-media ; null → memory only
const cache = new Map();     // key → { key, provider, kind, at, expiresAt, hits, total }
const byId = new Map();      // hit id → { hit, expiresAt }
const byUrl = new Map();     // url → { id, variant: index | 'thumbnail' }
let loaded = false;
let lastPrune = 0;
const state = { rate: {}, month: {}, cooldown: {}, dl: {} };
let stateTimer = null;
const deps = { fetch: null, validateUrl: null, now: null };
const now = () => (deps.now ? deps.now() : Date.now());

function init({ dataHome } = {}) {
  baseDir = dataHome ? path.join(dataHome, 'stock-media') : null;
  cache.clear(); byId.clear(); byUrl.clear();
  loaded = false; lastPrune = 0;
  state.rate = {}; state.month = {}; state.cooldown = {}; state.dl = {};
  if (baseDir) {
    try { fs.mkdirSync(path.join(baseDir, 'cache'), { recursive: true }); } catch { baseDir = null; }
  }
  if (baseDir) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(baseDir, 'state.json'), 'utf8'));
      for (const k of Object.keys(state)) if (s && s[k] && typeof s[k] === 'object') state[k] = s[k];
    } catch { /* first run */ }
  }
}

function saveStateSoon() {
  if (!baseDir || stateTimer) return;
  stateTimer = setTimeout(flushState, 1000);
  if (stateTimer.unref) stateTimer.unref();
}
function flushState() {
  if (stateTimer) { clearTimeout(stateTimer); stateTimer = null; }
  if (!baseDir) return;
  try {
    const file = path.join(baseDir, 'state.json');
    fs.writeFileSync(file + '.tmp', JSON.stringify(state));
    fs.renameSync(file + '.tmp', file);
  } catch { /* the limits then live in memory only */ }
}

function indexEntry(e) {
  for (const hit of e.hits) {
    byId.set(hit.id, { hit, expiresAt: e.expiresAt });
    hit.variants.forEach((v, i) => byUrl.set(v.url, { id: hit.id, variant: i }));
    if (hit.thumbnail) byUrl.set(hit.thumbnail, { id: hit.id, variant: 'thumbnail' });
  }
}

function ensureLoaded() {
  if (loaded) return;
  loaded = true;
  if (!baseDir) return;
  const dir = path.join(baseDir, 'cache');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  const t = now();
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try {
      const e = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      if (!e || !Array.isArray(e.hits) || typeof e.expiresAt !== 'number') continue;
      if (e.expiresAt <= t) { try { fs.unlinkSync(path.join(dir, n)); } catch {} continue; }
      cache.set(e.key, e);
      indexEntry(e);
    } catch { /* a corrupt entry is skipped */ }
  }
}

function dropEntry(e) {
  cache.delete(e.key);
  for (const hit of e.hits) {
    const cur = byId.get(hit.id);
    if (cur && cur.expiresAt <= e.expiresAt) {
      byId.delete(hit.id);
      for (const v of hit.variants) byUrl.delete(v.url);
      if (hit.thumbnail) byUrl.delete(hit.thumbnail);
    }
  }
  if (baseDir) { try { fs.unlinkSync(path.join(baseDir, 'cache', e.key + '.json')); } catch {} }
}

function prune(force) {
  const t = now();
  if (!force && t - lastPrune < PRUNE_EVERY_MS) return;
  lastPrune = t;
  for (const e of [...cache.values()]) if (e.expiresAt <= t) dropEntry(e);
  if (cache.size > MAX_CACHE_ENTRIES) {
    const old = [...cache.values()].sort((a, b) => a.at - b.at).slice(0, cache.size - MAX_CACHE_ENTRIES);
    for (const e of old) dropEntry(e);
  }
  for (const app of Object.keys(state.dl)) {
    state.dl[app] = (state.dl[app] || []).filter((ts) => t - ts < DL_WINDOW_MS);
    if (!state.dl[app].length) delete state.dl[app];
  }
}

function cacheGet(key) {
  ensureLoaded();
  const e = cache.get(key);
  if (!e) return null;
  if (e.expiresAt <= now()) { dropEntry(e); return null; }
  return e;
}
function cachePut(key, provider, kind, hits, total) {
  const t = now();
  const e = { key, provider, kind, at: t, expiresAt: t + CACHE_TTL_MS, hits, total };
  cache.set(key, e);
  indexEntry(e);
  if (baseDir) {
    try {
      const file = path.join(baseDir, 'cache', key + '.json');
      fs.writeFileSync(file + '.tmp', JSON.stringify(e));
      fs.renameSync(file + '.tmp', file);
    } catch { /* memory-only entry */ }
  }
  prune(false);
}

// ---- rate limits (per key, across all apps) ------------------------------------------------

// Seconds until `provider` may be called again; 0 = free to call.
function retryAfter(provider) {
  const def = PROVIDERS[provider];
  const t = now();
  let wait = 0;
  const cd = state.cooldown[provider];
  if (cd && cd > t) wait = Math.max(wait, Math.ceil((cd - t) / 1000));
  for (const w of def.windows) {
    const ts = (state.rate[provider] || []).filter((x) => t - x < w.ms);
    state.rate[provider] = ts;
    if (ts.length >= w.n) wait = Math.max(wait, Math.ceil((ts[0] + w.ms - t) / 1000));
  }
  if (def.monthly) {
    const d = new Date(t);
    const m = `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}`;
    const cur = state.month[provider];
    if (cur && cur.m === m && cur.n >= def.monthly) {
      wait = Math.max(wait, Math.ceil((Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - t) / 1000));
    }
  }
  return wait;
}
function recordCall(provider) {
  const def = PROVIDERS[provider];
  const t = now();
  (state.rate[provider] = state.rate[provider] || []).push(t);
  if (def.monthly) {
    const d = new Date(t);
    const m = `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}`;
    const cur = state.month[provider];
    state.month[provider] = cur && cur.m === m ? { m, n: cur.n + 1 } : { m, n: 1 };
  }
  saveStateSoon();
}

// ---- parameter validation ------------------------------------------------------------------

function num(v, name, { min, max, int } = {}) {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw bad(`${name} must be a number`);
  if (int && !Number.isInteger(v)) throw bad(`${name} must be an integer`);
  if (min !== undefined && v < min) throw bad(`${name} must be >= ${min}`);
  if (max !== undefined && v > max) throw bad(`${name} must be <= ${max}`);
  return v;
}

function validateSearch(params) {
  const p = params && typeof params === 'object' ? params : {};
  const query = typeof p.query === 'string' ? p.query.trim().replace(/\s+/g, ' ') : '';
  if (!query) throw bad('query is required');
  if (query.length > 100) throw bad('query must be at most 100 characters');
  if (!KINDS.includes(p.kind)) throw bad(`kind must be one of ${KINDS.join(', ')}`);
  const q = { query, kind: p.kind, perPage: 15, page: 1, ignored: [] };
  if (p.orientation != null) {
    if (!ORIENTATIONS.includes(p.orientation)) throw bad(`orientation must be one of ${ORIENTATIONS.join(', ')}`);
    q.orientation = p.orientation;
  }
  if (p.minWidth != null) q.minWidth = num(p.minWidth, 'minWidth', { min: 0 });
  if (p.minDurationSeconds != null) q.minDuration = num(p.minDurationSeconds, 'minDurationSeconds', { min: 0 });
  if (p.maxDurationSeconds != null) q.maxDuration = num(p.maxDurationSeconds, 'maxDurationSeconds', { min: 0 });
  if (q.minDuration != null && q.maxDuration != null && q.minDuration > q.maxDuration) throw bad('minDurationSeconds must be <= maxDurationSeconds');
  if (p.perPage != null) q.perPage = num(p.perPage, 'perPage', { min: 1, max: 80, int: true });
  if (p.page != null) q.page = num(p.page, 'page', { min: 1, int: true });
  if (p.provider != null) {
    if (!PROVIDERS[p.provider]) throw bad(`unknown provider "${p.provider}" (use ${Object.keys(PROVIDERS).join(' or ')})`);
    q.provider = p.provider;
  }
  if (q.kind === 'image') {
    if (q.minDuration != null) q.ignored.push('minDurationSeconds');
    if (q.maxDuration != null) q.ignored.push('maxDurationSeconds');
  }
  for (const k of Object.keys(p)) if (!KNOWN_PARAMS.has(k) && p[k] !== undefined) q.ignored.push(k);
  return q;
}

// ---- provider adapters ---------------------------------------------------------------------

const orientationOf = (w, h) => {
  if (!w || !h) return null;
  const r = w / h;
  return r >= 0.9 && r <= 1.1 ? 'square' : r > 1 ? 'landscape' : 'portrait';
};
const clean = (s) => (typeof s === 'string' ? s.trim() : '');
function slugTags(url) {
  const m = /\/(?:video|photo)\/([^/?#]+?)(?:-\d+)?\/?$/.exec(url || '');
  return m ? m[1].split('-').filter((w) => w.length > 2).slice(0, 8) : [];
}

const ADAPTERS = {
  pexels: {
    // → { url, headers, vendorOrientation, ... } for the vendor request; `keyParams` feed the cache key.
    request(q, key) {
      const sp = new URLSearchParams({ query: q.query, per_page: String(q.perPage), page: String(q.page) });
      if (q.orientation) sp.set('orientation', q.orientation);
      const base = q.kind === 'video' ? 'https://api.pexels.com/videos/search' : 'https://api.pexels.com/v1/search';
      return { url: `${base}?${sp}`, headers: { Authorization: key, Accept: 'application/json' }, perPage: q.perPage, orientationDone: true, keyParams: { query: q.query.toLowerCase(), orientation: q.orientation || null, perPage: q.perPage, page: q.page } };
    },
    normalise(json, q) {
      if (q.kind === 'video') {
        const hits = (json.videos || []).map((v) => {
          const variants = (v.video_files || [])
            .filter((f) => f && f.link && f.width && f.height && /^video\//.test(f.file_type || 'video/mp4'))
            .map((f) => ({ url: f.link, width: f.width, height: f.height, quality: f.quality || undefined, mimeType: f.file_type || 'video/mp4', ...(f.fps ? { fps: Math.round(f.fps) } : {}) }))
            .sort((a, b) => b.width - a.width);
          return {
            vendorId: String(v.id), pageUrl: v.url || '', author: clean(v.user && v.user.name), authorUrl: (v.user && v.user.url) || undefined,
            durationSeconds: typeof v.duration === 'number' ? v.duration : undefined,
            tags: slugTags(v.url), thumbnail: v.image || (v.video_pictures && v.video_pictures[0] && v.video_pictures[0].picture) || '',
            variants,
          };
        });
        return { hits, total: json.total_results };
      }
      const hits = (json.photos || []).map((ph) => {
        const s = ph.src || {};
        const ow = ph.width || 0, oh = ph.height || 0;
        const variants = [];
        if (s.original) variants.push({ url: s.original, width: ow, height: oh, quality: 'original', mimeType: 'image/jpeg' });
        if (s.large2x) variants.push({ url: s.large2x, width: 1880, height: 1300, quality: 'large2x', mimeType: 'image/jpeg' });
        if (s.large) variants.push({ url: s.large, width: 940, height: 650, quality: 'large', mimeType: 'image/jpeg' });
        if (s.medium) variants.push({ url: s.medium, width: oh ? Math.round(350 * ow / oh) : 0, height: 350, quality: 'medium', mimeType: 'image/jpeg' });
        return {
          vendorId: String(ph.id), pageUrl: ph.url || '', author: clean(ph.photographer), authorUrl: ph.photographer_url || undefined,
          tags: [...new Set([...slugTags(ph.url), ...(ph.alt ? String(ph.alt).toLowerCase().split(/\W+/).filter((w) => w.length > 3).slice(0, 6) : [])])],
          thumbnail: s.medium || s.small || '', variants,
        };
      });
      return { hits, total: json.total_results };
    },
  },
  pixabay: {
    request(q, key) {
      const perPage = Math.max(3, q.perPage);
      const sp = new URLSearchParams({ key, q: q.query, per_page: String(perPage), page: String(q.page), safesearch: 'true' });
      let orientationDone = false;
      if (q.kind === 'image') {
        sp.set('image_type', 'photo');
        if (q.orientation === 'landscape') { sp.set('orientation', 'horizontal'); orientationDone = true; }
        else if (q.orientation === 'portrait') { sp.set('orientation', 'vertical'); orientationDone = true; }
      }
      const base = q.kind === 'video' ? 'https://pixabay.com/api/videos/' : 'https://pixabay.com/api/';
      return { url: `${base}?${sp}`, headers: { Accept: 'application/json' }, perPage: q.perPage, orientationDone, keyParams: { query: q.query.toLowerCase(), orientation: orientationDone ? q.orientation : null, perPage, page: q.page } };
    },
    normalise(json, q) {
      const authorUrl = (h) => (h.user && h.user_id ? `https://pixabay.com/users/${encodeURIComponent(h.user)}-${h.user_id}/` : undefined);
      const tags = (h) => String(h.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
      if (q.kind === 'video') {
        const hits = (json.hits || []).map((h) => {
          const vs = h.videos || {};
          const variants = ['large', 'medium', 'small', 'tiny']
            .filter((n) => vs[n] && vs[n].url && vs[n].width && vs[n].height)
            .map((n) => ({ url: vs[n].url, width: vs[n].width, height: vs[n].height, quality: n, mimeType: 'video/mp4', ...(vs[n].size ? { bytes: vs[n].size } : {}) }))
            .sort((a, b) => b.width - a.width);
          const thumb = (vs.medium && vs.medium.thumbnail) || (vs.small && vs.small.thumbnail) || (vs.tiny && vs.tiny.thumbnail) || (vs.large && vs.large.thumbnail)
            || (h.picture_id ? `https://i.vimeocdn.com/video/${h.picture_id}_640x360.jpg` : '');
          return { vendorId: String(h.id), pageUrl: h.pageURL || '', author: clean(h.user), authorUrl: authorUrl(h), durationSeconds: typeof h.duration === 'number' ? h.duration : undefined, tags: tags(h), thumbnail: thumb, variants };
        });
        return { hits, total: json.totalHits != null ? json.totalHits : json.total };
      }
      const hits = (json.hits || []).map((h) => {
        const variants = [];
        // largeImageURL is capped at 1280 px wide by Pixabay; webformatURL at 640.
        if (h.largeImageURL) {
          const sc = h.imageWidth > 1280 ? 1280 / h.imageWidth : 1;
          variants.push({ url: h.largeImageURL, width: Math.round(h.imageWidth * sc), height: Math.round(h.imageHeight * sc), quality: 'large', mimeType: 'image/jpeg' });
        }
        if (h.webformatURL) variants.push({ url: h.webformatURL, width: h.webformatWidth, height: h.webformatHeight, quality: 'medium', mimeType: 'image/jpeg' });
        return { vendorId: String(h.id), pageUrl: h.pageURL || '', author: clean(h.user), authorUrl: authorUrl(h), tags: tags(h), thumbnail: h.webformatURL || h.previewURL || '', variants };
      });
      return { hits, total: json.totalHits != null ? json.totalHits : json.total };
    },
  },
};

function finishHit(provider, kind, raw) {
  const def = PROVIDERS[provider];
  const lic = licences.licence(def.licence);
  const who = raw.author || 'an unknown author';
  const noun = kind === 'video' ? 'Video' : (provider === 'pexels' ? 'Photo' : 'Image');
  const credit = provider === 'pexels' ? `${noun} by ${who} on Pexels` : `${noun} by ${who} from Pixabay`;
  const { vendorId, ...rest } = raw;
  return { id: `${provider}:${kind}:${vendorId}`, providerId: vendorId, provider, kind, ...rest, licence: lic, credit };
}

// ---- vendor call ---------------------------------------------------------------------------

async function vendorFetch(provider, req) {
  const f = deps.fetch || global.fetch;
  let res;
  try {
    res = await f(req.url, { headers: req.headers, signal: AbortSignal.timeout(LIMITS.searchTimeoutMs) });
  } catch (err) {
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) throw fail('E_TIMEOUT', `${PROVIDERS[provider].label} did not answer in time`);
    throw fail('E_UPSTREAM', `${PROVIDERS[provider].label} request failed: ${err.message}`);
  }
  if (res.ok) {
    try { return await res.json(); } catch { throw fail('E_UPSTREAM', `${PROVIDERS[provider].label} returned an unreadable answer`); }
  }
  const text = await res.text().catch(() => '');
  if (res.status === 429) {
    let wait = Number(res.headers.get('retry-after'));
    if (!Number.isFinite(wait) || wait <= 0) {
      const reset = Number(res.headers.get('x-ratelimit-reset'));
      wait = Number.isFinite(reset) && reset > 0 ? (reset > 1e9 ? Math.max(1, Math.ceil(reset - now() / 1000)) : reset) : 60;
    }
    wait = Math.min(Math.max(1, Math.ceil(wait)), 3600);
    state.cooldown[provider] = now() + wait * 1000;
    saveStateSoon();
    throw fail('E_RATE_LIMITED', `${PROVIDERS[provider].label} rate limit reached — retry in ${wait} s`, { retryAfterSeconds: wait, provider });
  }
  if (res.status === 401 || res.status === 403) throw fail('E_BAD_CREDENTIAL', `${PROVIDERS[provider].label} rejected the platform's API key (HTTP ${res.status}). The owner must fix it in Apps → AI Config.`, { provider });
  if (res.status === 400) throw bad(`${PROVIDERS[provider].label} refused the search: ${text.slice(0, 200)}`);
  throw fail('E_UPSTREAM', `${PROVIDERS[provider].label} failed (HTTP ${res.status}): ${text.slice(0, 200) || res.statusText}`, { status: res.status });
}

function postFilter(hits, q, orientationDone) {
  return hits.filter((h) => {
    const top = h.variants[0];
    if (!top) return false;
    if (q.minWidth != null && !h.variants.some((v) => v.width >= q.minWidth)) return false;
    if (q.orientation && !orientationDone && orientationOf(top.width, top.height) !== q.orientation) return false;
    if (h.durationSeconds != null) {
      if (q.minDuration != null && h.durationSeconds < q.minDuration) return false;
      if (q.maxDuration != null && h.durationSeconds > q.maxDuration) return false;
    }
    return true;
  });
}

// One provider → { hits, total, cached, calls }. Throws typed errors.
async function searchProvider(provider, q) {
  const key = core.resolveProviderKey(provider);
  if (!key) throw fail('E_NO_CREDENTIAL', `${PROVIDERS[provider].label} API key not configured. The owner adds it in Apps → AI Config.`, { provider });
  const adapter = ADAPTERS[provider];
  const req = adapter.request(q, key);
  const ck = crypto.createHash('sha1').update(JSON.stringify([provider, q.kind, req.keyParams])).digest('hex');
  let entry = cacheGet(ck);
  let cached = true;
  let calls = 0;
  if (!entry) {
    cached = false;
    const wait = retryAfter(provider);
    if (wait > 0) throw fail('E_RATE_LIMITED', `${PROVIDERS[provider].label} request budget used up — retry in ${wait} s`, { retryAfterSeconds: wait, provider });
    recordCall(provider);
    calls = 1;
    const json = await vendorFetch(provider, req);
    const norm = adapter.normalise(json, q);
    const hits = norm.hits.map((h) => finishHit(provider, q.kind, h)).filter((h) => h.variants.length);
    cachePut(ck, provider, q.kind, hits, typeof norm.total === 'number' ? norm.total : hits.length);
    entry = cache.get(ck) || { hits, total: norm.total };
  }
  const hits = JSON.parse(JSON.stringify(postFilter(entry.hits, q, req.orientationDone).slice(0, q.perPage)));
  return { hits, total: entry.total, cached, calls };
}

const CALLS = new WeakMap();

async function aiStockSearch(appName, params) {
  const q = validateSearch(params);
  const names = q.provider ? [q.provider] : Object.keys(PROVIDERS);
  const settled = await Promise.allSettled(names.map((n) => searchProvider(n, q)));
  const ok = [];
  const errors = [];
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') ok.push(r.value);
    else errors.push({ provider: names[i], code: r.reason.code || 'E_UPSTREAM', message: r.reason.message, ...(r.reason.retryAfterSeconds ? { retryAfterSeconds: r.reason.retryAfterSeconds } : {}) });
  });
  if (!ok.length) {
    const rejected = settled.map((r) => r.reason);
    if (rejected.length === 1) throw rejected[0];
    if (errors.every((e) => e.code === 'E_NO_CREDENTIAL')) {
      throw fail('E_NO_CREDENTIAL', 'No stock-media provider has an API key configured. The owner adds a Pexels or Pixabay key in Apps → AI Config.');
    }
    const waits = errors.filter((e) => e.code === 'E_RATE_LIMITED').map((e) => e.retryAfterSeconds);
    if (waits.length && errors.every((e) => e.code === 'E_RATE_LIMITED' || e.code === 'E_NO_CREDENTIAL')) {
      throw fail('E_RATE_LIMITED', 'Every usable stock-media provider is rate-limited', { retryAfterSeconds: Math.min(...waits) });
    }
    throw rejected.find((e) => e.code !== 'E_NO_CREDENTIAL') || rejected[0];
  }
  // Interleave the providers' hits so the merged list is not one vendor's page then the other's.
  const merged = [];
  const max = Math.max(...ok.map((r) => r.hits.length));
  for (let i = 0; i < max; i++) for (const r of ok) if (r.hits[i]) merged.push(r.hits[i]);
  const total = ok.reduce((n, r) => n + (typeof r.total === 'number' ? r.total : 0), 0);
  const out = {
    hits: merged, total, cached: ok.every((r) => r.cached),
    ...(q.ignored.length ? { ignored: q.ignored } : {}),
    ...(errors.length ? { errors } : {}),
  };
  CALLS.set(out, ok.reduce((n, r) => n + r.calls, 0));
  return out;
}

// ---- status --------------------------------------------------------------------------------

function status() {
  return {
    providers: Object.keys(PROVIDERS).map((provider) => {
      const hasKey = !!core.resolveProviderKey(provider);
      const wait = hasKey ? retryAfter(provider) : 0;
      const reason = !hasKey ? 'no-credential' : wait > 0 ? 'rate-limited' : null;
      return { provider, label: PROVIDERS[provider].label, usable: !reason, unusableReason: reason, ...(wait > 0 ? { retryAfterSeconds: wait } : {}) };
    }),
  };
}

// ---- download ------------------------------------------------------------------------------

function resolveOut(resolve, out) {
  if (typeof out !== 'string' || !out.trim()) throw bad('out is required: an app-relative file path');
  let file;
  try { file = resolve(out); } catch (err) { throw bad(`out is not a path inside the app: ${err.message}`); }
  return file;
}

function hostAllowed(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch { return false; }
  return u.protocol === 'https:' && HOSTS.has(u.hostname.toLowerCase());
}

function pickVariant(entry, wanted) {
  const hit = entry.hit;
  if (wanted === 'thumbnail') {
    if (!hit.thumbnail) throw bad('this hit has no thumbnail');
    return { url: hit.thumbnail, width: undefined, height: undefined, mimeType: 'image/jpeg', thumbnail: true };
  }
  const vs = hit.variants;
  if (wanted === undefined || wanted === null || wanted === 'largest') return vs[0];
  if (wanted === 'smallest') return vs[vs.length - 1];
  if (typeof wanted === 'number' && Number.isInteger(wanted)) {
    if (!vs[wanted]) throw bad(`variant ${wanted} does not exist (this hit has ${vs.length})`);
    return vs[wanted];
  }
  if (typeof wanted === 'string') {
    const v = vs.find((x) => x.quality === wanted);
    if (v) return v;
  }
  throw bad(`variant must be an index, 'largest', 'smallest', 'thumbnail' or one of: ${vs.map((v) => v.quality).filter(Boolean).join(', ')}`);
}

function mimeFrom(header, fallback, url) {
  const ct = String(header || '').split(';')[0].trim().toLowerCase();
  if (/^(video|image)\//.test(ct)) return ct;
  if (fallback) return fallback;
  const ext = path.extname(new URL(url).pathname).toLowerCase();
  return { '.mp4': 'video/mp4', '.webm': 'video/webm', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' }[ext] || 'application/octet-stream';
}

async function streamToFile(startUrl, outFile, { maxBytes, kind }) {
  const f = deps.fetch || global.fetch;
  const validate = deps.validateUrl || require('./app-http').validateFetchUrl;
  const signal = AbortSignal.timeout(LIMITS.downloadTimeoutMs);
  const part = `${outFile}.part-${process.pid}-${Date.now().toString(36)}`;
  const timedOut = (err) => err && (err.name === 'TimeoutError' || err.name === 'AbortError');
  try {
    let url = startUrl;
    let res;
    for (let hop = 0; ; hop++) {
      if (!hostAllowed(url)) throw fail('E_URL_NOT_ALLOWED', `Redirect or url leaves the stock-media hosts: ${(() => { try { return new URL(url).hostname; } catch { return 'invalid url'; } })()}`);
      try { await validate(url); } catch (err) { throw fail('E_URL_NOT_ALLOWED', `Blocked by the SSRF guard: ${err.message}`); }
      res = await f(url, { redirect: 'manual', signal, headers: { 'User-Agent': 'vistaclair-stock/1.0' } });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        try { await res.body?.cancel(); } catch {}
        if (hop >= LIMITS.maxRedirects) throw fail('E_UPSTREAM', 'Too many redirects');
        url = new URL(res.headers.get('location'), url).href;
        continue;
      }
      break;
    }
    if (!res.ok) { try { await res.body?.cancel(); } catch {} throw fail('E_UPSTREAM', `Download failed (HTTP ${res.status})`, { status: res.status }); }
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    if (/^(text\/|application\/json)/.test(ct)) { try { await res.body?.cancel(); } catch {} throw fail('E_UPSTREAM', `The vendor answered with ${ct.split(';')[0]}, not a ${kind} file`); }
    const len = Number(res.headers.get('content-length'));
    if (Number.isFinite(len) && len > maxBytes) { try { await res.body?.cancel(); } catch {} throw fail('E_TOO_LARGE', `The file is ${len} bytes, over the ${maxBytes}-byte cap for ${kind}s`); }
    if (!res.body) throw fail('E_UPSTREAM', 'The vendor sent no body');
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    let bytes = 0;
    const gate = new Transform({
      transform(chunk, _enc, cb) {
        bytes += chunk.length;
        if (bytes > maxBytes) return cb(fail('E_TOO_LARGE', `The file is over the ${maxBytes}-byte cap for ${kind}s`));
        cb(null, chunk);
      },
    });
    await new Promise((resolve, reject) => {
      pipeline(Readable.fromWeb(res.body), gate, fs.createWriteStream(part), (err) => (err ? reject(err) : resolve()));
    });
    if (bytes === 0) throw fail('E_UPSTREAM', 'The vendor sent an empty file');
    fs.renameSync(part, outFile);
    return { bytes, contentType: res.headers.get('content-type') || '', finalUrl: url };
  } catch (err) {
    try { fs.unlinkSync(part); } catch {}
    if (err && err.code && /^E_/.test(err.code)) throw err;
    if (timedOut(err) || (err && err.code === 'ABORT_ERR')) throw fail('E_TIMEOUT', 'The download timed out');
    throw fail('E_UPSTREAM', `Download failed: ${err && err.message}`);
  }
}

function downloadsLeft(appName) {
  const t = now();
  const ts = (state.dl[appName] || []).filter((x) => t - x < DL_WINDOW_MS);
  state.dl[appName] = ts;
  return ts.length >= DL_PER_APP_HOUR ? Math.ceil((ts[0] + DL_WINDOW_MS - t) / 1000) : 0;
}

async function aiStockDownload(appName, params, io) {
  const p = params && typeof params === 'object' ? params : {};
  const { outFile } = io;
  ensureLoaded();
  let entry; let variant;
  if (typeof p.id === 'string' && p.id) {
    entry = byId.get(p.id);
    if (!entry || entry.expiresAt <= now()) throw fail('E_NOT_FOUND', `Unknown or expired id "${p.id.slice(0, 80)}" — ids come from ai.stock.search and are kept for 24 hours; search again`);
    variant = pickVariant(entry, p.variant);
  } else if (typeof p.url === 'string' && p.url) {
    const ref = byUrl.get(p.url);
    entry = ref && byId.get(ref.id);
    if (!entry || entry.expiresAt <= now()) throw fail('E_URL_NOT_ALLOWED', 'Only urls returned by ai.stock.search can be downloaded');
    variant = pickVariant(entry, ref.variant === 'thumbnail' ? 'thumbnail' : ref.variant);
  } else throw bad('id or url is required (from ai.stock.search)');
  if (!hostAllowed(variant.url)) throw fail('E_URL_NOT_ALLOWED', 'The file is not on a Pexels or Pixabay host');
  try { if (fs.statSync(outFile).isDirectory()) throw bad('out is a directory'); } catch (err) { if (err.code === 'E_BAD_PARAMS') throw err; }

  const hit = entry.hit;
  const wait = downloadsLeft(appName);
  if (wait > 0) throw fail('E_RATE_LIMITED', `This app reached ${DL_PER_APP_HOUR} stock downloads in an hour — retry in ${wait} s`, { retryAfterSeconds: wait });
  state.dl[appName].push(now());
  saveStateSoon();
  const isImage = hit.kind === 'image' || variant.thumbnail;
  try {
    const r = await streamToFile(variant.url, outFile, { maxBytes: isImage ? LIMITS.imageBytes : LIMITS.videoBytes, kind: isImage ? 'image' : 'video' });
    return {
      out: io.outRel,
      mimeType: mimeFrom(r.contentType, variant.mimeType, r.finalUrl),
      bytes: r.bytes,
      ...(variant.width ? { width: variant.width, height: variant.height } : {}),
      ...(hit.durationSeconds != null && !variant.thumbnail ? { durationSeconds: hit.durationSeconds } : {}),
      id: hit.id, provider: hit.provider, kind: hit.kind, pageUrl: hit.pageUrl,
      licence: hit.licence, credit: hit.credit,
    };
  } catch (err) {
    const arr = state.dl[appName]; if (arr && arr.length) arr.pop();   // a failed download is not counted
    throw err;
  }
}

// ---- Setup → AI Config "Test connection" --------------------------------------------------

// One tiny search; never throws. state: 'ok' | 'no-key' | 'invalid-key' | 'rate-limited' | 'error'.
async function stockDiagnose(provider) {
  if (!PROVIDERS[provider]) return { state: 'error', message: 'unknown provider' };
  if (!core.resolveProviderKey(provider)) return { state: 'no-key' };
  const wait = retryAfter(provider);
  if (wait > 0) return { state: 'rate-limited', message: `Local request budget used up — retry in ${wait} s` };
  try {
    const q = validateSearch({ query: 'nature', kind: 'image', perPage: 3 });
    const req = ADAPTERS[provider].request(q, core.resolveProviderKey(provider));
    recordCall(provider);
    const json = await vendorFetch(provider, req);
    const n = ADAPTERS[provider].normalise(json, q);
    return { state: 'ok', sample: n.hits.length ? `${n.hits.length} results for "nature"` : 'no results for "nature"' };
  } catch (err) {
    if (err.code === 'E_BAD_CREDENTIAL') return { state: 'invalid-key', message: err.message };
    if (err.code === 'E_RATE_LIMITED') return { state: 'rate-limited', message: err.message };
    return { state: 'error', message: err.message };
  }
}

module.exports = {
  init, flushState, status, stockDiagnose, resolveOut, PROVIDERS, HOSTS, LIMITS, DL_PER_APP_HOUR,
  aiStockSearch: spendGate.wrap('ai.stock.search', aiStockSearch, (_p, r) => (r ? CALLS.get(r) || 0 : 0)),
  aiStockDownload: spendGate.wrap('ai.stock.download', aiStockDownload, () => 1),
  test: { deps, state, cache, LIMITS, flushState, prune },
};
