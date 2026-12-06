# The Telegram Mini App: sessions hub and voice client

The CLI-session Mini App (`/pro/tg-session/`, `docs/horst-surfaces.md`) is where the owner works with agent sessions from
the phone: its home is the **sessions hub** (every live agent session and run), and a session opens as the view of its
voice middleman (`docs/voice-middleman.md`, the API `ctx.voice` in `docs/voice-clients.md`): the owner talks (tap to talk),
hears the middleman, types, and the phone stays awake. Several sessions can be opened in turn; each keeps its middleman on.
Server: `platform/src/apps/tg-hub.js` (hub, presence, the Telegram policy) and `tg-voice-transport.js`, mounted by
`platform-tg-session.js` (`ctx.voice` reaches them as `init({ voice })`). Client: `platform/public/tg-session/tg-session.js`
(the page: hub, routing), `tg-voice.js` (`window.VcTgVoice`: launch and session view), `tg-presence.js` (`VcTgPresence`).
Tests: `platform/test/tg-hub.test.js`, `tg-voice-transport.test.js`, `tg-voice-client.test.js`, `tg-presence.test.js`,
`tg-session-assets.test.js`.

## Sessions hub (the home page, no URL parameters)

`GET api/hub` (initData bearer), polled every 3 s on the hub, every 5 s while a session is in view →
`{ sessions: [item], remote }`. An item is a plain Agent SDK session (own, not hidden, not a run's, not remote; PTY and
shell tabs are left out) or a run (`ctx.orchestration` `listRuns`, mirror and ended runs left out) by its live orchestrator:

`{ key: 's:<sessId>'|'r:<runId>', kind: 'session'|'run', sessId|null, tabId, runId, app, title, state: busy|awaiting|idle|pausing|paused|exited,
voice: off|text|audio|unavailable, reason?, last: { kind, text, at }|null, question: n, finished, stoppedAt, followed? (run), workers?: { total, busy } (run) }`

- `last`: the newest `heard` / `said` / `sent` / `asked` / `answered` entry of the middleman's lane (`ctx.voice.state`), ≤ 160 characters.
- `question`: the pending asks of the session (by its tab), or of any member of the run (`platform-tg-runs.askRun`, a remote ask the run requested included).
- `finished`: the session stopped its work (below) after the owner last looked: `stopped[key] > seen[key]`, while idle.
- A run whose orchestrator is idle while a worker is in a turn shows `busy`; a paused or exited run has `sessId: null`.
- Order: a question first, then finished, then busy, then by recency. `remote`: the relayed asks no listed run holds, as `GET runs` gives it.
- `POST api/hub/seen { key }` → `{ ok }` (400 for a malformed key): the owner looked at it.
- **Stopped work** (`tg-hub.poke`, on each `sdk:event` status, `orchestration:run`): a key seen at work (a session `busy` / `awaiting`; a run not
  `trulyIdle`) that is then idle with nothing running for 10 s (`SETTLE_MS`, re-checked) gets `stopped[key] = now`. Paused / exited / ended runs and gone sessions clear it.
- `seen`, `stopped`, `working` and the asks announced persist in `.tg-sessions.enc` (`hub`, atomic), so a restart keeps the badges and announces nothing twice.

UI (`tg-session.js`, all server text as `textContent`): the Remote sessions section (unchanged: a head per peer, a card per session,
its first question, answers to `POST remote/answer` naming the tab), then one card per item: title, the app or "run · N workers
(B busy)", the state, a voice chip, `❓ n` and `● finished` badges, the last lane line (🎙 heard · 🔊 said · ➜ sent · ❓ asked ·
✔ answered) with its age. Empty: "No live agent sessions. Ask Horst in the chat to start one." A tap is the gesture: the audio is
unlocked in it (`vc.unlock()`: the `AudioContext`, the `<audio>`, keep-awake; no microphone prompt), then `history.pushState` to
`?voice=<sessId>&app=<app>` (`?run=<runId>` for a run) and the session view. Back (‹ in the header, Telegram's BackButton) returns to the hub.

## Presence

Every page (hub, session view, launch view) is a sign of life: `tg-presence.js` posts `POST api/presence {}` once after the
sign-in and every 10 s while `document.visibilityState === 'visible'` and `Telegram.WebApp.isActive !== false`; on hidden,
`pagehide` or Telegram's `deactivated` one `POST api/presence { away: true }` and the timer stops; visible / `activated` posts at
once and restarts it. A `GET hub` counts too. The server (`tg-hub.touch` / `away` / `present`) holds the last sign in memory:
present while it is under 30 s old (`PRESENCE_MS`); a restart starts absent. What presence decides: `docs/horst-surfaces.md`
"Agent sessions on Telegram".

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
`ctx.voice.state(sessId)`; `voice/on` makes this stream the client. On close: `ctx.voice.detach(id)` → that session stays on, in
text mode (its lines land in its lane, the hub shows the last one). A stream more than 16 MB behind is closed. A client hears one
session (core, `docs/voice-clients.md` "Clients"): the page opens one stream, for the session in view.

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
`result.sessId` → the session view (`history.replaceState` to `?voice=<sessId>&app=<app>`, Telegram's hash kept). A denied
microphone does not stop the start (speech and text still work; the diagnostics say why). Refusals, each as one line with
Start enabled again and keep-awake released: 409 "This request changed after it was shown here…" (the current version is
re-read), 404 "no longer exists", other "Could not start: <server's error>". Not pending: approved / executing → "Starting
the session…", executed with a session → **Open the voice session** (one tap = the same gesture), denied / expired / failed
→ "This request was <status>: <error>".

## Session view (`?voice=<sessId>[&app=<name>]`, `?run=<runId>`)

One view per session, the middleman's state for it. `?run=` is resolved through `GET hub` (the item with that `runId`, its
`sessId`). Opening it (`vc.openVoice(sessId, app, { item })`): `POST hub/seen { key }` (again whenever the hub poll shows the
item in view `finished`), a ticket and the stream for that session, and, when the stream's first state says the session's voice
is `off` and voice is available, `POST voice/on { sessId }` at once, no tap (the stream is open, so it becomes the audio client; a
refusal leaves **Turn voice on**; `available: false` shows the reason). A run adds the **workers** strip (the state's `workers`:
name, a state dot, the `doing` row, `remote` / `agy` chips) and **📌 Follow in chat** / **Unfollow** (`POST run/:runId/bind` /
`unbind`, from the item's `followed`; the run card of `docs/horst-surfaces.md`). A run with no live orchestrator shows "This run
is <state>." and **▶ Resume** (`POST run/:runId/resume`), then opens once the hub names its session.
**Leaving** (back to the hub, or another session opened, `vc.close()` / the next `openVoice`): the recording is discarded, the
queue emptied, the stream closed (→ the session stays on in text mode); a late ticket of the left session is dropped (`epoch`).
Leaving never posts `voice/off`: only **Off** does.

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
  mode), let go of the wake lock; visible → a new ticket and stream for the session in view, the wake lock asked for again.
- **Off**: `voice/off`, the queue emptied, keep-awake released, `disableClosingConfirmation()`. The stream stays open (state).

## Keep-awake

While voice is live (from the gesture until Off or a failed start): `navigator.wakeLock.request('screen')` when the API
exists; missing, or refused (a webview policy) → a muted, looping, inline `<video>` of `keep-awake.mp4` (self-hosted,
2 s black 64×64 H.264 + silent AAC, ~2 KB; `position: fixed`, 1 px, opacity 0.01), started in the tap when there is no
API. Vertical swipes stay disabled (the page does that at boot anyway).

## Diagnostics line

`mic <granted|denied|unsupported|error|not asked> (<reason>) · audio <unlocked|locked|failed> · wake lock <api|video
fallback|none|off> (<why>) · stream <connecting|connected|reconnecting|closed|failed> · <audio|text|off> mode` — on the
launch view and the session view, so the owner's first phone test shows what the webview allows.

## CSP

The page carries its own policy in a `<meta>` (core sends none under `/pro`, `src/csp.js` `dropForAddons`):
`default-src 'self'; script-src 'self' https://telegram.org; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:;
media-src 'self' blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'`
(SECURITY.md). Remote images in a transcript are therefore not loaded.

## Not built

- A session transcript or a run's transcript in the Mini App (the lane shows what was heard, said, sent and answered).
- Two sessions heard at once (one stream, the session in view); a switcher between opened sessions other than the hub.
- Starting a session from the hub (Horst's `session.launch` card or the dashboard start one); PTY CLI tabs in the hub.
- Re-checking the owner's bearer on an open stream: a stream outlives its ticket until it closes (hide, Off, a restart).
