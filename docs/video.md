# Video generation — `ai.video.generate` (Gemini Omni, xAI Grok Imagine Video)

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
| `media/adapters/video-xai.js` | `xai` | `grok-imagine-video-1.5` (the provider's default), `grok-imagine-video-1.5-lite`, `grok-imagine-video` | `xai` (the key `ai.image` / TTS use) | the same |

`provider: 'xai'` or `model: 'grok-imagine-video…'` picks the xAI adapter; the
built-in default stays Omni. The rows are core's `src/native-models.js`
(`usedBy: 'ai.video.generate'`); existence comes from the daily refresh's listing
(Omni: Gemini `/v1beta/models`, `classify` = `^gemini-omni-`; xAI: `GET
/v1/video-generation-models`, `classify` = `^grok-imagine-video`). A Google-model row in Setup links
https://aistudio.google.com/docs/google-ai-plans: AI Pro/Ultra credit is claimed in
AI Studio and must be attached to the key's billing project.

## The call: `prepare` → `execute`

`prepare(app, params, { outHint, resolvePath })` is synchronous and throws before a job
starts or anything is paid, in this order: prompt, model, values, frames, estimate,
`maxUsd`, key, spend gate. `execute(plan, { outFile, signal, onProgress, onSubmitted, timeout,
pollMs, retryMs })` generates into an absolute file. The Bridge method runs `prepare` in the
call and `execute` in an `app-jobs` job (meta `{ prompt, out, model, provider,
durationSeconds, resolution, vendorRequestId?, submittedAt? }`); `ctx.video.generate` runs both.

The limits are the resolved adapter's `describe(model)`, not constants in `ai-video.js`:

| | Omni `gemini-omni-1.2-flash` | xAI `grok-imagine-video-1.5`, `-1.5-lite` | xAI `grok-imagine-video` |
|---|---|---|---|
| `durationSeconds` (whole) | 3–15, default 10; 3–10 with `lastImage` | 1–15, default 8 | 1–15, default 8 |
| `aspectRatio` | `16:9` (default), `9:16` | `16:9` (default), `9:16`, `1:1`, `4:3`, `3:4`, `3:2`, `2:3`, `21:9`, `5:2`; not sent with an `image` (the picture's ratio wins) | same |
| `resolution` | `360p`, `720p` (default), `1080p`, `4k` | `480p` (default), `720p`, `1080p` (`-lite`: upscaled from 720p) | `480p` (default), `720p` |
| `audio: false` | ffmpeg strip (`stripAudioTrack`; no ffmpeg → sound stays, `audio` in `ignored`) | sent as `generate_audio: false` (`describe().audioToggle`), no strip | same |
| `image` / `lastImage` | both | both | `image` only (`lastImage` → `E_BAD_PARAMS`, `lastFrame: null`) |

| Param | Rule (every violation: `E_BAD_PARAMS`) |
|---|---|
| `prompt` | non-empty string |
| `durationSeconds`, `aspectRatio`, `resolution`, `audio` | boolean `audio`, default `true`; the rest per the table above |
| `image`, `lastImage` | base64, `data:` URI, `{ data, mimeType }`, an app-relative path (`resolvePath`, confined) or a `vc-artifact://` uri the app may read (`app-artifacts.canRead`); PNG/JPEG/WebP by magic bytes, ≤ 10 MB; `lastImage` needs `image` |
| `out` | app-relative, must end in `.mp4`; default `.data/video/<ts>.mp4` |
| `maxUsd` | number ≥ 0; estimate above it (or unpriced) → `E_COST_EXCEEDS_MAX` before the key, gate or any request |
| `estimateOnly` | boolean; `true` → `prepare` returns the plan with `estimate`, nothing else runs: no key, gate, fetch or ledger row |
| `negativePrompt`, `seed`, `fps` | neither adapter honours them → `ignored` |

## Wire format — Omni (`video-omni.js`; from Google's docs, never measured)

Source: aistudio.google.com/docs/omni. `POST https://generativelanguage.googleapis.com/v1beta/interactions`,
headers `x-goog-api-key`, `Content-Type`; body `{ model, input, response_format: { type:
'video', aspect_ratio, resolution, duration: '<n>s', delivery? } }`. `duration` is a
string of whole seconds (a number is refused: HTTP 400 "Invalid input at
'response_format'", seen live 2026-12-06). `delivery: 'uri'` only when the estimated
size (resolution × length) passes 4 MB; else omitted (inline is the default).
`input` is the prompt, or parts `[{ type: 'image', mime_type, data } …, { type: 'text',
text }]`: first frame, then last frame; the order says which is which (no role).
Synchronous: the create answers with the finished video, `steps[]` of type
`model_output` whose `content[]` holds `{ type: 'video', mime_type, data }` or `{ …, uri }`
(downloaded at once with the key).

ASSUMED (not in the docs, not measured): the `Api-Revision: 2026-05-20` header
(Lyria's); a status `in_progress` / `queued` / … with an `id` polled at `GET
…/interactions/<id>` (4 s); a block as HTTP 400/403 `prohibited_content`-style text, or
an answer without video whose status/text names a block. Tests mock all of this.

## Wire format — xAI (`video-xai.js`)

Sources: docs.grok.com `developers/model-capabilities/video/generation`, `…/video/overview`,
`/developers/models`, `/developers/pricing` (docs.x.ai redirects there).

`POST https://api.x.ai/v1/videos/generations`, `Authorization: Bearer <xai key>`, body
`{ model, prompt, duration, resolution, aspect_ratio? (no image), generate_audio?
(only `false`), image?: { url }, last_frame?: { url } }` (frames as `data:` URIs) →
`{ request_id }`. `GET /v1/videos/<request_id>` every 5 s until `status` is `done`
(`pending` answers with HTTP 202 and **no** `request_id`: the id of the create answer is
kept), then `video.url` (a temporary link on `vidgen.x.ai`) is downloaded **without** the
key. `failed` carries `error { code, message }`; `expired` ends the call.
`video.respect_moderation: false`, a failed job whose message names moderation / content
policy / safety, or a 400/403/422 with such text → `E_CONTENT_BLOCKED`; another
`invalid_argument` → `E_BAD_PARAMS`; anything else → `E_PROVIDER_UNAVAILABLE`.

MEASURED by one real call (`grok-imagine-video-1.5-lite`, 1 s, 480p, 16:9, no image, $0.02):
create 200 `{ request_id }`; poll 202 `{ status: 'pending', progress }`; done 200 `{ status,
video: { url, duration, respect_moderation }, model, usage: { cost_in_usd_ticks }, progress }`
(`usage` is 200000000 ticks = $0.02 at 1e10 ticks/$); the mp4 is 848×480 H.264 with AAC
audio; duration 1 is accepted; `GET /v1/video-generation-models` → `{ models: [{ id,
aliases, input_modalities }] }` (the three ids; aliases like `grok-imagine-video-1.5-preview`
are listed too).

ASSUMED (documented or inferred, not measured): `image` / `last_frame` as `{ url: <data URI> }`
(the docs show `{ url: <https> }`), `generate_audio`, the failed / moderation answer
shapes, the limits of the classic and lite models, 720p / 1080p prices (the docs publish
one flat rate per model), and that the 1.5 models take `last_frame` with `image`.

## Network drops (`net-retry.js`)

A fetch failure is `not-sent` (DNS, refused, connect timeout, no route: the request
never left) or `ambiguous` (a reset or timeout after it was sent).

| Request | Retried with backoff (1 s doubling, ≤ 30 s, until the 10 min deadline) |
|---|---|
| the create | `not-sent` only; HTTP 503 up to 4 times. An `ambiguous` failure is NOT sent again (it may have been accepted: a second video, a second bill) → `E_PROVIDER_UNAVAILABLE` saying so |
| a poll (xAI, Omni pending) | any network failure, a body cut off, HTTP 408/429/500/502/503/504; one attempt is cut at 60 s |
| the download (`uri`) | the same, also a body cut off mid-read; one attempt is cut at 180 s |

Every wait shows as job progress (`waiting for <vendor> (retry n: …)`). The vendor's id
of an accepted create is logged (`[ai-video] <provider> accepted …`) and kept on the
job as `meta.vendorRequestId` / `submittedAt`, so a lost video can be found in the
vendor's billing. Omni is synchronous: a drop while it generates is `ambiguous` and the
video is lost (not resent).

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
| `E_PROVIDER_UNAVAILABLE` | no key (`reason: 'no-credential'`), 5xx, network after its retries (`err.network`), 401/403, 429/billing, model gone, empty answer |
| `E_TIMEOUT` / `E_CANCELLED` | 10 min deadline / the job's signal (the fetch is aborted) |
| gate codes | `E_NO_CREDITS`, `E_RATE_LIMIT`, `E_PAUSED`, `E_NOT_GRANTED` (from `spend-gate`) |

`spend-pricing.js` `'ai.video.generate'`: unit `second`; Omni `byModel` $0.07 (720p) and
`byVariant` per resolution (360p 0.023, 720p 0.07, 1080p 0.104, 4k 0.209); xAI one flat
`byModel` rate per model, no tiers: `grok-imagine-video-1.5` $0.08, `-1.5-lite` $0.02,
`grok-imagine-video` $0.05 (docs.grok.com/developers/pricing); admin
override `ai.video.generate@<model>@<resolution>` (then `@<model>`, then the method).
Settled units = the requested seconds, cost rounded to 1e-6; blocks, cancels and
failures settle nothing. `licence` is the adapter's block of `media/licences.js`:
`google-genai` (`commercialUse: 'unknown'`, SynthID) or `xai` (`'unknown'`, no watermark).

## Catalog and pickers

`ai.mediaModels({ kind: 'video' })`: `unitPrice: { unit: 'second', usd: 0.07,
byResolution }` (xAI: `{ unit, usd }`, no `byResolution`), `params` `{ minDurationSeconds, maxDurationSeconds, aspectRatios,
resolutions, defaultResolution, audio: 'native', imageToVideo, requiresImage,
lastFrame (`null` = none), referenceImages: 6 (xAI 0), negativePrompt, seed, licence }`. `<vc-model-picker
kind="video">`, `pickModel({ kind: 'video' })` and the Setup row are catalog-driven
(`public/vc-model-picker.js`, `app-model-picker.js`, `apps.js` `MEDIA_METHODS`).
`ctx.capabilities.has('audio.video')` is true wherever `audio` is; `has('video')` is
not possible (`has` knows module keys and flags; `video` is only a manifest alias).

## Not built

- Runway (needs its own key slot).
- A `video_generate` broker / Horst tool (a metered, minutes-long call; the lane is `deferred`).
- Reference images (`referenceImages: 6` in the catalog is the model's limit, not a param).
- `fps`, `seed`, `negativePrompt` (neither adapter has them), video extension / editing (xAI `/v1/videos/edits`, `/v1/videos/extensions`), xAI reference-to-video (`reference_images`, `reference_audios`) and `keyframes`.
- Video through the Antigravity (`agy`) login: agy workers are coding agents (docs/agy-workers.md); the Inspector knows only its `agent` and `image_gen` request types.
- A measured Omni wire format, and a real-call test of either adapter (the xAI shapes were measured once by hand).
- Resuming a vendor job after a server restart (the poll lives in the job's process; `vendorRequestId` names it).
- Omni in the background (`background: true` + polling is not documented for video): a drop during its synchronous call loses that video.
