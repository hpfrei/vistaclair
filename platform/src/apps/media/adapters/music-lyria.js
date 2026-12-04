// ai.music.generate → Google Lyria via the Gemini Interactions API.
//   POST https://generativelanguage.googleapis.com/v1beta/interactions
//   headers x-goog-api-key, Content-Type, Api-Revision: 2026-05-20
//   body { model, input: <text>, response_format: { type: 'audio', mime_type? } }
// The answer's `steps[]` of type `model_output` carry `content[]` blocks:
// `text` (timed lyrics or a structure outline) and `audio` ({ mime_type, data
// base64 }); the last audio block is the song. Measured 2026-12-04: WAV is
// `mime_type: 'audio/wav'` (lyria-3.5; `type` is required, a bare mime_type is
// a 400) and comes back as 48 kHz s16 stereo; the MP3 default is 44.1 kHz
// stereo ~192 kbps. Rate, channels and length are read from the bytes.
// A safety block is an HTTP 400 { error: { code: 'prohibited_content',
// message: 'Input blocked: …' } }. No seed, no negative prompt: instrumental,
// lyrics, bpm, key and length are all written into the input text.
const { googleHeaders, listGemini } = require('../http');
const { wavInfo, mp3Info } = require('../audio-container');
const { licence } = require('../licences');

const API_REVISION = '2026-05-20';
const FULL = 'lyria-3.5';
const CLIP = 'lyria-3-clip-preview';
const PRO = 'lyria-3-pro-preview';
const FIXED = { [CLIP]: 30 };
const WAV_MODELS = new Set([FULL]);

const formatsFor = (model) => (WAV_MODELS.has(model) ? ['mp3', 'wav'] : ['mp3']);

module.exports = {
  method: 'ai.music.generate',
  provider: 'google',
  label: 'Google (Lyria)',
  keyProvider: 'google',
  defaultModel: FULL,
  seedModels: [FULL, CLIP, PRO],
  // lyria-realtime-exp is a streaming (bidi) session, not a song request.
  classify: (id) => /^lyria-/.test(id) && !/realtime/.test(id),
  API_REVISION,

  describe(model) {
    const fixed = FIXED[model] || null;
    return {
      params: ['instrumental', 'lyrics', 'format', 'bpm', 'key'],
      formats: formatsFor(model),
      defaultFormat: 'mp3',
      ...(fixed ? { fixedDurationSeconds: fixed } : { maxDurationSeconds: 180, durationControl: 'prompt' }),
      sampleRate: 44100,
      ...(WAV_MODELS.has(model) ? { sampleRates: { mp3: 44100, wav: 48000 } } : {}),
      channels: 2,
      instrumentalControl: 'prompt',
      lyrics: true,
      seed: false,
      negativePrompt: false,
      licence: licence('google-genai'),
    };
  },
  licence: () => licence('google-genai'),

  // The input text: the musical direction first, the lyrics apart from it.
  input(g, model) {
    const dir = [String(g.prompt).trim()];
    if (g.instrumental) dir.push('Instrumental only, no vocals.');
    if (g.bpm != null) dir.push(`Tempo: ${g.bpm} BPM.`);
    if (g.key) dir.push(`Key: ${g.key}.`);
    if (g.duration != null && !FIXED[model]) dir.push(`Length: about ${g.duration} seconds.`);
    let text = dir.join('\n');
    if (g.lyrics) text += `\n\nLyrics:\n${String(g.lyrics).trim()}`;
    return text;
  },

  buildRequest(g, model, key) {
    const response_format = { type: 'audio' };
    if (g.format === 'wav') response_format.mime_type = 'audio/wav';
    return {
      url: 'https://generativelanguage.googleapis.com/v1beta/interactions',
      init: {
        method: 'POST',
        headers: { ...googleHeaders(key), 'Api-Revision': API_REVISION },
        body: JSON.stringify({ model, input: this.input(g, model), response_format }),
      },
    };
  },

  // A vendor refusal on content grounds (prompt or output blocked).
  isBlocked(status, text) {
    if (status !== 400 && status !== 403 && status !== 200) return false;
    return /prohibited_content|"code"\s*:\s*"(blocked|safety)|input blocked|output blocked|blocked by safety|safety (filter|policy)|use-policy/i.test(text || '');
  },

  // → { buf, format, mime, ext, sampleRate, channels, durationSeconds, text, blocked? }
  async parseResponse(res) {
    const body = await res.json();
    const blocks = [];
    for (const s of (body && body.steps) || []) {
      if (s && s.type === 'model_output' && Array.isArray(s.content)) blocks.push(...s.content);
    }
    const text = blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim();
    const audio = blocks.filter((b) => b && b.type === 'audio' && b.data).pop();
    if (!audio) {
      const why = [body && body.status, text].filter(Boolean).join(': ');
      return { buf: null, text, blocked: /block|prohibit|safety|policy/i.test(why) || /failed|blocked/i.test(String(body && body.status || '')), reason: why || 'no audio block' };
    }
    const buf = Buffer.from(audio.data, 'base64');
    const wav = wavInfo(buf);
    if (wav) return { buf, format: 'wav', mime: 'audio/wav', ext: 'wav', sampleRate: wav.sampleRate, channels: wav.channels, durationSeconds: wav.durationSeconds, text };
    const mp3 = mp3Info(buf);
    if (!mp3) throw new Error(`Lyria returned audio that is neither WAV nor MP3 (${audio.mime_type || 'no mime type'})`);
    return { buf, format: 'mp3', mime: 'audio/mpeg', ext: 'mp3', sampleRate: mp3.sampleRate, channels: mp3.channels, durationSeconds: mp3.durationSeconds, text };
  },

  listModels: (key, memo) => listGemini(key, memo),
};
