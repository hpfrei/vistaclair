# Session tools

Helper tools of an orchestration run: scripts a session finds listed in its
start prompt, so it runs them instead of retyping their steps. Code:
`src/session-tools.js`, wired in `src/orchestration.js` (`cardOpts`,
`workerSettings`). Tests: `test/session-tools.test.js`.

## The folder

`tools/` in the session's working directory: a worker's own worktree (or its
cwd without isolation), the orchestrator's run root. Tracked in git like any
source; nothing else is generated or indexed.

## What counts as a tool

A file at the top level of `tools/` or one folder down (`tools/sub/x.sh`) with
the extension `.sh`, `.mjs`, `.js` or `.py`. Dotfiles, other extensions and
deeper folders are ignored. Its description is the first comment line after an
optional shebang (`#` or `//`), cut at 160 characters; without one it is listed
by name. Run line by extension: `bash tools/x.sh`, `node tools/x.mjs`,
`node tools/x.js`, `python3 tools/x.py`.

## The block

`toolsBlock(cwd)`: a header line, then one line per tool, `<run line> — <description>`,
sorted by path. At most 40 tools and 3,000 characters; beyond that the first
ones by name and one line `N more: ls tools/`. It is appended to the orchestrator's
card (`orchestratorCard(run, { tools })`) and to each worker's card
(`withTools(workerCard(...), worker.cwd)`), so it is built again at every start,
a fresh restart and a refresh. No `tools/` folder, or no tool in it: no block, the
prompt is the card alone.

## The contract (worker card, rule 13)

- A listed tool is used before typing its steps; a procedure run a second time becomes a tool there, named in the report.
- A tool's first line is a comment saying what it does; it prints at most about 20 lines (the result, pass or fail), writes its full output to a file it names, and exits non-zero on failure.
- Secrets come from the environment, never typed in a command.
- A broken tool is fixed, not bypassed.

## The orchestrator's card lines

- Commands that do not depend on each other go in one message (rule 1). The worker card has this in rule 11.
- A step that only runs listed helper tools goes to a haiku worker, isolation none (rule D).
- A worker idle for over an hour re-writes its whole context on its next turn: above about 100k tokens, a follow-up goes by `resume_worker` "fresh", unless it needs what only its context holds (rule G).

## The idle rule

`list_workers` shows, in the state cell of an idle, stopped, paused or closed
worker, `idle <time>, <context>k` (`idle 2 h, 180k`; a stopped one reads
`stopped, idle 2 h, 180k`). The time is since its last activity (report, TODO or
NOTES write, transcript); the context is the live one (an Agent SDK run), else
the most the worker has had (`contextPeak`); left out when unknown. Nothing is
switched automatically.

The measures that judge it: `docs/session-measures.md`.
