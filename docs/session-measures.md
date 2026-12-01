# Session measures

`bin/session-baseline.js` prints the measures of one orchestration run, or of
every run of an app pooled. It reads files only: no server call, nothing written into a
run directory. Test: `test/session-baseline.test.js`.

```
node bin/session-baseline.js --run <runDir>      # one run (…/.vistaclair/orchestrator/<id>)
node bin/session-baseline.js --app <appDir>      # every run under <appDir>/.vistaclair/orchestrator/
        [--repo <dir>] [--json]
```

## What is read

| Input | Where |
|---|---|
| the run | `<runDir>/run.json` (`createdAt`, `workers[]`, `refreshes`, `events`, `root`, `orchestratorDir`) |
| owner messages | `<runDir>/owner-messages.jsonl` |
| a worker's transcript | `<worker.sessionDir>/transcript.jsonl`, one line per `{ sessId, ts, ev: { sdk } }` |
| the orchestrator | `<run.orchestratorDir>/transcript.jsonl`, `RESTART.md`, `NOTES.md`, `TODO.md` |
| landed commits | `git -C <repo> rev-list --count --since=<createdAt> HEAD -- .`; `<repo>` is `--repo`, else `run.root` |

## Pooling

With `--app` every run is pooled: sums for cost, days and counts; medians and
percentiles over all their workers; the mean of the per-run byte sizes. `--json`
prints the pooled object.

## The measures

| Measure | What it is |
|---|---|
| cost per day | workers' `costUsd` (else the transcript's `result.total_cost_usd`) plus the orchestrator's: the highest `total_cost_usd` of each `sessId` in its transcript, summed. Divided by the days from `createdAt` to the latest worker, report or refresh stamp (at least 1 day) |
| cost per landed commit | the same total divided by the commit count above |
| worker peak context, median and p90 | per worker transcript, the largest `input + cache_read + cache_creation` tokens of one assistant message (sub-agent messages, which carry `parent_tool_use_id`, are left out); median and nearest-rank p90 over the workers |
| context at a worker's first model call | the same sum on the worker's first assistant message; median over the workers |
| bytes read at an orchestrator restart | `RESTART.md` + `NOTES.md` + `TODO.md` in the orchestrator directory, a missing file counts 0 |
| size of `run.json` | its bytes |
| refreshes | `run.refreshes` |
| worker restarts | each worker's `restarts` (number or list) plus `worker-restart` events of the run |
| compactions | `compact_boundary` records in the workers' transcripts and the orchestrator's (`run.compactions` when it has no transcript) |
| done reports with an empty "verified" | `report` tool calls with `status: "done"` in the workers' transcripts (each tool call once) whose `verified` is missing or blank |
| owner messages asking for status | `kind: "prompt"` messages of at most 300 characters that match `STATUS_RE` (status, news, update, how far, where are we, how's it going, are you done, and the German "wie weit", "Stand der Dinge"); the matches are listed in the output so the owner can check them |
| tool runs | Bash commands in the transcripts (a sub-agent's too, each tool call once) that run a file under `tools/` of the launch directory: a worker's `cwd`, the orchestrator's `run.root` (`tools/x.sh`, `bash tools/x.sh`, or the absolute path under that directory) |
| tool calls per model call | main-thread model calls (assistant messages by message id, without `parent_tool_use_id`): the `tool_use` blocks (by id) divided by the model calls that carry at least one; the output also gives the share of those calls that carry exactly one |
| returns after over 60 minutes idle | main-thread model calls (per session id) whose previous call had over 30k tokens of context, whose `cache_read_input_tokens` is under half of that, and which come over 60 minutes after it (the first line's `ts`): their count and the sum of their `cache_creation_input_tokens` |
