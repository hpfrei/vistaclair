# Session records (the board)

A run of the session method `new` (`docs/session-methods.md`) keeps what it knows in one record file per launch
directory, written only through the MCP tool `board`. A run of `current` has no board and no tool.

## The files

`<launch dir>/.cli_sessions/` (the launch dir is `launchDirOf(run.root)`, `src/launch-dir.js`; a run rooted in a
worktree has none and the tool refuses). The directory is kept out of `git status` through `.git/info/exclude`
(`excludeFromGit()`), once per directory per server process, at the first write.

| File | What | Written by |
|---|---|---|
| `records.json` | the truth: open rows (with task text and note), decisions, owner items (board questions), domains with their entries, the "to look at" list, the orchestrator's note | `src/method-new/records.js`, on a tool call |
| `BOARD.md` | open rows, decisions in force, owner items, to look at | `writeRendered()` (`src/method-new/render.js`) after every successful write |
| `domains/<name>.md` | a domain's area, files and entries (an entry whose source file changed after it reads `[check me]`) | the same; a file without a domain is removed |

A hand edit of a rendered file is overwritten at the next write.

## The tool (`src/method-new/tool.js`)

`board { action, ... }`, listed for the orchestrator and every worker of a `new` run. Unknown fields for an action are refused.

| action | fields | library op |
|---|---|---|
| `read` | `key` (a row, returned whole), `domain` (rendered) | none: answers `{ board }`; writes and creates nothing |
| `row` | `key`, `title`, `owner`, `touches`, `check`, `state`, `task` | `row.put` (an existing key is patched) |
| `close_row` | `key`, `look` | `row.close` (task text and note go; `look` → the "to look at" list) |
| `decision` | `key`, `text`, `source` | `decision.put` |
| `domain` | `domain`, `area`, `files` / `rename_to` / `merge_into` | `domain.put` / `domain.rename` / `domain.merge` |
| `entry` | `domain`, `key`, `text`, `source` | `entry.put` |
| `item` | `key`, `question`, `blocks` | `item.put` |
| `remove` | `kind` (row, decision, domain, entry, item, look), `key`, `domain` | the matching `.remove` (`look`: `key` is the row) |
| `note` | `text`, `row` (absent: the orchestrator's note) | `note.put` |

A write answers the library's answer (`ok`, `op`, `collection`, `keys`, ...) plus `rendered` (the files written);
a refusal answers `{ error, op, collection, keys }` and writes nothing.

## Who may write what

The caller is the session the server knows by its instance id (`callerRun()`; a session token binds it), never a
field of the call. The orchestrator may do anything. A worker is `{ domain, row }` from its run record's
`worker.method`: it may write its own row, close it, write its note, the entries of its own domain and board
decisions; domains, owner items and the "to look at" list are the orchestrator's. A worker without `worker.method`
reads and writes decisions only.

## Limits (`LIMITS` in `records.js`)

| What | Max |
|---|---|
| row title, decision, check / state / owner / source / question / look / one file name | 300 characters |
| domain entry, domain area | 600 |
| task text, note | 4,000 |
| items in `touches` / `files` / `blocks` | 50 |
| entries per domain | 30 |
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

`methodApi` = `{ launchDirOf, excludeFromGit, addOwnerItems }` (the last saves the run). A `current` run answers
`{ tools: [] }` and "no such tool". Tests: `test/method-new-tool.test.js`, `test/method-new-records.test.js`,
`test/method-new-render.test.js`.
