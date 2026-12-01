# Removing a session method

The lists come from `OWN` in `src/session-methods.js`; `test/method-removal-rehearsal.js <name>` applies them to a temp copy.
Nothing here removes a method from the tree.

## What belongs to one method (`OWN`)

| Key | `current` |
|---|---|
| `files`, `tests` | – |
| `lines` | `methods.register(CURRENT);` in `src/orchestration.js` |
| `block` | `CURRENT` in `createOrchestration()` |
| `functions` | the 13 functions of `src/orchestration.js` only `CURRENT` uses (`OWN.current.functions`) |

A test case that needs a method is marked `{ skip: needs('<name>') }` (`test/session-methods-present.js`; `needs()` asks a
throwaway orchestration's `methodNames()`). `UNSTAMPED` (`'current'`): what a run without `run.method` means.

## The rehearsal (`node test/method-removal-rehearsal.js current [--full] [--keep]`)

Not part of `npm test`. `git archive HEAD` plus the working tree's changes into a temp dir, `node_modules` linked, nothing
copied back. It deletes `functions`, `block` and `lines` of `OWN.current`, checks that no remaining code names a deleted
identifier, and runs the conformance suite and `session-methods-present`; `--full` runs the whole suite as information.

## The conformance suite (`test/session-methods-conformance.test.js`)

Twelve plumbing scenarios run once per registered method: open a run, launch, hook delivery, a message between sessions,
done and landing in a worktree, the queue, pause and resume, refresh, worker restart, owner items, close, the run answer.
One driver per method (`DRIVERS`); a registered method without a driver fails. `CONFORMANCE_PLANT=<method>:<member>`
plants a throwing member in every scenario.

## With one method left

The registry can stay (the modal offers no method with one registered), or the `CURRENT` members are inlined at their
`methodOf()` calls and `src/session-methods.js`, `test/session-methods*`, `test/orchestration-method-choice.test.js`,
`test/method-removal-rehearsal.js` and `docs/session-methods*.md` with their rows go.
