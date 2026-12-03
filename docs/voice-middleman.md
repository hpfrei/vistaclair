# Voice middleman

An audio toggle on an Agent SDK session (a simple session, or a run's orchestrator) puts a fast model, the
"middleman", between the owner's voice and that ONE session. The owner's speech is transcribed; the middleman
decides what to do with it (send it on, interrupt, answer a pending question, ask to clarify), follows the live
output of the session and of a run's workers, and speaks back with the platform text-to-speech.
Engine: `src/voice/middleman.js` (+ `window.js`, `phrases.js`, `store.js`); socket: `src/ws/voice-handler.js`;
route: `src/api.js`; panel: `public/voice-panel.js` (below).

## What the toggle changes, and what it does not

- **Nothing in the session.** The engine never changes its settings, tools, model or system prompt; it adds no
  standing instruction. Audio off is exactly today's behaviour.
- The only mark: **code appends** `\n\n[voice] The owner is on voice: one question at a time, few short options,
  nothing that needs a screen.` to each text it forwards (`HINT`).
- Sending goes the owner's own path, `ownerSend(bc, session, text)` (`src/ws/cli-handler.js`, the same code as `sdk:send`:
  a run's orchestrator through `ownerSubmit`). In a run it sends only to the orchestrator; workers are read only.
- Refused: a worker tab, an external (remote) session, a session that is not running, a non-SDK tab.
- Never read: `transcript.jsonl`, `sdk:history`, a remote history page. Sources: the live window and TODO.md / NOTES.md.

## Sources

| Source | What |
|---|---|
| Window (`window.js`) | per member (`sessId`), from the moment audio is on, from `sdk:event` broadcasts: final assistant text (≤ 300 characters), `tool_use` as name + short arg, error `tool_result`s, `user` events with `from`, state changes, turn end. At most 40 lines or 6 kB, lines older than 15 min dropped. Deltas and subagent output are ignored. In memory only. |
| TODO.md / NOTES.md | the attached session's folder (`session.sessionDir()`); a worker's `todo` / `notes` paths of `orchestration.describeRunById(runId)`. Read by mtime + size; NOTES as its `## Resume` section, else its first 1500 characters. |
| Members | the attached session, plus a run's workers (refreshed at attach, on `cli:spawned` / `cli:exit`, at each heartbeat and before each decide). A remote worker is matched by its external tab's `sessId`; `pauseRun` does not reach it. |

## Triggers and what each may do

| Trigger | When | Model call | Allowed actions |
|---|---|---|---|
| `utterance` | the owner's recording, transcribed | yes (not for a fast path) | all: `say`, `send`, `interrupt`, `pause_run`, `answer`, `clarify`, `ask_orch`, `nothing` |
| `turn-end` | the attached session's `result` | yes | `say`, `nothing` |
| `heartbeat` | something changed since the last check (below) | yes | `say`, `nothing` |
| `ask` | a question of the session or a worker arrives | no: a template | the template is spoken |
| `orch-answer` | reserved for the orchestrator's reply to a middleman question | yes | `say`, `nothing` |

`isAllowed(trigger, type)` is checked per action **after** the model call: only an `utterance` may do more than
speak. This is the prompt-injection guard: whatever a window line, a TODO row or a question text makes the model
return, a non-owner trigger can only speak. At most 3 actions per decide are kept.

Fast paths (`phrases.js`, English and German, the whole utterance, a polite word around it allowed), no model call:

| Phrase | Effect |
|---|---|
| "stop", "stopp", "hör auf", "abbrechen", … | interrupts the session / orchestrator turn only |
| "pause the run", "pausiere den Run", … | `orchestration.pauseRun(runId)`; "Pausing the run." (a plain session: "not part of a run") |

Both bump `epoch` and `gen`, drop the queue and flush the client first.

## Order, `gen` and `epoch`

One FIFO inbox per attached session, one item at a time. An utterance still being transcribed holds the items
behind it (tickets, 30 s at most), so utterances run in the order spoken.

| Counter | Bumped by | Drops |
|---|---|---|
| `gen` | audio on, an utterance, barge-in, stop, pause, off | speech (`say`, `clarify`, `answer`) of an older `gen`, queued and in-flight sentences; a queued non-owner item. An owner's `send` / `interrupt` / `pause_run` of an older `gen` still run, in order. |
| `epoch` | audio on, stop, pause, off | everything queued or in flight: a late decide result is dropped whole, with a lane entry |

A turn end within 10 s after a stop is not summarised. Speech is synthesized sentence by sentence (≤ 300
characters each) and sent as it is ready; each sentence is re-checked against `gen` before it is sent.

## Ledger and lane

- **Lane**: the last 100 entries `{ id, at (epoch ms), kind: heard|said|sent|asked|answered|dropped|note, text, ms?: { stt, decide, tts }, ref? }`, broadcast as `voice:lane`.
- **Ledger**: open requests `{ id, kind: send|decide|ask-orch|clarify, text, at, state: 'open' }`. A `send` closes at the next turn end,
  a `clarify` at the owner's next utterance, all at stop and off; one hour at most.
- State file: `<dataHome>/data/voice-middleman.json` (on/off, lane, ledger per session; `store.js`, atomic). The window is not stored.

## Questions

- **Session to owner.** `ask:question` is matched to the attached session or a run's worker by its tab (`message.tabId`,
  else the entry's instance). A code template speaks it ("The orchestrator asks: Q. Options: A, B."; "<worker> asks: …"),
  no model call. The form stays visible; it closes on `ask:answered` / `ask:expired` / `ask:closed`, whoever answered.
- **Spoken answer.** The model returns `answer { askId, answers: [{ id, answer }] }`. Code accepts it only for an ask this session or run holds,
  raised before the owner spoke, with one answer per question; an option question takes one of its labels (case-insensitive,
  several if `multiSelect`), a free-text one any text. It then calls the shared `answerAsk(askId, answer, { via: 'voice', sessId })`
  (`src/dashboard-ws.js`, also used by `ask:answer`): the first answer wins, a later one is refused "no longer waiting".
  `ask:answered` carries `via: 'voice'`. The middleman never answers on its own.
- **Middleman to owner.** `clarify` is spoken, kept in the ledger and shown as the pending question until the owner speaks.
- `ask_orch` (the middleman asking the orchestrator) is dropped with a lane note; `createMiddleman({ askOrch })` is where it plugs in.

## Heartbeat

`voiceHeartbeatSec` (`docs/session-limits.md`; default 60, `0` = off, else 15 to 3600), read at each check. After that many
seconds without feedback to the owner (speech, a tick, an utterance) **while a member is busy and a voice client is connected**,
code checks whether anything changed (window lines, member states, TODO / NOTES mtime + size, open asks):

- unchanged → `voice:tick` to the client and no model call; "Still working on X." by template every 180 s (X: the TODO row in `doing`, else the last tool line);
- changed → one decide call (`heartbeat` trigger, say only).

Constants in code: the 180 s, the 15 s floor. `voiceQuestionGapMin` (default 5, 1 to 120) is for the middleman's own questions to an orchestrator.
Audio on: one line from the TODO by template ("Voice is on. Working on X; 1 of 3 steps done."), no model call, no question to the session.

## Services

`createMiddleman({ services: () => addons.platformTools() })`, feature-detected at each call. `speak` and `fastPrompt` missing →
`voice:state.available = false` with a `reason`, never an error at boot.

```
platformTools.speak(text, { meterKey: 'voice-middleman' })            → { audio: '<base64>', mimeType: 'audio/mpeg', model, voice }
platformTools.fastPrompt({ system, message, meterKey })               → { json, text, usage }     (haiku, no tools, expectJson)
```

Transcription is core's `transcribe()` (`src/session-uploads.js`). A spend refusal from any of them: "Voice budget reached" once, a lane note, audio off.
The decide message is one JSON object (trigger, session, todo ≤ 30 rows, notes, last 20 window lines, workers, asks, open ledger, last 6 lane entries); never a transcript.

## Messages and route

```
POST /api/voice/utterance?sessId=<sessId>[&language=<iso>]   raw audio, Content-Type audio/*, ≤ 25 MB
  200 { id, text, fast: 'stop'|'pause'|null }   409 { error: 'voice is off for this session' }   4xx/5xx { error }
```

| Client → server | |
|---|---|
| `voice:get` | `voice:state` to the sender |
| `voice:on { sessId }` | audio on, this socket becomes the voice client (on a session already on: takes the audio over, no new line) |
| `voice:off { sessId }` | off everywhere |
| `voice:bargein { sessId }` | bumps `gen`, flushes the client |

| Server → client | |
|---|---|
| `voice:state` | `{ available, reason?, settings: { heartbeatSec, questionGapMin }, sessions: [{ sessId, tabId, runId, on, client: none\|other\|you, gen, lane, heartbeat: { everySec, nextAt (epoch ms\|null), unchanged }, pendingAsk, ledger, workers: [{ name, sessId, state, doing, remote, agy }] }] }`, broadcast on change, `client` computed per socket |
| `pendingAsk` | `{ askId, from, questions: [{ id, question, options, multiSelect }] }` (`from`: the worker's name, `orchestrator`, `session`) or `{ kind: 'clarify', text }` or `null` |
| `voice:lane` | broadcast `{ sessId, entry }` |
| `voice:say` | voice client only: `{ sessId, sayId, gen, seq, last, text, mimeType, audio }` |
| `voice:tick`, `voice:flush { gen }` | voice client only |
| `voice:error` | to the sender of `voice:on` that was refused: `{ sessId, error }` |

## The panel (`public/voice-panel.js`)

- Toggle "🎧 Voice" in the SDK toolbar of an orchestrator or simple session (not workers, not CLI tabs). Desktop: a 320 px column at the right; phone: a bottom sheet (60 %), collapsible to a strip.
- Contents: header and Off; the mic ("Tap to talk", recording with time, "Transcribing…", "Paused — input mic in use", unavailable with the reason); the speaker ("Speaking (n queued)", Hush); the heartbeat ("Next check in 42 s" / "Checks off" / "Idle — no checks");
  the pending question (marked "Session asks" / the worker's name, or "Middleman asks"); open requests; the lane, newest first, with `ms`; the worker strip with "remote" / "agy" chips.
- Playback reuses one `AudioContext` and `<audio>` unlocked by the toggle click; after a reload one click ("Tap to resume audio here"). A `voice:say` of an older `gen` is ignored. `voice:tick` plays a soft 120 ms tone made by WebAudio.
- Pressing the mic stops playback and sends `voice:bargein`; the input-area mic pauses it (`vcinput:recording`).
- After a reload `voice:get` says `on`; another window as voice client: "Audio is on in another window — take over". One audio-on session per browser.

## Not built

- Streaming speech, an open mic or voice activity detection (tap to talk only), a persistent model session.
- Horst, Telegram, worker tabs, terminal tabs, a remote session as the target; starting a session by voice.
- Stop / pause phrases beyond English and German (the model path catches the rest).
- A voice or model choice per session; persisting the live window across a server restart.
- Questions to the orchestrator (`ask_orch`): the action is dropped with a lane note.
