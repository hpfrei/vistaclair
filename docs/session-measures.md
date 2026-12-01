# Session measures

`bin/session-baseline.js` prints the measures of orchestration runs, grouped by
the run's method. It reads files only: no server call, nothing written into a
run directory. Tests: `test/session-baseline.test.js`, `test/session-baseline-tool-runs.test.js`.

```
node bin/session-baseline.js --run <runDir>      # one run (…/.vistaclair/orchestrator/<id>)
node bin/session-baseline.js --app <appDir>      # every run under <appDir>/.vistaclair/orchestrator/
        [--repo <dir>] [--json] [--compare]
```

## What is read

| Input | Where |
|---|---|
| the run | `<runDir>/run.json` (`createdAt`, `workers[]`, `refreshes`, `events`, `method`, `root`, `orchestratorDir`) |
| owner messages | `<runDir>/owner-messages.jsonl` |
| a worker's transcript | `<worker.sessionDir>/transcript.jsonl`, one line per `{ sessId, ts, ev: { sdk } }` |
| the orchestrator | `<run.orchestratorDir>/transcript.jsonl`, `RESTART.md`, `NOTES.md`, `TODO.md`, `BOARD.md`, `domains/*.md` |
| landed commits | `git -C <repo> rev-list --count --since=<createdAt> HEAD -- .`; `<repo>` is `--repo`, else `run.root` |

## Method

A run's group is `run.method`; a run without it is `current`. With `--app` the
runs of one method are pooled: sums for cost, days and counts; medians and
percentiles over all their workers; the mean of the per-run byte sizes.

## The measures

| Measure | What it is |
|---|---|
| cost per day | workers' `costUsd` (else the transcript's `result.total_cost_usd`) plus the orchestrator's: the highest `total_cost_usd` of each `sessId` in its transcript, summed. Divided by the days from `createdAt` to the latest worker, report or refresh stamp (at least 1 day) |
| cost per landed commit | the same total divided by the commit count above |
| worker peak context, median and p90 | per worker transcript, the largest `input + cache_read + cache_creation` tokens of one assistant message (sub-agent messages, which carry `parent_tool_use_id`, are left out); median and nearest-rank p90 over the workers |
| context at a worker's first model call | the same sum on the worker's first assistant message; median over the workers |
| bytes read at an orchestrator restart | `current`: `RESTART.md` + `NOTES.md` + `TODO.md`; `new`: `RESTART.md` + `BOARD.md` + `domains/*.md`; all in the orchestrator directory, a missing file counts 0 |
| size of `run.json` | its bytes |
| refreshes | `run.refreshes` |
| worker restarts | each worker's `restarts` (number or list) plus `worker-restart` events of the run |
| compactions | `compact_boundary` records in the workers' transcripts and the orchestrator's (`run.compactions` when it has no transcript) |
| tool runs | `Bash` tool calls in the workers' and the orchestrator's transcripts, sub-agent messages included, whose command contains `.cli_sessions/tools/<name>` (a file of the tools store) and does not start with `cat`, `less`, `head`, `tail`, `sed`, `grep`, `ls`, `wc`, `stat`, `file`, `rm`, `cp`, `mv`, `chmod`, `diff` or `git`: a command that only names a store path in a read is not counted. Each tool call once; summed per run, with the mean per run in the group. 0 when none. No runtime counter |
| done reports with an empty "verified" | `report` tool calls with `status: "done"` in the workers' transcripts (each tool call once) whose `verified` is missing or blank |
| owner messages asking for status | `kind: "prompt"` messages of at most 300 characters that match `STATUS_RE` (status, news, update, how far, where are we, how's it going, are you done, and the German "wie weit", "Stand der Dinge"); the matches are listed in the output so the owner can check them |

## Compare

`--compare` sets the `new` group against `current` (it needs runs of both). Per
measure: cost per day, per landed commit, median and p90 peak context, first-call
context, restart bytes, `run.json` size, status messages per day. A measure
"passes the bar" when `new` is at least 20 % lower than `current`; one that is
0 in `current` is not judged. The method as a whole passes when every judged
measure does.
