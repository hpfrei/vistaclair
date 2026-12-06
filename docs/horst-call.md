# Horst's platform_call (`src/apps/agent/horst-call.js`)

One generic tool lets Horst's owner chat call a platform capability method the
way an app does: `platform_call`. The lane decides what is callable
(`docs/horst-lanes.md`), code decides completeness, price, the card and taint.
First users: video, pictures, speech, sound effects, music and text models.

## The call contract

A direct-lane target may carry a `call` contract (`validateLane` /
`validateCall` in `capabilities.js`):

```js
direct: {
  'ai.video.generate': { call: {
    ask: ['prompt', 'model', 'durationSeconds', 'resolution'], // from the owner, never a default
    askFor: (model) => [],          // optional: extra asks a model needs (music `duration`)
    optional: ['aspectRatio', 'audio', 'image', 'lastImage'], // passed when given
    fixed: {},                      // server-set over the params (ai.prompt: allowedTools [], maxOutputTokens)
    quote: (params) => ({ usd, basis }), // sync, no network; usd null = unpriced
    models: () => [{ id, usable, unitPrice }], // the model options
    options: (model) => ({ field: { values?, min?, max?, default?, note? } }),
    check: (params) => null,        // optional: a refusal reason (music: local MusicGen)
    job: true,                      // the bridge answers { jobId } (app-jobs)
    capParam: 'maxUsd',             // the engine's cost cap, set to the server's quote
    files: { out: 'out',            // result field: the output path in the scratch dir
             result: [{ data: 'images[].data', mime: 'images[].mimeType' }], // base64 fields
             in: { image: 'imageParts' } }, // vc-artifact uris → 'imageParts' | 'dataUri'
    examples: [{ params: { … } }],  // the quote must answer these offline
  } },
  'ai.image': { tool: 'image_generate', call: { … } }, // a facet tool AND a contract
}
```

- The params are a whitelist: `ask ∪ optional ∪ askFor(model)`; every other
  key is dropped and named back to the model ("ignored"). `maxUsd`,
  `estimateOnly`, `meterKey`, `out`, `allowedTools`, `readRoots`, `sessionTag`,
  `audience`, `authMode`, `signal`, `timeout`, `onProgress` can never be listed
  (`CALL_RESERVED`), so a model never sets them.
- Shared contract pieces live in `horst-facet.js`: `mediaModels(method)`,
  `mediaRow(method, model)` (the catalog descriptor), `unitQuote(method, model,
  units, what, variant)` (`spend-pricing.rateFor`).
- `capabilities-check` rule 27 `horst-call` (`callProblems`): a metered member
  without `quote`, a bridge handler that answers `{ jobId }` without
  `job: true`, a quote that throws, is async or is malformed on its `examples`
  with `fetch` stubbed. A member without a contract is not callable.

| Member | ask | Quote | Run |
|---|---|---|---|
| `ai.video.generate` | prompt, model, durationSeconds, resolution | `ai-video.prepare(… estimateOnly)` | job, `maxUsd` = quote |
| `ai.image` | prompt, model | 1 image × rate | quick |
| `ai.tts` | input, model, voice | chars / 1000 × rate | quick |
| `ai.sfx` | prompt, model | seconds × rate (no duration: the model's longest) | quick |
| `ai.music.generate` | prompt, model (+ duration if the model takes one) | 1 song × rate; local MusicGen refused | job |
| `ai.prompt` | model, message | input chars / 3.5 × input price + 4000 × output price | quick, no tools, `maxOutputTokens` 4000 |

## The tool

`platform_call({ member, params, plan? } | { calls: [≤ 4 × { member, params }], plan? })`,
in the `__platform__` pack beside horst-jobs' tools. Owner chat only: a
`horst` caller on surface `ui` or `telegram`; `ctx.horst.chat` (surface `app`)
and every other caller are refused; routines, triage and missions have no tools.

1. **Lane** — a member with a contract runs; a card member is refused with its
   kind ("use the existing proposal"); a never member with the module's `why`;
   a direct member without a contract names its tool or deferral.
2. **Completeness** — any `ask` field missing in any call → `E_INCOMPLETE`
   listing every missing field of every call at once, with `options`: the
   models (usable, unit price) and, per field, what every chosen model of the
   batch accepts (values intersected, ranges narrowed); no model chosen →
   across the usable models, each usable model with `quoteUsd` (the call's
   price with it) when the other fields allow a quote. Nothing runs, nothing is staged.
   **The model is the owner's choice** (`ownerNamed`): a known `model` counts only
   when the owner's own messages in the prompt window (`promptWindow`, this turn's
   request included; Horst's words never count) name it — its id, a family word
   of the id (`grok`, `gemini`, `omni`; generic words like `video` / `flash` do
   not count) or its provider (`xai`, `google`). Else `model` is missing for that
   call (`modelNotNamedByOwner: true`) and Horst asks which models.
3. **Refusal and price** — `check`, an unknown model (`E_BAD_PARAMS`), then the
   server's quote of the frozen params; a quote that throws (a resolution the
   model does not offer) → `E_BAD_PARAMS` with the options.
4. **Card or run** — ONE `platform.call` proposal when any call is unpriced,
   the batch total plus what ran without a tap in this conversation in the last
   15 minutes (`WINDOW_MS`; kept in `.horst/platform-call-spend.json`, written
   atomically, older entries dropped on load, so a restart keeps it) is above $0.50 (`THRESHOLD_USD`), or the
   conversation is tainted and the batch costs anything. The result tells
   Horst to say the warning (price and why) in his reply. Else it runs now and
   its price joins the window.

## Running

- Each call dispatches through `capabilities.dispatch(member)` — the handler
  apps reach — with app `{ name: 'platform', dir: <dataHome>/horst-call/<batch>-<n>/ }`
  inside `spend-context.run({ app: 'platform', origin: 'horst', principal: 'owner' })`:
  the `platform` spend profile. The scratch dir is removed after the call and
  the whole root at boot. Input `vc-artifact://` uris are read as the caller
  (`files.in`); video reads its frame uri itself.
- A quick-only batch runs inside the turn: its files ride the reply
  (`horstTurnFiles`) and are recorded as ONE delivery batch by platform_call.
- A batch with a job member, and every approved card, is ONE tool job on the
  Horst route (`app-tool-jobs.start`, app `platform`, tool `platform_call`,
  wait 0): one entry toward `MAX_RUNNING`, "▶ Started" and Telegram progress
  (`horst-jobs.announce`), the outcome and its one delivery batch through
  `horst-jobs.done`. A job member's app job (`<appsDir>/platform/.data/jobs.json`)
  is polled; its progress feeds the tool job, a cancel cancels it.
- Calls of a batch run in parallel. Files: base64 result fields and the `out`
  file become owner artifacts named `<model>[-<n>].<ext>` (`-n` when a model
  made more than one); the model reads no bytes (data fields, data: URIs and
  strings over 2000 characters are stripped). Each call's line: member, model,
  key params, cost (the engine's `costUsd`, else the quote), file names; a text
  model's answer is quoted as data.

## The card (`platform.call`, `capabilities/capabilities.js`)

Propose, pinned (`test/horst-completeness.test.js`), `identity: null`. Payload
`{ conversationId, chatId?, calls: [{ member, params, quote }], totalUsd,
windowUsd, reasons, taint?, plan? }`; validate refuses params outside the
contract. Card: Plan, one field per call (model, params, quote basis), Total,
Why a card (the taint reason named). Telegram: ▶ Start / ✖ Cancel inline
(`proposalButtons`, versioned approve), and a card a Telegram turn staged is
its own message right after the reply (`notify: 'none'` at staging,
`sendTurnCards`), even with a Mini App URL. The launcher refuses an origin
other than `chat`, re-prices every call and refuses a price above the
approved quote (or a lost price); a denial is said in the conversation.

## Taint

A conversation is tainted while its prompt can still carry untrusted content:

| Source | Seen by |
|---|---|
| a facet tool marked `untrusted`: the email reads (`email_search`, `email_get`, `email_contacts`, `email_attachment`, `email_draft_reply`), `calendar_list` (outsiders' invites and descriptions), `app_log` (app- and visitor-provided text), `analytics_query` (visitor paths, referrers, agents) | `app-tools.horstTurnTools(sessionTag)` |
| any non-`__platform__` app tool called in the turn | same |
| `WebFetch` / `WebSearch` | `ai-service.runToolUses(instanceId)`: the run's live stream-json (kept a minute after it ends) |
| an owner's Telegram attachment (`[attached: vc-artifact://…]`) | the user message text |
| an app-tool job's outcome message | `taint` set by `horst-jobs.done` |

The turn's own reads taint at once; at the end of the turn `runChat` stores
them on the reply (`msg.taint`). **Window:** `promptWindow(conv)` in
`platform-horst.js` — the last `HISTORY_TURNS_IN_PROMPT` (24) messages that
are done or the owner's, before this turn's request, plus that request — the
same messages `buildChatMessage` sends. A message carrying taint (or an
attachment) taints every call while it is inside that window; 24 newer
messages push it out. Tainted → every call that costs anything is a card that
names the reason; outward acts are cards anyway.

Memory recall (the brain context in the system prompt, `memory_search`) does
not taint, on purpose: recall rides on nearly every turn, so tainting it would
card every paid call; its facts are curated (provenance, contradiction checks)
rather than raw third-party text.

## Not built

- Vendor polling does not resume after a restart (the batch job ends
  `interrupted`). Within one run a poll rides out network drops
  (docs/video.md "Network drops").
- A model chosen by number ("the first two") or by "the ones you suggested":
  the owner has to name the model or its provider.
- Members beyond the six above (maps, transcription, translation) have no contract yet.
