# The Horst Map

The Map view of the Horst tab: one live SVG of everything Horst is and does,
and every real path playing on it as it happens.

| File | Role |
|---|---|
| `platform/public/horst/horst-map-data.js` | the graph: boxes, edges, hover copy (`NODE_INFO`, `EDGE_INFO`), model calls (`AI_CALLS`), coverage, `NOT_ON_MAP`, `AFTER_EXECUTE`. UMD: the page, node tests and `horst-trace.js` read it |
| `platform/public/horst/horst-map.js` | renders the data, zoom, the bus-audit replay, `player(ctx)` |
| `platform/public/horst/horst-map-play.js` | the live player: ordering, folding, pause and catch-up (pure, no DOM) |
| `platform/public/horst/horst.js` `renderMap` / `startMapLive` | the view: the watch heartbeat, the live badge, visibility |
| `platform/src/apps/agent/horst-trace.js` | the server side: hops, the ring, the watch lease, the broadcast tap |
| `platform/public/horst/horst-arch.js` | the Architecture view, a static module blueprint (no live data) |

## The picture

Five sections, side by side (jump buttons, fit = the whole height):

| Section | What |
|---|---|
| Pipeline | the **event lane** (senses → bus → the four branches → the ten run-action routines, `RUN_ACTION_KINDS`) above the **chat lane** (Horst tab · `ctx.horst.chat` · control chat → Telegram router → Voice & files → system prompt → Horst's turn → marker parser, read tools, direct tools, long app tools, `platform_call` → Quote & taint), both ending at Approvals → You decide → Executed |
| After a yes | Horst jobs, Deliveries, Agent session (`session.launch`), Voice middleman, Mini App, Event reminders, Telegram out |
| Memory | `remember()` → consolidate → facts, and recall's two search paths |
| App surface | the `ctx.*` boxes apps reach |
| Brains | the registry, its push taster (→ the system prompt) and pull tools (→ the turn) |

Dashed boxes and edges are a policy no kind is routed to ("never used"). ✦n
marks a box where a model is called; ⌗ tokenizing; ⬡ a vector search.

## Live: `horst:hop`

A hop is one step of a real path: `{ seq, trace, from, to, kind, at }` —
`from` / `to` are box ids, `trace` groups one path (a conversation, a job, a
session, a proposal), `kind` names the step. Ids only: never message text,
prompts, mail content or secrets (a text-shaped trace is digested, a bad box
name refused). `hop(trace, from, to, kind)`; `from: null` lights one box.

| Path | Emitter | Hops |
|---|---|---|
| Horst tab turn | `platform-horst.postChat` | `in:ui → chat` |
| app turn | `chatFromApp` | `in:app → chat` |
| Telegram text | `chatFromTelegram` | `in:telegram → tg:router → chat` |
| voice note / file | `enrichTelegramMedia`, `chatFromTelegram({ media })` | `in:telegram → tg:router → tg:media → chat` |
| reply to a job's question | `answerJobQuestion` | `in:telegram → tg:router → hjobs` |
| the prompt | `runChat` | `prompt → chat` |
| a tool call of the turn | `app-tools` (`traceHorstTool`) | `chat → t:read / t:media / t:jobs / t:call` (the box whose `tools` names it; an app's tool → `t:read`, its job tool → `t:jobs`), `brain:tools → chat` |
| markers | `runChat` (`traceMarkers`), `createChatProposals` | `chat → parse → directives / mem:obs / brain:prospective / brain:goal / approvals` |
| `platform_call` | `horst-call.platformCall` | `t:call → quote`, then `quote → hjobs` (a job run) |
| files | `horst-deliveries.record` | `chat → deliveries` (a turn), `hjobs → deliveries` (a job) |
| the Telegram reply | `sendTurnReply` | `chat → tg:out`, or `deliveries → tg:out` with files |
| a proposal | the tap on `horst:proposal` | pending: `<origin box> → approvals` (triage, the routines, `quote`, `t:jobs`, `ctx.governance`); approved / executed: `approvals → you → done`, then `done → AFTER_EXECUTE[kind]`; denied: `approvals → you` |
| a Telegram card | `sendProposalCard` | `approvals → tg:out` |
| a job | `horst-jobs` | `hjobs → chat` (started, question, outcome), `hjobs → tg:out` (progress message and each edit, question, outcome) |
| todo nudge, reminders | `nudgeTodo`, `horst-reminders` | `run:todo-nudge → tg:out`, `run:reminders → tg:out` (send and each edit) |
| the voice middleman | the tap on core's `voice:lane` (`broadcaster.onBroadcast`, a seam member; no core change) | heard: `miniapp → middleman` (`via: 'telegram-launch'`: `session → middleman`); sent / answered: `middleman → session`; said / asked: `middleman → miniapp` |
| the Mini App hub | `tg-hub` | a page coming back: `miniapp` lit; a session's question or stop: `session → tg:out` while absent, `miniapp` lit while present |

Bus events keep their own feed: `horst:event` animates source → bus → branch →
routine (`flow`), and **▶ Replay** plays the audit ring.

**Cost.** Every hop goes into a ring of 500 (`RING_MAX`); it is broadcast only
while a viewer holds a watch lease: the open, visible Map posts
`POST /pro/horst/api/map/watch { viewer }` every 20 s (lease 45 s,
`WATCH_MS`), and `{ viewer, stop: true }` when hidden or left. No viewer: one
array push per hop.

**The player.** Hops of one trace play one after another (650 ms each), in
the server's order; traces play side by side. A two-way edge (session ↔
middleman, Mini App ↔ middleman) played backwards walks its line in reverse.
More than 120 waiting → new hops fold per edge into one particle with `×n`,
the `+n folded` badge counts them; nothing is dropped. Hidden tab: no
animation, no heartbeat; back: `GET /pro/horst/api/map/hops?since=<seq>`
(the ring after the last seq seen, `{ seq, hops, missed }`) plus what the
socket delivered meanwhile play compressed — each edge once with `×n` — and
the badge says `n while away`. `GET /map` carries `hops.seq` so a fresh Map
starts after it.

## The drift guard (`platform/test/horst-map-guard.test.js`)

Fails until the Map shows it, or `NOT_ON_MAP` gives the reason:

- every `platform/src/apps/agent/*.js` and `governance/*.js` — a box's `src`;
- every tool of Horst's `__platform__` pack (`platform-horst.platformToolNames()`) — exactly one box's `tools`;
- every governance kind (`capabilities.horstKinds()` + `governance.KINDS`) — exactly one box's `kinds` (`done` holds the engine-call kinds); `AFTER_EXECUTE` targets have their `done →` edge;
- every `RUN_ACTION_KINDS` routine — a routine box and its `pol:run` edge;
- the drawing: unique ids, edges between existing boxes, hover copy for every box and edge, no overlapping boxes, boxes above the gutters, `src` files that exist; no hand-counted "N lines" in `horst-arch.js`.

Tests of the feed: `horst-trace.test.js` (the Telegram, tab, app, voice-note
and job-reply turns end to end, the tap, the watch lease, no text),
`horst-jobs.test.js`, `horst-call.test.js`, `tg-hub.test.js`,
`horst-reminders.test.js` (one emitter each), `horst-map-play.test.js` (the
real `horst-map.js` in a vm: edge order, parallel traces, reverse, folding,
pause and catch-up).

## Not built

- Hops for the email-triage internals (classify → mine → stage) beyond the
  bus flow and the proposal; memory consolidation and recall; brain taster
  assembly per prompt.
- Telling the dashboard 🎧 panel from the Mini App as a voice client (both
  light the Mini App box).
