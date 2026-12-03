# Ports: every port the apps on this host use

Two surfaces over one data call, in the dashboard's Apps view (`public/apps.js`; markup helpers in
`public/apps-ports.js`, tested by `test/ports-overview.test.js`):

- the **Ports column** of the apps table;
- the **Ports view**, a modal opened by the strip's "⇆ Ports" button, a port chip in the column, or
  `appsModule.openPorts(app?)` (the app's rows are marked).

Both show this host only. On a fleet slave the owner sets ports in the slave's own dashboard;
editing a slave from the master is not built.

## Data

| Piece | Duty |
|---|---|
| `src/apps/ports-overview.js` `overview()` | `{ host, rows, reserved, at }`: read-only, derived, nothing stored |
| WS `app:ports:list` → `app:ports` | the one call (index.js). Owner-only like every `app:*` message; it is in `horst-completeness` READONLY (no kind) |
| `src/apps/app-listeners.js` `forAll` | one `/proc` pass for all apps, cached 15 s, 250 ms budget: it never blocks a reply |

A row: `{ app, kind: 'site' | 'own', site, port, bind, domain, state, gate, autostart, error }`.

- **site**: every declared site, from `sites.list` (the host record `.sites.json` over the manifest
  defaults, plus the run state `running / starting / backoff / crashed / error / stopped`).
- **own**: ports an app's own processes listen on (see `app-listeners.js`; the same detection as
  the "Own server on ports …" line of Access & limits). A site's port is never listed twice. State is
  `running`, bind `127.0.0.1` (this machine only) or `0.0.0.0`, no domain.

The client asks on `app:list`, after a save, and on every `app:waysin:changed` (below).

## Live updates

One mechanism serves the column, the view and the cogwheel's Access card (`src/apps/ways-in-watch.js`):

- The client sends `app:waysin:watch { on }` while something shows ports (the grid, the Ports view
  or a cogwheel; page hidden = off; re-sent on every `app:list`, so a reconnect watches again).
- While at least one client watches, the server takes a fresh scan every 5 s (the overview rows
  per app: kind, site, port, bind, domain, state, gate; `app-listeners.invalidate()` first) and
  after an `app:site` broadcast (400 ms later). With no watcher nothing is scanned and the timer
  is stopped; a closing socket unwatches.
- A difference from the last scan broadcasts `app:waysin:changed { apps, cards, at }` (`cards`:
  the fresh summary card of each changed app). The first scan of a new watch is the baseline.
- The client re-asks `app:ports:list` and the open Access & limits tab swaps in its card (only
  the card: an unsaved draft is untouched).
State is server-side; a reloaded page watches again and loads as before.

## Column

One chip per item: website ports with the site name, own ports as ranges marked `own`, e.g.
`● :8352 app` `● :8443–8447 own`. The dot is the state (green running, amber starting / backoff,
red crashed / error, grey stopped). The tooltip names kind, gate, bind, domain, state and the last
error. Empty when the app has no port. A click opens the Ports view on that app.

## View

One row per port: app, kind (`website <site>` + `gate on/off`, or `own server`), port, bind,
domain, state, and a link: **Sites ↗** opens the app's settings at its Sites tab, **Settings ↗**
(own server) at Access & limits.

- **Website rows** edit port, bind and domain inline. Save sends `app:site:settings`
  (`sites.ownerAction` → `hostSettings`, `docs/sites.md`), so the same checks apply: a valid port,
  free of every other site and of 3456 / 3457, a bare hostname, and a running site restarts on a
  changed port or bind. The engine's error text is shown under the row; "Saved." otherwise.
  Only changed fields are sent (`patchOf`).
- **Own-server rows** are read-only; the app controls them.
- A row with a focused input is not re-rendered under the owner's hands.
