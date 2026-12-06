// Capability: music — `ai.music.generate/analyze/status` — cloud (Google Lyria) or local MusicGen music, with licence metadata
//
// One file per capability: the metadata the registry/prompts read, the
// routes.js ctx members it contributes (buildCtx) and the iframe bridge
// methods it dispatches (bridge). See src/apps/capabilities.js for the
// contract and docs/capabilities.md.

const path = require('path');
const { safeJoin } = require('../../utils');
const { mediaModels, mediaRow, unitQuote } = require('../horst-facet');

module.exports = {
  key: 'music',
  title: 'Music Generation (cloud + local)',
  core: false,
  gated: true,
  // Cloud generation (Lyria) is platform-paid per song; local MusicGen is
  // free and never gated (ai-music.js decides per call).
  cost: 'metered',
  spend: { service: 'ai-music', units: { 'ai.music.generate': 'song', 'ai.music.analyze': 'free', 'ai.music.status': 'free' } },
  methods: ['ai.music.generate', 'ai.music.analyze', 'ai.music.status'],
  prefixes: ['ai.music.'],
  impliedBy: ['ai'],
  ctx: ['music'],
  keywords: /\b(music|soundtrack|song|melody|jingle|beat|bpm|tempo|musicgen|lyria|lyrics|background track|audio bed)\b/i,
  summary: '`ai.music.generate/analyze/status` — Lyria (cloud) or local MusicGen + licence',

  buildCtx(app) {
    const dir = app.dir;
    const name = app.name;
    // Music generation: the model chain of the media calls (ai-music.js).
    // Local MusicGen is queued platform-wide (concurrency 1) and takes minutes
    // on CPU — call it from inside a ctx.jobs run (or use the ai.music.generate
    // bridge method, which is already job-shaped); Lyria takes ~10–30 s and is
    // metered per song. Paths are app-relative; `out` is required.
    return {
      music: {
        status: () => require('../ai-music').status(),
        generate: (params) => {
          if (!params || !params.out) throw new Error('music.generate requires an app-relative "out" path');
          const { signal, onQueue, onStart, timeout, ...p } = params;
          return require('../ai-music').generate(name, p, {
            outHint: params.out,
            outFile: safeJoin(dir, params.out),
            continueFrom: params.continueFrom ? safeJoin(dir, params.continueFrom) : undefined,
            signal, onQueue, onStart, timeout,
          });
        },
        analyze: (params) => require('../music-ml').analyze({ ...(params || {}), file: safeJoin(dir, (params || {}).file) }),
      },
    };
  },

  bridge: {
    'ai.music.status': async () => require('../ai-music').status(),
    // Job-shaped: returns {jobId} immediately; progress/result flow through the
    // jobs.* machinery (GUI-reload resilient). Validation, the model choice and
    // the spend gate run before the job starts, so a bad call throws here.
    // Output lands inside the app's sandbox.
    'ai.music.generate': async (app, params) => {
      const music = require('../ai-music');
      const p = params || {};
      const plan = music.prepare(app.name, p, { outHint: p.out });
      const rel = p.out || path.join('.data', 'music', Date.now().toString(36) + '.' + plan.ext);
      const outFile = app.resolvePath(rel);
      const continueFrom = p.continueFrom && !plan.cloud ? app.resolvePath(p.continueFrom) : undefined;
      const job = require('../app-jobs').startJob(app.name, {
        name: 'ai.music.generate',
        meta: { prompt: String(p.prompt || '').slice(0, 120), out: rel, model: plan.model, provider: plan.adapter.provider },
        run: async (job) => {
          job.setProgress(1, plan.cloud ? `generating (${plan.adapter.label})` : 'queued');
          const res = await music.execute(plan, {
            outFile,
            continueFrom,
            signal: job.signal,
            onQueue: (pos) => job.setProgress(1, `queued behind ${pos} generation${pos > 1 ? 's' : ''}`),
            onStart: () => job.setProgress(10, 'generating (minutes on CPU)'),
          });
          job.setProgress(100, 'done');
          const { ok, out, device, ...rest } = res; // eslint-disable-line no-unused-vars
          return { out: rel, duration: res.duration, model: res.model, seed: res.seed, ...rest };
        },
      });
      return { jobId: job.id };
    },
    'ai.music.analyze': async (app, params) => {
      const p = params || {};
      return require('../music-ml').analyze({ file: app.resolvePath(p.file), tightness: p.tightness });
    },
  },

  horst: {
    brief: 'music: make a music track with a cloud model (music_generate, Google Lyria; returns the licence — commercial use is "unknown" for Lyria, false for local MusicGen)',
    lane: {
      direct: {
        // platform_call runs the bridge job (cloud models only, like music_generate).
        'ai.music.generate': { tool: 'music_generate', call: {
          ask: ['prompt', 'model'],
          // A model that takes a length asks for it (local MusicGen; refused below).
          askFor: (model) => (((mediaRow('ai.music.generate', model) || {}).params || {}).params || []).includes('duration') ? ['duration'] : [],
          optional: ['instrumental', 'lyrics', 'format', 'bpm', 'key', 'duration'],
          job: true,
          files: { out: 'out' },
          models: () => mediaModels('ai.music.generate')().filter((m) => m.provider !== 'local'),
          options: (model) => {
            const d = (mediaRow('ai.music.generate', model) || {}).params || {};
            return {
              ...(d.formats ? { format: { values: d.formats, default: d.defaultFormat } } : {}),
              ...(d.lyrics ? { lyrics: { note: 'lyrics with [Verse] / [Chorus] tags; omit for an instrumental' } } : {}),
            };
          },
          check: (p) => ((mediaRow('ai.music.generate', p.model) || {}).provider === 'local'
            ? `${p.model} is local MusicGen, which takes minutes on CPU — name a cloud (Lyria) model` : null),
          quote: (p) => unitQuote('ai.music.generate', require('../ai-music').canonicalModel(p.model) || p.model, 1, '1 song'),
          examples: [{ params: { prompt: 'warm lofi hip hop with soft piano', model: 'lyria-3.5' } }],
        } },
        'ai.music.analyze': { deferred: 'beat analysis of an app file; no chat request behind it yet' },
        'ai.music.status': { deferred: 'music_generate reports an unusable provider itself' },
      },
    },
    tools: [
      {
        def: {
          name: 'music_generate',
          description: 'Make a music track from a text description with a cloud model (Google Lyria; ~10–60 s, metered per song: lyria-3.5 $0.08, lyria-3-clip-preview $0.04 for 30 s). Vocals with `lyrics`, else instrumental. Returns the track as a vc-artifact resource_link plus { model, format, durationSeconds, costUsd, licence } — tell the owner the licence (`commercialUse` is "unknown" for Lyria). Local MusicGen takes minutes and is not offered here (apps use ai.music.generate jobs).',
          inputSchema: {
            type: 'object',
            properties: {
              prompt: { type: 'string', description: 'The musical direction, e.g. "warm lofi hip hop with soft piano"' },
              model: { type: 'string', description: 'lyria-3.5 (default when no cloud default is set), lyria-3-clip-preview, lyria-3-pro-preview' },
              instrumental: { type: 'boolean', description: 'Default true (false when lyrics are given)' },
              lyrics: { type: 'string', description: 'Lyrics with [Verse] / [Chorus] tags' },
              format: { type: 'string', description: 'mp3 (default) or wav (lyria-3.5)' },
              bpm: { type: 'number', description: 'Tempo, 20 to 300' },
              key: { type: 'string', description: 'Musical key, e.g. "A minor"' },
              duration: { type: 'number', description: 'Seconds, a hint only (songs run ~1–3 min; the clip model is 30 s)' },
            },
            required: ['prompt'],
          },
        },
        handler: async (args, caller) => {
          const f = require('../horst-facet');
          const music = require('../ai-music');
          const params = { prompt: String(f.req(args || {}, 'prompt')) };
          for (const k of ['model', 'instrumental', 'lyrics', 'format', 'bpm', 'key', 'duration']) if (args[k] != null && args[k] !== '') params[k] = args[k];
          // No model named: the owner's music default when it is a cloud model, else Lyria's default.
          if (!params.model) {
            const d = require('../media-catalog').list({ method: music.METHOD }).defaults[music.METHOD] || {};
            if (!d.provider || d.provider === 'local') params.provider = 'google';
          }
          const os = require('os');
          const fs = require('fs');
          const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-music-'));
          try {
            return await f.spendSafe(async () => {
              const plan = music.prepare('platform', params);
              if (!plan.cloud) return { isError: true, content: [{ type: 'text', text: `${plan.model} is local MusicGen, which takes minutes — name a Lyria model instead.` }] };
              const outFile = path.join(tmp, `music.${plan.ext}`);
              const r = await music.execute(plan, { outFile });
              const link = await f.storeArtifact(fs.readFileSync(outFile), { mime: r.mime, name: `music-${Date.now().toString(36)}.${r.ext}`, tool: 'music_generate', caller });
              const facts = { model: r.model, provider: r.provider, format: r.format, durationSeconds: r.durationSeconds, costUsd: r.costUsd, licence: r.licence, ...(r.ignored ? { ignored: r.ignored } : {}), ...(r.lyrics ? { lyrics: String(r.lyrics).slice(0, 2000) } : {}) };
              return { content: [{ type: 'text', text: `Made a music track → ${link.uri}\n${JSON.stringify(facts, null, 2)}` }, link] };
            });
          } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
          }
        },
      },
    ],
  },
};
