# AI read scope and the external ceiling

`src/apps/ai-read-scope.js`, `ai-read-scope-hook.js`, `ai-power.js`,
`ai-read-grants.js`; wired in
`ai-service.js` (`aiPrompt` resolves the power and plans, `aiPromptOnce` adds the
flags, `closeAiCall` removes the file). The audience comes from
`spend-context.js` `audience()`.

Every aiPrompt child runs with `--dangerously-skip-permissions`; the proxy's
`ai-tool-gate` only filters tool NAMES. A run granted a file tool is therefore
also bound to **paths**, so text from an outsider (mail attachment, chat upload)
cannot steer it into the server log, the secrets key, other apps or `/proc`.

## Behaviour

| | |
|---|---|
| Scoped grant | any of `Read Glob Grep LS NotebookRead Write Edit NotebookEdit` (the platform caller: also a shell tool) |
| `readRoots` | `aiPrompt({ readRoots: [abs path, …] })`, files or directories, must exist; real paths are used |
| App caller | default `[appDir]` (holds `.data`); a given root outside `appDir` is dropped unless it lies in an owner read grant (below); the reason names each dropped root |
| Platform caller (`'platform'`) | **no default**: no `readRoots` = file tools removed. Never valid: `/`, HOME or a parent, the apps dir or a parent, `/proc /sys /dev`, `~/.claude` |
| Result | `result.readScope = { tier, roots, stripped, reason }` on every scoped call, plus `readGrants` (the granted roots applied) only when one was; a `console.warn` when tools were removed |
| Not scoped | a call with no file tool (`[]`, `WebFetch`, app tools only) is exactly as before |

Callers: Horst attachment scan `readRoots: <its temp files>`; email
`readAttachment` `[its temp file]`; platform-horst `describeTgFile` and
horst-artifacts `analyzeDocument` pass their one file.

## Read grants (`ai-read-grants.js`)

Owner-granted, read-only roots outside the app directory for an app's `readRoots`.

| | |
|---|---|
| Ask | `fs.requestReadGrant` / `ctx.aiRequestReadGrant` (`capabilities/ai.js`) → `request(app, { app } \| { path }, reason, { includeData })`: owner audience only (else `E_EXTERNAL_CEILING`); `{ app }` resolves to `<appsDir>/<name>` (must hold `manifest.json`); the real root must pass `canonicalizeRoots`, not be the caller's dir or a parent of it, and pass `grantGuard` |
| Decide | governance kind `ai.readGrant` (declared in `capabilities/ai.js`, staged by the engine with no `meta.app`, not `appProposable`; ceiling `propose`; `approveFrom` only `ui`, `ui-full`, `miniapp`, `telegram`). Card: app, absolute root, target app, `.data/` tick, reason. `identity` holds a generation (past grants for app + root), so a re-ask after a revoke stages a new card; a denied twin answers `denied: true` |
| Answer | covered → `{ granted: true, pending: false, id, root, app?, at, includesData }`; else `{ granted: false, pending: true, root, app?, includesData, proposalId }` or `denied: true` |
| Store | `<dataHome>/ai-read-grants.json` (0600, atomic), re-read per call; `add` (the kind's executor, re-validates), `revoke`, `setIncludesData` (dashboard), `list` (`fs.readGrants` / `ctx.aiReadGrants`), `grantsFor(app, audience)` (`[]` unless `owner`; missing roots dropped). `init` in `index.js` and `app-runner.js` |
| Dashboard | app settings → Access & limits → "AI read grants": one row per grant, Revoke (`app:aiReadGrants:revoke`), `.data/` tick (`app:aiReadGrants:setData`); refresh on `app:aiReadGrants:changed` |
| Apply | `aiPrompt` passes `grantsFor(app, audience)` to `planReadScope` (`readGrants`): a root at or below a grant passes the app-directory test unless `grantGuard` refuses it; the scope file gets `grants: [{ root, includesData }]` and `writeRoots` = the read roots inside the app (none → write tools removed) |
| Hook | `checkPath`: a target inside a grant is refused for Write / Edit / NotebookEdit, for `grantGuard` (`.git` `.ssh` `.gnupg` segments; `.env*`, `*.pem *.key *.p12 *.pfx *.crt *.cer *.der *.jks *.keystore`, `id_rsa*` / `id_dsa*` / `id_ecdsa*` / `id_ed25519*`, `.secrets.enc`, `secrets.enc`, `.netrc`, `.npmrc`, `.pgpass`; a `.data` segment unless `includesData`), and for Grep on a directory (it would read refused files). Real paths, `..`, `/proc` and dangling links as everywhere |

## Audience (`spend-context.audience()`, the one derivation)

In plain words: **owner = the dashboard, the Bridge and the owner's Mini Apps;
outsider = anything that arrived through a site (a gate or a `site.call`) or a
bot.** The table is the derivation.

| Audience | Who |
|---|---|
| `owner` | no app context at all (platform internals, Horst, boot code, the owner's sockets); principal `owner` (Bridge, broker, sound tools); a route with the owner cookie or an `is_owner` app-auth account; app background with no identity: entry `cron`, `boot`, or a `job` with no request behind it; a fleet call/job whose master origin is the owner's click, an approved grant or cron (`fleet-remote-host.fleetAudience`) |
| `user` | any other principal: `acct:` / `user:` (gate-site accounts, identity sessions, TG initData), an app bot's `tg:` / `wa:` sender; any other fleet origin |
| `anonymous` | an app context with no identity that is not app background: an anonymous `/api/app/*` or `/api/app/pub/*` request through a gate site, a bot update with no sender |

Fail closed: an app-stamped context with no provable owner identity is
external. `spendContext.run` records the chain's first origin (`entry`) and its
parent: a job started from a request keeps the request's audience, and a nested
run can only lower it (`audienceCap`, or a parent that is lower) — naming
principal `owner` inside external work does not raise it. Edges that prove the
audience set `resolveAudience` (route middleware) or `edgeAudience` (fleet, a
tool call made by an AI run: the run's audience is on its instance record and
its tool token, `app-tools.callerAudience`).

## External ceiling (`ai-power.js` `resolvePower({ audience, app, ask })`)

**Only for a protected app.** `deployment-mode.js` `protectedFor(app)` /
`forApp(app)` is the one rule, shared with the spend gate (docs/spend.md
"Protected apps"): the owner's per-app override `mode` in the admin spend
policy (`'deployed'` → protected, `'local'` → not), else the host: mode
`deployed` AND enforce on. No app named → the app of the current spend
context, else the host. An app that is not protected gets what it asks for at
every audience, critical acts included.

The owner audience and the platform caller (`'platform'`) get exactly what they
ask for. For `user` / `anonymous` on a protected app:

| Ask | Effect |
|---|---|
| `aiPrompt` tools | requested ∩ manifest `aiExternal.tools` (shape owned by `capabilities/ai.js` `manifest.aiExternal`) ∩ ceiling (file, safe, `mcp__*`, shell tools). Undeclared = text only |
| shell | `Bash PowerShell Monitor BashOutput KillShell` also need the owner's per-app grant `external-shell: true` in the admin spend policy (`spend-policy.js` `grants`, the app's one profile `grants`); not settable from the manifest |
| writes | scope `writeRoots`: `<app>/.data` plus declared `aiExternal.writeRoots` inside `.data/` or `workspaces/`, created if missing, kept only if their real path stays there |
| reads | the call's `readRoots`, filtered to declared `aiExternal.readRoots` when given (else the app directory); `denyPaths: [<app>/.vistaclair]` for every tool; `.secrets_key` as always |
| `tool` | an AI run's tool use (the tool-token caller, which carries the run's `instanceId`) of another app's tool with `sideEffects` ≠ `none` only if listed in the caller's `aiExternal.tools` (`authorizeToolCall` → `externalToolCheck`). App code calling a tool (`ctx.tools.call`) is never checked: the ceiling covers AI runs only |
| critical | `session`, `changeRequest`, `governance.decide`, `governance.update`, `horst.chat`: refused (`E_EXTERNAL_CEILING`), no grant lifts them |

A `site.call` handler runs in a spend context with audience `anonymous`
(`sites.js` `runSiteCall`). app-lint rule `ai-external-undeclared` (warn) flags
an app with an outside door (a gate site, a
`telegram`/`whatsapp` `onUpdate` bot, a site with `site.call`) whose
`aiPrompt` `allowedTools` (literal or same-file `const` array) are not covered
by `aiExternal.tools`.

`aiPrompt({ audience })` lowers, never raises. Work an app queues from outsiders
and picks up later in its cron runs at owner power: processing it with
`audience: 'user'` is the app developer's responsibility (the API reference says
so). The result of an external call carries `power: { audience, tools,
stripped, reason }`.

Critical gates (`assertMay`): `platform-horst.chatFromApp` (ctx and Bridge
`horst.chat`); `capabilities/governance.js` ctx `decide` / `update` and the
Bridge `governanceOp`; `app-change-requests.request` and `launch`;
`cli-workspace.open`; `index.js` `launchChangeSession`, `app:spawnCli`,
`app:git:commit`; `platform-tg-session.launch`; `peer-remote-master.launch`,
`peer-remote-host.launch`, `peer-remote-slave.launch`. The Bridge is the
owner's (`app-bridge.js` stamps principal `owner`), so these pass there.
Tests: `platform/test/ai-power.test.js` (a structural test lists every launch site).

## Mechanism

1. `planReadScope` computes the effective grant and roots. Fail closed: if the
   hook self-test fails (`hookSelfTest`: the real script must allow an inside
   Read and refuse `/proc/self/environ`), managed settings turn hooks off
   (`managedHooksBlocked`), or no valid root is left, the file tools are removed
   (and the gate marker, written from the effective grant, strips them from the
   request too). Other tools in a scoped grant (Agent, Workflow, unknown) are removed.
2. `aiPromptOnce` adds `--tools <granted built-ins,ToolSearch>` (the child
   registers nothing else) and `--settings` with a PreToolUse hook
   (`disableAllHooks:false`, matcher `*`).
3. The hook (`ai-read-scope-hook.js <scopeFile>`) reads the call's scope file
   (`os.tmpdir()/vistaclair-ai-scope-<instanceId>.json`, 0600, removed in
   `closeAiCall`) and runs `decide()`: exit 2 = deny, anything unexpected =
   deny. `decide` resolves real paths (`resolveTarget`): a raw `..` is refused,
   a missing target is judged by its deepest existing parent, a dangling link
   is refused, `/proc /sys /dev` and a `.secrets_key` file are refused even
   inside a root, Glob/Grep with no path use the cwd, absolute globs are
   checked by their literal prefix. Shell tools pass only for an app caller;
   `mcp__*` are the broker's; WebFetch only http(s). A scope with
   `writeRoots` holds Write / Edit / NotebookEdit to those; `denyPaths` are
   refused for every tool.

## Residual risks / not built

- **No sandbox layer.** bubblewrap was evaluated as a second layer and left
  out: `/snap/bin/blender` (my-blender's Bash) does not run in it, a bound
  credentials file cannot be refreshed in place (a rotated OAuth token would be
  lost), and every email triage run would depend on it. Consequence: the hook is
  the only boundary; a hook that crashes or times out mid-run lets that single
  call through (the self-test makes this unlikely, the script is a few lines).
- **A shell is not scoped.** An app granted `Bash` can read anything its user
  can; do not grant it to a run that takes in outsider text (app-lint warns).
  For external work it needs the owner's `external-shell` grant; the grant has
  no dashboard toggle yet (set it in the admin spend policy file / API).
- **`.data/` is writable for external work.** Anything the platform or the app
  reads back from `.data/` as configuration (a workspace session's
  `settings.json` under `.data/`) is reachable by an external run granted Write.
- **Queued input.** Outsider input stored and processed later by cron, boot
  code or a job the app restarts at mount runs at owner power unless the app
  passes `audience`.
- **Own-process apps** run the same code in their runner (`app-runner.js` sets
  the owner check from `req._vcOwner`).
- Glob can list file names through a symlinked directory inside a root; a
  symlink swapped between the check and the open needs a concurrent writer
  (a shell).
- A future CLI tool that touches files is refused by default (`--tools` and the
  hook's default deny).
- WebFetch can still reach local http services; the owner token is not in the
  child's env.
- Glob and LS inside a read grant list names of refused files (not contents).

Tests: `test/security-ai-read-scope.test.js` (decision, roots, plan, hook
script, spawn args; no AI call); `test/ai-read-grants.test.js` (ask, approve,
read only, refused names, audience, revoke).
