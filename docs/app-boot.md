# The boot check (`src/apps/app-boot.js`)

The dynamic half of the app gate: `app-lint --boot` (the gate the build and
change prompts run, `_standing-rules.md`) merges its findings, rule
`boot-check`. `lint()` and the CLI without `--boot` never boot anything
(`npm test` lints the installed apps).

- `bootCheck(appDir, { settleMs = 3000, timeoutMs = 15000 })` forks
  `app-boot.js --run` in its own process group and SIGKILLs the group at
  `timeoutMs`. An app's `routes.js` never mounts in the calling process.
  The bridge method and `ctx.browser.bootCheck` (absent in the standalone
  profile: a runner never holds admin DB credentials) pin the app dir; at most 2
  checks run at once per process. Horst lane: `never`.
- The child mounts `routes.js` as `mountRoutes` does, on a loopback port,
  with the real ctx shape (`capabilities.buildCtx`). Every member is inert
  except `settings` (in memory), `capabilities` and the db members. The db
  members use `vc_bootcheck_<time36>_<hex>` on the platform MariaDB. That
  schema is created on first use and dropped in `finally`. After a kill, a
  `--drop` child drops it. Every run sweeps the ones older than 10 minutes.
  Admin credentials come only from `VC_BOOTCHECK_DB` (tests),
  `VC_BOOTCHECK_DB_CONFIG`, `<appsDir>/.db-config.json` or
  `VISTACLAIR_APPS_DIR`, read-only. None found → the warn
  `schema not checked`.
- The child loads a fake dashboard page holding
  `<iframe data-app-iframe src="/apps/<name>/">`, using app-browser's
  `launchBrowser` with `--host-resolver-rules=MAP * ~NOTFOUND`. Request
  interception serves `/pro/*` from `platform/public` (`/pro/vc.js` through
  `src/vc-bundle.js`, the router's bundler) and forwards `/apps/<name>/*` to
  the child's router. Every other request is aborted, with a warn. The fake
  parent answers the runtime's postMessage Bridge from a fixed fake table
  and rejects every other method as `not available in the boot check`.
  Unknown methods get the real error.
- Opt-out: manifest `bootCheck` (owned by `capabilities/browser.js`).
- Fixtures: `platform/test/boot-fixtures/`, `platform/test/app-boot.test.js`
  (DB cases on `mariadb-scratch.js`).

## Findings

All carry rule `boot-check` and app-lint's shape
`{ level, rule, file, line, message }`.

- **error**:
  - an uncaught exception or unhandled rejection in the app frame, during
    load and for `settleMs` after `DOMContentLoaded`. The message is tagged
    `(load|settle, +N s)`. The location is the first `/apps/<name>/` stack
    frame; a rejected `Bridge.call` gets the caller's frames appended;
  - a script or stylesheet answering 404, located at the referencing line;
  - `ctx.ensureSchema` failing ("statement i of n"), located at the call site;
  - `routes.js` failing to load, or its setup throwing (an async setup is
    awaited up to 5 s);
  - an `/apps/<name>/` response of 5xx;
  - the page not loading in time, or the run being killed at `timeoutMs`.
- **warn**: `schema not checked: <why>`, an external request blocked, an app
  without `public/index.html`, `boot check skipped by manifest: <reason>`.
- **not findings**: the two ResizeObserver loop messages (`app-runtime.js`
  does not filter them; the check does), and anything carrying
  `not available in the boot check`.

## Not built

- No check of an own-process app's runner. Its `routes.js` is mounted with
  the dashboard ctx shape.
- No WebSocket or SSE traffic. SSE answers its headers only.
