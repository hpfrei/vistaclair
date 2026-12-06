# The Telegram Mini App as a voice client

The CLI-session Mini App (`/pro/tg-session/`, `docs/horst-surfaces.md`) is a live voice client of core's voice middleman
(`docs/voice-middleman.md`, the API `ctx.voice` in `docs/voice-clients.md`): the owner talks (tap to talk), hears the
middleman, types, and the phone stays awake. Server: `platform/src/apps/tg-voice-transport.js`, mounted by
`platform-tg-session.js` (`ctx.voice` reaches it as `init({ voice })`). Client: `platform/public/tg-session/tg-voice.js`
(`window.VcTgVoice`), handed the page by `tg-session.js` on `?launch=` / `?voice=`. Tests:
`platform/test/tg-voice-transport.test.js`, `platform/test/tg-voice-client.test.js`, `platform/test/tg-session-assets.test.js`.

## Routes (`/pro/tg-session/api/voice/*`)

All but the stream take the Mini App's `initData` bearer (`X-TG-Session`, `tg-miniapp-auth.js`). No `ctx.voice` (a runner,
an older core) → 503. A `ctx.voice` refusal keeps its status (400 / 409 / 413); `sessId` must match `[A-Za-z0-9._:-]{1,100}`.

| Route | Does |
|---|---|
| `POST voice/ticket {sessId}` | → `{ k, exp }`, the stream's ticket |
| `GET voice/stream?sessId=&k=` | SSE (below). 401 without a valid ticket for that `sessId` |
| `POST voice/on {sessId}` | `ctx.voice.on(sessId, <the newest open stream's client> \| null)`; 409 with `{ ok: false, error }` |
| `POST voice/off {sessId}` · `voice/bargein {sessId}` | `ctx.voice.off` · `ctx.voice.bargein` |
| `POST voice/text {sessId, text}` | `ctx.voice.text(sessId, text, { via: 'telegram-miniapp' })` |
| `POST voice/utterance?sessId=&language=` | the raw recording (`audio/*` or `video/*`, iOS sends `audio/mp4`; else 415), ≤ 25 MB (413) → `ctx.voice.utterance(sessId, buffer, type, { language })` |

**Ticket**: EventSource cannot send a header, so (as Files' `?k=` in `platform-miniapp.js`) `k = <exp>.<hmac>`, HMAC-SHA256
with a per-process key over `<sessId>.<exp>`, valid 2 minutes, for that session only, checked when the stream opens (a
restart voids all). An EventSource that reconnects after expiry gets 401 and closes; the page mints a new ticket.

**Stream**: `text/event-stream`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`; `retry: 3000`, a
`: keep-alive` comment every 15 s. Each open stream is ONE client `{ id: 'tg-miniapp:<16 hex>', deliver }` (a random id:
a reused id would let an old stream's close detach the new one); `deliver` writes `data: <JSON>` — every `voice:*` message
as core sends it (`voice:say` with its base64 audio). On open: `ctx.voice.attach(sessId, client)` (the newest client takes
the audio). Voice off then: the stream stays open and sends a `voice:state` for that session built from
`ctx.voice.state(sessId)`; `voice/on` makes this stream the client. On close: `ctx.voice.detach(id)` → that session is in
text mode (Telegram gets the lines, `docs/horst-surfaces.md` "Text fallback"). A stream more than 16 MB behind is closed.

**Core's modules**: `GET /pro/tg-session/core/<file>` serves `voice-panel.js` (`VcVoicePure`: play queue, mic model, lane,
ask view, ledger, session mode) and `attach-files.js` (`VcAttach.pickRecorderMime`) from `ctx.coreDir/public`, a fixed list,
under the auth-exempt `/pro/tg-session` (the webview has no owner cookie). Both are UMD and stay pure without the dashboard.

## Launch view (`?launch=<proposalId>`)

`GET launch/:id` (`docs/horst-surfaces.md` "Voice session card") → app, mode, model, status and the request verbatim
(text). Pending → ONE big **🎧 Start with voice** button. Its tap, before the first `await` (the gesture):

1. one `AudioContext` (resumed, 50 ms of silence) and one `<audio playsinline>` (a silent WAV played);
2. `getUserMedia({ audio: true })` — the permission prompt; the tracks are stopped at once;
3. keep-awake (below), `Telegram.WebApp.expand()`, `disableVerticalSwipes()`, `enableClosingConfirmation()`.

Then `POST launch/:id/approve { version }` (the version shown) and `GET launch/:id` every second (≤ 3 min) until
`result.sessId` → the voice view (`history.replaceState` to `?voice=<sessId>&app=<app>`, Telegram's hash kept). A denied
microphone does not stop the start (speech and text still work; the diagnostics say why). Refusals, each as one line with
Start enabled again and keep-awake released: 409 "This request changed after it was shown here…" (the current version is
re-read), 404 "no longer exists", other "Could not start: <server's error>". Not pending: approved / executing → "Starting
the session…", executed with a session → **Open the voice session** (one tap = the same gesture), denied / expired / failed
→ "This request was <status>: <error>".

## Voice view (`?voice=<sessId>[&app=<name>]`)

Phone layout in `#voice` (`tg-session.css` `.tv-*`), all server text as `textContent`: title and **Off**; the diagnostics
line; a status / action button (Connecting… · "Voice is off" + **Turn voice on** · core's resume text "Tap to resume audio
here" / "Audio is on in another window — take over"; each tap = the gesture + `voice/on`); the big mic (**Tap to talk** →
● elapsed → tap to send, ✕ discards; core's `MicModel`); the speaking line + **Hush** (`voice/bargein`, the queue's
barge-in); the pending question with one button per option (a tap sends the label through `voice/text`: only an owner
utterance answers, the middleman does it; rebuilt only when the question changes); the text input (Enter / Send →
`voice/text`, ≤ 4000, core's `textMessage`); the heartbeat line; open requests (ledger); the lane newest first.

- **Audio out**: core's `createPlayQueue` over the one `<audio>` (each chunk a `blob:` URL); `voice:flush`, `voice:tick`
  (a 660 Hz blip on the `AudioContext`), `voice:state` gen as the dashboard panel. A `NotAllowedError` on play marks the
  audio locked → the resume button.
- **Mic**: each recording opens its own `getUserMedia` in the tap and stops the tracks after (no lasting mic indicator,
  no iOS call-volume playback); `MediaRecorder` with `pickRecorderMime` (webm/opus, else `audio/mp4`), the blob posted to
  `voice/utterance` with its own type and `navigator.language`'s two letters.
- **Foreground**: `visibilitychange` hidden / `pagehide` → discard the recording, empty the queue, close the stream (→ text
  mode), let go of the wake lock; visible → a new ticket and stream, the wake lock asked for again.
- **Off**: `voice/off`, the queue emptied, keep-awake released, `disableClosingConfirmation()`. The stream stays open (state).

## Keep-awake

While voice is live (from the gesture until Off or a failed start): `navigator.wakeLock.request('screen')` when the API
exists; missing, or refused (a webview policy) → a muted, looping, inline `<video>` of `keep-awake.mp4` (self-hosted,
2 s black 64×64 H.264 + silent AAC, ~2 KB; `position: fixed`, 1 px, opacity 0.01), started in the tap when there is no
API. Vertical swipes stay disabled (the page does that at boot anyway).

## Diagnostics line

`mic <granted|denied|unsupported|error|not asked> (<reason>) · audio <unlocked|locked|failed> · wake lock <api|video
fallback|none|off> (<why>) · stream <connecting|connected|reconnecting|closed|failed> · <audio|text|off> mode` — on the
launch view and the voice view, so the owner's first phone test shows what the webview allows.

## CSP

The page carries its own policy in a `<meta>` (core sends none under `/pro`, `src/csp.js` `dropForAddons`):
`default-src 'self'; script-src 'self' https://telegram.org; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:;
media-src 'self' blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'`
(SECURITY.md). Remote images in a transcript are therefore not loaded.

## Not built

- The voice panel inside a run view (`?run=`): the voice view is its own page, reached from the launch card.
- A session transcript in the voice view (the lane shows what was heard, said and sent).
- Re-checking the owner's bearer on an open stream: a stream outlives its ticket until it closes (hide, Off, a restart).
