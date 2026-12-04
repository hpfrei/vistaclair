// `sound_generate` and `music_generate` — built-in tools of a broker holder
// session (an orchestrator's `app-tools` catalog or a worker's `apps` grant
// server), so a CLI session can ask for a sound effect or a music track and get
// the file. docs/app-tools.md "Built-in tools". Each calls its one engine
// (ai-media.aiSfx, ai-music.generate), stores the clip
// as an artifact the run may read (the same store Horst's sound_generate uses,
// horst-facet.storeArtifact) and, with `dest`, also writes it into
// holder.cwd under the artifact tools' path rules (app-artifacts.copyTo).
// Spend: the `platform` profile, like Horst's direct tools, with the run's
// identity in the spend context's caller.

const fs = require('fs');
const os = require('os');
const path = require('path');
const artifacts = require('./app-artifacts');

const HOLDER_TYPES = new Set(['orchestrator', 'worker']);

const fail = (message) => ({ content: [{ type: 'text', text: message }], isError: true });
const runOf = (session) => {
  const h = session && session.holder;
  return h && HOLDER_TYPES.has(h.type) && h.runId ? h : null;
};

const builtinTools = [
  {
    name: 'sound_generate',
    description: 'Generate a sound effect from a text description (ElevenLabs): a door slam, rain, a UI click, a looping ambience. Returns { uri, path?, mime, format, ext, sampleRate, durationSeconds, bytes, model } and the clip as a vc-artifact resource_link. Pass `dest` (a path relative to your working directory) to also get the file written there. Formats: mp3 (default), wav, ogg, pcm. `loop: true` with no format gives a wav (an mp3 has a gap at the loop point). Metered (ai.sfx, platform spend policy).',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What the sound is, e.g. "heavy wooden door slamming in a stone hall"' },
        dest: { type: 'string', description: 'Destination path relative to your working directory, e.g. assets/door.mp3; parent folders are created' },
        durationSeconds: { type: 'number', description: '0.5 to 30; omit for automatic' },
        loop: { type: 'boolean', description: 'A seamlessly looping sound' },
        promptInfluence: { type: 'number', description: '0 to 1: how literally the prompt is followed' },
        format: { type: 'string', enum: ['mp3', 'wav', 'ogg', 'pcm'] },
        sampleRate: { type: 'number', description: 'wav / pcm only: 8000 … 48000 (default 44100)' },
        model: { type: 'string', description: 'An ai.sfx model id; omit for the configured default' },
      },
      required: ['prompt'],
    },
    when: (session) => !!runOf(session),
    handler: async (args, session) => {
      const holder = runOf(session);
      if (!holder) return fail('This session does not belong to an orchestration run.');
      const a = args || {};
      if (!a.prompt || typeof a.prompt !== 'string') return fail('prompt is required');
      // Refuse a bad destination before any money is spent.
      if (a.dest !== undefined && a.dest !== null && a.dest !== '') {
        if (!holder.cwd) return fail('Your working directory is unknown to the platform, so nothing can be written into it.');
        try { artifacts.resolveInside(holder.cwd, String(a.dest), { mustExist: false }); } catch (err) { return fail(err.message); }
      }
      const params = { prompt: a.prompt };
      for (const k of ['durationSeconds', 'loop', 'promptInfluence', 'format', 'sampleRate', 'model']) if (a[k] != null && a[k] !== '') params[k] = a[k];
      const f = require('./horst-facet');
      const spendContext = require('./spend-context');
      const appTools = require('./app-tools');
      try {
        return await spendContext.run(
          { app: 'platform', origin: 'mcp', principal: 'owner', subscribed: true, caller: appTools.callerRecord({ ...holder, origin: 'mcp' }) },
          () => f.spendSafe(async () => {
            const r = await require('./ai-media').aiSfx('platform', params);
            const link = await f.storeArtifact(Buffer.from(r.audio, 'base64'), {
              mime: r.mime, name: `sound-${Date.now().toString(36)}.${r.ext}`, tool: 'sound_generate', caller: holder,
            });
            const out = {
              uri: link.uri, mime: r.mime, format: r.format, ext: r.ext, sampleRate: r.sampleRate,
              durationSeconds: r.durationSeconds, bytes: r.bytes, model: r.model,
              ...(r.loop ? { loop: true } : {}), ...(r.ignored ? { ignored: r.ignored } : {}),
            };
            if (a.dest) {
              const run = { type: 'run', runId: String(holder.runId) };
              out.path = artifacts.copyTo(link.uri, holder.cwd, String(a.dest), run).path;
            }
            return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }, link] };
          }),
        );
      } catch (err) {
        return fail(err.message);
      }
    },
  },
  {
    name: 'music_generate',
    description: 'Generate a music track from a text description: Google Lyria (cloud, ~10–60 s, metered per song, vocals and lyrics possible) or local MusicGen (instrumental, ≤30 s, minutes on CPU, non-commercial CC-BY-NC licence). The model follows `model` > `provider` > the owner\'s music default > local MusicGen. Returns { uri, path?, mime, format, ext, sampleRate, channels, durationSeconds, bytes, model, provider, costUsd, licence, ignored?, lyrics? } and the track as a vc-artifact resource_link. `licence` says whether commercial use is allowed (true / false / "unknown") — tell the user. Pass `dest` (a path relative to your working directory) to also get the file written there. Metered (ai.music.generate, platform spend policy; local is free).',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The musical direction, e.g. "warm lofi hip hop with soft piano"' },
        dest: { type: 'string', description: 'Destination path relative to your working directory, e.g. assets/bed.mp3; parent folders are created' },
        model: { type: 'string', description: 'A music model id (lyria-3.5, lyria-3-clip-preview, lyria-3-pro-preview, musicgen-small, musicgen-medium); omit for the configured default' },
        provider: { type: 'string', enum: ['google', 'local'], description: 'Pick the provider\'s default model instead of naming one' },
        duration: { type: 'number', description: 'Seconds. MusicGen: ≤30. Lyria: a prompt hint only (clip model is always 30 s)' },
        instrumental: { type: 'boolean', description: 'Default true (false when lyrics are given)' },
        lyrics: { type: 'string', description: 'Lyrics with [Verse] / [Chorus] tags (Lyria)' },
        negativePrompt: { type: 'string', description: 'What to avoid (no current model honours it; reported in ignored)' },
        format: { type: 'string', enum: ['mp3', 'wav'], description: 'Lyria: mp3 (default) or wav (lyria-3.5); MusicGen: wav only' },
        bpm: { type: 'number', description: 'Tempo, 20 to 300' },
        key: { type: 'string', description: 'Musical key, e.g. "A minor"' },
        seed: { type: 'number', description: 'MusicGen only' },
        continueFrom: { type: 'string', description: 'MusicGen only: a wav (relative to your working directory) to continue' },
      },
      required: ['prompt'],
    },
    when: (session) => !!runOf(session),
    handler: async (args, session) => {
      const holder = runOf(session);
      if (!holder) return fail('This session does not belong to an orchestration run.');
      const a = args || {};
      if (!a.prompt || typeof a.prompt !== 'string') return fail('prompt is required');
      // Refuse a bad destination or source before any money is spent.
      let continueFrom;
      try {
        if (a.dest !== undefined && a.dest !== null && a.dest !== '') {
          if (!holder.cwd) return fail('Your working directory is unknown to the platform, so nothing can be written into it.');
          artifacts.resolveInside(holder.cwd, String(a.dest), { mustExist: false });
        }
        if (a.continueFrom) {
          if (!holder.cwd) return fail('Your working directory is unknown to the platform, so continueFrom cannot be read.');
          continueFrom = artifacts.resolveInside(holder.cwd, String(a.continueFrom), { mustExist: true });
        }
      } catch (err) { return fail(err.message); }
      const params = { prompt: a.prompt };
      for (const k of ['model', 'provider', 'duration', 'instrumental', 'lyrics', 'negativePrompt', 'format', 'bpm', 'key', 'seed', 'continueFrom']) if (a[k] != null && a[k] !== '') params[k] = a[k];
      const f = require('./horst-facet');
      const spendContext = require('./spend-context');
      const appTools = require('./app-tools');
      const music = require('./ai-music');
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-music-'));
      try {
        return await spendContext.run(
          { app: 'platform', origin: 'mcp', principal: 'owner', subscribed: true, caller: appTools.callerRecord({ ...holder, origin: 'mcp' }) },
          () => f.spendSafe(async () => {
            const plan = music.prepare('platform', params, { outHint: a.dest });
            const outFile = path.join(tmp, `music.${plan.ext}`);
            const r = await music.execute(plan, { outFile, continueFrom });
            const link = await f.storeArtifact(fs.readFileSync(outFile), {
              mime: r.mime, name: `music-${Date.now().toString(36)}.${r.ext}`, tool: 'music_generate', caller: holder,
            });
            const out = {
              uri: link.uri, mime: r.mime, format: r.format, ext: r.ext, sampleRate: r.sampleRate, channels: r.channels,
              durationSeconds: r.durationSeconds, bytes: r.bytes, model: r.model, provider: r.provider, costUsd: r.costUsd,
              licence: r.licence, ...(r.ignored ? { ignored: r.ignored } : {}), ...(r.lyrics ? { lyrics: r.lyrics } : {}),
            };
            if (a.dest) {
              const run = { type: 'run', runId: String(holder.runId) };
              out.path = artifacts.copyTo(link.uri, holder.cwd, String(a.dest), run).path;
            }
            return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }, link] };
          }),
        );
      } catch (err) {
        return fail(err.message);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  },
];

module.exports = { builtinTools };
