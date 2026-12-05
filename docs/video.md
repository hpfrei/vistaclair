# Video generation — `ai.video.generate` (Gemini Omni)

One engine, `platform/src/apps/ai-video.js`, behind two callers: the Bridge job
`ai.video.generate` and `ctx.video.generate`, both declared in the `audio`
capability (`capabilities/audio.js`). The app-facing contract is the `audio`
section of `src/apps/prompts/_api-reference.md` (detail block "Video").

## Model choice

`ai-media.resolveMediaModel(app, 'ai.video.generate', params)` — the chain of
every media call (`docs/models.md`): `model` (also `provider/model`) > `provider` >
`mediaDefaults['ai.video.generate']` (Setup → AI Config "Video" row: model,
resolution, aspect ratio, duration, audio) > the built-in default
`gemini-omni-1.2-flash` (`BUILTIN_PROVIDER` = `google`). The configured values fill
the params a call leaves out (`ai-media.withDefaults`). Unknown model → throws
`E_BAD_PARAMS` + `notifyModelUnavailable`.

| Adapter | Provider | Models | Key | Gate |
|---|---|---|---|---|
| `media/adapters/video-omni.js` | `google` | `gemini-omni-1.2-flash` | `google` (the Models-page key `ai.image` / Lyria use; no new slot) | `spendGate.authorize` in `prepare`, `settle` (unit `second`) after a delivered file |

The row is core's `src/native-models.js` (`usedBy: 'ai.video.generate'`); existence
comes from the daily refresh's Gemini `/v1beta/models` listing
(`classify` = `^gemini-omni-`). A Google-model row in Setup links
https://aistudio.google.com/docs/google-ai-plans: AI Pro/Ultra credit is claimed in
AI Studio and must be attached to the key's billing project.

## The call: `prepare` → `execute`

`prepare(app, params, { outHint, resolvePath })` is synchronous and throws before a job
starts or anything is paid, in this order: prompt, model, values, frames, estimate,
`maxUsd`, key, spend gate. `execute(plan, { outFile, signal, onProgress, timeout,
pollMs })` generates into an absolute file. The Bridge method runs `prepare` in the
call and `execute` in an `app-jobs` job (meta `{ prompt, out, model, provider,
durationSeconds, resolution }`); `ctx.video.generate` runs both.

| Param | Rule (every violation: `E_BAD_PARAMS`) |
|---|---|
| `prompt` | non-empty string |
| `durationSeconds` | whole seconds 3–15, default 10; 3–10 with `lastImage` |
| `aspectRatio` | `16:9` (default) \| `9:16` |
| `resolution` | `360p` \| `720p` (default) \| `1080p` \| `4k` |
| `audio` | boolean, default `true`; `false` → ffmpeg `-an -c:v copy` (`media-ffmpeg.stripAudioTrack`); no ffmpeg → the sound stays and `audio` is in `ignored` |
| `image`, `lastImage` | base64, `data:` URI, `{ data, mimeType }`, an app-relative path (`resolvePath`, confined) or a `vc-artifact://` uri the app may read (`app-artifacts.canRead`); PNG/JPEG/WebP by magic bytes, ≤ 10 MB; `lastImage` needs `image` |
| `out` | app-relative, must end in `.mp4`; default `.data/video/<ts>.mp4` |
| `maxUsd` | number ≥ 0; estimate above it (or unpriced) → `E_COST_EXCEEDS_MAX` before the key, gate or any request |
| `estimateOnly` | boolean; `true` → `prepare` returns the plan with `estimate`, nothing else runs: no key, gate, fetch or ledger row |
| `negativePrompt`, `seed`, `fps` | Omni honours none → `ignored` |

## Wire format (ASSUMED — never measured; all of it lives in `video-omni.js`)

`POST https://generativelanguage.googleapis.com/v1beta/interactions`, headers
`x-goog-api-key`, `Content-Type`, `Api-Revision: 2026-05-20`; body `{ model, input,
response_format: { type: 'video', aspect_ratio, resolution, duration, delivery } }`.
`input` is the prompt, or parts `[{ type: 'image', mime_type, data, role? }, { type:
'text', text }]` (`role` `first_frame` only when both frames are given, `last_frame`
for the last). `delivery` is `inline` unless the estimated size (resolution × length)
passes 4 MB, then `uri`.

The answer is read like Lyria's: `steps[].content[]` with `{ type: 'video',
mime_type, data }` or `{ …, uri }` (downloaded at once with the key). A status of
`in_progress` / `queued` / … with an `id` is polled (`GET …/interactions/<id>`, 4 s)
until the 10 min deadline. A block is HTTP 400/403 `prohibited_content`-style text, or
an answer without video whose status/text names a block. Tests mock all of this; the
first real call may need this file changed, nothing else.

## Result, errors, ledger

Result (job result: `out` app-relative, `ok` dropped): `{ ok, out, mimeType,
durationSeconds, width, height, fps, hasAudio, measured, model, provider, resolution,
aspectRatio, requestedDurationSeconds, bytes, costUsd, ignored?, licence }`.
`durationSeconds`/`width`/`height`/`fps`/`hasAudio` come from `media-ffmpeg.probeMedia`
(ffprobe); without ffprobe they are `null` and `measured` is `false`.

| `err.code` | When |
|---|---|
| `E_BAD_PARAMS` | a value, a frame, an unknown model |
| `E_COST_EXCEEDS_MAX` | `maxUsd` below the estimate (`err.estimateUsd`, `err.maxUsd`) |
| `E_CONTENT_BLOCKED` | safety filters; `err.reason` ≤ 200 chars, single line |
| `E_PROVIDER_UNAVAILABLE` | no key (`reason: 'no-credential'`), 5xx, network, 401/403, 429/billing, model gone, empty answer |
| `E_TIMEOUT` / `E_CANCELLED` | 10 min deadline / the job's signal (the fetch is aborted) |
| gate codes | `E_NO_CREDITS`, `E_RATE_LIMIT`, `E_PAUSED`, `E_NOT_GRANTED` (from `spend-gate`) |

`spend-pricing.js` `'ai.video.generate'`: unit `second`, `byModel` $0.07 (720p) and
`byVariant` per resolution (360p 0.023, 720p 0.07, 1080p 0.104, 4k 0.209); admin
override `ai.video.generate@<model>@<resolution>` (then `@<model>`, then the method).
Settled units = the requested seconds, cost rounded to 1e-6; blocks, cancels and
failures settle nothing. `licence` is the `google-genai` block of `media/licences.js`
(`commercialUse: 'unknown'`, SynthID).

## Catalog and pickers

`ai.mediaModels({ kind: 'video' })`: `unitPrice: { unit: 'second', usd: 0.07,
byResolution }`, `params` `{ minDurationSeconds, maxDurationSeconds, aspectRatios,
resolutions, defaultResolution, audio: 'native', imageToVideo, requiresImage,
lastFrame, referenceImages: 6, negativePrompt, seed, licence }`. `<vc-model-picker
kind="video">`, `pickModel({ kind: 'video' })` and the Setup row are catalog-driven
(`public/vc-model-picker.js`, `app-model-picker.js`, `apps.js` `MEDIA_METHODS`).
`ctx.capabilities.has('audio.video')` is true wherever `audio` is; `has('video')` is
not possible (`has` knows module keys and flags; `video` is only a manifest alias).

## Not built

- Runway (a second provider; needs its own key slot).
- A `video_generate` broker / Horst tool (a metered, minutes-long call; the lane is `deferred`).
- Reference images (`referenceImages: 6` in the catalog is the model's limit, not a param).
- `fps`, `seed`, `negativePrompt` (Omni has none), video extension / editing.
- Video through the Antigravity (`agy`) login: agy workers are coding agents (docs/agy-workers.md); the Inspector knows only its `agent` and `image_gen` request types.
- A measured wire format (see above) and a real-call test.
