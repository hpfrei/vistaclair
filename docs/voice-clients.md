# Voice clients, typed input and text mode

How the owner reaches the voice middleman (`docs/voice-middleman.md`) besides the dashboard's mic: typed words, a
voice client that is not a dashboard socket, and text mode when no client is connected. Engine: `src/voice/middleman.js`
(`api`, `typed`, `on`, `attach`, `detach`, `textOut`); seam: `ctx.voice` (`src/addon-host.js`, `docs/seam.md`).

## Typed input

| Entry | Via |
|---|---|
| WS `voice:text { sessId, text }` | `dashboard`; a refusal → `voice:error { sessId, error }` to the sender |
| `POST /api/voice/utterance?sessId=` with `Content-Type: text/plain` (the body) or `application/json` (`{ text }`) | `api` |
| `ctx.voice.text(sessId, text, { via })` | the caller's `via` (`[a-z0-9-]{1,32}`, else `api`) |

The utterance path without transcription (`heard()`): the same fast paths ("stop", "stopp", "pause the run", …), the same
owner authority (trigger `utterance`), the same auto-send and `gen` bump; a typed text holds its place among recordings
still being transcribed (tickets). The text is trimmed: empty → 400, over 4000 characters → 413, voice off → 409.
Lane entry `heard` with `typed: true, via`; the panel marks it ⌨. → `{ id, text, fast: 'stop'|'pause'|null }`.

## Clients

A voice client is `{ id, deliver(message) }`. It receives what a dashboard socket receives: `voice:state` (its sessions
say `client: 'you'`), `voice:say` (with audio), `voice:tick`, `voice:flush`, `voice:lane`, `voice:error`.

- **Socket**: each dashboard socket is wrapped once (`ws:<random>` id); gone when the socket closes.
- **API client** (`attach` / `on`): `id` `[A-Za-z0-9._:-]` ≤ 100, not starting `ws:`; a second client with the same id replaces
  the first. Registered until `detach(id)`: meanwhile it gets every `voice:state` broadcast (also after off, or after another
  client took the audio), and `voice:lane` of the session it is the client of. A throwing `deliver` is logged, nothing more.
- One client per session; the latest `voice:on` / `attach` / `on(sessId, client)` wins (the old one sees `client: 'other'`).
- One session per client (`setClient`): a client that becomes the client of session B leaves every other session it was the
  client of. Those stay ON, in text mode (their lines land in their lanes); the client gets `voice:flush` for each. Switching the
  audio never turns a session off, for a dashboard socket and an API client alike.

## Text mode

Voice on and no live client (`on(sessId, null)`, never attached, the last client detached, its socket closed, or a restart):
`voice:state` `mode: 'text'` (else `'audio'`, `'off'`). No TTS call at all; each line goes once, without tags, as
`{ sessId, tabId, kind: 'say'|'clarify'|'ask', text, askId?, at }` to the one `onTextOut` consumer:

| Line | `kind` |
|---|---|
| a `say` answering an utterance or typed text, a fast-path template ("Pausing the run."), "Sorry, I could not process that.", a refused answer, "Voice budget reached." | `say` |
| a `turn-end` summary, an `orch-answer` digest | `say` |
| the middleman's `clarify` | `clarify` |
| a question of the session or a worker (the template, not tag-stripped, ≤ 2000 characters) | `ask`, with `askId` |

Every line lands in the lane (entry `said`, `mode: 'text'`; `forwarded: true` when a consumer took it); the audio-on line,
"Still working…" and a heartbeat `say` go to the lane only. No heartbeat check runs without a client (no tick, no
model call), as with audio. When a client attaches, speech resumes with the next line; nothing is replayed. A consumer that
throws or rejects is logged. The platform registers no consumer: text-mode lines are read in the Mini App (the session's lane,
the hub's last line), and Telegram gets only a question or a finished session while no Mini App is open (`docs/horst-surfaces.md`
"Agent sessions on Telegram").

## The API (`ctx.voice`, frozen; dashboard profile only)

| Member | Result |
|---|---|
| `state(sessId)` | `{ available, reason?, sessId, on, mode: 'off'\|'text'\|'audio', clientId, … }` (the `voice:state` session view, `client` never `'you'`) |
| `on(sessId, client \| null)` | `{ ok: true, mode }` \| `{ ok: false, error }`. Voice on; `null` = text mode. On already: the client takes the audio, `null` keeps the one there is. Refusals as `voice:on` (not available, not running, remote, non-SDK, worker tab), also delivered to the client as `voice:error` |
| `attach(sessId, client)` | `{ ok: true, mode: 'audio' }` \| `{ ok: false, error: 'voice is off for this session' }`: take the audio over |
| `detach(clientId)` | the sessIds it left (now in text mode); the client is forgotten |
| `off(sessId)` | `{ ok }` (false when already off) |
| `bargein(sessId)` | as `voice:bargein` |
| `text(sessId, text, { via })` | Promise `{ id, text, fast }`; rejects with `.status` 400 / 409 / 413 |
| `utterance(sessId, buffer, mimeType, { language })` | Promise `{ id, text, fast }`, as `POST /api/voice/utterance` with audio |
| `onTextOut(fn)` | `unsubscribe()`. One consumer: a second registration replaces the first (whose `unsubscribe` is then inert); `fn(null)` clears |

A malformed client throws (`.status` 400). Tests: `test/voice-text-mode.test.js`.

Clients built on it: the Telegram Mini App's session view (one SSE stream, for the session in view, `docs/miniapp-voice.md`).

## Not built

- Replaying lines spoken or emitted while no client listened; more than one `onTextOut` consumer.
