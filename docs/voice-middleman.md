# Voice middleman

An audio toggle on an Agent SDK session (a simple session, or a run's orchestrator) puts a fast model, the
"middleman", between the owner's voice and that ONE session. The owner's speech is transcribed; the middleman
decides what to do with it (send it on, interrupt, answer a pending question, ask to clarify), follows the live
output of the session and of a run's workers, and speaks back with the platform text-to-speech.
Engine: `src/voice/middleman.js` (+ `window.js`, `phrases.js`, `store.js`, `ask-orch.js`); socket: `src/ws/voice-handler.js`;
route: `src/api.js`; panel: `public/voice-panel.js` (below). Typed input, clients other than a dashboard socket, text mode
(voice on, no client: no TTS, the lines go to one `onTextOut` consumer) and `ctx.voice`: `docs/voice-clients.md`.

## What the toggle changes, and what it does not

- **Nothing in the session.** The engine never changes its settings, tools, model or system prompt; it adds no
  standing instruction. Audio off is exactly today's behaviour.
- The only mark: **code appends** `\n\n[voice] The owner is on voice: one question at a time, few short options,
  nothing that needs a screen.` to each text it forwards (`HINT`).
- Sending goes the owner's own path, `ownerSend(bc, session, text)` (`src/ws/cli-handler.js`, as `sdk:send`; a run's orchestrator through `ownerSubmit`);
  in a run only to the orchestrator, workers are read only. Refused: a worker tab, an external session, a session not running, a non-SDK tab.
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
| `utterance` | the owner's recording, transcribed, or typed text | yes (not for a fast path) | all (and the auto-send below): `say`, `send`, `interrupt`, `pause_run`, `answer`, `clarify`, `ask_orch`, `nothing` |
| `turn-end` | the attached session's `result` | yes | `say`, `nothing` |
| `heartbeat` | something changed since the last check (below) | yes | `say`, `nothing` |
| `ask` | a question of the session or a worker arrives | no: a template | the template is spoken |
| `orch-answer` | the session's `Voice:` answer to a middleman question (below) | yes | `say`, `nothing` |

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

One FIFO inbox per attached session, one item at a time. An utterance still being transcribed holds the items behind it (tickets, 30 s at most).

| Counter | Bumped by | Drops |
|---|---|---|
| `gen` | audio on, an utterance, barge-in, stop, pause, off | speech (`say`, `clarify`, `answer`) of an older `gen`, queued and in-flight sentences; a queued non-owner item. An owner's `send` / `interrupt` / `pause_run` of an older `gen` still run, in order. |
| `epoch` | audio on, stop, pause, off | everything queued or in flight: a late decide result is dropped whole, with a lane entry |

A turn end within 10 s after a stop is not summarised. Speech is synthesized sentence by sentence (≤ 300 characters each), each re-checked against `gen` before it is sent.

## Ledger and lane

- **Lane**: the last 100 entries `{ id, at (epoch ms), kind: heard|said|sent|asked|answered|dropped|note, text, ms?: { stt, decide, tts }, ref?, typed?, via?, mode?: 'text', forwarded? }`, broadcast as `voice:lane`.
- **Ledger**: open requests `{ id, kind: send|decide|ask-orch|clarify, text, at, state: 'open' }`. A `send` closes at the next turn end, a `clarify` at the owner's next utterance, all at stop and off; one hour at most.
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
- **Middleman to the session** (`src/voice/ask-orch.js`). The middleman never reads a transcript. For what the live output and
  the TODO / NOTES do not show it may ask the attached session (a simple session, or a run's orchestrator; never a worker) one
  question and digest the answer itself. Rare by design; the question is marked as a question only.
  - **Wrapper**, added by code, exactly (`WRAPPER_HEAD`):
    `question from the voice middleman: answer briefly and begin the answer with "Voice:", change nothing, start nothing, then carry on.\n<question>`
  - **Sent queued, never cutting in**: a simple session `submit(text, { priority: 'next', from: 'voice middleman' })`; a run's
    orchestrator through the run's `deliver(session, name, text, 'voice middleman')` (`orchestration.deliver`: a refreshing or
    agy-blocked orchestrator gets it queued; `submit` with the same options only if `deliver` is absent). Never `priority: 'now'`.
  - **Owner-triggered**: an `ask_orch { text }` action out of an `utterance` trigger (the only trigger that may). Free wording, no gap.
  - **Own-initiative**, from the heartbeat: only after 3 unchanged checks in a row AND at least `voiceQuestionGapMin` minutes
    (`docs/session-limits.md`, default 5) since the last own-initiative question; only from the fixed templates, in turn
    `status` "What is the status?", `blocks` "What blocks you right now?", `next` "What is next?"; no model call; never while a
    question to the owner is pending (an ask or the middleman's `clarify`), while another question to the session is open,
    when voice is off or no voice client is connected.
  - **The answer**: only an assistant text of that session beginning with `Voice:` (leading whitespace, markdown emphasis such as
    `**Voice:**` and letter case tolerated) that arrives after the question was sent. It becomes an `orch-answer` trigger whose
    decide call may only `say` (the middleman digests the answer; it is not read out word for word); a `Voice:` result of the
    same turn is not summarised a second time. Any other text is ordinary live output. A subagent's text never counts.
  - **Dropped**, not spoken (lane "dropped"): an answer after voice was turned off, after a stop, or of an older `gen` than the
    question was sent under (an utterance or barge-in since).
  - **No answer**: 5 minutes AND two turn ends, whichever is later → the ledger entry closes, a lane note, nothing is spoken.
  - **Shown**: lane kind `asked`, text `middleman asks: <question>`; ledger kind `ask-orch` until answered or closed (stop, off; a restart forgets it).

## Heartbeat

`voiceHeartbeatSec` (`docs/session-limits.md`; default 60, `0` = off, else 15 to 3600), read at each check. After that many
seconds without feedback to the owner (speech, a tick, an utterance) **while a member is busy and a voice client is connected**,
code checks whether anything changed (window lines, member states, TODO / NOTES mtime + size, open asks):

- unchanged → `voice:tick` to the client and no model call; "Still working on X." by template every 180 s (X: the TODO row in `doing`, else the last tool line);
- changed → one decide call (`heartbeat` trigger, say only).

Constants in code: the 180 s, the 15 s floor, 3 unchanged checks before an own-initiative question; `voiceQuestionGapMin` (default 5, 1 to 120) is the gap between them.
Audio on: one line from the TODO by template ("Voice is on. Working on X; 1 of 3 steps done."), no model call, no question to the session.

## Services

`createMiddleman({ services: () => addons.platformTools() })`, feature-detected at each call. `speak` and `fastPrompt` missing →
`voice:state.available = false` with a `reason`, never an error at boot.

```
platformTools.speak(text, { tags: true, meterKey: 'voice-middleman' }) → { audio: '<base64>', mimeType: 'audio/mpeg', model, voice }
platformTools.fastPrompt({ system, message, meterKey })               → { json, text, usage }     (haiku, no tools, expectJson)
```

Transcription is core's `transcribe()` (`src/session-uploads.js`). A spend refusal from any of them: "Voice budget reached" once, a lane note, audio off.
The decide message is one JSON object (`now`, trigger, `mood`, session, the time fields below, todo ≤ 30 rows, notes, last 20 window lines, workers, asks, open ledger, `log`, `memo`); never a transcript.
Each decide is one fresh `fastPrompt` call without memory of its own; the memory below is kept by code.
The voice is the platform TTS default (Setup → AI Config → Speech); the engine always asks `tags: true`, so the platform performs
the speech tags natively (a default model with `speechTags`, e.g. xAI: the text goes unchanged); any other default model gets
the deterministic map of `src/apps/media/speech-tags.js` (`plain()`: laughs written out, pauses as …, emphasis in capitals, other tags dropped),
done in `platformTools.speak`: the tags come from the decide call itself, speaking never makes a second model call. A failed `speak` (a network error, not a spend refusal) is retried once after 500 ms, then a lane
note "speech failed"; a spend refusal is never retried.

## Memory, routing and repeats

- **`log`**: the last 20 exchanges, built from what was **executed**, not proposed: `{ ago_s, trigger, heard?, did: [{ type, text? }] }`
  (texts ≤ 200 characters). An utterance leading to a send shows `[{ send, text }, { say, text }]`; one that only spoke shows only the `say`.
  A dropped, refused, stale or repeated action, a `pause_run` outside a run and a refused `answer` are not listed. Utterances are always
  logged (with `heard`); a template line (audio on, a question, "still working") is logged as its trigger; other triggers only when they did something.
  Saved with the session's state (`log`, like the lane); not cleared by off.
- **`memo`**: an optional top-level string in the reply, the model's running note (what the owner wants, what was sent, what is still owed).
  Stored per attached session, clipped to 600 characters, returned in the next input as `memo`, saved with the state; a reply without `memo`
  keeps the old one; a reply dropped as stale does not set it; cleared when audio is turned on anew after an off. It is data from the model:
  it never changes which actions a trigger may execute.
- **`intent`** (required on an utterance reply): `request` (the owner wants the session to do, change, fix, look into or consider something, also as a
  wish or question), `question` (progress or state, answerable from the data), `control` (stop, pause, answering an ask), `unclear`.
  **Auto-send** (`routeUtterance`), utterance triggers only: intent `request`, or missing / unknown, and the reply holds no `send` and no `clarify`
  → code sends `trigger.text` (the owner's own words) first, through the normal send path with the voice hint, and writes a lane note. No auto-send
  when the reply holds an `answer`, `interrupt` or `pause_run` (the owner was controlling), or for `question` / `control` / `unclear`.
  For every other trigger `intent` is ignored and nothing is ever auto-sent.
- **Repeats**: a `say` of a `heartbeat` or `turn-end` decide is not spoken when it repeats a line spoken in the last 10 minutes (the lane's `said`
  entries): at least 80 % of its distinct words (lower case letters / digits) are in one earlier line; lines under 4 words only when equal
  (`isRepeat`). The heartbeat sends `voice:tick` instead; the lane gets no entry. Speech answering an utterance is never dropped this way.
- **Persona and tags** and **time**: the next two sections.
- **Templates are made speakable** (`speakable`): "Still working on X." and the audio-on line drop parenthesised / bracketed parts and code-like words
  (underscores, brackets, slashes, file names, bare symbols), cut X at 60 characters on a word boundary; nothing readable left → "Still working." /
  "Voice is on. N of M steps done."; the audio-on line starts "Horst here. ".

## The middleman's persona, named Horst

`SYSTEM` holds the persona as its own marked block ("=== YOUR VOICE: HORST ==="), a requirement for every `say` / `clarify`, in the owner's
language: an old-ish hardcore developer (thirty years of outages, trusts nothing "almost done"), dry, deadpan, sarcastic, fond of the owner;
he grumbles at machines, builds and waiting, never at the owner. It is the middleman's persona; not the Horst agent of `docs/horst.md`.
- Most replies carry one short dry remark; plain fact is the exception (a session's question, a safety warning). Dry understatement, no exclamation marks,
  puns or emoji; a joke never replaces or bends a fact.
- Nine flat → Horst example pairs (send, good news, failure, long wait, nothing new, the truthful "no", furious, delighted, German) show the voice
  on other subjects than the usual facts; the prompt forbids reusing them.
- Facts stay short, remark included (word limits in `SYSTEM`, no clipping in code beyond `SAY_MAX`): after a `send` "Sent." plus one remark of ≤ 6 words that does
  not touch the request (≤ 60 characters); a status or turn end ≤ 25 words (160); furious / delighted ≤ 30 (200); a line with nothing new ≤ 14 (90),
  or nothing, with the durations of the input; never the word "heartbeat", never a list of open points. The fact wins: the remark shrinks to a few words or a tag.
  `[sigh]` belongs to annoyed / furious; every reply with a remark carries one tag (a send confirmation too, "Sent. [pause] …"; the examples show it),
  only a reply without a remark (safety warning, a session's question) none. Tags are model output: code never adds one.
- It shapes only `say` / `clarify`; the action, `intent` and truth rules (a send is claimed only if `log` shows it) are unchanged. `send` and the
  auto-send are the owner's own words (no persona, swearing or tags); a session's question is read as it is by template.
- **No self-introduction**: only the audio-on template says "Horst here."; `stripGreeting` removes a leading "Horst here" (any case, punctuation, a tag
  in front stays) from a model `say` / `clarify` in `parseActions`, so speech, lane, ledger and `log` never hold it. A greeting alone is no action.

**Mood** (`moodOf(input)`, pure, deterministic; `buildInput` adds `mood` after `trigger`). From the facts of the input: `turn_running_s` (T),
`owner_waiting_s` (W), the `tool error:` lines of the window and the workers' `recent` (the same error = same text, first 80 characters), the turn-end line, the TODO.

| mood | when (first match, top down) | sounds |
|---|---|---|
| `delighted` | `turn-end`, ended ok, and: 2+ errors in the window, the last ≤ 600 s before; or ≥ 3 TODO rows all done, no error | suspicious joy, `[laugh]`, one swear word |
| `furious` | T ≥ 3600, or W ≥ 1800, or the same error ≥ 5 times | exasperated, `<loud>`, one swear word |
| `annoyed` | T ≥ 1200, or W ≥ 600, or the same error ≥ 3, or ≥ 4 errors, or the turn ended `(error)` | irritated, `[sigh]` / `<loud>` |
| `impatient` | T ≥ 300, or W ≥ 120, or any error | terse, a grumble, `[pause]` |
| `calm` | otherwise | dry, one light remark |

Swearing ("damn", "hell", "bloody", "shit") belongs to `furious` and `delighted` only, never in `send`, never at the owner. The numbers are the `MOOD` constants.

**Speech tags** in `say` / `clarify`: inline `[pause]` `[sigh]` `[laugh]` `[gasp]`, wrapping `<whisper>` `<loud>` `<slow>` `<emphasis>`
(`TAGS_INLINE` / `TAGS_WRAP`, from `speech-tags.js` and the `ai.tts` docs); the prompt asks for one in every reply with a remark, at most two per reply. Code enforces:

- `sanitizeTags` (in `speakText`, so for every spoken text): a tag not on the list is removed (wrapped text stays), a wrapping tag without its partner too;
- lane, ledger, `log`, the pending question of the state message and `voice:say.text` hold the text through `stripTags`: the panel never shows a tag;
- `isRepeat` runs on stripped text;
- `splitSentences`: a closing tag stays with the sentence it follows, an opening or inline tag with the one it precedes; a span cut between
  chunks is closed at the end of one chunk and reopened in the next, so each chunk is balanced;
- tags do not count toward `SAY_MAX` or `CHUNK_MAX` (`clipTagged`, `cutPoint`); a text of tags only is no action and no chunk.

## Time in the input

`buildInput` gives the model a feel for how long things take; no ISO strings, clock times are local `HH:MM:SS`:
`now` ("Fri 2026-12-04 10:41:07 +01:00"); `at` on each `log` entry beside `ago_s`; each window line (also a worker's `recent`) starts with its clock time;
`turn_running_s` (the attached session's current turn: `session.busySince`, else seconds since the engine first saw it busy; `null` when idle);
per worker `state_since_s` (seconds in its current state as seen since audio was on); `owner_waiting_s` (seconds since the owner's last
utterance while nothing has been spoken to him since, else `null`). `SYSTEM`: durations in round human terms, never seconds or clock strings aloud unless asked, never a duration the input does not hold.

## Messages and route

```
POST /api/voice/utterance?sessId=<sessId>[&language=<iso>]   raw audio, Content-Type audio/*, ≤ 25 MB;
                                                             text/plain or JSON { text }: typed (docs/voice-clients.md)
  200 { id, text, fast: 'stop'|'pause'|null }   409 { error: 'voice is off for this session' }   4xx/5xx { error }
```

| Client → server | |
|---|---|
| `voice:get` | `voice:state` to the sender |
| `voice:on { sessId }` | audio on, this socket becomes the voice client (on a session already on: takes the audio over, no new line); a session this socket was the client of stays on, in text mode |
| `voice:off { sessId }` | off everywhere |
| `voice:bargein { sessId }` | bumps `gen`, flushes the client |
| `voice:text { sessId, text }` | typed words (`docs/voice-clients.md`) |

| Server → client | |
|---|---|
| `voice:state` | `{ available, reason?, settings: { heartbeatSec, questionGapMin }, sessions: [{ sessId, tabId, runId, on, client: none\|other\|you, mode: off\|text\|audio, gen, lane, heartbeat: { everySec, nextAt (epoch ms\|null), unchanged }, pendingAsk, ledger, workers: [{ name, sessId, state, doing, remote, agy }] }] }`, broadcast on change, `client` computed per socket |
| `pendingAsk` | `{ askId, from, questions: [{ id, question, options, multiSelect }] }` (`from`: the worker's name, `orchestrator`, `session`) or `{ kind: 'clarify', text }` or `null` |
| `voice:lane` | broadcast `{ sessId, entry }` |
| `voice:say` | voice client only: `{ sessId, sayId, gen, seq, last, text, mimeType, audio }` |
| `voice:tick`, `voice:flush { gen }` | voice client only |
| `voice:error` | to the sender of a refused `voice:on` / `voice:text`: `{ sessId, error }` |

## The panel (`public/voice-panel.js`, `public/voice-panel.css`)

UMD: the pure parts are exported (`toggleVisible`, `applyState`, `applyLane`, `toggleView`, `sessionMode`, `MicModel`,
`createPlayQueue`, `laneItem`, `laneOrder`, `heartbeatText`, `ledgerItem`, `askView`); the browser part is `window.VcVoice`,
attached by `sdk-panel.js`. `test/voice-panel.test.js` covers it, `test/voice-contract.test.js` checks it against the engine
and the platform services.

- **Toggle** "🎧 Voice" / "🎧 Voice on" in the SDK toolbar of a simple session or an orchestrator (not workers, not CLI tabs); hidden until the
  server answered `voice:get`, disabled with the server's `reason` when voice is not available.
- **Layout**: desktop a 320 px right column; phone a 60 % bottom sheet folding to a 56 px strip (mic and heartbeat). Header "Voice · <name>" with Off.
- **Modes** (`sessionMode`): `off`, `unavailable` (the reason), `resume` ("Tap to resume audio here" when `client` is `none` or the audio is locked;
  "Audio is on in another window — take over" when `other`; the button sends `voice:on`), `live` (this window is the voice client).
- **Mic**: "Tap to talk" → "● 0:07 — tap to send" (✕ discards) → "Transcribing…"; "Paused — input mic in use" while the input-area mic records
  (`vcinput:recording { on }`); "Mic unavailable — <reason>". A result line shows "Stopped" / "Paused the run" / the route's `error`. Starting the mic sends
  `voice:bargein`. One recording is posted to `POST /api/voice/utterance?sessId=&language=`.
- **Typed line** (whenever voice is on, `resume` or `live`): an input and Send (Enter sends) → `voice:text`; ≤ 4000 characters (`textMessage`); a `voice:error` shows under it.
- **Speaker**: "Speaking (n queued)" / "Not speaking" and Hush (barge-in). `createPlayQueue` plays the chunks of a `voice:say` in (`sayId`, `seq`) order,
  drops a chunk of an older `gen`, empties on `voice:flush` and barge-in; `voice:tick` is a 120 ms 660 Hz WebAudio tone. One `AudioContext` and one `<audio>`
  are unlocked by the toggle click.
- **Heartbeat** line: "Next check in 42 s" (`heartbeat.nextAt`), "Checks off" (`everySec` 0), "Idle — no checks". **Pending question** card: "Session asks", the worker's name or "Middleman asks" (`clarify`), with the options.
- **Open requests**: the ledger ("sent · waiting for turn end", "asked the session · waiting", "asked you · …"). **Workers** (runs only): name, state dot, doing row, "remote" / "agy" chips.
- **Lane**, newest first: 🎙 heard (⌨ typed), 🔊 said (💬 as text), ➜ sent, ❓ middleman asks, ✔ answered, ⦸ dropped, • note, each with its `ms` ("stt 420 · decide 800 · tts 300 ms").
- One audio session per window: turning on (or taking over) B moves this window's audio to B; A stays on, in text mode, its lines
  in its lane (`docs/voice-clients.md` "Clients"); a reload sends `voice:get`; off from any window is off everywhere.

## Not built

- Streaming speech, an open mic or voice activity detection (tap to talk only), a persistent model session; starting a session by voice.
- The Horst agent as a target, worker tabs, terminal tabs, a remote session as the target.
- Stop / pause phrases beyond English and German (the model path catches the rest); a voice, model or persona choice per session; persisting the live window across a restart.
- Questions to a worker; an own-initiative question outside the three templates; a second open question to the session.
