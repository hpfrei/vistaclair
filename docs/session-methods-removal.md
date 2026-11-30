# Removing a session method

Either method (`docs/session-methods.md`) can be removed. The lists come from `OWN` in `src/session-methods.js`;
the rehearsal applies them to a temp copy and proves what it can. Nothing here removes a method from the tree.

## What belongs to one method (`OWN`)

| Key | `current` | `new` |
|---|---|---|
| `files` | – | `src/method-new/`, `public/method-new-board.js`, `public/method-new-board.css`, `docs/session-records.md` |
| `tests` | – | `test/method-new-*.test.js`, `test/fixtures/method-new-*` |
| `lines` | `methods.register(CURRENT);` in `src/orchestration.js` | the two `method-new-board.` lines of `public/index.html`; the `docs/session-records.md` row of `CLAUDE.md` |
| `block` | `CURRENT` in `createOrchestration()` | – |
| `functions` | the 13 functions of `src/orchestration.js` only `CURRENT` uses (`OWN.current.functions`) | – |

A test case that needs a method is marked `{ skip: needs('<name>') }` (`test/session-methods-present.js`; `needs()` asks a
throwaway orchestration's `methodNames()`, so it skips only when the registry did not register the method). Find them:
`grep -n "needs([^)]*'<name>'" test/*.test.js`. In a tree with both methods nothing is skipped:
`test/session-methods-present.test.js` fails when a method whose files are there is not registered.
`UNSTAMPED` (`'current'`): what a run without `run.method` means; `methods.stampOf(name)` is what `prepareRun()` stores.

## The rehearsal (`node test/method-removal-rehearsal.js <new|current> [--full] [--keep]`)

Not part of `npm test`. `git archive HEAD` plus the working tree's changes into a temp dir, `node_modules` linked
(`.vistaclair-worktree.json` `links`), nothing copied back. Exit 0 only when every step passed.

| Step | `new` (about 50 s) | `current` (about 5 s; `--full` about 4 min) |
|---|---|---|
| before | – | boundary check (e) (`test/session-methods-text.js` locates the code) |
| delete | `files`, `tests`, `lines` of `OWN.new` | `functions`, `block`, `lines` of `OWN.current`; `node --check` |
| dangling | no remaining code (`src/`, `lib/`, `public/`, `platform/src/`, `platform/public/`, `bin/`, `server.js`, `package.json`; `.js .html .css .json`; not the registry) names a deleted path | the same code, comments and strings masked, names no deleted identifier (the other method's own files are not scanned) |
| run | the full suite (`npm test`'s globs) | conformance suite, `session-methods-present`, `test/method-new-*.test.js` |
| skips | every `needs()` skip names the removed method | the same |
| `--full` | – | the whole suite, as information: the size of the test port |

A failing test file is run once more alone; when it passes alone it is printed as a flake, not counted.
Docs that still name a deleted path are listed as "doc lines to update".

## The conformance suite (`test/session-methods-conformance.test.js`)

Twelve plumbing scenarios run once per registered method: open a run, launch, hook delivery, a message between sessions,
done and landing in a worktree, the queue, pause and resume, refresh, worker restart, owner items, close, the run answer.
What differs is one driver per method in the test (`DRIVERS`): the new method's domain and row, its `close_row` before
done, notes through the board tool; the current method's `## Resume` in NOTES.md. A registered method without a driver
fails. A plant per method (a member that throws, test-only) proves the suite fails; `CONFORMANCE_PLANT=<method>:<member>`
plants every scenario.

## Remove `new`

1. Before: end the open runs of `new` (`run.method: 'new'`): for a run of an unregistered method `of()` answers null, and the
   shared code that asks it fails.
2. Delete `OWN.new.files` and `OWN.new.tests`; remove `OWN.new.lines`.
3. Delete the test cases marked `needs('new')` (also `needs('current', 'new')`), and `DRIVERS.new` of the conformance suite.
   The rehearsal proves the tree up to here: the full suite passes.
4. Not rehearsed: `src/session-prefs.js` keeps per-method values for `new` (`METHODS`, the `defaults` of `workerRestartAt`,
   `doneNeedsVerified`, `geminiWorkers`; the Sessions pane shows them): drop them with their test cases.
   `data/launch-methods.json` entries naming `new` fall back to the default (delete the file). The launch directories'
   `.cli_sessions/` folders are data of the removed method (keep or delete).
5. Optional, last: with one method left the registry can stay (the modal offers no method with one registered), or the
   `CURRENT` members are inlined at their `methodOf()` calls and `src/session-methods.js`, `src/launch-dir.js` (if unused),
   `test/session-methods*`, `test/orchestration-method-choice.test.js`, `docs/session-methods*.md` and their rows go.
6. Docs: the lines the rehearsal lists (`docs/session-methods.md`, `CLAUDE.md`).

## Remove `current`

1. Before: end or archive the open runs without `run.method` (they are current runs; with `current` gone they read as the
   default method).
2. Delete `OWN.current.functions` and the `CURRENT` block in `src/orchestration.js`; remove `OWN.current.lines`. `new` is then
   the first registered, so it is the default.
3. Delete the test cases marked `needs('current')` (also `needs('current', 'new')`), and `DRIVERS.current`.
   The rehearsal proves the tree up to here for the new method's tests and the conformance suite.
4. Not rehearsed: the test port. `--full` runs the whole suite on the copy: 179 tests in 9 files fail (`test/orchestration.test.js`,
   `orchestration-mirror`, `orchestration-remote-host`, `orchestration-worker-restart`, `orchestration-stage0`,
   `orchestration-method-choice`, `agy-orchestrator`, `agy-session`, `run-auth-model`): they open runs without a method, which
   are now `new` runs. Their plumbing cases are ported to the new method; the cases of the cards, the notes and the edit fence go. `src/session-prefs.js` as in
   step 4 above. `orchestratorCard()` and `workerCard()` stay exported until their tests are ported (not in `OWN`).
5. Optional, last: as above.

## What the rehearsal and the suite do not prove

- A live server: the dashboard page (the board view's `<script>`/`<link>`, the modal without a second method), the hook
  script, real CLI / SDK / agy sessions; the conformance suite drives a fake session manager.
- Data in use: open runs, `data/launch-methods.json`, `.cli_sessions/` folders.
- That the current method's code can go without its tests: `--full` sizes the port, nothing runs it.
