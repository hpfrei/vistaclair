# The Apps view (dashboard, `public/apps.js`)

The All Apps tab is one table, rendered entirely from server state
(`app:list`, `app:grid:meta`, tools, change requests, extras, fleet, deps);
a reload loses nothing. Only collapse and sort are client-side, in
`localStorage['vc.apps.view']`.

## Layout

- **Tab strip** (`#appsTabStrip`): All Apps (a fixed button), then the open
  tabs. The open tabs are a core `TabHost` of kind `apps` (docs/desks.md
  in core): key = the app name, root = the app panel (built once, an iframe
  inside), so a tab has the shared right-click menu with **Move to desk ▸** and
  can be a window on a Desk (the iframe reloads once per move unless the
  browser has `moveBefore`). Apps Guide (`_help`) and Tools (`_tools`) are host
  tabs with `canMove` false. `reopen(name)` opens the tab and starts the app,
  so a desk placeholder's Reopen works; a full-screen app has no tab. All
  per-app DOM updates (`app:started` / `app:stopped` iframe src, pills, power
  button, placeholder) go through `panelOf(name)`, never a query on
  `#apps-content`. Platform Setup is not in this strip: it has its own header
  tab (next section).
- **App and change session on one desk** (`public/app-desk-pairing.js`, a
  platform client module after `apps.js`; the desk API is generic, in
  `docs/desks.md` / `docs/desks-store.md`). When an app's tab (`apps` host)
  and a CLI session that changes it (the `cli` host's `meta(key).settings.changeApp`,
  the launcher's stamp on change and build sessions, not on a tools edit)
  are both open and desks are on (not a phone), it calls
  `desks.autoPlace(<app name>, [app tab, CLI tab])`: the desk named exactly
  like the app is reused or created, both tabs move there and it is tiled.
  - Triggers: the second of the pair opening (the registry's `add`, `rekey`,
    `register` and `desks` events), or both already open on page load for a
    pair never placed. A CLI under a temporary `tab:` key waits for its
    `rekey`. Several change CLIs of one app all join that desk.
  - Once only: the server records each placed pair (`placed` in
    `data/desks.json`), so Return here or a move to another desk is never
    undone, a second dashboard does not make a second desk, and a reload
    does not repeat it.
  - The view switches to Desks only for this browser's own action:
    `openApp` and `openCli` call `appDeskPairing.userOpened(name)`
    (valid 10 minutes, consumed by the placement). Not on page load, not for
    another client's launch.
  - Tests: `platform/test/app-desk-pairing.test.js`.
- **Strip** (`renderStrip`): fleet readout, search (`/`), the group filter
  (All · Attention · Running · Stopped · Standalone, with counts), Tools,
  Ports, Spend, ?, + New app. The protection pill and its modal sit in the dashboard header
  (`docs/spend.md` "Dashboard").
- **Table** (`renderTable`): Horst pinned on top (`#horstCardStatus`, filled
  by `horstModule.fillCardStatus`), then groups by `groupOf(app)`:

| Group | Apps |
|---|---|
| Attention | failed, crashed, autostart stopped, needs restart; also the account-health banner and the Runtime errors list |
| Running | running or starting |
| Stopped | the rest |
| Standalone | `standalone: true` (pm2) |

  Empty groups are hidden; headers show the count (`shown / total` while
  searching) and collapse on click. The bottom row is "describe an app".

## The Setup tab (`public/setup-tab.js`, content in `public/apps.js`)

Platform Setup configures the whole platform (System / DB, Health, Extras,
Remote, Drucker, Google, Email, Telegram, WhatsApp, Cron, Tools & Access, AI
Config, Memory), so it is a top-level header tab, **Setup**, right after
**Horst**, not part of the Apps view.

- **Host** (`setup-tab.js`, a platform client module after `apps.js` and
  `horst-tab.js`; core knows nothing of it): the header tab, the empty
  `#view-setup`, a Setup item in the phone "More" sheet (the header tabs are
  hidden on a phone), the `registerView('setup')` callback and the tab click.
  Core's `switchView` shows the view generically.
- **Content** (`buildSetup` in `apps.js`): the left nav
  (`.setup-nav-item[data-tab]`) and the panes, filling the view; narrower than
  720px the nav collapses to a strip on top. `appsModule.showSetup(pane)` (every
  caller, e.g. the account-health banner) builds if needed, selects the pane and
  switches to the view. `?setup=<pane>` in the dashboard URL does the same once
  (`openSetupDeepLink`; the publish wizard links a slave's `?setup=extras`).
- **Kept view**: built once; leaving and coming back keeps the pane and what
  was typed. It is rebuilt on the next entry (same pane) only when what it was
  built from changed (`setupSignature`: db connection, account issue count),
  and after Disconnect. No close button, timers or document listeners; panes
  load their state from the server when selected (GUI-reload safe).
  `ensureSetup()` runs on every entry; the tab click first asks
  `openSetupFromTab()` for the issue pane.
- **Tab status** (`patchSetupBtn`, on every `refreshGrid`): dot warn on account
  issues or a missing / lapsed Unity licence (`unityLicenceAttention`, from the
  extras rows sent on connect), ok when the db is connected, blinking while
  accounts are checked; issue badge; a click opens the Health pane on account
  issues, else Extras for the licence, else the pane it was on. The Drucker pane
  (`printSetup`, `docs/print.md`) sits under Remote.
- **Email pane** (`#setupPane-email`): one accounts table, one row per
  account, merged from `app:setup:emailList` (the IMAP/SMTP vault: login test,
  Test / Edit / Remove) and `app:setup:emailEngineStatus` (sync status, last
  sync, depth, reply signature, AI-managed, Enable / Sync Now); an account
  known to only one source still gets a row without the other half's cells and
  actions. The engine vector is one line above the table. **Add account**
  (next to the title) and **Edit** open one modal (`openEmailModal`, built per
  open, at most one; Escape / backdrop / × close it; a save error stays in it,
  success shows ✓ Saved, closes it and the server's `emailList` refreshes the
  table). The modal is a form group (below).
- **Sessions pane** (`#setupPane-sessions`, AI group): the session settings of
  `prefs:sessions:get` (`docs/session-limits.md`) as one table, Setting | Value:
  a row per key of `settings`; the rows come from the answer, not a key list, so a new key appears
  by itself (`sessions-pane.js`: `rowsOf`, with a label table that falls back to
  the key name; a boolean is a checkbox, a number a number input). A checkbox is a
  live apply (kind 1 below); a number or text row is a one-field form group (kind 2:
  its own Save, Enter saves, "Unsaved changes" from the first keystroke). Both send
  `prefs:sessions:set { key, value, reqId }`; ✓ Saved on the `ack: { reqId }` of the
  `prefs:sessions` broadcast; `prefs:sessions:error { reqId, error }` shows the
  server's rule text at the field (a checkbox reverts, a typed value stays marked).
  A broadcast leaves an unsaved edit alone, and a rebuild of the table keeps it. The script is
  loaded on first use of the pane; `test/session-prefs-pane.test.js`. The platform's
  own replacements for the user's Claude Code settings are rows here (Context cap,
  Spawn-depth guard, API timeout, Effort; `docs/session-limits.md`): each persists
  server-side and applies to sessions and AI calls started afterwards. "Orchestrator
  refresh at (%)" (`orchRefreshAt`, 50 to 90, default 80) is the % of the compaction
  point at which an orchestrator is refreshed; always below auto-compaction, and it
  applies to running orchestrators at their next check.
- Tests: `platform/test/apps-tabs.test.js`, `platform/test/setup-email.test.js`,
  `platform/test/setup-feedback.test.js`.

### Saving settings

One way to change a setting on every Setup pane, and it is always clear that
it was saved: **✓ Saved appears only after the server confirmed it.** All
feedback goes through `setupFeedback(target, 'saving' | 'saved' | 'error' |
'dirty' | 'clear', msg)` in `public/apps.js` (target: an element, an id or a
`data-fb-key`; `setupFbSpan(key)` + `setupFbRestore(root)` keep the last
result across a re-render; also `appsModule.setup.*` for `publish.js`).

| Kind | Controls | Behaviour |
|---|---|---|
| 1 live-apply | a toggle, select or dial of one value (default model, media-default selects and picker, maintenance on/off, Restricted, email Enable / depth, cron Enable, remote-session switches, the dependency Warn / Enforce switch) | applies on change, no Save button; Saving… next to it, then ✓ Saved on the ack; on an error or no ack in 15 s a red message and the control goes back to the server value (`setupNewReq`, `setupSetSetting`, `setupKeyedStart`) |
| 2 form group | every typed value (text, number, secret) and every several-field form (the Sessions number / text rows, the media-default number / text fields of a row (its own Save), DB connection, OAuth client, bot / account tokens, public URL, provider keys, memory tuning, Drucker, signature / AI-managed mailbox, calendar selection, the Email modal, the Unity serial) | `setupFormGroup(id, { fields, save, status, send, validate })`: Save is disabled until a field changed; "Unsaved changes" while dirty; Saving…, then ✓ Saved after the ack and the group is clean again; on an error the message stays at the group and the values stay dirty. Leaving the pane (nav item) or the Setup tab (`setup-tab.js`, capture listener) with a dirty group asks once, then discards; a reload warns (`beforeunload`) |
| 4 action | Test, Install, Sign in, Sync now, Claim, Run, Remove, the AI assistant | not a setting: a button with its own progress / result line, same helper and colours. A removal or action answered by a typed reply (Remove key, the Unity serial, slave Re-send / Disable) starts `setupGuard(target, msg)`: Saving… now, the reply's own feedback settles it, an error after 15 s or on `app:error` (`appsModule.setup.guard`) |

One rule for every pane: **a single switch applies at once, a typed value is saved explicitly.**
The Save button is `setup-btn setup-btn-primary`, disabled while clean; Enter in a one-line
field of a form group saves (`setupFormGroup`, one place). **One placement:** the `setup-status`
slot (a `<div class="setup-status">`, or `setupFbSlot(key)` in re-rendered markup) sits directly
above a `setup-btn-row` made by `setupSaveRow(saveHtml, leftHtml)`: the form's own secondary
actions (Test, Remove, Disconnect…) on the left, a spacer, Save last on the right. Every saving
form uses it: DB, Google OAuth, calendar selection, Telegram (control bot, per-app bot, public
URL), WhatsApp, provider keys, Memory tuning, Drucker, email signature / AI-managed mailbox /
account modal, the Unity serial, the media-default rows and the Sessions rows. Only a live-apply
switch (kind 1) keeps its inline `setupFbSpan` next to the control, and an action button (kind 4)
its own result line. Same Saving… / ✓ Saved / red message with the server's rule text everywhere.
`platform/test/setup-feedback.test.js` "one placement" checks it over the rendered markup.

- **Server ack.** `app:settings:set` carries a `reqId`; the server echoes it as
  `ack: { reqId, key }` on its `app:settings` broadcast, or replies
  `app:settings:error { reqId, error }`. `app:peer:remoteSessions` does the same
  on `app:peer:slaveStatus` / `app:peer:remoteSessionsError`. Every other save
  already has a typed reply (`…SetResult`, `app:db:status`, `app:print:state`,
  `app:<key>Key { saved }`) or a status broadcast that shows the stored value
  (email engine, calendar, cron, peer list); that reply is the ack. A bare
  `app:error` fails every save in flight (`setupFailPending`).
- **Server truth.** After a save, and on every broadcast (another browser,
  Horst, a card approval), a pane shows server state again: a clean group or a
  live control takes the new value and briefly highlights
  (`setup-changed-remote`); a dirty group is left alone (a re-render of the
  email, Drucker and extras panes puts the half-typed values back).
- **Not forms.** Where a control does not fit: the media-default model picker
  (a live apply through the picker), a secret never comes back from the server
  (a saved key shows "set", Remove is its own action), and the DB form stays
  enabled while no database is connected (`forceDirty`).
- Not built: creating the mailbox on a fleet slave's self-hosted mail server
  from Setup → Email.

## Columns

lamp · **App** (description as tooltip; badges: gate site, independent, tools,
toolchains, change requests, git) · Runtime · Status (`renderCardTele`
plus "restart needed") · **Disk** · **DB** · **Spend** (`spendAdmin.tile`) ·
**Errors** (`_errors`) · **Ports** (`portsCell`, `docs/apps-ports.md`) · Slaves · Actions · ⚙. Bold columns sort within each
group (name ascending first, metrics biggest first, third click resets).

- **Ports**: chips per app (`:8352 app`, `:8443–8447 own`) with a state dot; a click
  opens the Ports view (`openPorts`), the strip's "Ports" button too. `docs/apps-ports.md`.
  The column and an open Access card follow own servers and sites starting / stopping on their own
  (`app:waysin:changed`, `docs/apps-ports.md` "Live updates"); no reload.
- **Slaves** (`renderSlaveCell`, master only): one dot per fleet peer from
  `remoteInfo` — green current, amber behind / job failed / unhealthy, hollow
  not published, dim peer offline. Hover `showRemoteTip`, click
  `publishModule.showPublish`. `patchRemoteChips` re-renders the cells on
  `app:fleet:state`.
- **Actions** (`renderRowActions`): fixed slots Start/Stop · Open · Change ·
  Publish; a slot that does not apply is disabled, never removed. Failed or
  crashed rows show Logs + Restart in the first slot. Stop goes through
  `stopAppConfirm`, which names the app-deps consumers and exposed tools
  before `app:stop`. Publish only opens the publish modal.
- **⚙** calls `openAppSettings(name)` (below). The tools and git badges,
  the Spend cell and the Errors / Logs entries open it on their tab.

Row click opens the app (`openApp`); every control in a row stops the click.

## App settings (⚙)

`openAppSettings(name, tab?)`: one `vc-console cfg settings` overlay per app.
Header: lamp, status line (`renderCardTele`), runtime; quick actions
Start / Stop / Restart (Restart alone when failed), Open, ⤢ full screen,
Change. A banner shows "restart needed" (with Restart) and a start failure.
The former per-app modals render **into** the tab, never on top of it.

| Tab | Content / actions |
|---|---|
| Overview | disk (→ Open directory), database, spend today (→ Spend), runtime errors (→ Logs); description, edited in place (`app:updateDesc`); Tools · APP.md · Logs · Open directory · Open full screen; the tools list |
| ↳ Tools | the tools view (`toolsViewHtml` / `wireToolsView`): exposure, schema, Test, Edit, + Add New Tool |
| ↳ APP.md | Monaco editor (textarea fallback), Save, Create / Recreate with AI |
| ↳ Logs | server output (`app:logs`), Refresh; reloads when the run state changes |
| Access & limits | `mountAccess` (one tab, replaces Config and Spend & permissions): the **summary card**, then **Sign-in methods**, **Limits**, and a folded **Advanced**; see below |
| Git | branch, changes, ahead / behind; Commit (AI), Push, Refresh |
| Remote | per slave: channel, commit, behind, health, last job; Publish… and History & rollback render inline (`publishModule.showPublish` / `showHistory` with `{ mount, onExit }`). On a slave it says publishing runs on the master |
| Danger | Rename (the guided rename, inline) and Delete (its confirmation, inline) |

- **Opening tab**: the one asked for (a stored or requested `config` / `spend`
  maps to `access`), else the issue (failed → Logs, restart needed or spend
  locked → Access & limits, a slave behind → Remote), else the
  last tab of this browser session (`sessionStorage['vc.appSettings.tab']`),
  else Overview.
- **Live**: `refreshGrid` and `patchRemoteChips` call `settingsRefresh()`:
  header, banner and rail dots always; Overview, Git, Remote, Logs and Tools
  re-render in place; editors (Access & limits, APP.md, an open publish or
  rename flow) are left alone. It closes when the app disappears.
- `showAppActions`, `showTools`, `showLogs`, `showAppMd`, `showGitModal` and
  `editDescription` are aliases that open the matching tab.

### Access & limits (`mountAccess`, data from `app:spend:get` → `app:spend:app`)

State comes from the server on mount and after every save, so a reload loses
nothing; a dirty form is redrawn only after Discard or a save ack.

- **Summary card** (read-only, `access-card.js` `summaryCard`, plain words):
  *Ways in*, every door in order: **Dashboard: you only (always, full
  access)**; each site ("Website main on port 8347 (public)"; a gate site adds
  ", gate on: the app's pages and API for people who sign in (Telegram,
  email)" from `auth` and shows its URL `https://<domain>/`); the app's bots
  (Telegram, WhatsApp); and **Own server on ports 8443–8447 — run by the app
  itself; the platform does not control who connects**, found by
  `app-listeners.js`: a read-only
  `/proc` scan (processes whose cwd or command line is inside the app
  directory, their LISTEN sockets from `/proc/net/tcp{,6}`; the platform's own
  pid and declared site ports left out; cached 15 s, 250 ms budget, Linux
  only, else the line is absent; no manifest key). *What their AI may do*
  (`aiExternal` in plain words, "text only" when none; "No outside users reach
  this app's AI through the platform (only you)" when there is no site and no
  bot; "not limited: this app is Local" when an outside door exists but the
  app is not protected), *Protection* (Local / Deployed, a
  control `Server default (currently X) | Local | Deployed` →
  `app:spend:appMode`, one line why from `forApp().source`), and *Licences:
  uses licencing* only when a non-revoked app-deps edge of this app on
  `licencing` exists (nothing is invented). A help line closes the card:
  limits and the AI restriction apply only to the platform's ways in.
- **Sign-in methods**: the Telegram / WhatsApp / Email switches and the
  verification sender, shown only when the app has a gate site (`hasGateSite`);
  without one a hint says outsiders cannot sign in and names the doors
  (sites, bots, own server). Save → `app:setConfig` (`auth`, `senderEmail`;
  there is no access or domain key). Domains, nginx text and Check live only
  in the Sites tab and the Ports view.
- **Limits**: ONE profile: Unlimited / Metered / Locked / Custom, "in force
  now", app / per-user / unattributed caps, calls per minute →
  `app:spend:set { name, policy: { profile } }`. `spendAdmin.mountPolicy(name,
  body, { embedded, advanced, onApp })` owns the draft and save; the Spend
  overview's row opens this tab (`showPolicy` / `openFor`).
- **Advanced** (fold): autostart, Full screen, Independent, per-user overrides, storage cap, alerts, the permissions
  grid, the ledger breakdown, and the **manifest** read-only
  (`groupManifest`: Ways in / AI for outside users / Websites / Tools /
  Scheduled jobs / Other, "Show raw JSON" via `app:readFile`, no editing) with
  **Change with AI** (opens the app's change session, `openCli`).
- The unit-price (cost) sheet lives only in the Spend overview. Tests:
  `platform/test/cogwheel-simplify.test.js`.
