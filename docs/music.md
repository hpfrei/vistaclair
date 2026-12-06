# Music generation — `ai.music.generate` (cloud + local)

One engine, `platform/src/apps/ai-music.js`, behind four callers: `ctx.music.generate`
and the Bridge job `ai.music.generate` (`capabilities/music.js`), the broker
built-in `music_generate` (`sound-tools.js`, `docs/app-tools.md`) and Horst's
facet tool `music_generate` (`__platform____music_generate`, cloud only,
`docs/horst-lanes.md`). The app-facing contract is the `music` section of
`src/apps/prompts/_api-reference.md`.

## Model choice

`ai-media.resolveMediaModel(app, 'ai.music.generate', params)` — the chain of
every media call (`docs/models.md`): `model` (also `provider/model`) > `provider`
> `mediaDefaults['ai.music.generate']` (Setup → AI Config "Music" row) > the
built-in default `musicgen-small` (`BUILTIN_PROVIDER` = `local`). `small` /
`medium` / `facebook/musicgen-*` are aliases of the MusicGen rows
(`ai-music.canonicalModel`). Unknown model → throws + `notifyModelUnavailable`.

| Adapter | Provider | Models | Key | Gate |
|---|---|---|---|---|
| `media/adapters/music-local.js` | `local` | `musicgen-small` (default), `musicgen-medium` | none (`keyProvider: null`); `unavailable()` → `not-installed` without the extra | never gated, `costUsd: 0` |
| `media/adapters/music-lyria.js` | `google` | `lyria-3.5` (adapter default), `lyria-3-clip-preview`, `lyria-3-pro-preview` | `google` (the Models-page key `ai.image` uses) | `spendGate.authorize` in `prepare`, `settle` (unit `song`) after a delivered song |

Ids and display prices of the Lyria rows: core `src/native-models.js`
(`usedBy: 'ai.music.generate'`); metered prices: `spend-pricing.js`
`'ai.music.generate'` byModel (`lyria-3.5` and `-pro-preview` $0.08,
`-clip-preview` $0.04, MusicGen 0; no flat price). Existence: the daily refresh's
Gemini `/v1beta/models` listing (`classify` = `^lyria-` minus `realtime`).

## The call: `prepare` → `execute`

`prepare(app, params, { outHint })` is synchronous and throws before a job starts
or anything is paid: prompt, resolution, values, key, spend gate. `execute(plan,
{ outFile, continueFrom, signal, onQueue, onStart, timeout })` generates into an
absolute file. The Bridge method runs `prepare` in the call and `execute` in an
`app-jobs` job (meta `{ prompt, out, model, provider }`); ctx and the tools run both.

| Param | Rule |
|---|---|
| `format` | `wav` \| `mp3`, else throws; must be in the model's `formats`, else throws. None → the `out` extension if offered → the platform default if offered → `defaultFormat` (Lyria mp3, MusicGen wav) |
| `instrumental` | boolean, else throws; default `!lyrics`; `true` + `lyrics` throws. MusicGen is `instrumentalControl: 'always'`: `false` → `ignored` |
| `lyrics` | string ≤ 5000; Lyria appends it after the direction (`Lyrics:` block); MusicGen → `ignored` |
| `bpm` | 20–300; Lyria `Tempo: N BPM.`, MusicGen prompt hint `, N BPM` |
| `key` | a key name (`A minor`, `F# major`), else throws; Lyria `Key: …`, MusicGen `, in …` |
| `duration` | MusicGen as before (1–30, default 30, clamped by `music-ml`); Lyria → `ignored`, folded as `Length: about N seconds.` except on the fixed 30 s clip model |
| `seed`, `continueFrom` | MusicGen only; Lyria → `ignored` |
| `negativePrompt` | no model honours it → `ignored` |

## Lyria wire format (measured 2026-12-04)

`POST https://generativelanguage.googleapis.com/v1beta/interactions`, headers
`x-goog-api-key`, `Content-Type`, `Api-Revision: 2026-05-20`; body `{ model,
input: <text>, response_format: { type: 'audio', mime_type?: 'audio/wav' } }`
(`type` is required). Answer `{ id, status, usage, steps: [{ type:
'model_output', content: [{ type: 'text', text } | { type: 'audio', mime_type,
data }] }], model }`; the last audio block is the song, the text is timed lyrics
or a structure outline (returned as `lyrics`).

- MP3: 44.1 kHz stereo ~192 kbps. WAV (`lyria-3.5` only): 48 kHz s16 stereo.
  Rate, channels and length come from the bytes (`audio-container.wavInfo` /
  `mp3Info`, a frame walk), never from the docs.
- Safety block: HTTP 400 `{ error: { code: 'prohibited_content', message:
  'Input blocked: …' } }` (or a 200 without audio naming a block) → `err.code =
  'E_CONTENT_BLOCKED'`, no file, no ledger row.
- 401/403 → key refused; 429/402/billing → quota or billing (Lyria has no free tier).
- `signal` (the job's) + a 300 s timeout abort the fetch; a cancelled job
  ends `cancelled`. Cloud calls never enter the MusicGen queue.

## Result

MusicGen keeps the wrapper's `{ ok, out, duration, model: 'facebook/musicgen-*',
seed, device }`; Lyria returns `{ ok, out, duration, model, seed: null }`. Both add
`{ provider, format, mime, ext, sampleRate, channels, durationSeconds (measured),
bytes, costUsd, licence, ignored?, lyrics? }`. `out` is absolute from ctx, app-relative
from the Bridge job (default `.data/music/<ts>.<ext>`). `costUsd` is the settled
price (`null` unpriced, `0` local).

`licence` comes from `media/licences.js` (adapter `licence()` and
`describe().licence`); the other media adapters and video name their blocks there too:

| Block | licence | commercialUse | attributionRequired | termsUrl | watermark |
|---|---|---|---|---|---|
| `musicgen` | `CC-BY-NC-4.0` | `false` | `true` | creativecommons.org/licenses/by-nc/4.0 | `null` |
| `google-genai` | `Google Gemini API terms` | `'unknown'` | `false` | aistudio.google.com/docs/terms | `synthid` |

Google's terms claim no ownership of generated content but grant no explicit
commercial right, so `commercialUse` stays `'unknown'`.

## Catalog, status, Setup

- `ai.mediaModels({ kind: 'music' })` / `{ method: 'ai.music.generate' }`: the five
  rows; `params` = `{ params, formats, defaultFormat, maxDurationSeconds |
  fixedDurationSeconds, sampleRate, sampleRates?, channels, instrumentalControl,
  lyrics, seed, negativePrompt, licence }`. Every media entry also carries
  `unitPrice: { unit, usd }` (spend-pricing, admin overrides included); a local row's
  `price` reads `free (local)`.
- `ai.music.status()` = `music-ml.status()` (`installed`, `queue`, unchanged) +
  `providers: [{ provider, label, usable, unusableReason }]`.
- Setup → AI Config → Media model defaults: the "Music (ai.music.generate)" row
  (model + format). With a Google model it links
  https://aistudio.google.com/docs/google-ai-plans: AI Pro/Ultra credit is claimed
  in AI Studio and must be attached to the key's billing project.
- Pickers: `<vc-model-picker kind="music">`, `pickModel({ kind: 'music' })`.

## Not built

- ElevenLabs Music (the `elevenlabs` key exists for `ai.sfx`; no adapter).
- Lyria RealTime (`lyria-realtime-exp`, a bidi streaming session).
- Music through the Antigravity (`agy`) login: `agy models` lists no music model.
- A job route for Horst's `music_generate` (local MusicGen is refused there).
