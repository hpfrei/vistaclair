// ai.video.generate → Google Gemini Omni (text/image-to-video) via the Gemini
// Interactions API — the endpoint Lyria uses. Synchronous: the create call
// answers with the finished video.
//   POST https://generativelanguage.googleapis.com/v1beta/interactions
//   headers x-goog-api-key, Content-Type, Api-Revision: 2026-05-20
//   body { model, input, response_format: { type: 'video', aspect_ratio,
//          resolution, duration: '<n>s', delivery?: 'uri' } }
// `input` is the prompt string, or typed parts when frames are given:
//   [{ type: 'image', mime_type, data (base64) } (first, then last frame),
//    { type: 'text', text }] — the order says which frame is which.
// Source: aistudio.google.com/docs/omni (ai.google.dev/gemini-api/docs/omni):
// `duration` is a string of whole seconds ("15s"; a number is refused with
// HTTP 400 "Invalid input at 'response_format'", seen live 2026-12-06),
// `delivery` has the one value 'uri' (without it the video comes inline), the
// frames carry no role, the REST answer is `steps[]` of type `model_output`
// whose `content[]` holds `{ type: 'video', mime_type, data }` or, with
// `delivery: 'uri'`, `{ type: 'video', mime_type, uri }`.
//
// ASSUMED, NOT MEASURED (no real call is made by the platform's tests —
// docs/video.md "Wire format"): the Api-Revision header (Lyria's), a refusal
// as HTTP 400 { error: { code: 'prohibited_content' } } as for Lyria, or an
// answer without a video block whose status / text names a block; an
// in_progress answer with an id that GET /interactions/<id> finishes.
// Everything this file assumes is in one place so a measured shape changes
// only this file.
const { googleHeaders, listGemini } = require('../http');
const { licence } = require('../licences');

const API_REVISION = '2026-05-20';
const FLASH = 'gemini-omni-1.2-flash';
const INTERACTIONS = 'https://generativelanguage.googleapis.com/v1beta/interactions';

const ASPECT_RATIOS = ['16:9', '9:16'];
const RESOLUTIONS = ['360p', '720p', '1080p', '4k'];
const MIN_SECONDS = 3;
const MAX_SECONDS = 15;
const MAX_SECONDS_WITH_LAST_FRAME = 10;
// Above this size the answer is asked for as a uri (an inline body that big is
// unreliable); estimated from the resolution because the size is only known
// after the call. Rough H.264 bitrates, Mbit/s.
const INLINE_LIMIT_BYTES = 4 * 1024 * 1024;
const MBPS = { '360p': 0.8, '720p': 2.5, '1080p': 5, '4k': 15 };

const estimatedBytes = (g) => Math.round(((MBPS[g.resolution] || 2.5) * 1e6 / 8) * (g.durationSeconds || MAX_SECONDS));

module.exports = {
  method: 'ai.video.generate',
  provider: 'google',
  label: 'Google (Gemini Omni)',
  keyProvider: 'google',
  defaultModel: FLASH,
  seedModels: [FLASH],
  classify: (id) => /^gemini-omni-/.test(id),
  API_REVISION,
  ASPECT_RATIOS, RESOLUTIONS, MIN_SECONDS, MAX_SECONDS, MAX_SECONDS_WITH_LAST_FRAME,

  describe() {
    return {
      // Generic params this model honours (media/index.js GENERIC_PARAMS): fps,
      // seed and negativePrompt are not among them → `ignored`.
      params: ['durationSeconds', 'aspectRatio', 'resolution', 'audio'],
      minDurationSeconds: MIN_SECONDS,
      maxDurationSeconds: MAX_SECONDS,
      defaultDurationSeconds: 10,
      aspectRatios: ASPECT_RATIOS.slice(),
      resolutions: RESOLUTIONS.slice(),
      defaultResolution: '720p',
      audio: 'native',
      imageToVideo: true,
      requiresImage: false,
      lastFrame: { maxDurationSeconds: MAX_SECONDS_WITH_LAST_FRAME },
      referenceImages: 6,
      negativePrompt: false,
      seed: false,
      licence: licence('google-genai'),
    };
  },
  licence: () => licence('google-genai'),

  // The delivery the call asks for ('inline' is the default and is not sent).
  delivery: (g) => (estimatedBytes(g) > INLINE_LIMIT_BYTES ? 'uri' : 'inline'),

  // g: { prompt, durationSeconds, aspectRatio, resolution, image?, lastImage? }
  // (image / lastImage: { data (base64), mimeType }).
  buildRequest(g, model, key) {
    let input = g.prompt;
    if (g.image || g.lastImage) {
      const part = (im) => ({ type: 'image', mime_type: im.mimeType, data: im.data });
      input = [
        ...(g.image ? [part(g.image)] : []),
        ...(g.lastImage ? [part(g.lastImage)] : []),
        { type: 'text', text: g.prompt },
      ];
    }
    const response_format = {
      type: 'video',
      aspect_ratio: g.aspectRatio,
      resolution: g.resolution,
      duration: `${g.durationSeconds}s`,
    };
    if (this.delivery(g) === 'uri') response_format.delivery = 'uri';
    return {
      url: INTERACTIONS,
      init: {
        method: 'POST',
        headers: { ...googleHeaders(key), 'Api-Revision': API_REVISION },
        body: JSON.stringify({ model, input, response_format }),
      },
    };
  },
  // Poll URL of an answer that is not finished yet (status in_progress …).
  pollUrl: (id) => `${INTERACTIONS}/${encodeURIComponent(id)}`,
  pollRequest(id, key) { return { url: this.pollUrl(id), init: { method: 'GET', headers: googleHeaders(key) } }; },
  // The delivery uri is fetched with the key.
  downloadHeaders: (key) => ({ 'x-goog-api-key': key }),

  // A vendor refusal on content grounds (prompt or output blocked).
  isBlocked(status, text) {
    if (status !== 400 && status !== 403 && status !== 200) return false;
    return /prohibited_content|"code"\s*:\s*"(blocked|safety)|input blocked|output blocked|blocked by safety|safety (filter|policy)|use-policy|finish_?reason"?\s*:\s*"?(safety|prohibited|blocked)/i.test(text || '');
  },

  // One answer body → { state: 'done', video: { data?, uri?, mime } }
  //                 | { state: 'pending', id }
  //                 | { state: 'blocked', reason } | { state: 'empty', reason }
  readAnswer(body) {
    const status = String((body && body.status) || '').toLowerCase();
    const blocks = [];
    for (const s of (body && body.steps) || []) {
      if (s && s.type === 'model_output' && Array.isArray(s.content)) blocks.push(...s.content);
    }
    const text = blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim();
    const video = blocks.filter((b) => b && b.type === 'video' && (b.data || b.uri || b.url)).pop();
    if (video) return { state: 'done', video: { data: video.data || null, uri: video.uri || video.url || null, mime: video.mime_type || 'video/mp4' } };
    if (/^(in_progress|running|queued|pending|processing)$/.test(status) && body && body.id) return { state: 'pending', id: body.id };
    const why = [status, text, body && body.error && body.error.message].filter(Boolean).join(': ');
    const blocked = /block|prohibit|safety|policy/i.test(why) || /^(blocked|failed)$/.test(status) && /block|safety|policy/i.test(JSON.stringify(body || {}));
    return { state: blocked ? 'blocked' : 'empty', reason: why || 'no video block' };
  },

  listModels: (key, memo) => listGemini(key, memo),
};
