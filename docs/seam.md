# The core ⇄ Pro seam (do not break)

The platform lives in `platform/` of the vc repo and always loads
(`server.js` requires `./platform`; a load or init error exits 1). Core imports
nothing from `platform/`. The platform loads exactly ONE core file by path —
`src/addon-host.js`, from `platform/app-runner.js`, to bootstrap the headless ctx — and
otherwise communicates only through the `ctx` object and the descriptor `init()`
returns. Never require any other core file, and never re-implement a core
decision (auth, paths, keys) on this side: if something is missing from the ctx,
add it to core's `src/addon-host.js` (additively) and consume it from the ctx.

## The ctx — one factory, two profiles

Core builds the ctx in one place, `src/addon-host.js` `createAddonCtx()`:
`server.js` calls it with the dashboard's in-process services (dashboard
profile); `platform/app-runner.js` calls it with `{ loadEnv: true }` (headless profile,
for own-process / standalone apps outside the dashboard). The object is frozen;
`apps.init({ ...ctx, … })` spreads it, so every field is contract.

| Field | dashboard | headless | Notes |
|---|---|---|---|
| `headless` | false | true | |
| `coreDir`, `dataHome` | ✓ | ✓ | core package root; core's `DATA_HOME`. The platform serves two pure UMD files of `coreDir/public` (`voice-panel.js`, `attach-files.js`) to the tg-session Mini App at `/pro/tg-session/core/` (`docs/miniapp-voice.md`): their pure exports are the contract it uses |
| `authToken`, `dashboardPort`, `proxyPort` | ✓ | ✓ | |
| `getProxySecret()`, `proxySecretHeader` | ✓ | ✓ | the per-boot secret core's local API proxy requires before it attaches stored OpenAI/Gemini keys, and its header name. Feature-detected. `proxy-env.js` adds it (`ANTHROPIC_CUSTOM_HEADERS`, keeping existing lines) to the shells Pro starts itself — ctx `exec` / `spawn`, app-scoped cron shell jobs; absent → no header, nothing else changes |
| `spawnClaude(args, opts)`, `buildClaudeArgs(opts, extra)` | ✓ | ✓ | signatures frozen — core keeps them byte-compatible |
| `secretStore` | ✓ | ✓ | core's aes-256-gcm store (`readSecretFile`/`writeSecretFile`); every `.enc` file Pro writes goes through it — Pro has no cipher code of its own |
| `resolveHeadlessAuth`, `resolveProviderKey`, `setProviderKey`, `listModels` | ✓ | ✓ | key/model registry, bound to `dataHome` |
| `headlessSession(base?)` | ✓ | ✓ | the platform's own settings for a `claude -p` Pro starts: `{ settings: <JSON for --settings>, env }` (depth guard, API timeout; the user's settings file is not read). Feature-detected: absent, the call passes no `--settings` of its own (`docs/session-limits.md`) |
| `claudeAuthInfo()` | ✓ | ✓ | `{ hasSubscription, pref, email, orgName }`: the `claude` CLI's login and the account `claude auth status` names (strings, null while signed out; never a credential). Remote sessions compare `email` / `orgName` for `sameAccount` (`docs/remote-sessions.md`) |
| `resolveAuth(authMode?)`, `listModelsWithAvailability()` | ✓ | ✓ | core's credential decision. `resolveAuth` → `{ credential: 'subscription'\|'api-key'\|null, key }`; `listModelsWithAvailability` is `listModels` with that join applied per model (`usable`, `unusableReason`, `credential`). Pro never re-derives availability from key presence — Anthropic models are callable on a CLI OAuth login with no stored key |
| `listNativeModels()`, `refreshModels()` | ✓ | ✓ | the non-text model list (`native-models.js`, no secrets) and the text-registry refresh (`caps.refreshModelRegistry`: provider scan + models.dev; the Models page runs the same). Feature-detected: absent, the media catalog uses adapter seeds, the model review skips the text refresh (`docs/models.md`) |
| `hostBodyParsers()` | ✓ | ✓ | core's dashboard body parsers (`src/body-parsers.js`): `[json (50 MB), urlencoded]`, both keeping `req.rawBody`. The site gate runs them before dispatch (`docs/sites-gate.md`). Feature-detected: absent → the gate parses nothing |
| `exportKeyBundle`, `importKeyBundle` | ✓ | ✓ | master→slave sync; the export carries real keys — peer control plane only |
| `isOwnerRequest(req)` | core's auth decision (`src/auth.js`) | `() => false` | the same decision core's middleware makes; used on auth-EXEMPT paths where owner and anonymous traffic both arrive. Pro takes the decision at the `/apps` dispatcher while core's `x-vistaclair-internal` is still on the request, keeps it as `req._vcOwner` (`internal-headers.js`), then strips every `x-vistaclair-*` header before app code or the proxy sees the request |
| `isOwnerConnection(ws)` | `broadcaster.isOwnerConnection` | `() => false` | for a WS message handler: true only for an open dashboard socket that passed the owner check at its upgrade. The remote-session owner messages refuse on false; feature-detected (absent: every dashboard socket is the owner's) |
| `login` | ✓ | absent | core's dashboard login challenges. `registerProvider({ id, label, link(code) })` → `unregister()` (`id` `/^[a-z0-9-]{1,32}$/`; `link` is asked per challenge, returns an https URL or null = no QR, a throw = null); `describe(code)` → `{ code, createdAt, expiresAt, ip, ua, status: 'pending'\|'approved'\|'denied' }` or null; `approve(code, { via, who })` → `{ ok }` / `{ ok: false, reason: 'unknown'\|'expired'\|'used'\|'denied' }` (`via` as `id`, `who` ≤ 100); `deny(code)` → boolean; `listSessions()` → `[{ id, createdAt, expiresAt, ip, ua, via, who }]`, `revokeSession(id)` → boolean, `revokeAll()`; `onLogin(fn)` → `unsubscribe()`, `fn({ via: 'token'\|'login-link'\|<approver's via>, ip, ua, sessionId, code, external })` after every dashboard login (`sessionId` null for a token login, `code` only for a challenge). Codes are 8 characters. Feature-detected (`platform-login.js`): absent → no Telegram QR login, sessions or login alerts (`docs/telegram-control.md`) |
| `broadcaster` | live hub: `.broadcast`, `.registerHandler(prefix, handler)`, `.onBroadcast(fn)` | `{ broadcast }` loopback relay to `/api/internal/broadcast` | |
| `registerAiSession(instanceId, sessId?)`, `unregisterAiSession` | store-backed (persistent inspector timeline) | stub UUID / no-op | the optional explicit UUID pins a headless session's transcript id so it can be `--resume`d later |
| `store`, `cliSessionManager`, `scheduleRestart`, `pendingQuestions`, `clearPendingQuestionsForTab` | ✓ | absent | dashboard-process state; consumers must tolerate absence in the runner. Pro asks the owner through `pendingQuestions` the way core's `askUser` does: an entry `{ formData, questions, message, ctx: { tabId }, resolve, reject }` plus the `ask:question` `message` on the broadcaster (the dashboard replays it on reconnect and resolves it on `ask:answer`) — `confirmApiKeyBilling` in `index.js` |
| `launchSession(tabId, { spawnOpts: { resumeSessionId } })` (via `cliSessionManager`) | ✓ | absent | reopen a recorded transcript as an interactive tab; throws when no transcript exists |
| `launchSession(tabId, { settings: { settingsFile } })` | ✓ | absent | a Claude Code settings file path, passed through to the CLI as `--settings`. Pro writes one per launch (`<appDir>/.vistaclair/hooks.json`, the read-ledger hook and CLAUDE.md discovery off; `<appDir>/.data/workspaces/<name>/settings.json`, a workspace session's `claudeMdExcludes`) rather than generating a project `.claude/settings.json` that would travel with the app |
| `launchSession(tabId, { settings: { sessionsRoot } })` | ✓ | absent | the directory holding the session's folder (`<sessionsRoot>/<key>/TODO.md`, `NOTES.md`; core `src/session-folders.js`); default `<core>/data/sessions`. Inherited by an orchestration run's members. Pro passes `<appDir>/.vistaclair/sessions` |
| `openCli({ tabId?, cwd, …launchSession opts, mode?, engine?, auth?, model?, runsDir?, isolation?, manual? })` | ✓ | absent | the user-facing "new CLI" (core `src/orchestration.js`). `manual: true` (a start the owner made by hand: `cli:open`, `app:spawnCli` but a tools edit or an APP.md recreate) asks the second-start question (`docs/session-limits.md`). `model: 'neon'` makes an orchestrator run on agy (`docs/agy-workers.md`; the result adds `model`, `orchestratorEngine: 'agy'`). `mode` `'simple'` \| `'orchestrator'`, `engine` `'cli'` \| `'sdk'` (a PTY tab or an Agent SDK panel; core's `settings.engine`), `auth` `'apikey'` \| `'subscription'` (an SDK session's billing, `settings.auth`; asked only when both credentials exist, else the form names the one in use); what is unset is asked in one dashboard ask form (replayed on reconnect). Resolves `{ tabId, mode, engine, auth }` (`auth` null for a CLI terminal) or `{ cancelled: true }`;  `'orchestrator'` makes the launch an orchestration run: fresh transcript, the caller's prompt, settings file and stamps become the base every worker inherits. `launchSession` stays the never-asking primitive |
| `cliSessionManager.sessions` | ✓ | absent | the Map of every tab, hidden ones included (`list()` skips hidden). Pro reads `session.running`, `.hidden`, `.getSettings()` to find a workspace session by its stamps (`cli-workspace.js`), and `.instanceId` + `.running` for the broker's holder-session orphan sweep |
| `sendToSession(address, text, { from })` | ✓ | absent | delivers a message into a running orchestration-run session by its messaging address, as SendMessage does (`[message from <from>] …`). Returns `{ delivered, how }`, `how` `'submitted'` \| `'queued'` or why not. Long tool jobs report their outcome through it (`app-tool-jobs.js`) |
| `orchestration` | ✓ | absent | core's run board, frozen: `{ listRuns(), describeRun(runId), pauseRun(runId), resumeRun(runId, { fresh }?), refreshOrchestrator(runId), setRunAuth(runId, auth, { continueTurn }?), setRunModel(runId, model) }`. `listRuns` → every run a live or saved session is stamped with, newest first: `[{ runId, name, title, cwd, engine, state, busy, paused, pausing, orchestratorTabId, orchestratorSessId, workerCount, updatedAt, mirror? }]`; `describeRun` → core's `describeRun` (no `events`; used when present), null for an unknown run; both carry `mirror: { host, orchestrator }` (`describeRun` also `key`, `closed`) on a mirror run, whose `state` is `'mirror'` \| `'closed'`; the actions throw what the run board shows, and for a mirror run (pause, resume, refresh) that it is run from its master (`platform-tg-runs.js` skips mirror runs). Pro does not call `setRunAuth` / `setRunModel`. Feature-detected (`platform-tg-runs.js` `enabled()`): absent → the Telegram run features are off, nothing else changes. `openMirrorRun({ key, orchestrator: { address, host }, deliver })` → `{ runId, launchWorker, submit, interrupt, kill, close }`: a run whose orchestrator lives on the federation master, re-opened by key after a restart (`docs/federation.md` "Remote workers"); `launchWorker({ title, task, cwd, auth?, model?, settings? })` → `{ tabId, address }` of an SDK worker (`cwd` absolute; `settings` the caller's stamps and `sessionsRoot`); `deliver({ address, kind: 'report', status, summary } \| { address, kind: 'message', text })` gets the member's report / SendMessage; `submit(address, text, { from }?)`, `interrupt(address)`, `kill(address)` act on a member, `close()` closes the members and the run; feature-detected by `peer-remote-slave.js` (absent → `member.launch` is `unavailable`). `registerHostProvider({ hosts, launch, kill })` → `{ deliver(msg), unregister() }`: the master's remote workers — `launch_cli({ host })` makes a run member on a linked slave (`hosts()` → `[{ name, label, available, reason? }]`; `launch({ runId, address, title, task, host, app, model?, auth?, orchestrator: { address, title } })` (`auth` `'apikey'` only when the run bills the API key; `peer-remote-host.js` then bills the slave's key) → `{ tabId }` of a `registerExternalSession` tab once the owner approved, or rejects with `.code` `declined` \| `refused` \| `unavailable` \| `invalid` \| `failed` \| `cancelled`; `kill({ runId, address })`); `deliver({ runId, address, kind: 'report', status, summary } \| { runId, address, kind: 'message', text })` hands the member's report / SendMessage to core as a local worker's. Core routes SendMessage to the member as `adapter.submit(text, { from })`. Feature-detected by `peer-remote-host.js` (absent → no provider; the Remote pane says runs need the core update; `docs/remote-sessions.md` "Remote workers") |
| `registerToolPack(pack)`, `unregisterToolPack(id)`, `listToolPacks()` | ✓ | absent | core `src/tool-packs.js`: MCP servers, disallowed tools and prompt text added to dashboard sessions by role (`orchestrator` / `worker` / `plain`). Pack fields `id, description, roles, default, build({ settings, instanceId, role, cwd, sessId })`, plus `consumes`, `validate({ settings, role })` (throw = launch refused) and `release({ settings, instanceId, role, sessId, reason })` where `toolPackFeatures` lists them |
| `voice` | ✓ | absent | core's voice middleman (`src/voice/middleman.js`), frozen: `state(sessId)`, `on(sessId, client\|null)`, `attach(sessId, client)`, `detach(clientId)`, `off(sessId)`, `bargein(sessId)`, `text(sessId, text, { via })`, `utterance(sessId, buffer, mimeType, { language })`, `onTextOut(fn)` → `unsubscribe()`. A client is `{ id, deliver(message) }`, the client of one session at a time, and gets what a dashboard voice socket gets; `null` / no client = text mode (no TTS, the lines go to the one `onTextOut` consumer). Shapes in `docs/voice-clients.md`. Feature-detected: absent (a runner, an older core) → no voice from the platform |
| `recordTts(entry, audio)` | ✓ | absent | core `src/inspector-tts.js`: the platform's report of one `ai.tts` call (success or failure) for the Inspector's speech log — `entry` `{ at, app, source, provider, model, voice, format, mimeType, text, sentText, chars, requestMs, audioBytes, audioSec, cost, ok, error }`, `audio` the bytes (a Buffer) or null. Fire-and-forget: returns nothing, never throws, a keep time of 0 logs nothing. Feature-detected (`ai-media.js` `reportTts`): absent (a runner, an older core) → nothing is logged and the call is unchanged (`docs/inspector-tts.md`) |
| `registerExternalSession(tabId, adapter)` | ✓ | absent | core `src/external-session.js`: lists a session hosted elsewhere as an SDK tab (`external: true` in `cli:tabs`, announced as `cli:spawned`) and routes `sdk:send` / `interrupt` / `setModel` / `setThinking` / `history` / `todo` (from `settings.sessionDir`), `cli:sessionAuth` / `cli:interrupt` / `cli:kill` / `cli:closeTab` to the adapter, each awaited, a throw or rejection answered to the requesting browser only. Returns an idempotent `unregister()` function (`cli:exit`, then `cli:tabs` without it); `close()` leaves the unregistering to Pro. tabId `[A-Za-z0-9._:-]` ≤ 100; title capped at 200, `settings.externalHost` at 100. Never persisted, restored or killed by core. Pro broadcasts the session's `sdk:event`. Used by remote sessions (`docs/remote-sessions.md`); feature-detected — absent, a remote session has no tab |
| `toolPackFeatures` | ✓ | absent | frozen array of the optional pack fields core honours (`'consumes'`, `'validate'`, `'release'`). |

Fields are added additively; removing or reshaping one means updating
`platform/` in the same change. `init()` asserts the fields it needs
(`isOwnerRequest`, `dataHome`, `coreDir`) and throws if one is missing.

## The descriptor

`init()` returns `{ id, router, clientModules,
authExemptPaths, authExemptPatterns, authExemptUpgradePaths, handleUpgrade, platformTools,
shutdown }`. Core
mounts `router` after its auth middleware (there is no `dashboardApp` on the
ctx — routes go through the descriptor), reads `authExemptPatterns` per request
(the live array — mutation suffices), and offers WS upgrades to `handleUpgrade`
first. `authExemptUpgradePaths` holds exact pathnames (today
`['/api/peer/channel']`, `peer-channel.js` `CHANNEL_PATH`): an upgrade whose
pathname matches is offered only to this add-on's `handleUpgrade`, without the
owner gate, and core answers 401 if it isn't claimed. `handleUpgrade` must
self-authenticate and claim (return true for) every request on those paths.
The platform's exempt lists are static (`AUTH_EXEMPT_PATHS` /
`AUTH_EXEMPT_PATTERNS` in `platform/index.js`, listed in `docs/apps.md` "Who
reaches an app"): none is an app page, and the sites byte-proxy
`/s/<app>/<site>/…` is behind the owner gate for HTTP and upgrades.

`clientModules` reach the dashboard through core's owner-authed
`GET /api/addons/client-modules` (`addons.getClientModules()`), which
`public/addons-loader.js` fetches to link the styles and load the scripts in order.

`platformTools` (optional, `src/apps/platform-tools.js`) is what core's
dashboard voice input reads through `addons.platformTools()`:
`putArtifact(buffer, {mime, name}) → {uri}` stores an owner artifact (producer
`{ platform: 'dashboard', tool: 'voice-input' }`); `call(tool, args)` runs
`platform__audio_transcribe` (nothing else) through `callAppToolHandler` as
`{ type: 'platform' }`, so authorization, audit and the platform spend policy
apply. Two more optional functions serve core's voice middleman; they are not
broker tools (`call('platform__speech_generate')` stays refused):
`speak(text, { tags, meterKey }) → { audio (base64), mimeType: 'audio/mpeg', model, voice }`
(the platform TTS default, mp3, input cut at 4000 characters; `tags: true`: the text carries speech tags; a default
model with native tags (xAI) gets them unchanged, any other the deterministic map of `speech-tags.js` (`plain()`), never an extra model call; `meterKey` is not passed, `ai.tts` has none) and
`fastPrompt({ system, message, meterKey }) → { json, text, usage }` (one haiku
turn, no tools, JSON expected; `json` is null when the reply did not parse).
Both run as app `platform`, so the `ai.tts` / `ai.prompt` spend gate applies; a
refusal rejects with the `SpendError` unchanged (`err.name === 'SpendError'`,
`err.code`, e.g. `E_NO_CREDITS`).

The broadcaster plugin registry (`registerHandler('app:', { onConnect,
handleMessage })`) and the `app:bridge:event` message shape (`{ type, appName,
event, data }`, routed to the owning app's iframe by `appName` in
`app-bridge-client.js`) are part of this contract.

## Tool packs Pro registers

`src/apps/app-tool-packs.js` registers them from `apps.init` and unregisters
them in `shutdown()` (`docs/app-tools.md` "Tool grants for orchestration runs"):

| Pack | Roles | Needs | Gives |
|---|---|---|---|
| `app-tools-catalog` | orchestrator (default) | `registerToolPack` | MCP server `app-tools` (`tools_search` / `tools_describe` / `tools_call`) + prompt |
| `app-tools-grant` | worker (default), `consumes: ['tools']` | `toolPackFeatures` ⊇ consumes, validate, release | MCP server `apps` serving exactly `settings.grants.tools` + prompt; `validate` rejects unknown names |

Pro reads `settings.orchestration.{role, runId, workerId, orchestrator}`,
`settings.name` (the session's address) and `settings.grants.tools`. Both
servers have the shape both engines take (CLI `--mcp-config`, SDK
`options.mcpServers`): `{ type: 'http', url:
'http://127.0.0.1:<dashboardPort>/pro/mcp/s/<id>', headers: { Authorization:
'Bearer <token>' } }`.

## Model-override precedence (core proxy)

When a request flows through the core proxy, model routing is applied in this
order: 1. tab-level `modelMap` (per CLI session, family-substring match
opus/sonnet/haiku); 2. global proxy rules (e.g. `model-override.js`). Tab
overrides win; proxy rules see the already-mapped model.
