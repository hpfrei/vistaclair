# Session limits

The session settings: one module; a per-method key holds a value per registered session method
(`current`, see `docs/session-methods.md`), a global key one value.

## The settings (`src/session-prefs.js`)

Stored under `sessions` in `data/app-prefs.json` (through `readAppPrefs()` / `writeAppPrefs()` of
`src/capabilities.js`; no other key of that file is written). Only a value that was set is stored;
a missing or invalid stored value reads as the default.

| Key | Scope | Default | What |
|---|---|---|---|
| `workerRestartAt` | per method | current `0` | share of its compaction threshold at which a worker is restarted (below); `0` = off (`0 ≤ v < 1`) |
| `doneNeedsVerified` | per method | current `false` | a worker's done report needs `verified` (below) |
| `geminiWorkers` | per method | current `true` | a launch of a Gemini (agy) worker is allowed (below) |
| `secondStartAsk` | global | `true` | a manual start in a directory with a running session asks (below) |
| `pruneImagesDays` | global | `0` (off) | age in days after which a session folder loses its images (integer ≥ 0) |
| `pruneFolderDays` | global | `0` (off) | age in days after which a session folder is deleted (integer ≥ 0) |
| `agyWorkerContext` | global | `200000` | context size of an agy worker: its `agyContextLimit` (integer > 0) |
| `agyWorkerRestartTurns` | global | `30` | turns after which an agy worker with no context count is restarted (integer > 0) |

`createSessionPrefs(dataHome)` → `get(key, method)`, `set(key, method, value)`, `all()`.
`get` of a per-method key for an unknown method → `null`; a global key ignores the method.
`set` throws on an unknown key, an unknown method of a per-method key, or a value of the wrong type
or range (no coercion). `all()` → `{ methods: ['current'], perMethod: { <key>: { current } }, global: { <key>: value } }`.
A stored value under another method's name (`sessions.<key>.new`) is kept as it is and not read.

The dashboard reaches it over the socket (`src/ws/capabilities-handler.js`):

| Message | Reply |
|---|---|
| `{ type: 'prefs:sessions:get' }` | `{ type: 'prefs:sessions', ...all() }` to the sender |
| `{ type: 'prefs:sessions:set', key, method?, value, reqId? }` | `{ type: 'prefs:sessions', ...all() }` broadcast (with `ack: { reqId, key }` when a `reqId` came); an invalid one `{ type: 'chat:error', text }`, or `{ type: 'prefs:sessions:error', reqId, error }` when a `reqId` came (the Setup pane) |

## Done needs "verified"

`report()` (`src/orchestration.js`) refuses a worker's report with status `done` and an empty
`verified` when `doneNeedsVerified` is on for the run's method (`methodOf(run).prefs`, point B20):
the tool error is `done needs "verified": the command you ran and its result, or "none: <why>"`.
Nothing of the report is stored. Other statuses, and a run whose setting is off, are not checked.

## Gemini workers

`launchSpec()` (`src/orchestration.js`), right after `agyLaunchModel()` resolved an agy model (`model: "neon"`,
`engine: "agy"`, a `gemini-…` id), refuses the launch when `geminiAllowed(run)` is false, before anything is
created: `Gemini workers are off for this session: the owner did not ask for one. Launch with a Claude model
(sonnet, opus, haiku, fable). Only the owner switches them on ("Gemini workers" in the orchestrator's header).`
`geminiAllowed(run)` = `run.geminiWorkers` when the owner set it, else `geminiWorkers` of the run's method
(`geminiSetting()`, point B20). Not checked: the session's own model, a Gemini worker that runs or is queued,
`resumeWorker()`.

`setRunGeminiWorkers(runId, on)` sets `run.geminiWorkers` and adds an owner event; the dashboard message
`{ type: 'cli:runGeminiWorkers', runId, geminiWorkers }` (`src/ws/cli-handler.js`) is the only way in: no
orchestrator tool. `describeRun()` carries `geminiWorkers` (the effective value); the orchestrator header
(`public/sdk-panel.js`) has the "Gemini workers" switch beside "Auto".

## The choice at a second start

A manual start (`openCli({ askMethod: true })`: `cli:open`, an app's `app:spawnCli`) whose form is drawn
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
  `workerRestartAt` of the run's method (`workerRestartSetting()`, point B20) of its compaction threshold
  (`contextRatio()`); during a turn (`handleHook()` at a `PostToolUse` of the main agent) at the higher of
  that and `AUTO_REFRESH_BUSY_AT` (0.9). An agy worker gets `agyContextLimit` = `agyWorkerContext`
  (`workerSettings()`); while it reports no usage it is restarted idle after `agyWorkerRestartTurns`
  turns (`w.turns`, counted at its `Stop`, reset by a fresh start).
- **Never**: `workerRestartAt` 0 (the current method's default), an orchestrator (it has the refresh), a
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

Tests: `test/session-prefs.test.js`, `test/orchestration-stage0.test.js`, `test/orchestration-gemini-workers.test.js`,
`test/orchestration-worker-restart.test.js`.
