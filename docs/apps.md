# Apps: shape, runtimes, who reaches an app, build sessions

## One app shape, two runtimes

`routes.js + public/ + manifest.json`, resolved by `appRuntime(name)` in
`app-manager.js` (`runtime` on the live entry is the truth; `type` is legacy):

- **in-process** (default): `routes.js` is `require()`d inside the dashboard's
  trust boundary. It can read `process.env` (including `AUTH_TOKEN` and provider
  keys), block the event loop, and a throw during router setup can affect the
  host. The bridge API is the sandboxed capability surface; the `require()`
  itself is not sandboxed.
- **own-process** (`"runtime": "own-process"`): the SAME routes.js contract,
  hosted by a dashboard-managed `app-runner.js` child on an ephemeral loopback
  port, reverse-proxied at `/apps/<name>`. Crash/blocking containment, no
  in-dashboard code execution, restricted standalone ctx (no googleAuth /
  emailAccounts / calendar / cross-app tools / governance / horst / bus
  `subscribe`). NOT a secrets sandbox: the runner dotenv-loads core's `.env`.
  No auto-respawn — a crash records one `process` failure in app-guard.
  pm2-managed standalone apps (`"standalone": true`) are own-process too, just
  externally managed (`startApp` refuses them).

**Secrets.** `ctx.secrets` (`get(key)` → value or `null`, `set`, `delete`, `has`,
`names()`; `capabilities/secrets.js`) and the Bridge `secrets.get/set` are one store:
`<appDir>/.secrets.enc` through core's `secretStore`, bound to the app's own dir when the
ctx is built, so another app's secrets cannot be named. Present in routes.js of both runtimes
and in every job, cron handler and child run routes.js starts; absent from a site runner
(`sites.md`, "No secrets"). Horst has no facet: he never reads a secret. Values are never
logged or put in an error message by the platform.

**Stopping.** A dashboard tab is only a view: closing it ends nothing, the app
may be open in another browser or doing its own work. An app stops through
its row in the Apps table or its top bar (`app:stop` — also ends its `cli.edit` /
`cli.workspace` sessions and spawned helpers), Horst's approval-gated
`app.stop`, a peer deploy/import/rollback, delete, rename, or server shutdown.
An open tab whose app stopped stays open and offers Start.

A virtual display or a long-lived helper process is something an app *does*
(Bridge `spawn.*`, the gui-mode extra), not something an app *is*.
`exec`/`spawn` use `shell: true` with app-provided commands; `http.fetch` is
SSRF-guarded (blocks private/loopback addresses).

**Failures** outside a request are recorded and attributed by `app-guard.js`
(`record` / `run` / `attempt`); it feeds `getAppStatus().errors`,
`list()._errors`, the dashboard (`app:runtimeError`, `app:crashloop`) and the
`app:error` / `app:crashloop` senses. A crash loop runs the `app-triage` rule
action: an agenda observation plus an `app.restart` proposal at its dial.
It also records start failures (`startApp`'s catch, surface `start`; the
own-process exit handler, `phase: 'start'`; a throwing `routes.setup`) and
browser errors from app iframes (`app:clientError` from `reportError` in
`public/apps.js`, surface `browser`). One error object is recorded once.

**The error log** (`app-errors.js`, the store half of that same duty). Every
`record` also lands in a persisted per-app log, `<dataHome>/app-errors/<app>.json`
(in memory only when the platform did not `init` it), written coalesced and
atomically. One row per distinct (source, kind, message, location, method, path);
a repeat bumps `count` / `lastAt`. At most 200 rows per app (least recently seen
goes first), none older than 7 days. Entry: `{ source: 'browser'|'server', kind,
message, location ('file:line:col'), stack, method?, path?, status?, job?, count,
firstAt, lastAt }`. Feeds:

| source | what | where it comes from |
|---|---|---|
| browser | window `error` and `unhandledrejection` (kind `error` / `unhandledrejection`), location `public/x.js:27:9`, stack; a repeat of a card the dashboard already shows only bumps `count` | `app-runtime.js` → `app:clientError` (`app/index.js`) |
| server | `route` (an error reaching the router's error middleware, or any response with status ≥ 500 — `routeWatcher`), `job` (a failed job run, `job` = its name), `setup` / `start` / `process`, `tool`, and the other attributed surfaces | `app-guard.record`; `routeWatcher` in `app-manager.mountRoutes` |
| server | `schema` — a failed `ctx.ensureSchema` | `capabilities/db.js` |

Redaction before storing (`redact`): every `process.env` value of 12+ chars (6+
for names that look secret; paths and shell/locale variables are skipped), the
app's stored secrets, `Authorization` / `Cookie` / `x-goog-api-key` header
values, `Bearer …`, and `key=` / `token=` / `secret=` / `password=` style query
values become `[redacted]`. Readers: Bridge `events.errors` (the page), the
sidecar `.vistaclair/errors.json` (rewritten at every launch, `sessions.md`) and
`node platform/scripts/app-errors.js <appDir>` (reads the file, no server).
Not built: `console.error` / `console.warn` capture (no existing hook), uncaught
exceptions and unhandled rejections outside an attributed call, an own-process
app's HTTP failures (only its exits are recorded).

| Header alert (`toast:push`, level `error`, sender = app) | Coalescing |
|---|---|
| **Start failed** | one per app per `ALERT_EVERY_MS` (60 s) |
| **Runtime error** (with the running count) | one per app per `ALERT_EVERY_MS` |
| **Crash loop** | one per cooling window; silences the two above meanwhile |

The Apps table keeps the start-failed state on the app's row and the Runtime
errors list in its Attention group (detail, Dismiss, Clear all); neither
offers an AI fix. The table itself is `docs/apps-view.md`.

**Sites.** Besides its dashboard part, an app may declare `sites`: public web servers in
their own processes on their own ports, children of the dashboard (`sites.md`). Stopping the
app leaves its sites running unless the owner picks "Stop sites too".

## GUI-reload resilience (every feature)

Long-running operations persist their status server-side (`ctx.jobs`), are
re-queried on reload, show intermediate states, and deliver their result when
the GUI reconnects. A reload must never orphan an operation.

## Cron

`platform.cron.*` and the per-app `cron.*` bridge methods share the one
persistent scheduler in `platform-cron.js`. Per-app jobs carry `appName`,
survive restarts, emit `cron:result` as an `app:bridge:event` routed to the
app's iframe, and are removed when the app is deleted (not on stop).
`ctx.platform.cron` (routes.js, in-process only) is the server-side face:
`app-api` jobs against the caller's own endpoints, owned by the caller,
idempotent by `name` so `setup` registers them on every mount.

**Cron credentials.** App code never sees core's `AUTH_TOKEN`
(`x-vistaclair-internal`). An `app-api` job for an in-process app goes through
the dashboard, whose gate accepts the internal header; the `/apps` dispatcher
(`index.js` `appsDispatcher`) resolves the owner decision first
(`internal-headers.js` `markOwner` → `req._vcOwner`, read by
`ctx.identity.resolve` / app-auth `via:'owner'` / spend attribution), then
strips every `x-vistaclair-*` header, so the guard and `/api/cron/*` routes
(e.g. gymihorst `/api/cron/nudges`) keep resolving cron as owner. An
own-process child is called directly and gets only its per-app cron signature:
a random secret per spawn (`app-manager.getCronSecret`, env
`VISTACLAIR_CRON_SECRET`; a standalone runner publishes its own as `cronSecret`
in `.standalone.json`). `app-runner.js` resolves a request carrying
`x-vistaclair-cron-sig` as owner of that one app, then strips all
`x-vistaclair-*` headers. `proxyToApp` strips them from every proxied request. Core's global JSON/urlencoded
parsers drain the body first; `proxyToApp` then replays `req.rawBody` with a
matching `Content-Length` (same as the `/s/` byte-proxy) rather than piping the
spent stream.
A CLI tab calling `/apps/<name>/api/...` with the internal header resolves as
owner in-process (my-blog's save flow); an own-process app gets no owner
credential from the proxy (it never did: cookies and `authorization` are
dropped there too).

## The platform bus (app view)

`ctx.events.emit` publishes onto the one event bus (`bus.md`, "The platform
bus"); `ctx.events.subscribe` (routes.js, not in own-process) and `Bridge.bus`
(iframe, every runtime) receive; `ctx.events.history` / `events.history` read
the log. Fire-and-forget only — an answer from another app is
`ctx.tools.call` on one of its `expose: 'apps'` tools. `manifest.events`
declares `emits` (declared at `startApp`) and `listens` (documentation).
`ctx.events.declare` writes its kinds straight into `manifest.events.emits`
at mount (in-process apps only — the own-process runner has no manifest
writer, and the bus catalog holds their kinds), so the manifest is true
without anyone running a script; `infer:capabilities --write` fills both
fields from the code and `--check` reports what it would change. app-lint
rule 17 makes an emitted-but-undeclared kind an error. App-facing detail:
`_api-reference.md`, "The platform bus".

app-lint rule `appdoc-size`: an `APP_<TOPIC>.md` in the app root over 50 KB
is a warn, over 100 KB an error ("split it by topic"); `APP.md` has its own
`appmd-budget`.

`app-lint --boot` adds the headless boot check (rule `boot-check`, `app-boot.js`):
the app's page with the real runtime and its `routes.js` on a throwaway schema,
in a child process (`app-boot.md`).

An app's `ctx.aiPrompt` / `ai.prompt` call gets no tools unless it lists them in
`allowedTools` (omitted = `[]`); see `docs/capabilities.md`.

## Who reaches an app

The dashboard origin serves the platform owner only: core's cookie gate covers
every `/apps/*` path, and no app path is exempt (`AUTH_EXEMPT_PATHS` /
`AUTH_EXEMPT_PATTERNS` in `platform/index.js`). There are no private / users / open
tiers, no
root redirect for strangers and no manifest key that opens a dashboard path.
`index.js` refuses any dot-segment request under `/apps` before dispatch.
Outsiders reach an app through exactly these doors:

| Door | What it is | Doc |
|---|---|---|
| **Dashboard** | the owner, always, full access | this file |
| **Site** | the app's own port / domain; a **gate site** (`pages` + `gate: true`) serves the app's pages and `/api/app/**` to outsiders | `sites.md`, `sites-gate.md` |
| **Bot** | Telegram / WhatsApp webhooks of the app's bots | `telegram-control.md` |
| **Own server** | a listener the app runs itself | `apps-ports.md` |

What stays reachable on the dashboard origin without the owner cookie is never
an app page: the bot webhooks (`/pro/telegram/*`, `/pro/whatsapp/*`),
`/pro/calendar/webhook`, `/pro/auth/google/callback`, `/api/peer/*` and the peer
channel upgrade, the owner's Mini Apps (`/pro/tg-session`, `/pro/vista`,
`/pro/tg-common`, plus the read-only `/pro/proposal-cards.js`,
`/pro/marked.min.js`, `/pro/purify.min.js`), minted MCP broker sessions
(`/pro/mcp/s/<id>`), and core's login routes, `/api/ping` and PWA icons. The
byte-proxy `/s/<app>/<site>/` is the owner's preview, behind the same gate.

A manifest `auth` block (`telegram` / `whatsapp` / `email`) names the sign-in
methods a gate site offers; without a gate site outsiders cannot sign in
(app-lint warns `gate-site`). app-auth runs behind the gate; its default-deny
guard exempts `/api/auth/*` and `/api/app/pub/*` only, so `/api/app/pub/*` is
the anonymous convention. Session tokens carry their channel
(`issueSession(id, { via })`). Manifest keys that asked to open a dashboard path (a
public part of `surfaces`, `public`, `publicHome`, `entry`, public
routes of `auth`) and an app-level `domain` are ignored; app-lint warns
`obsolete-key`. A domain belongs to a site. The
app settings' Access & limits section is `apps-view.md`; `display: fullscreen`
is presentation only. Tests: `platform/test/surfaces.test.js` (owner-only
dashboard), `platform/test/gate-site-surfaces.test.js`.

**External access and AI.** The rule is simple: **owner = the dashboard, the
Bridge and the owner's Mini Apps; outsider = anything that arrived through a
site (a gate or a `site.call`) or a bot.** On a protected app
(`deployment-mode.protectedFor`: host deployed + enforce on, or the owner's
per-app override `deployed`; docs/spend.md "Protected apps"), work done for an
outsider, or a job started from one, is external
(`spend-context.audience()`): its `ctx.aiPrompt` gets only the tools the
manifest's `aiExternal` declares (none = text only), no shell without the
owner's `external-shell` grant, writes only under `.data/` (and declared
`workspaces/` roots), and never `ctx.horst.chat`, `ctx.governance.decide` /
`update`, change requests or any session. The owner, Horst and the app's own
cron / boot / background jobs keep full power, and so does every audience of an
app that is not protected. The ceiling covers AI runs only; app code calling
tools is the developer's. Details: `docs/ai-read-scope.md`.

**Response headers** (`src/apps/app-headers.js`, mounted first under `/apps` in
`index.js`): an app shares the dashboard's origin, so every `/apps/*` response
(in-process router, `proxyToApp`, static, error pages) drops any `Set-Cookie`
named exactly `sid` or `token` (core's owner auth cookies) or with an empty name
(`=sid=x`; browsers send it as `sid=x`), also on 1xx / `writeEarlyHints`
responses; other cookies pass. It gains `X-Content-Type-Options: nosniff`
unless the app set it, plus a separate `Content-Security-Policy` header beside
any CSP the app sends (never merged; browsers enforce both): `frame-ancestors
'self'; base-uri 'self'` on the dashboard, and `GATE_CSP` (`frame-ancestors
'self' https://web.telegram.org; base-uri 'self'`, `middleware({ gate: true })`)
on answers through a gate site, which Telegram's web client frames as a Mini
App. There is no broad CSP (it breaks apps); WebSocket upgrades are untouched,
and artifact downloads live under `/pro/artifacts`, keeping their own sandbox
CSP. Platform credential headers (`x-vistaclair-*`) are stripped before app
code too (see Cron credentials). Tests: `test/app-headers.test.js`.

**Served user files** (`ctx.files.serve` in `src/apps/app-files.js`; Horst's
`GET /pro/horst/api/artifacts/:id/file` uses the same `contentHeaders`): the
type is normalised (lowercase, parameters dropped, valid syntax, else
`application/octet-stream`; a text charset survives) and every response gets
`X-Content-Type-Options: nosniff`. Passive types (png, jpeg, gif, webp, avif,
bmp, ico, `audio/*`, `video/*`, pdf, `text/plain`) go inline as is; every
other type (html, svg, xml, javascript, unknown) also gets `Content-Security-Policy:
sandbox` (never `allow-same-origin`, no `allow-scripts`): still viewable, but
an opaque origin that cannot reach the dashboard. `ctx.files.saveBase64`
stores the normalised type and rejects nothing a type check could reject.
Tests: `test/security-user-content.test.js`.

**Large uploads.** `ctx.files.receive(req, { subdir, name, maxBytes, accept,
quotaBytes })` (`app-uploads.js`, the only implementation) streams a raw request
body to `<appDir>/.data/uploads/[subdir/]` through `stream.pipeline`, resumable by
offset (`X-Upload-Id` / `X-Upload-Offset` / `X-Upload-Length` headers; partials
in `.data/uploads/.partial/`, swept after 24 h). The type is sniffed from magic
numbers against `accept`; `maxBytes` (default 2 GiB) and the per-app uploads quota
(`quotaBytes`, default 20 GiB, open partials count) are refused at create.
Refusals resolve as `{ ok: false, error, code }` plus `res.status`, never throw
(Express 4 async handlers). The browser side is `window.uploadFile`
(`app-runtime.js`), which goes through `apiFetch`. Not built: a `<vc-upload>`
component, uploads through gate sites. Tests: `test/app-uploads.test.js`,
`test/upload-file-client.test.js`.

**Mini App URL.** `telegram.js` `entryUrl()` / `webAppUrl()` (`ctx.telegram.*`,
no arguments) name the app's **gate site** when it has one with a domain in this
host's `.sites.json` (`gateSite`: the first site in manifest order with `gate:
true` and a domain): `https://<domain>/<entry>` (`app.html`, else the first html
of its `pages`) and `https://<domain>/`. Without a gate site and domain both are
null (logged once per app) and the app has no Mini App; the owner previews in
the dashboard. A bot's menu button picks it up at the app's next start. Tests:
`test/gate-site-surfaces.test.js`.

## Licences

Licences are the `licencing` app's job; the platform keeps **no licence
feature**: no provider slot, no `ctx.license`, no `/api/auth/license/*`, no
`license` field in `/api/auth/me`, no 402 route gate for a manifest
`auth.license`, no licence input in the
cogwheel. An `auth.license` entry in a manifest is ignored by the platform (an
app may keep it as its own declaration; app-lint warns "auth.license is
obsolete"); `app-auth.js` still creates the nullable `accounts.license_key`
column because installed apps read and write it in their own SQL. Paid
content asks a licence app's tools by account id (an app-to-app dependency,
`docs/app-tools.md`); the cogwheel's summary card says "uses licencing" when
a non-revoked dependency edge of the app on `licencing` is recorded.
Tests: `test/cogwheel-simplify.test.js`.

## Platform extras & toolchains

The Setup → Extras components and the toolchains apps shell out to are in
`extras.md`.

## Changing and creating apps

A change or new-app request opens ONE interactive Claude Code session cwd'd to
the app directory — the launcher, the generated prompt, the `.vistaclair/`
sidecars and the read ledger are in `sessions.md`; cross-app change requests
are in `change-requests.md`.

## App tools, the MCP broker and artifacts

How app tools reach AIs outside the app — the MCP broker, the
`authorizeToolCall` choke point, tool grants for orchestration runs, and the
artifact store tools hand files out through — is in `app-tools.md` and
`tool-jobs-artifacts.md`.

## Content-Security-Policy of the client modules

The `clientModules` (`apps.js` and the files listed in `index.js`) run inside
the core dashboard page, under core's policy (`src/csp.js`): script only from
`'self'`, no inline script, no `on*=` attribute, no eval.

- Generated markup binds actions with `vcAct.attrs(event, 'path.to.fn', [args],
  { stop, prevent })`, defined at the top of `public/apps.js` (first in the
  module list, guarded by `if (window.vcAct)`): `data-vc-<event>`
  attributes and one delegated capture listener per event (click, input,
  change, mouseenter, mouseleave). Args are JSON; `{ $: 'this' | 'value' |
  'checked' | 'event' }` stands for the element, its value, its checked state
  or the event. A missing path is a no-op. `vcAct.copyText` and
  `vcAct.removeAncestor` are the two stock actions.
- `app-launcher.html` keeps its inline script (core sends no policy on `/pro`
  pages). Monaco loads from core's `/vendor/monaco-editor-*`.
- Version skew: a running server keeps the old `index.js` (module list,
  auth-exempt paths) in memory but serves `public/` from disk. A change under
  `public/` must therefore work with the previous descriptor: no new client
  module, no new exempt path, no new WS message it cannot live without
  (`test/security-csp.test.js` loads the modules in the old and the new order).
- `test/security-csp.test.js` scans `public/` for inline handlers, inline
  script, `javascript:` URLs, eval and CDN loads.
- The descriptor's `cspReady` is `true` only with `VISTACLAIR_PRO_CSP_READY=1`
  in the server's environment (restart to change). Until then core keeps the
  policy report-only while Pro is loaded.
- `/pro/*` pages are answered by the add-on router, where core sends no policy
  (`dropForAddons`); `vista/` and `tg-session/` load Telegram's WebApp SDK from
  `https://telegram.org`, which a policy there would need in `script-src`.

## Not built

- A per-app origin on the dashboard: a gate site (`sites-gate.md`) is the
  app's own origin instead.
