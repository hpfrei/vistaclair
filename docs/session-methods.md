# Session methods

A session method is how an orchestration run works. Two are registered: `current` and `new`.
The owner picks one in the start modal; the run records it; the launch directory remembers it.
`new` differs from `current` in these points: it never asks Simple or Orchestrator (every start is a run), its per-method settings have their own values (`docs/session-limits.md`), its sessions have the `board` tool, its own cards, and a worker is launched on a row of a domain and starts from the task text and the domain's entries (`docs/session-records.md`), a done needs the row closed, and the orchestrator edits itself while no worker runs (the two rules below).

## The registry (`src/session-methods.js`)

| Name | What |
|---|---|
| `META` | `name`, `label`, `detail`: what every method states about itself |
| `POINTS` | the "which method?" members: member → `{ id, askedIn, type, fill? }`; `askedIn` names the functions of `src/orchestration.js` that ask it |
| `OWN` | what belongs to one method alone: `OWN.current.functions`, `OWN.new.files` (the removal lists) |
| `createMethods({ dataHome, coreRoot })` | → `register`, `of`, `list`, `remembered`, `remember`, `loadOwn` |

- `register(method)` refuses an object whose keys are not exactly `META` ∪ `POINTS`, a wrong member type, a duplicate name.
  A member the object omits is first filled by its point's `fill(method)`, if it has one: a filled member behaves like the
  current method (`prefs` fills with the method's own name; the cards call the exported `orchestratorCard()` /
  `workerCard()`), except `agyOrchestrator` (no note) and `workerPrompt` (the brief, also at a restart): the current
  method's own functions are not reachable from the registry. Both real methods (`CURRENT`, `src/method-new/`) list every member.
  With `VISTACLAIR_METHODS` set (comma list), a method not named there is skipped (`false`).
- `of(runOrName)`: a name, or a run's `run.method`; absent → the default (the first registered, `current`); unknown → null.
- `loadOwn(api)` requires `src/method-new/` tolerantly: a missing directory is no error. No other file requires it.
- `OWN.current.functions`: `agyOrchestratorNote`, `workerFreshText`, `currentEditDecision`. `orchestratorCard` and `workerCard` stay
  exported for their tests, so they are not listed (check (e) would flag `module.exports`).
- `current` is registered in place: the `CURRENT` block inside `createOrchestration()`; its members are the code that is there.
  Shared code reaches a member only through `methodOf(runOrName)` in the functions `POINTS` names.

## The points

| id | member / place | asked in | current | new |
|---|---|---|---|---|
| B1 | `oneSessionKind` | `openCli()`, `askMode()`, `methodTraitsFor()` | false: a terminal asks Simple or Orchestrator | true: always an orchestrator run |
| B2 | `tools`, `callTool` | `toolParams()`, `methodTool()` | no tools; "no such tool" | the `board` tool (`docs/session-records.md`) |
| B3 | `orchestratorCard` | `prepareRun()`, `agyOrchestratorOf()`, `orchestratorSettings()` | `orchestratorCard()` | the short card (`src/method-new/cards.js`) |
| B4 | `agyOrchestrator` | `agyOrchestratorOf()` | `agyOrchestratorNote()` | its own note; the write fence (`agyOrchestratorPolicy()`) is shared |
| B5 | `workerCard` | `workerSettings()` | `workerCard()` | its own card |
| B6 | `launchParams`, `launchFields` | `toolParams()`, `launchParamsOf()`; `launchWorker()` | `{}`; null | `domain`, `row`, `check`, `touches`; writes the row, `worker.method` |
| B7 | `workerPrompt` | `startWorker()`, `bringBack()` (fresh) | the brief; `workerFreshText()` | the row, its task text, the domain's entries (+ the row's note) |
| B8 | `checkReport` | `report()` (after the "verified" setting, before anything is stored) | nothing | done needs the worker's row closed (below) |
| B9 | `editDecision` | `decideHook()` (PreToolUse of Edit, Write, MultiEdit, NotebookEdit; every role) | `currentEditDecision()`: the orchestrator edits only its notes and the run directory; a worker is not fenced | the edit rule (below) |
| B20 | `prefs` | `report()`, `geminiSetting()`, `workerRestartSetting()` | `'current'` | `'new'`: the name its per-method settings are stored under (`src/session-prefs.js`, `docs/session-limits.md`) |
| B17 | the method radios | `public/new-cli.js` (`render()`, `answerOf()`) | choice | choice |
| B19 | `askMethod: true` | `src/ws/cli-handler.js` (`cli:open`), `platform/src/apps/index.js` (`app:spawnCli`, not for a tools edit or an APP.md recreate) | – | – |
| B21 | the extra tools passed through | `lib/orchestrator-mcp.js` (tools/list, tools/call) | none listed | `board` listed; called through `method-tool` |

## The two rules of `new` (`src/method-new/rules.js`)

The close rule (B8, `checkReport(run, worker, report, api)`): a `done` report of a worker whose row
(`worker.method.row`) is still among the board's rows is refused (thrown; nothing stored, no event, no landing).
The text names the call: `board { action: "close_row", key: "<row>" }`. A row closed with `look` is
"done, not yet seen" and never waits on the owner. Other statuses and a worker without a row pass.
"verified" stays the duty of the setting `doneNeedsVerified` (`docs/session-limits.md`), checked first.

The edit rule (B9, `editDecision(run, { role, abs, tool }, api)`), first match:

| Case | Decision |
|---|---|
| a path with a `.cli_sessions` segment | refused to every role: the board tool writes it |
| the orchestrator, inside its notes or the run directory | allowed |
| a launch directory other than the run's with a running session of another run (`busyLaunchDir()`) | refused to every role: "file a change request for that directory, or ask the owner" |
| a worker | allowed |
| the orchestrator: on agy / a worker runs (`runningWorkers()`) / `run.refreshes` > 0 | refused, naming why; delegate with `launch_cli` |
| the orchestrator otherwise | allowed: it does the change itself |

`busyLaunchDir(run, abs)` (`src/orchestration.js`, in `methodApi`): worktrees and `<dataHome>/data` belong to none;
inside the apps directory or the repo the launch directory is `launchDirOf(abs)`, elsewhere the deepest launch
directory (the run's own or a running session's) that holds `abs`. An agy orchestrator never reaches this hook:
`lib/agy-hook.js` denies from the shared `agyOrchestratorPolicy()`.

## The choice

- `openCli({ askMethod: true })` (a start the owner made by hand) draws the form with `newCli.methods`
  (`[{ name, label, detail, oneSessionKind }]`) and `newCli.method` (the preselected, remembered one), when two methods
  are registered and the mode is not an explicit `'simple'`.
- The modal (`public/new-cli.js`) shows a Method radio pair; the Session type cards hide for a `oneSessionKind` method.
  `answerOf()` adds `{ id: 'method' }` only when the form offered the method.
- `askMode()` reads the answer `method`; a `oneSessionKind` method makes the start an orchestrator whatever the mode answer.
  `openCli()` remembers the asked choice.
- Any other start (mode and billing given: a change request, `cli.edit`, Telegram) takes `opts.method` or the
  remembered one; a remembered `oneSessionKind` method makes a start without a mode an orchestrator. An explicit
  `'simple'` stays simple (no run, no method).
- `prepareRun()` stores `run.method` only for a method other than `current` (absent = current); `describeRun()` adds
  `method` the same way; an orchestrator's `openCli()` result carries `method`. `methodFor(cwd)` (factory, and the
  add-on ctx `orchestration.methodFor`) → the method a start in `cwd` takes without the modal; `methodTraitsFor(cwd)`
  (add-on ctx `orchestration.methodTraits`) → `{ oneSessionKind }` of that method, no name.

## The remembered file

`data/launch-methods.json`: `{ "<launch dir>": "new" }`. Only a method other than the default is stored; picking
`current` removes the entry. The launch directory is `launchDirOf(cwd, { appsDir, worktreesDir, coreRoot })`
(`src/launch-dir.js`, also the rule of the recent-directories list without `coreRoot`):

| cwd | launch dir |
|---|---|
| inside `data/worktrees` | none: nothing remembered, the default applies |
| inside the apps directory | the app root (`vistaclair-apps/<app>`) |
| inside the platform repo | the repo root |
| elsewhere | the cwd |

## The boundary test

`test/session-methods-boundary.test.js` reads the shared files (`src/`, `lib/`, `public/`, `platform/src/`,
`server.js`; not the registry, `src/method-new/`, `public/method-new-*.js`) as text and fails when:

- (a) a `methodOf(` call sits in a function no `POINTS[k].askedIn` names, or a named one has none;
- (b) a shared file contains `method-new`, `.cli_sessions`, `records.json` or `BOARD.md`;
- (c) a shared file compares a method name to a literal (`method === 'new'`);
- (d) the `CURRENT` block and the new method do not have the same members (`META` ∪ `POINTS`);
- (e) a function of `OWN.current.functions` is referenced outside the `CURRENT` block and the other own functions.

`bin/session-baseline.js` measures both methods and is not scanned.

Tests: `test/session-methods.test.js` (registry, launch dir), `test/orchestration-method-choice.test.js`
(the form, the run, the remembered choice, the modal's pure helpers).
