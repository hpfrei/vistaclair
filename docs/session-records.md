# Session records (the board)

A run of the session method `new` (`docs/session-methods.md`) keeps what it knows in one record file per launch
directory, written only through the MCP tool `board`. A run of `current` has no board and no tool.

## The files

`<launch dir>/.cli_sessions/` (the launch dir is `launchDirOf(run.root)`, `src/launch-dir.js`; a run rooted in a
worktree has none and the tool refuses). The directory is kept out of `git status` through `.git/info/exclude`
(`excludeFromGit()`), once per directory per server process, at the first write.

| File | What | Written by |
|---|---|---|
| `records.json` | the truth: open rows (with task text and note), decisions, owner items (board questions), domains with their entries and tools, the "to look at" list, the orchestrator's note and tools | `src/method-new/records.js`, on a tool call |
| `BOARD.md` | open rows, decisions in force, owner items, to look at, the orchestrator's tools (only when there is one) | `writeRendered()` (`src/method-new/render.js`) after every successful write |
| `domains/<name>.md` | a domain's area, files, tools (only when there is one) and entries (an entry whose source file changed after it reads `[check me]`) | the same; a file without a domain is removed |
| `tools/<domain>/<key>`, `tools/_orchestrator/<key>` | the stored scripts of the tools (mode 0755) | `records.js`, on a `tool` write; anything no record names is removed at every write |

A hand edit of a rendered file is overwritten at the next write.

## The tool (`src/method-new/tool.js`)

`board { action, ... }`, listed for the orchestrator and every worker of a `new` run. Unknown fields for an action are refused.

| action | fields | library op |
|---|---|---|
| `read` | `key` (a row, returned whole), `domain` (rendered, with its Tools table) | none: answers `{ board }`; writes and creates nothing |
| `row` | `key`, `title`, `owner`, `touches`, `check`, `state`, `task` | `row.put` (an existing key is patched) |
| `close_row` | `key`, `look` | `row.close` (task text and note go; `look` → the "to look at" list) |
| `decision` | `key`, `text`, `source` | `decision.put` |
| `domain` | `domain`, `area`, `files` / `rename_to` / `merge_into` | `domain.put` / `domain.rename` / `domain.merge` |
| `entry` | `domain`, `key`, `text`, `source` | `entry.put` |
| `item` | `key`, `question`, `blocks` | `item.put` |
| `remove` | `kind` (row, decision, domain, entry, item, look, tool), `key`, `domain` | the matching `.remove` (`look`: `key` is the row) |
| `note` | `text`, `row` (absent: the orchestrator's note) | `note.put` |
| `tool` | `domain` (absent: a worker's own domain, the orchestrator's list for the orchestrator), `key`, `what`, `run`, `kind` (script, app, command), `where`, `file` | `tool.put` (an existing key of the same kind is patched; a kind change starts fresh) |

A write answers the library's answer (`ok`, `op`, `collection`, `keys`, ...) plus `rendered` (the files written);
a refusal answers `{ error, op, collection, keys }` and writes nothing.

## Who may write what

The caller is the session the server knows by its instance id (`callerRun()`; a session token binds it), never a
field of the call. The orchestrator may do anything. A worker is `{ domain, row }` from its run record's
`worker.method`: it may write its own row, close it, write its note, the entries of its own domain and board
decisions and the tools of its own domain; domains, owner items, the "to look at" list and the orchestrator's tools are the orchestrator's. A worker without `worker.method`
reads and writes decisions only. The owner (the dashboard, `POST /api/orchestration/method-action`, `docs/session-methods.md`)
writes with the orchestrator's rights, through the same library and limits (caller role `owner`).

## Tools of a domain (`tool.put`, `tool.remove` in `records.js`)

A tool is `{ key, what, run, kind, where, at }` in `domains.<name>.tools`, or in `tools` (the orchestrator's list,
addressed by leaving `domain` out). The key is also the script's file name (`KEY_RE`: no path parts, no dot file).

| kind | `where` | `run` | `file` |
|---|---|---|---|
| `script` | set by the server: `<launch dir>/.cli_sessions/tools/<domain>/<key>` (orchestrator: `tools/_orchestrator/<key>`; no domain can be named `_orchestrator`); a given `where` is refused | must contain that absolute path (default: the path), so a worker in a worktree runs it as is | required for a new key or a kind change: the script the session wrote and tried, copied by path |
| `app` | the app tool's name (not checked against the registry) | required | refused |
| `command` | none (refused) | required: a repo command (`npm run …`, `node bin/…`) | refused |

- The source `file` resolves against the caller's first folder (worker: its cwd, then its session folder;
  orchestrator: its cwd, then its session folder). It must be a regular file, not a symlink, whose real path is inside
  the real path of one of them; it is read through an `O_NOFOLLOW` descriptor. The owner has no folder: it may remove
  or patch a tool, not copy a script.
- The write order: every check, then the file writes (tmp + rename) and moves, then `records.json`, then the sweep of
  `.cli_sessions/tools/` (directories of unknown domains, files no script record names, anything not a plain file, a
  directory left without a script). A refusal writes neither the record nor a file.
- `domain.rename` moves the scripts and rewrites `where` and the path in `run`; `domain.merge` moves them into the
  other domain (the same key replaces, the file too; the tool cap is checked); `domain.remove` drops its tools and
  the sweep removes their files.
- Rendering: a "## Tools (n of 20)" table (key, what it does, run, where, written) above the entries; BOARD.md ends
  with "## Orchestrator's tools". A script whose stored file is missing reads `[check me]`. Neither section is
  rendered for an empty list.

## Where the tools show

| Where | What |
|---|---|
| a worker's first message | its domain's tools with their run lines (above) |
| BOARD.md, `domains/<name>.md` | the Tools tables (above); the orchestrator reads BOARD.md first |
| the session panes (`panes`, `view.js`) | a worker's NOTES pane: "### Tools" under its domain, `- **key** what — \`run\``; the orchestrator's: "## Your tools" |
| the run view (`runView`) | `board.tools` and `domains[].tools`: `{ key, what, run, kind, where, at, checkMe }` |
| the board modal (`public/method-new-board.js`) | a "Tools · n" section on the orchestrator card and on each domain card (key, kind, `check me`, written, what, the run line, **Remove**); a row card "Tools of <owner> · n" (key chips); a session card "n tools" |
| owner action `remove_tool` | `{ domain?, key }` → `tool.remove` (no domain: the orchestrator's list); the board modal asks first |

## A worker on a domain (`src/method-new/launch.js`, `prompt.js`)

`launch_cli` of a `new` run takes four more parameters (`launchParams`, B6; listed in its schema through tool-params,
accepted by `checkParams(tool, args, more)`):

| Parameter | What |
|---|---|
| `domain` | required: a domain on the board; missing or unknown → refused, naming the domains and the `board` call that adds one |
| `row` | an existing row key (its title and task are the launch's; given `title` / `task` / `check` / `touches` patch it), or a new key; left out: the next free `r<n>` |
| `check` | a new row: required with `title` and `task` |
| `touches` | the other domains the row touches |

`launchFields(run, args, api)` checks them and the sizes (task over 4,000 characters: refused) before anything is
written; `launchWorker()` calls its `commit()` after `launchSpec()` passed: the row is written as the orchestrator
(state `doing`, records.json and BOARD.md) and the worker is kept with `worker.method = { domain, row, touches? }`.
`closeWhenDone` defaults to on (not with `host`). A refusal after the commit (tool packs, git) leaves the row open.

The domain's app tools (`kind: app`, `where` = the tool name) reach the worker without being named in `tools`, only
through the grant path (`docs/app-tools.md`): `launchFields` asks `api.grantableTools(run, names, { model, engine })`
(`methodApi`: each name probed through `checkPacks` as a queued launch is; nothing granted or written), appends the
accepted names after the given `tools`, and names the handed over and the skipped (with the pack's reason, 160
characters) in `note`, which `launchWorker()` adds to the launch result of every method. A name that cannot be
granted is skipped and the launch starts; with `host` nothing is handed over (the note says so); without
`grantableTools` the note is only a hint. Script and command tools are never handed over (they are text in the first message).

The worker's first message (`workerPrompt`, B7, in `startWorker()` and a fresh `bringBack()`, also a context
restart): its row (key, title, domain, touches, check), the task text, "## Tools of your domain (use one before doing
its steps by hand)" when the domain has tools (per tool `- <key> (<kind>): <what>`, `[check me]` for a missing script,
and `  run: <run>` verbatim), its domain rendered (area, files, entries, `[check me]`; its Tools table left out, the
section above lists them), the decisions in force; at a restart a `[vistaclair resume]` line and the row's note. A row no longer
on the board: the launch's task text and "ask the orchestrator".

## The cards (`src/method-new/cards.js`)

| Card | Member | What |
|---|---|---|
| orchestrator | `orchestratorCard` (B3) | State (the board first, write through the tool, replace by key; tools: repetitive work becomes a tool of its domain, its own tools without domain at the end of BOARD.md, a missing tool is part of the row that needs it or its own row, a domain's app tools reach its workers, a script others should call becomes an app tool the app's way, recorded as kind `app`), a request (do a small task itself, reading to a read-only subagent, rows, domains, one worker per row), workers (Claude models only; haiku also for a row that only runs tools; a Gemini worker only when the owner asked), done, the owner; 39 lines, at most 40 and 3,500 characters (test) |
| worker | `workerCard` (B5) | its row only, the board tool, run the check once and close the row, report, subagents (at most 3), the lock, the resume note as the row's note at a pause (it replaces the progress line); rule 14: use a tool of the domain before doing its steps by hand, a procedure run a second time (or that the next session will clearly repeat) becomes a tool (write, try, record), a failing or outdated tool is fixed or removed in the same row with its record, paths from the working directory or arguments, long output to a file; rule 15: one short line as the row's note at each milestone, replacing the one before, not a log |
| agy note | `agyOrchestrator` (B4) | the run tools under agy's names; `board` is reached through `call_mcp_tool` (not preloaded); the write fence of `current` |

## Limits (`LIMITS` in `records.js`)

| What | Max |
|---|---|
| row title, decision, check / state / owner / source / question / look / one file name | 300 characters |
| domain entry, domain area | 600 |
| task text, note | 4,000 |
| items in `touches` / `files` / `blocks` | 50 |
| tool `run` line | 600 |
| a stored tool script | 65,536 bytes ("`file`: shorten or replace (n of max bytes)") |
| entries per domain | 30 |
| tools per domain, and in the orchestrator's list | 20 |
| open rows | 40 |

Over a size: "`<field>`: shorten or replace (n of max)". A new key over a total: "merge or remove one first (n of max)" with
the existing keys.

## Unused domains

After every write, a domain unused for 8 weeks (`unusedDomains()`) becomes an owner item of the run (decision
remove / keep, key `unused-domain-<name>`), once per domain and run: a key already on the run's list, open or
resolved, is not offered again.

## The path of a call

| Step | Where |
|---|---|
| tools/list: orchestrator | `lib/orchestrator-mcp.js` asks `POST /api/orchestration/tool-params`; `toolParams(instanceId)` adds `tools` of the run's method (B2) |
| tools/list: worker | `POST /api/orchestration/method-tool` without `name` → `{ tools }` (tool-params stays orchestrator-only) |
| tools/call | `POST /api/orchestration/method-tool { name, args }` → `methodTool()` → `methodOf(run).callTool(run, { role, worker }, name, args, methodApi)` |
| gate | `src/session-tokens.js`: `method-tool` for the worker and orchestrator scopes |

`methodApi` = `{ launchDirOf, excludeFromGit, addOwnerItems, grantableTools }` (`addOwnerItems` saves the run). A `current` run answers
`{ tools: [] }` and "no such tool". Tests: `test/method-new-tool.test.js`, `test/method-new-tools.test.js`, `test/method-new-records.test.js`,
`test/method-new-render.test.js`, `test/method-new-cards.test.js`, `test/method-new-launch.test.js`, `test/method-new-tools-use.test.js`.

## Not built

- Automatic promotion of a tool script to an app tool.
- Tool scripts tracked in the repository (the store is under the git-excluded `.cli_sessions/`).
- A use counter written at run time (`bin/session-baseline.js` counts "tool runs" from the transcripts afterwards); the server never runs or checks a tool.
- A rule that forces a session to make a tool or to write a progress note: both are card rules.
