// ai.video.generate → xAI Grok Imagine Video (text/image-to-video), async.
//   POST https://api.x.ai/v1/videos/generations   Authorization: Bearer <key>
//   body { model, prompt, duration, resolution, aspect_ratio?, generate_audio?,
//          image?: { url }, last_frame?: { url } }              → { request_id }
//   GET  https://api.x.ai/v1/videos/<request_id>               → { status:
//        'pending' | 'done' | 'failed' | 'expired', video?: { url, duration,
//        respect_moderation }, error?: { code, message }, model }
// Sources: docs.grok.com/developers/model-capabilities/video/generation and
// …/video/overview, /developers/models (docs.x.ai redirects there).
// MEASURED (one real call, lite, 1 s, 480p, no image): create → 200
// { request_id }; a poll that is not done → HTTP 202 { status: 'pending',
// progress } WITHOUT a request_id (the id is kept from the create answer); done →
// 200 { status, video: { url, duration, respect_moderation }, model, usage:
// { cost_in_usd_ticks }, progress }; the url (vidgen.x.ai, mp4 with AAC audio)
// downloads without a key; duration 1 is accepted; GET /v1/video-generation-models
// lists the ids. ASSUMED (not measured): an image / last_frame as { url: data URI },
// generate_audio, the failed / moderation answer shapes, 720p and 1080p prices,
// the other two models' limits. docs/video.md "Wire format (xAI)".
//
// Limits per model (describe): duration 1–15 s, resolution 480p (default) /
// 720p / 1080p (classic `grok-imagine-video`: up to 720p), aspect ratios as
// listed below, `last_frame` on the 1.5 models only. Price: flat per second per
// model (spend-pricing), no resolution tiers published.
const { bearer, getJson } = require('../http');
const { licence } = require('../licences');

const BASE = 'https://api.x.ai/v1/videos';
const V15 = 'grok-imagine-video-1.5';
const LITE = 'grok-imagine-video-1.5-lite';
const CLASSIC = 'grok-imagine-video';

const ASPECT_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9', '5:2'];
const MIN_SECONDS = 1;
const MAX_SECONDS = 15;
const DEFAULT_SECONDS = 8;

const hasLastFrame = (model) => model !== CLASSIC;

module.exports = {
  method: 'ai.video.generate',
  provider: 'xai',
  label: 'xAI',
  keyProvider: 'xai',
  defaultModel: V15,
  seedModels: [V15, LITE, CLASSIC],
  classify: (id) => /^grok-imagine-video/.test(id),
  ASPECT_RATIOS, MIN_SECONDS, MAX_SECONDS,
  pollMs: 5000,

  describe(model) {
    return {
      // Generic params this model honours (media/index.js GENERIC_PARAMS): fps,
      // seed and negativePrompt are not among them → `ignored`.
      params: ['durationSeconds', 'aspectRatio', 'resolution', 'audio'],
      minDurationSeconds: MIN_SECONDS,
      maxDurationSeconds: MAX_SECONDS,
      defaultDurationSeconds: DEFAULT_SECONDS,
      aspectRatios: ASPECT_RATIOS.slice(),
      resolutions: model === CLASSIC ? ['480p', '720p'] : ['480p', '720p', '1080p'],
      defaultResolution: '480p',
      audio: 'native',
      // `audio: false` is sent as generate_audio:false (no ffmpeg strip).
      audioToggle: true,
      imageToVideo: true,
      requiresImage: false,
      // null: the model takes no last frame (lastImage → E_BAD_PARAMS).
      lastFrame: hasLastFrame(model) ? { maxDurationSeconds: MAX_SECONDS } : null,
      // The first frame decides the picture's ratio; aspectRatio is not sent with an image.
      imageSetsAspectRatio: true,
      referenceImages: 0,
      negativePrompt: false,
      seed: false,
      licence: licence('xai'),
    };
  },
  licence: () => licence('xai'),

  // g: { prompt, durationSeconds, aspectRatio, resolution, audio, image?, lastImage? }
  // (image / lastImage: { data (base64), mimeType }).
  buildRequest(g, model, key) {
    const dataUri = (im) => ({ url: `data:${im.mimeType};base64,${im.data}` });
    const body = { model, prompt: g.prompt, duration: g.durationSeconds, resolution: g.resolution };
    if (!g.image) body.aspect_ratio = g.aspectRatio;
    if (g.audio === false) body.generate_audio = false;
    if (g.image) body.image = dataUri(g.image);
    if (g.lastImage) body.last_frame = dataUri(g.lastImage);
    return { url: `${BASE}/generations`, init: { method: 'POST', headers: bearer(key), body: JSON.stringify(body) } };
  },
  // The request that asks again for a job that is not finished.
  pollRequest: (id, key) => ({ url: `${BASE}/${encodeURIComponent(id)}`, init: { method: 'GET', headers: bearer(key, false) } }),
  // The result URL is a temporary public link: the key is not sent to it.
  downloadHeaders: () => ({}),

  // A synchronous refusal on content grounds (prompt or input image).
  isBlocked(status, text) {
    if (status !== 400 && status !== 403 && status !== 422) return false;
    return /moderat|content[ _-]?(policy|filter)|safety|prohibited|violat|not allowed|inappropriate/i.test(text || '');
  },

  // One answer body → { state: 'done', video: { uri, mime } }
  //                 | { state: 'pending', id } | { state: 'blocked', reason }
  //                 | { state: 'invalid', reason } | { state: 'empty', reason }
  readAnswer(body) {
    const b = body || {};
    const status = String(b.status || '').toLowerCase();
    if (!status && b.request_id) return { state: 'pending', id: b.request_id };
    if (status === 'pending' || status === 'queued' || status === 'in_progress' || status === 'processing') {
      return { state: 'pending', id: b.request_id || b.id };
    }
    const v = b.video;
    if (status === 'done') {
      if (v && v.respect_moderation === false) return { state: 'blocked', reason: 'the video was filtered by the provider\'s moderation' };
      if (v && v.url) return { state: 'done', video: { data: null, uri: v.url, mime: 'video/mp4' } };
      return { state: 'empty', reason: 'done without a video url' };
    }
    const err = b.error || {};
    const why = [status, err.code, err.message].filter(Boolean).join(': ');
    if (/moderat|content[ _-]?(policy|filter)|safety|prohibited|violat|not allowed|inappropriate/i.test(String(err.message || ''))) return { state: 'blocked', reason: why };
    if (err.code === 'invalid_argument') return { state: 'invalid', reason: why };
    return { state: 'empty', reason: why || 'no video' };
  },

  // GET /v1/video-generation-models → { models: [{ id, aliases }] } (like the image listing).
  async listModels(key, memo) {
    const body = await getJson('https://api.x.ai/v1/video-generation-models', bearer(key, false), memo);
    const ids = [];
    for (const m of (body && (body.models || body.data)) || []) {
      if (!m || !m.id) continue;
      ids.push(m.id);
      for (const al of m.aliases || []) ids.push(al);
    }
    return { ids, shutdown: {} };
  },
};
