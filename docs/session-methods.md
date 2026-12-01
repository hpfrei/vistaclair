# Session methods

A session method is how an orchestration run works. One is registered: `current` (the `CURRENT` block in
`createOrchestration()`, `src/orchestration.js`). The start modal offers a method only when more than one is registered,
so it offers none.

## The registry (`src/session-methods.js`)

| Name | What |
|---|---|
| `META` | `name`, `label`, `detail`: what every method states about itself |
| `POINTS` | the "which method?" members: member → `{ id, askedIn, type, fill? }`; `askedIn` names the functions of `src/orchestration.js` that ask it |
| `OWN` | what belongs to one method alone: `files`, `tests`, `lines`, `block`, `functions` (`docs/session-methods-removal.md`) |
| `UNSTAMPED` | `'current'`: the method a run without `run.method` was made with |
| `createMethods({ dataHome, coreRoot })` | → `register`, `of`, `list`, `remembered`, `remember`, `stampOf` |

- `register(method)` refuses an object whose keys are not exactly `META` ∪ `POINTS`, a wrong member type, a duplicate name.
  A member the object omits is first filled by its point's `fill(method)`, if it has one. With `VISTACLAIR_METHODS` set
  (comma list), a method not named there is skipped (`false`).
- `of(runOrName)`: a name, or a run's `run.method`; absent → the default (the first registered, `current`); unknown → null.
  `methodOf()` in `src/orchestration.js` reads a run stamped with a method that is not registered (`run.method: 'new'`
  in an older run.json) as the default; a name it does not know stays null.
- Shared code reaches a member only through `methodOf(runOrName)` in the functions `POINTS` names.

## The points (current)

| id | member | asked in | current |
|---|---|---|---|
| B1 | `oneSessionKind` | `openCli()`, `askMode()` | false: a terminal asks Simple or Orchestrator |
| B3 | `orchestratorCard` | `prepareRun()`, `agyOrchestratorOf()`, `orchestratorSettings()` | `orchestratorCard()` |
| B4 | `agyOrchestrator` | `agyOrchestratorOf()` | `agyOrchestratorNote()` |
| B5 | `workerCard` | `workerSettings()` | `workerCard()` |
| B6 | `launchParams`, `launchFields`, `launchState` | `toolParams()`, `launchParamsOf()`; `launchWorker()`; `startWorker()`, `launchDropped()` | `{}`; null; nothing |
| B7 | `workerPrompt` | `startWorker()`, `bringBack()` | the brief; `workerFreshText()` at a restart; `resumeText()` at a continue |
| B8 | `checkReport` | `report()` | nothing |
| B9 | `editDecision` | `decideHook()` (PreToolUse of Edit, Write, MultiEdit, NotebookEdit) | `currentEditDecision()`: the orchestrator edits only its notes and the run directory |
| B10 | `handover` | `startRefresh()`, `pauseRun()`, `onMemberFinalized()`, `resumeRun()`, `freshOrchestrator()`, `startWorkerRestart()` | `refreshText()`, `resumeGaps()`, `warmupText()`, `freshPrompt()`, `relayText()`, `finalText()`; `workerGap` null |
| B11 | `seedState` | `seedParts()` (RESTART.md) | `currentSeedState()`: the orchestrator's TODO.md and NOTES.md |
| B12 | `recapState` | `recap()` | `currentRecapState()`: its TODO |
| B13 | `eventsHint` | `takeEvents()` | `update TODO.md` |
| B14 | `workerPause` | `pauseRun()`, `relayFallback()`, `startWorkerRestart()` | `workerPauseText()`; with `why`, `workerRestartText()` |
| B15 | `sessionFlags` | `prepareRun()`, `workerSettings()`, `orchestratorSettings()` | `{}` |
| B16 | `runView` | `runAnswer()` (GET `/run`) | `{ todoText }`: the orchestrator folder's TODO.md ("(TODO.md missing)") |
| B16 | `stateRefs` | `describeRun()`, `describeRemote()`, `listWorkers()` | null / null / null: the `todo`, `notes`, `progress` fields as they are |
| B20 | `prefs` | `report()`, `geminiSetting()`, `workerRestartSetting()` | `'current'`: the name its settings are stored under (`docs/session-limits.md`) |

## The choice

- `openCli({ askMethod: true })` (a start the owner made by hand) offers the method only when two are registered; with
  one, the form has no method question. `askMethod: true` also marks the start for the second-start question
  (`docs/session-limits.md`).
- Any other start takes `opts.method` or the remembered one. `prepareRun()` stores `run.method` only for a method other
  than `current` (`methods.stampOf(name)`); `describeRun()` adds `method` when the record has one.
- `methodFor(cwd)` (factory, and the add-on ctx `orchestration.methodFor`) → the method a start in `cwd` takes;
  `methodNames()` (factory) → the registered names.

## The remembered file

`data/launch-methods.json`: `{ "<launch dir>": "<method>" }`. An entry naming a method that is not registered reads as
the default. The launch directory is `launchDirOf(cwd, { appsDir, worktreesDir, coreRoot })` (`src/launch-dir.js`, also
the rule of the recent-directories list and of the second-start question):

| cwd | launch dir |
|---|---|
| inside `data/worktrees` | none |
| inside the apps directory | the app root (`vistaclair-apps/<app>`) |
| inside the platform repo | the repo root |
| elsewhere | the cwd |

## Tests

`test/session-methods.test.js` (registry, launch dir), `test/session-methods-boundary.test.js` (where `methodOf(` is
asked; no method name compared to a literal in shared code), `test/orchestration-method-choice.test.js` (the form, the
run), `test/session-methods-conformance.test.js` (the plumbing per registered method), `test/session-methods-present.test.js`
(`needs()`), `test/orchestration-stamped-run.test.js` (a run.json with a `method` field loads).
