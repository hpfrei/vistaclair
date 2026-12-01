# Session methods

A session method is how an orchestration run works. Two are registered: `current` and `new`.
The owner picks one in the start modal; the run records it; the launch directory remembers it.
`new` differs from `current` in these points: it never asks Simple or Orchestrator (every start is a run), its per-method settings have their own values (`docs/session-limits.md`), its sessions have the `board` tool, its own cards, and a worker is launched on a row of a domain and starts from the task text and the domain's entries (`docs/session-records.md`), a done needs the row closed, the orchestrator edits itself while no worker runs (the two rules below), and a refresh, a pause and a worker restart hand over through the board and resume notes written with the tool instead of TODO.md and NOTES.md (the handover below).

## The registry (`src/session-methods.js`)

| Name | What |
|---|---|
| `META` | `name`, `label`, `detail`: what every method states about itself |
| `POINTS` | the "which method?" members: member → `{ id, askedIn, type, fill? }`; `askedIn` names the functions of `src/orchestration.js` that ask it |
| `OWN` | what belongs to one method alone, per method `files`, `tests`, `lines`, `block`, `functions`: the removal lists (`docs/session-methods-removal.md`) |
| `UNSTAMPED` | `'current'`: the method a run without `run.method` was made with |
| `createMethods({ dataHome, coreRoot })` | → `register`, `of`, `list`, `remembered`, `remember`, `loadOwn`, `stampOf` |

- `register(method)` refuses an object whose keys are not exactly `META` ∪ `POINTS`, a wrong member type, a duplicate name.
  A member the object omits is first filled by its point's `fill(method)`, if it has one: a filled member behaves like the
  current method (`prefs` fills with the method's own name; the cards call the exported `orchestratorCard()` /
  `workerCard()`), except `agyOrchestrator` (no note), `workerPrompt` (the brief, also at a restart), `checkReport` / `editDecision`
  (no rule) and B10–B14 (null texts, so session-control's own pause and resume texts apply; no TODO section): the current
  method's own functions are not reachable from the registry. Both real methods (`CURRENT`, `src/method-new/`) list every member.
  With `VISTACLAIR_METHODS` set (comma list), a method not named there is skipped (`false`).
- `of(runOrName)`: a name, or a run's `run.method`; absent → the default (the first registered, `current`); unknown → null.
- `loadOwn(api)` requires `src/method-new/` tolerantly: a missing directory is no error. No other file requires it.
- `OWN.current.functions`: `agyOrchestratorNote`, `workerFreshText`, `currentEditDecision`, `refreshText`, `resumeGaps`, `warmupText`,
  `freshPrompt`, `relayText`, `finalText`, `workerPauseText`, `workerRestartText`, `currentSeedState`, `currentRecapState`. `orchestratorCard` and `workerCard` stay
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
| B6 | `launchParams`, `launchFields`, `launchState` | `toolParams()`, `launchParamsOf()`; `launchWorker()` (`commit({ queued, after })`; a `note` of the answer is appended to the launch result's note; `methodApi.grantableTools(run, names, { model, engine })` probes names through `checkPacks`, grants nothing); `startWorker()`, `launchDropped()` (cancel_launch, a queued launch dropped, end_run, a start that failed) | `{}`; null; nothing | `domain`, `row`, `check`, `touches`; writes the row (`doing`, or `queued after <ids>`), `worker.method`, the title `<domain> · <row title>`; the row turns `doing` at the start, `open` when dropped; the domain's grantable app tools join `tools` (`docs/session-records.md`) |
| B7 | `workerPrompt` | `startWorker()`, `bringBack()` (fresh; `resume` for continue) | the brief; `workerFreshText()`; `resumeText()` | the row, its task text, the domain's entries (+ the row's note and the follow-ups newer than the row); continue: a pointer to the row |
| B8 | `checkReport` | `report()` (after the "verified" setting, before anything is stored) | nothing | done needs the worker's row closed (below) |
| B9 | `editDecision` | `decideHook()` (PreToolUse of Edit, Write, MultiEdit, NotebookEdit; every role) | `currentEditDecision()`: the orchestrator edits only its notes and the run directory; a worker is not fenced | the edit rule (below) |
| B10 | `handover` | `startRefresh()`, `pauseRun()`, `onMemberFinalized()`, `resumeRun()`, `freshOrchestrator()`, `openCli()`, `askMode()`, `startWorkerRestart()` | `refresh`, `gaps`, `warmup`, `fresh`, `relay`, `final` are `refreshText()`, `resumeGaps()`, `warmupText()`, `freshPrompt()`, `relayText()`, `finalText()`; `workerGap`, `carryOffer`, `carryAnswer` return null | the handover below (`src/method-new/handover.js`) |
| B11 | `seedState` | `seedParts()` (RESTART.md) | `currentSeedState()`: the orchestrator's TODO.md and NOTES.md in its folder | a `Read next:` line (BOARD.md, the domains its rows name), the orchestrator's board note, a row line per worker; no TODO section |
| B12 | `recapState` | `recap()` (orchestrator) | `currentRecapState()`: its TODO | the board, rendered, clipped to 5,000 characters |
| B13 | `eventsHint` | `takeEvents()` | `update TODO.md` | `update the board` |
| B14 | `workerPause` | `pauseRun()`, `relayFallback()`, `startWorkerRestart()` | `workerPauseText()`; with `why`, `workerRestartText()` | the row's resume note through the tool (done, open, next, changed files), then report paused |
| B15 | `sessionFlags` | `prepareRun()`, `workerSettings()`, `orchestratorSettings()` | `{}` | `{ folderNotes: false }`: no TODO.md / NOTES.md seeded or taught (`buildAppendSystemPrompt`, the TODO reminder of `session-control.js`) |
| B16 | `runView` | `runAnswer()` (GET `/run`) | `{ todoText }`: the orchestrator folder's TODO.md ("(TODO.md missing)") | `{ todoText, board, domains }` (below) |
| B16 | `ownerAction` | `methodAction()` (POST `/method-action`) | `{ error: 'no such action' }` | the owner's edits of the board (below) |
| B16 | `stateRefs` `{ run, worker, listNote }` | `describeRun()`, `describeRemote()`, `listWorkers()` | null / null / null: the `todo`, `notes`, `progress` fields and the short note as they are | `run`: `boardFile`; `worker`: `domain`, `row`; `listNote` names the board row; replace the fields they stand for |
| B16 | `panes` | `sessionPanes()` (`sdk:todo`, `src/ws/cli-handler.js`) | `null`: the session folder's TODO.md / NOTES.md, as they are read | `{ rows, notes, empty }` from the board ("The session panes") |
| B20 | `prefs` | `report()`, `geminiSetting()`, `workerRestartSetting()` | `'current'` | `'new'`: the name its per-method settings are stored under (`src/session-prefs.js`, `docs/session-limits.md`) |
| B17 | the method radios | `public/new-cli.js` (`render()`, `answerOf()`) | choice | choice |
| B18 | the method view hook | `public/sdk-panel.js` (`fetchRun()`) | no view registered: nothing | `public/method-new-board.js` draws the board section |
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

## The handover of `new` (`src/method-new/handover.js`)

| When | What the session is told / what is checked |
|---|---|
| refresh (`refresh`) | bring the board up to date, then `board { action: "note", text }` without a row, at most 4,000 characters: promises to the owner, suspicions, unanswered owner questions, next steps (what the board does not hold) |
| its Stop (`gaps`, the pause's `checkNote`) | a blank orchestrator note is asked for once more, then the pause goes on |
| the seed (`seedState`) | `Read next:` BOARD.md and the domains its open rows name; the note under "Your predecessor's resume note" |
| fresh start / warm-up (`fresh`, `warmup`) | read the seed (the warm-up carries the note), then BOARD.md and the domains; the board's orchestrator note is then cleared: it has been handed over, so a blank note means "not written since" |
| run pause (`relay`, `final`, `workerPause`) | each worker writes its row's note through the tool and reports paused; the orchestrator its own note |
| worker pause / restart (`workerGap`) | a row note blank or older than the pause start is asked for once more |
| restart's fresh worker (`workerPrompt`) | row, task text, domain entries, decisions, the row's note, and the follow-ups (`w.followUps`) newer than the row's `at`: a message after the worker's last row write is not lost |
| first manual start in a directory (`carryOffer`, `carryAnswer`; `askMode()`, `openCli()`) | only a start that draws the start modal with the method offered (`askMethod`) is asked; a change request, `cli.edit`, Horst or a remote start never is, and its launch is untouched. The offer: the board is empty and the newest earlier run in the same runs directory (`methodApi.earlierRuns({ cwd })`, the runs directory `prepareRun()` would use) with open TODO rows or a `## Resume` has no orchestrator session running (`alive`) and no answer in `.cli_sessions/carry-over.json`; the form gets `newCli.carryOver { method, from, question }`, shown beside the method while that method is selected (the pending form stays in `pendingQuestions`, so a reload gets it again). The answer `{ id: 'carryOver', answer: 'yes' \| 'no' }` counts only for the offering method. Nothing is written at the offer; the marker `{ answers: { <earlier run id>: { answer, at, run } } }` is written at the answer (a marker of another shape means no offer there). A yes is delivered as a platform message (`[vistaclair carry-over] …`, `from: 'vistaclair'`): it names TODO.md and NOTES.md and asks to write the open rows and the decisions in force onto the board, once; with no owner prompt it is the launch prompt (auto-submitted), with an owner prompt that auto-submits it goes first and the owner's prompt follows as the owner's, with one that does not auto-submit it is submitted after the launch. A no delivers nothing. The owner enters the first prompt of a session |

`sessionFlags` `{ folderNotes: false }` is a launch setting, not a session pref. The plumbing reads only the flag:
`buildAppendSystemPrompt()` gives the trusted-channel line without the TODO.md / NOTES.md convention,
`session-control.js` skips the TODO reminder and `freshResume()` does not wait for NOTES.md (the pause's
`checkNote` decides), and `cli-sessions.js`, `prepareRun()`, `spawnWorker()` create the folder without the two files.

## The view's data and the owner's actions (`src/method-new/view.js`)

`GET /api/orchestration/run?runId=` answers `{ ...describeRun(run), ...runView(run), events }`. A worker entry of any
run carries `contextPeak` (tokens, the most context it had) once one is recorded. A run of `new` differs in:

| Key | What |
|---|---|
| `boardFile` (top level, instead of `todo`, `notes`) | absolute `.cli_sessions/BOARD.md`, null without a launch directory |
| `todoText` | the text of BOARD.md (rendered from the records when the file is absent); never the TODO.md placeholder |
| `board` | `{ file, rows[], decisions[], items[], look[], note }`, or null (no launch directory, unreadable: `todoText` says why) |
| `domains` | `[{ name, area, files[], usedAt, file, tools[], notes[], entries: [{ key, text, source, at, checkMe }] }]` sorted by name; a note `{ key, text, from, fromDomain, fromRow, at }` (`from`: "<domain>, row <row>", "the orchestrator", "the owner"); `checkMe`: the entry's source file changed after it; a tool `{ key, what, run, kind, where, at, checkMe }` (`checkMe`: its stored script is missing); `board.tools`: the orchestrator's |
| per worker (instead of `todo`, `notes`, `progress`) | `domain`, `row` from `worker.method` (null when it has none) |

`list_workers` of a `new` run: the header has `boardFile` instead of `todo` / `notes`, the worker entries `domain` and `row`,
and the short note points to the board row instead of TODO.md / NOTES.md.

`POST /api/orchestration/method-action`, body `{ runId, action, ...fields }` (caller role `owner`, the orchestrator's
rights; the launch directory is `launchDirOf(run.root)`, never from the body):

| action | fields | op |
|---|---|---|
| `row` | `key`, `title`, `owner`, `touches`, `check`, `state`, `task` (an existing key patches) | `row.put` |
| `close_row` | `key`, `look?` | `row.close` |
| `decision` | `key`, `text`, `source?` (default `owner`) | `decision.put` |
| `remove_decision` | `key` | `decision.remove` |
| `remove_entry` | `domain`, `key` | `entry.remove` |
| `remove_tool` | `domain?` (absent: the orchestrator's list), `key` | `tool.remove` |
| `remove_domain_note` | `domain`, `key` | `dnote.remove` |
| `looked` | `key` (the row) | `look.remove` |

| Answer | When |
|---|---|
| the library's answer plus `rendered` | done; BOARD.md and the domain files are rewritten |
| `{ error, op, collection, keys }` | the library refused (a limit, an unknown key); nothing written |
| `{ error }` naming the actions, or what the action takes | an unknown action, or a key the action does not take (`instanceId`, `root`, ...) |
| `{ error: 'run not found' }`, `{ error: 'no such action' }` | an unknown run id; a run of `current` (nothing created) |

All answer HTTP 200, as the other dashboard routes. The route is the owner's alone: it is not in `src/session-tokens.js`
(`ENDPOINTS`), so the gate (`src/auth.js`) answers 401 to every session token (worker, orchestrator, plain) before it;
the route also refuses a request that carries `req.vcSession` (401), so a gate change alone cannot open it.

## The session panes (`panes`, B16)

The panel's TODO / NOTES panes ask `sdk:todo { sessId }`. The handler first asks `sessionPanes(sessId)`: the run's method's
`panes(run, { role, worker }, api)` for a session that carries a run stamp (live or saved), else `null`. `null` (a `current`
run, a session that is no run's member, an unknown id) answers from the session folder exactly as before:
`{ rows, archived?, notes }`. An answer of `panes` is `{ type: 'sdk:todo', sessId, rows, notes, empty: { todo, notes } }`.

| Session of a `new` run | TODO pane (`rows`) | NOTES pane (`notes`, markdown) | `empty` when nothing to show |
|---|---|---|---|
| orchestrator | the open rows: `id` = key, `description` = title, `status` = the state, then ` — <note>` when the row has a note | orchestrator note, "Your tools", "Decisions in force", "Owner items", "To look at" (those that exist) | todo: no open rows; notes: nothing on the board yet |
| worker | its own row only | "Row <key>" (title, check, task, note), "Domain <name>" (area, entries, `check me`, "Tools", "Notes left for your domain") | todo: names its row (closed or removed) or says it has none; notes: no row text or domain entries |

An unreadable board or a run without a launch directory answers no rows and the reason in both `empty` texts. The panel
(`public/sdk-panel.js`, `onTodo`) shows `empty.todo` / `empty.notes` (escaped) in an empty pane, else "No TODO.md yet." /
"No NOTES.md yet."; `empty` is part of what it compares, so a change of only an empty text redraws the pane.

Freshness: after a write that succeeded, `announceState(run)` broadcasts `{ type: 'cli:progress', sessId }` for every session of
the run in the manager, and the panel re-asks `sdk:todo`. It is sent after a `method-tool` call whose answer has `rendered`
(a `board` write; not a `read`, not a refusal) and after an owner action (`methodApi.stateChanged`). The row `launch_cli`
writes itself does not announce; the worker's panes show it at their next ask. A `current` run announces nothing.

## The board in the dashboard (`public/method-new-board.js`, B18)

After `fetchRun()` of `public/sdk-panel.js` applies a run, it calls `window.methodViews[run.method]?.render(run, panelEl)`;
a method with no registered view draws nothing and the panel is as it was. The view of `new` adds one bar above the composer,
"Board · N open rows · …", the button that opens the board as a large modal (a child of `document.body`, a margin of 24 px;
the title bar names the run; closes by ×, Esc, or a click on the backdrop; with an editor open a backdrop click is ignored and
Esc closes the editor first). In the modal, groups of cards on a wide grid (rows and decisions in a grid, domains packed in columns):

| Group | Card | Content and controls |
|---|---|---|
| Orchestrator | one wide card | sections: note; owner items (read only, answered in "Your turn"); to look at (**Seen**; information, nothing waits on it); tools (key, kind, `check me`, written, what, run line, **Remove**) |
| Open rows | one per row | key, state badge, title, domain and touched-domain chips, the owner domain's tool keys, check, task, note, the session on the row (model, context now and peak, cost, last report); **Edit**, **Close** (optional look text) |
| Decisions | one per decision | key, source, text; **Edit**, **Remove** |
| Domains | one per domain | a tools and a notes count chip, area, files, tools (as on the orchestrator card), notes (key, from, date, text, **Remove**, asks first), entries (key, source, "check me", **Remove**), the sessions working there |
| Sessions without an open row | one per session | id, state, model, domain, its domain's tool count, row, context, cost, last report (every session shows once: on its row or here) |

A card is built from sections. `window.methodViews.new.sections.orchestrator` and `.domain` are arrays of builders
`({ s, run, domain? }) => Element | null`; a feature adds a section to that card by pushing one (`SECTIONS` in the file).
All text is set with `textContent`. Each edit is one `POST /method-action` (changed fields only for a row), then the run
is fetched again; a refusal, a 401 or a network failure shows the server's error text at the top of the modal. An open
editor holds back a newer run until it closes. Only whether the modal is open is held in the browser.
Styles: `.mboard*` in `public/method-new-board.css`, linked right after `sdk-panel.css`; desktop first (a narrow window gets one
column). Test: `test/method-new-board-client.test.js`.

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
- `prepareRun()` stores `run.method` only for a method other than `current` (absent = current: `methods.stampOf(name)`); `describeRun()` adds
  `method` the same way; an orchestrator's `openCli()` result carries `method`. `methodFor(cwd)` (factory, and the
  add-on ctx `orchestration.methodFor`) → the method a start in `cwd` takes without the modal; `methodTraitsFor(cwd)`
  (add-on ctx `orchestration.methodTraits`) → `{ oneSessionKind }` of that method, no name. `methodNames()` (factory) → the
  registered names, the default first.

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
(the form, the run, the remembered choice, the modal's pure helpers), `test/method-new-handover.test.js` (the handover;
a current run's texts against `test/fixtures/method-new-handover-current.json`, captured before the extraction),
`test/method-new-view.test.js` (the view and the owner's actions; a current run's answers against `test/fixtures/method-new-view-current.json`).
`test/session-methods-conformance.test.js` (the plumbing per method), `test/session-methods-present.test.js` (`needs()`),
and the removal rehearsal: `docs/session-methods-removal.md`.
