# Inspector: Speech (TTS) log

Every `ai.tts` call of the platform is logged with its audio and shown in the **Speech (TTS)** section at the
bottom of the Inspector's Sessions tab: time, who asked, model · voice, the text, price, request time, audio
length, a play button. Entries are pruned after a keep time the owner sets in that section.

## Parts

| Part | File |
|---|---|
| store: index, audio files, pruning | `src/inspector-tts.js` (`createInspectorTts`) |
| ctx member the platform reports through | `src/addon-host.js` `recordTts` (`docs/seam.md`) |
| the report: wrapper around `aiTts` | `platform/src/apps/ai-media.js` (`loggedTts`, `reportTts`, `TTS_SOURCE`) |
| socket: `inspector:tts`, `inspector:tts:get`, `inspector:tts:clear` | `src/ws/inspector-tts-handler.js` (store = `broadcaster.inspectorTts`, set in `server.js`) |
| audio route | `GET /api/inspector/tts/:id/audio` in `src/api.js` (behind the dashboard auth) |
| browser | `public/inspector-tts.js` (section `#inspectorTts` in `public/index.html`, styles in `public/style.css`) |

## The store

`<dataHome>/data/inspector-tts/`: `index.json` (all entries, written atomically) and one `<id>.audio` per entry
that has audio. Folder mode 0700, files 0600. An id is 24 lowercase hex characters, made by core; the audio route
and `readAudio` accept nothing else, so no client string reaches the filesystem. `record()` never throws and does
not wait for the disk: the entry and its audio are in memory at once, the files follow. A file no entry names is
removed at boot.

## An entry

`id`, `at` (start of the call, epoch ms), `app`, `source` (`'voice middleman'` for `platformTools.speak`, else
null), `provider`, `model`, `voice`, `format`, `mimeType`, `text` (what the caller gave, speech tags included;
clipped at 4,000 characters, `textCut`), `sentText` (what went to the provider, only when it differs: tags
rendered), `chars` (length of the given text, the unit the spend meter bills), `requestMs` (the provider call,
retries and back-off included), `audioBytes`, `audioSec` (mp3 and wav headers; null for other formats), `cost`
(USD from `spend-pricing.js` `price('ai.tts', model, chars / 1000)` — the meter's own function; null when unpriced
or failed), `ok`, `error` (failed calls: the error text, no audio), `audio` (true when the file exists),
`audioNote` (why not: an audio over 5 MB is not stored; the entry stays).

The report is made by `loggedTts`, outside the spend gate, so a call the gate refuses is logged too. `source` is
set through a non-enumerable Symbol key (`TTS_SOURCE`) on the params: an app's JSON cannot carry it, and nothing
app-facing (capability, manifest, api-reference, fixtures) changes. A missing or throwing `recordTts` changes
neither the result nor the error of the call. Calls of an own-process app's runner are not logged (no member there).

## Keep time and pruning

Setting `inspectorTtsKeepHours` (`src/session-prefs.js`, `docs/session-limits.md`): default 24, 0 to 720; 0 logs
nothing and deletes what exists. Pruning drops an entry and its audio together: at every `record`, at boot, once
an hour (unref'd timer), and at once when the setting is saved (`prefs:sessions:set` handler calls `changed()`).
At most the newest 2,000 entries are kept.

## Browser

`inspector:tts` `{ entries (newest first, no audio), keepHours }` is sent on connect and, throttled to one per
250 ms, on every change (a record, a prune, a clear, a changed setting). The section stays hidden, with no content,
no audio element and no sends, until the first such message; an older server never sends it. Rows: time (date
when not today), source or app, model · voice, the text (clipped, click to expand; the sent text under it when it
differs), chars, price, request time, audio length, ▶ / ■ (one audio element: playing another row stops the
first), for a failed call the error instead of play. Header: count, "keep for [n] hours" (saved through
`prefs:sessions:set`), Clear (`inspector:tts:clear`). All state is on the server; a reload rebuilds the section.

## Not built

- Transcriptions, images, sound effects and other media are not logged.
- Audio is not stored in the artifact store; ai.tts is not routed through the proxy.
- No per-app or per-day filtering, search, download or export.
- No range requests on the audio route (clips are short).
