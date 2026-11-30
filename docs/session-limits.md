# Session limits

The session settings: one module, a value per session method (`current` / `new`, see
`docs/session-methods.md`) where the methods differ, one value otherwise.

## The settings (`src/session-prefs.js`)

Stored under `sessions` in `data/app-prefs.json` (through `readAppPrefs()` / `writeAppPrefs()` of
`src/capabilities.js`; no other key of that file is written). Only a value that was set is stored;
a missing or invalid stored value reads as the default.

| Key | Scope | Default | What |
|---|---|---|---|
| `workerRestartAt` | per method | current `0`, new `0.8` | fraction of the context window at which a worker is restarted; `0` = off (`0 ≤ v < 1`) |
| `doneNeedsVerified` | per method | current `false`, new `true` | a worker's done report needs `verified` (below) |
| `secondStartAsk` | global | `true` | a manual start in a directory with a running session asks (below) |
| `pruneImagesDays` | global | `0` (off) | age in days after which a session folder loses its images (integer ≥ 0) |
| `pruneFolderDays` | global | `0` (off) | age in days after which a session folder is deleted (integer ≥ 0) |
| `agyWorkerContext` | global | `200000` | context size of an agy worker (integer > 0) |
| `agyWorkerRestartTurns` | global | `30` | turns after which an agy worker is restarted (integer > 0) |

`createSessionPrefs(dataHome)` → `get(key, method)`, `set(key, method, value)`, `all()`.
`get` of a per-method key for an unknown method → `null`; a global key ignores the method.
`set` throws on an unknown key, an unknown method of a per-method key, or a value of the wrong type
or range (no coercion). `all()` → `{ methods, perMethod: { <key>: { current, new } }, global: { <key>: value } }`.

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

## Folder totals

`persistFolderTotals(sessionDir)` (factory of `createOrchestration()`) keeps the transcript totals of a run
member's folder in `run.json` (the higher of stored and folder: `w.costUsd`, `w.apiUsd`, or
`run.orchestratorCost`, `run.orchestratorApiUsd`) before the folder is deleted; `describeRun()` counts the
stored values. → `{ runId, member, costUsd, apiUsd }`, or `null` when no run member owns the folder.

Tests: `test/session-prefs.test.js`, `test/orchestration-stage0.test.js`.
