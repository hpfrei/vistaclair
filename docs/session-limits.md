# Session limits

The session settings: one module, one value per key.

## The settings (`src/session-prefs.js`)

Stored under `sessions` in `data/app-prefs.json` (through `readAppPrefs()` / `writeAppPrefs()` of
`src/capabilities.js`; no other key of that file is written). Only a value that was set is stored;
a missing or invalid stored value reads as the default.

| Key | Stored at | Default | What |
|---|---|---|---|
| `workerRestartAt` | `sessions.workerRestartAt.current` | `0` | share of its compaction threshold at which a worker is restarted (below); `0` = off (`0 ≤ v < 1`) |
| `doneNeedsVerified` | `sessions.doneNeedsVerified.current` | `false` | a worker's done report needs `verified` (below) |
| `geminiWorkers` | `sessions.geminiWorkers.current` | `true` | a launch of a Gemini (agy) worker is allowed (below) |
| `secondStartAsk` | `sessions.secondStartAsk` | `true` | a manual start in a directory with a running session asks (below) |
| `pruneImagesDays` | `sessions.pruneImagesDays` | `0` (off) | age in days after which a session folder loses its images (integer ≥ 0) |
| `pruneFolderDays` | `sessions.pruneFolderDays` | `0` (off) | age in days after which a session folder is deleted (integer ≥ 0) |
| `agyWorkerContext` | `sessions.agyWorkerContext` | `200000` | context size of an agy worker: its `agyContextLimit` (integer > 0) |
| `agyWorkerRestartTurns` | `sessions.agyWorkerRestartTurns` | `30` | turns after which an agy worker with no context count is restarted (integer > 0) |
| `orchRefreshAt` | `sessions.orchRefreshAt` | `80` | % of its compaction threshold at which an idle orchestrator is refreshed (below); integer 50 to 90 |
| `contextWindowCap` | `sessions.contextWindowCap` | `0` (no cap) | an Agent SDK session's `autoCompactWindow`, tokens (`0` or 100000 to 1000000) |
| `depthGuard` | `sessions.depthGuard` | `true` | a subagent may not start subagents (below) |
| `apiTimeoutMs` | `sessions.apiTimeoutMs` | `1800000` | `API_TIMEOUT_MS` of an Agent SDK session and an app AI call; `0` = the CLI's own (integer ≥ 0) |
| `sessionEffort` | `sessions.sessionEffort` | `''` (the model's own) | effort of an Agent SDK session that names none: `low`, `medium`, `high`, `xhigh`, `max` |
| `voiceHeartbeatSec` | `sessions.voiceHeartbeatSec` | `60` | seconds without feedback after which the voice middleman checks in (`docs/voice-middleman.md`); `0` = off, else 15 to 3600 |
| `voiceQuestionGapMin` | `sessions.voiceQuestionGapMin` | `5` | minutes between the voice middleman's own questions to an orchestrator (integer 1 to 120) |
| `inspectorTtsKeepHours` | `sessions.inspectorTtsKeepHours` | `24` | hours the Inspector keeps the speech (TTS) log and its audio (`docs/inspector-tts.md`); `0` = log nothing and delete what exists, else 1 to 720 (integer). A change prunes at once |

`createSessionPrefs(dataHome)` → `get(key)`, `set(key, value)`, `all()`.
`get` and `set` throw on an unknown key; `set` also on a value of the wrong type or range (no coercion).
`all()` → `{ settings: { <key>: value } }`. A key stored at `sessions.<key>.current` (`under` in
`SESSION_PREF_KEYS`) is read and written there; the other members of that object are kept as they are
and not read.

The dashboard reaches it over the socket (`src/ws/capabilities-handler.js`):

| Message | Reply |
|---|---|
| `{ type: 'prefs:sessions:get' }` | `{ type: 'prefs:sessions', ...all() }` to the sender |
| `{ type: 'prefs:sessions:set', key, value, reqId? }` | `{ type: 'prefs:sessions', ...all() }` broadcast (with `ack: { reqId, key }` when a `reqId` came); an invalid one `{ type: 'chat:error', text }`, or `{ type: 'prefs:sessions:error', reqId, error }` when a `reqId` came (the Setup pane) |

## The user's settings are not read

Agent SDK panel sessions (`src/sdk-session.js`: orchestrators, workers, app sessions) and app AI calls
(`platform/src/apps/ai-service.js`: `aiPrompt`, `aiRepairJson`) never load `~/.claude/settings.json`.
SDK sessions pass `settingSources: ['project', 'local']`; an AI call `--setting-sources ""` (it runs in
an app directory and must not take the app sessions' `CLAUDE.md` either). A plain CLI terminal tab
(`src/cli-session*.js`) is not covered: it keeps the user's settings and the reporter
`capabilities.ensureHookReporters` installs there. Login credentials are not settings
(`~/.claude/.credentials.json`, the API key, `src/claude-auth.js`): unaffected.

`src/session-isolation.js` builds what the platform needs, read from the settings above at every spawn
(a change reaches sessions started or resumed afterwards):

| What | SDK session | App AI call |
|---|---|---|
| `options.settings` / `--settings` | one object: the caller's settings file (orchestration hooks, read ledger, `env`) plus the platform's | one JSON: the read-scope hook plus the platform's |
| hook reporter (`lib/hook-reporter.js`, every `HOOK_EVENTS`): Inspector, pause, ask lifecycle | yes | no (the child has no dashboard identity) |
| depth guard (`lib/depth-guard.js`, PreToolUse `Agent\|Task\|Workflow`, while `depthGuard`) | yes | yes |
| `autoCompactWindow` = `contextWindowCap`, only when `> 0` | yes | no |
| `API_TIMEOUT_MS` = `apiTimeoutMs`, only when `> 0` | `options.env` | the child's `extraEnv` |
| `effort` = `sessionEffort`, a session's own `effort` wins | yes | no |

The depth guard denies `Agent`, `Task` and `Workflow` when the hook payload has `agent_id` (the hook runs
inside a subagent): the main session delegates freely, a subagent not at all. It fails open on every
error (malformed input, a stdin error, 3 s timeout). The panel's context tooltip (`renderContext`) names
the cap when the status `context` carries `cap`. The ai-service reaches `headlessSession(base)` through
the addon ctx (`src/addon-host.js`; absent under an older host: no `--settings` of its own).
Other user-settings keys have no platform counterpart: `model` (the session's own, the New session form),
`permissions` (a session runs `bypassPermissions`), `statusLine`, `voice` (a terminal's).

## The orchestrator's refresh level

Instead of compacting, an SDK or agy orchestrator is replaced by a fresh one (`startRefresh()`,
`src/orchestration.js`) while the run's `autoRefresh` is on (the "Auto" switch, default on).
`maybeAutoRefresh()` reads `orchRefreshAt` at every check (`refreshLevels()`), so a change reaches a
running orchestrator at its next check; no restart.

| Level | Where checked | Value |
|---|---|---|
| idle | an SDK / agy status `idle` (`onStatusBroadcast()`) | `orchRefreshAt` % of `compactAt` |
| during a turn | a `PostToolUse` of the main agent (`handleHook()`); the instruction comes with that tool call | `min(orchRefreshAt + 10, 95)` % |

The setting is refused above 90 (`100` and more, and anything not an integer 50 to 90), so both levels stay
below the compaction at 100 %; the busy level is capped at 95 so a refresh that starts mid-turn still has
at least 5 points to write its notes. The default 80 gives idle 80, busy 90. The agy orchestrator counts
against `AGY_ORCH_CONTEXT` (200000 tokens, its `compactAt`) at the same levels. `describeRun()` carries
`refreshAtPct` and `refreshBusyAtPct`; the "Auto" switch's title (`public/sdk-panel.js`) shows them. The
worker restart (`workerRestartAt`) is separate and not changed by this setting.

Where an orchestrator can still compact: a single tool result or reply that carries the context from
under the level to the compaction point within one step; a run with Auto off (the owner's choice: it
compacts as usual, with no refresh after it either); a terminal
(`cli` engine) orchestrator, which has no context count (only the refresh right after a compaction); a
long turn with no tool call; a refresh waiting on an AskUserQuestion form or a pausing run (retried at the
next check). After any compaction with Auto on, `SessionStart` (`compact`) starts a refresh at once.

## Done needs "verified"

`report()` (`src/orchestration.js`) refuses a worker's report with status `done` and an empty
`verified` when `doneNeedsVerified` is on:
the tool error is `done needs "verified": the command you ran and its result, or "none: <why>"`.
Nothing of the report is stored. Other statuses are not checked, nor anything while the setting is off.

## Gemini workers

`launchSpec()` (`src/orchestration.js`), right after `agyLaunchModel()` resolved an agy model (`model: "neon"`,
`engine: "agy"`, a `gemini-…` id), refuses the launch when `geminiAllowed(run)` is false, before anything is
created: `Gemini workers are off for this session: the owner did not ask for one. Launch with a Claude model
(sonnet, opus, haiku, fable). Only the owner switches them on ("Gemini workers" in the orchestrator's header).`
`geminiAllowed(run)` = `run.geminiWorkers` when the owner set it, else the setting `geminiWorkers`
(`geminiSetting()`). Not checked: the session's own model, a Gemini worker that runs or is queued,
`resumeWorker()`.

`setRunGeminiWorkers(runId, on)` sets `run.geminiWorkers` and adds an owner event; the dashboard message
`{ type: 'cli:runGeminiWorkers', runId, geminiWorkers }` (`src/ws/cli-handler.js`) is the only way in: no
orchestrator tool. `describeRun()` carries `geminiWorkers` (the effective value); the orchestrator header
(`public/sdk-panel.js`) has the "Gemini workers" switch beside "Auto".

## The choice at a second start

A manual start (`openCli({ manual: true })`: `cli:open`, an app's `app:spawnCli`) whose form is drawn
anyway lists the running sessions of the same launch directory (`launchDirOf`, `src/launch-dir.js`; not
hidden, not workers) as `newCli.running = [{ tabId, title, kind, engine }]`, when `secondStartAsk` is on.
The form never appears for this alone.

- The modal (`public/new-cli.js`, `secondOptions(nc)`) shows "Open the running one" (one per session when
  several run) and "Start a separate one"; nothing is preselected. Answer `{ id: 'second', answer: <tabId> | 'separate' }`.
- Open → `openCli()` returns `{ tabId, existing: true }` and launches nothing; `cli:opened` and
  `app:cliSpawned` carry that tab and the client switches to it.
- Separate → a new session; a caller's fixed tab id that is running is replaced by a fresh one, and
  `app:spawnCli` uses the returned `res.tabId` (also for `registerAppMdCheck()`).
- Unanswered → as without the question.

## A worker's restart

Instead of compacting, a worker is replaced by a fresh session of itself (`src/orchestration.js`).

- **When**: `maybeWorkerRestart()` — idle (`onStatusBroadcast()`, an SDK / agy status `idle`) at
  `workerRestartAt` (`workerRestartSetting()`) of its compaction threshold
  (`contextRatio()`); during a turn (`handleHook()` at a `PostToolUse` of the main agent) at the higher of
  that and `AUTO_REFRESH_BUSY_AT` (0.9). An agy worker gets `agyContextLimit` = `agyWorkerContext`
  (`workerSettings()`); while it reports no usage it is restarted idle after `agyWorkerRestartTurns`
  turns (`w.turns`, counted at its `Stop`, reset by a fresh start).
- **Never**: `workerRestartAt` 0 (the default), an orchestrator (it has the refresh), a
  remote worker, a mirror run, a run pausing or paused, a worker pausing or being stopped, an
  AskUserQuestion form waiting, a last report done / failed / blocked unless a later turn began, a
  terminal (`cli` engine) worker (no context count).
- **What it is told**: `workerPauseText()` plus one line, `[vistaclair restart] Your context is at N % of
  its limit` (agy: `You have run N turns without a context count`): write the note, report; a fresh
  session follows. Typed when idle, in the hook's context during a turn (`control.pause()`).
- **Meanwhile**: the pause entry's `meta` is `{ mode: 'refresh', restart: true }`, so session-control
  ends it as a handover: no paused history entry, no `cli:paused`, the old session retired. Its
  report `paused` is not stored (owner items are); a message to it waits in the run inbox
  (`deliver()`, `decideHook()`), for the fresh session's start. It keeps its slot.
- **What comes back**: `onMemberFinalized()` → `finishWorkerRestart()` → `bringBack(mode 'fresh',
  keepSlot)`: same address, folder, branch, worktree and slot; prompt = brief + follow-ups + the
  `## Resume` note; its cost carried (`seedResumedCost()`). The orchestrator is not woken: one quiet
  event of kind `restart`. No note within `REFRESH_TIMEOUT_MS`: the turn is stopped
  (`control.interrupt()`) and the fresh session starts all the same.
- **A run pause meanwhile**: `pauseRun()` turns the restart into a plain pause; the worker ends paused
  like the others. A fresh start that fails leaves the worker paused with a waking `restart` event.
- **Recorded** in `run.json`: `w.restarts` (count), `w.lastRestart` `{ at, n, pct | turns }`,
  `w.turns` (agy), `w.contextPeak` (highest tokens seen). `bin/session-baseline.js` counts
  `w.restarts` (and events of kind `worker-restart`, which nothing writes): each restart once.

## Folder totals

`persistFolderTotals(sessionDir)` (factory of `createOrchestration()`) keeps the transcript totals of a run
member's folder in `run.json` (the higher of stored and folder: `w.costUsd`, `w.apiUsd`, or
`run.orchestratorCost`, `run.orchestratorApiUsd`) before the folder is deleted; `describeRun()` counts the
stored values. → `{ runId, member, costUsd, apiUsd }`, or `null` when no run member owns the folder.

Tests: `test/session-isolation.test.js`, `platform/test/ai-isolation.test.js`, `test/session-prefs.test.js`, `test/session-prefs-pane.test.js`, `test/orchestration-stage0.test.js`, `test/orchestration-gemini-workers.test.js`,
`test/orchestration-worker-restart.test.js`, `test/orchestration.test.js` ("auto-refresh levels").
