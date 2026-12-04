# Desks: the store, the socket, auto-placement

Server half of Desks (`docs/desks.md` has the TabHost and the view).

## Never lose a tab

Each guarantee has a unit test.

1. **A tab is in exactly one place**: its home strip or one desk window. It
   always stays listed in its home strip.
   - Tests: `test/tab-host.test.js`, "a tab on a desk stays in its home strip…".
2. **Desk state lives on the server**, in `data/desks.json` (`src/desks.js`).
   - Writes are atomic: a temporary file, then rename.
   - A corrupt file is moved to `desks.json.corrupt-<ts>`, and the store
     starts empty without crashing.
   - Every change is broadcast as `desks:state` to every dashboard.
   - Geometry saves are debounced (400 ms).
   - Tests: `test/desks-store.test.js`.
3. **Restore**: an open tab is mounted, a missing tab gets a placeholder, an
   unknown kind gets a placeholder, and no entry is dropped silently.
   - Tests: `test/desks-layout.test.js` (planner) and
     `test/desks-controller.test.js`.
4. **Closing a window** (Return here) sends the tab home and does not close
   it.
   - Deleting a desk sends its tabs home. There is no Undo and no toast.
   - A desk that loses its last window (Return here, Remove from desk, a move
     to another desk, `autoPlace`, a rekey merge) is deleted by the store, and
     its tabs are already home. A new desk that never held a window stays. A
     placeholder is a window, so a desk holding one is not empty.
   - Only a tab's own close closes it, and its window then becomes a
     placeholder.
   - Tests: `test/desks-controller.test.js`, `test/desks-cli.test.js`.
5. **Moving a tab to desk B takes it off desk A.** The store enforces this
   in move, restore and load.
   - Tests: `test/desks-store.test.js`, `test/desks-controller.test.js`.

**Phones** (`max-width: 640px`):

- There is no Desks header entry or mobile entry, and no Move to desk item.
- Desk membership is ignored: every tab shows in its home strip.
- The desk state is not changed. Crossing back to desktop width puts the
  tabs back in their windows.

## Socket messages (`desks:*`)

The server sends `desks:state { state }` on connect and after every change.
`desks:error { op, error }` goes to the sender only.

The client sends:

| Message | Fields |
|---------|--------|
| `desks:create` | `{ id, name }` — the client mints `id` (`[A-Za-z0-9_-]{1,64}`), so create + move can go back to back |
| `desks:rename` | `{ id, name }` |
| `desks:delete` | `{ id }` |
| `desks:move` | `{ deskId, kind, key, title?, geom? }` |
| `desks:return` | `{ kind, key }` |
| `desks:rekey` | `{ kind, from, to }` |
| `desks:window` | `{ deskId, kind, key, patch: { geom?, z?, minimized?, maximized?, title? } }` |
| `desks:windows` | `{ deskId, windows: [{ kind, key, patch }] }` |
| `desks:autoPlace` | `{ name, tabs: [{ kind, key, title? }], tile?, reqId? }`; answered to the sender with `desks:autoPlaced { reqId, ok, placed, deskId }` (below) |
| `desks:get` | `{}` |

State: `{ version: 1, desks: [{ id, name, windows: [{ kind, key, title, geom, z, minimized, maximized }] }], placed: [{ name, tabs: [{ kind, key }] }] }`.

## Auto-placement (`autoPlace`)

A generic "put this group of tabs on the desk called X, tiled, once".

- Store `autoPlace({ name, tabs: [{ kind, key, title? }], tile = true })`:
  the desk is found by exact (cleaned) name, else created with a server id.
  Every tab moves there (leaving any other desk). With `tile`, all windows of
  the desk are laid out like Tile all (`deskLayout.tile`, restored and not
  maximized). The group is recorded in `placed` (`[{ name, tabs }]`, one per
  name + tab set, newest 500) in the same write.
- A group already in `placed` is a no-op (`placed: false`): it is never pulled
  back after Return here or a move, a deleted desk stays deleted, and two
  dashboards asking at once make one desk (one change, one broadcast). A group
  with one new tab is a new group.
- `rekey` rewrites the keys inside `placed`.
- `desks:autoPlace { name, tabs, tile?, reqId? }` answers the sender with
  `desks:autoPlaced { reqId, ok, placed, deskId }`; `desks:state` carries
  `placed` too. The client provider's `autoPlace` / `isAutoPlaced` use them.
- Tests: `test/desks-autoplace.test.js`. The app + change session use of it:
  `docs/apps-view.md`.

## CLI tab close and remove

Close and remove interaction (`cli:closeTab` with `forget`) deletes the
saved session once the tab really closed (a refused close removes nothing)
through `deleteSavedOne`, the Sessions tab row's own delete (a worker's run
record and worktree go with it; a worker with unfinished work or a dirty
worktree is refused as the row's delete refuses it: `cli:actionResult` /
`cli:deleteRefused` to the requester), and pushes `cli:savedSessions` to every
client. On an **orchestrator** tab it deletes the whole run: the dashboard
confirms first (naming the run and its workers; cancel leaves the tab), then
sends `cli:closeTab` with `forget` and `deleteRun`, and the server calls
`orchestration.deleteRun`, the run card's Delete run (its refusal for a
working member or a dirty worktree comes back as `cli:actionResult`
`deleteRun` `refused` and is asked again with `force`). Without `deleteRun`
the server still refuses an orchestrator. Other clients hear
`orchestration:run` `deleted` and the tab list. Every card with a
**Delete permanently** (an idle session, a run whose orchestrator is not
running) has a **Select** box on that row; with the toolbar's Select all,
**Remove selected (N)** sends `cli:deleteSavedSessions { ids, runIds }` after
one confirm: each id goes through the single-row delete (`deleteSavedOne` in
`src/ws/cli-handler.js`), each run id through `orchestration.deleteRun`
unforced. The answer is the refreshed `cli:savedSessions` with `deleted` /
`skipped` (a running session, an orchestrator, a worker or run needing a
confirm is skipped; use its own Delete), then `cli:deleteSavedSessionsDone
{ ok, error?, deleted, skipped }`. Until that Done the button is disabled
("Removing N…" with a spinner, the boxes of those cards disabled); the state
is module state in `public/cli.js` (survives re-renders), an error shows a
toast, and a 60 s timeout clears it and re-requests the list.
