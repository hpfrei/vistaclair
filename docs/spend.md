# Spend policy & metering (admin-owned)

Every metered platform call — `ai.prompt` (LLM), `ai.transcribe`/`tts`/`image`/
`translate`/`detect`, `ai.webSearch`, the `ai.route` family — passes ONE gate
(`src/apps/spend-gate.js`) wherever it entered: routes.js ctx, the owner Bridge,
a job, a bot handler, a tool call, a cron tick.

- **Attribution** — `spend-context.js` (AsyncLocalStorage) wraps each entry
  point with `{ app, origin, principal }`, inherited with no cooperation from
  app code. `aiPrompt` sessions are registered by instanceId and their LLM cost
  is settled per request from the proxy's `interaction:complete` broadcast (the
  finally-fold remains only for headless runners).
- **Policies** are ADMIN-owned, under core's `dataHome/spend-policy/<app>.json`
  (`spend-policy.js`): ONE limits profile per app, `{ v: 2, profile, mode?,
  note? }`. A file from before (`local` and `deployed` profiles) migrates on
  its first read, on disk: the `deployed` profile is kept, else the `local`
  one (its `grants` follow when the kept one has none); `paused: true` becomes
  the `locked` preset. Precedence: admin profile > the manifest's `spend`
  request (`spend.deployed` when the app is protected, else `spend.local`) >
  default — whole profile wins, no field merge. The default follows
  the protected state: `metered` when protected, `unlimited` when not. Presets
  `unlimited | metered | budgeted | locked | custom` (the dashboard offers
  Unlimited / Metered / Locked / Custom; `budgeted` is the host profile's);
  credits are USD × 1000. `unlimited` returns from the gate before the ledger
  or any identity is consulted. Controls: credit caps (app, per user,
  unattributed), rate limits, daily storage caps (`storage.dailyMB`, metered
  by `storage-meter.js`; a breach locks the app: preset `locked`), capability
  revocations via `grants` on `revocable` modules (`capabilities.md`; only what
  the admin sets in Permissions, nothing is seeded), the
  same whether or not the app is protected. There are no subscriber modes and
  no tier source: the platform keeps no licence state. Apps with no policy get
  `unlimited` on first boot and are flagged for review. Platform-own calls
  (Horst, cron) run under the `platform` pseudo-app's host profile (still one
  per host mode, `_host.json`), which allows only `unlimited | budgeted |
  locked` — `metered` would refuse every unattributed heartbeat.
- **Protected apps** — ONE rule, `deployment-mode.js` `forApp(app)` /
  `protectedFor(app)`, used by the spend gate and the outside-user AI ceiling
  (`ai-power.js`, docs/ai-read-scope.md). Per-app override `mode` in the admin
  policy file (`'default'` | `'local'` | `'deployed'`; owner-only — app code and
  app AI runs cannot write `dataHome`): `deployed` → protected, `local` → not,
  default/unset → host mode `deployed` AND host `enforce` on. No app or a
  pseudo-app (Horst, platform calls) → the host only. The profile name used
  (default and manifest request) is the override's mode, else the host mode.
  The host's auto signal (`autoDetect`): this host is a slave, or any site on
  it has a domain or binds `0.0.0.0`; a login channel or a bot is no signal.
  Not protected → observe-only for that app: decisions recorded (`blocked`
  counts, alerts), nothing refused except a revocation (`E_NOT_GRANTED`).
  Setter: `deploymentMode.setAppMode(app, mode)` / `spendAdmin.setAppMode`,
  socket `app:spend:appMode { name, mode }` (replies `app:spend:app`, whose
  `protection` is `forApp(app)`; overview rows carry `protected`, `appMode`,
  `profile`). The payload also carries `card` and `manifestView`
  (`access-card.js`, `docs/apps-view.md`). `spendPolicy.set` keeps `mode` when a save does not name it;
  clearing the admin layer keeps it too.
- **Gate order** (`authorize`): hard rules — audiences (`E_NOT_EXPOSED`), then
  free-if-not-metered, then revocations (`E_NOT_GRANTED`, refused even under
  `unlimited`) → `unlimited` returns → paused (`E_PAUSED`) → cap / rate →
  execute and settle. Every refusal except the revocation is only recorded
  when the app is not protected.
- **Ledger** — `spend-ledger.js` records every call by principal / origin /
  method under `dataHome/spend-ledger/<app>.json`. Day buckets have no age
  cutoff: the main file holds the current month, and at flush every earlier
  month moves into its own shard `spend-ledger/<app>/<YYYY-MM>.json`, read
  lazily by queries. Each day also keeps `usage` (principal → model →
  `{ calls, costUsd, apiUsd, inTok, outTok, cacheTok, unpriced }`): `costUsd`
  is what the caps count, `apiUsd` is tokens × the model's list price (a
  subscription call is priced the same; `subscribed` marks the owner's slice, no cap reads it). Days recorded before `usage` existed are read through a residual
  (model `null`, `apiUsd` = `costUsd`). Non-LLM unit prices live in
  `spend-pricing.js` (admin overrides in the host file); each metered module
  declares its `spend: { service, units }` (unit per method).
- **Cost rule** — a call's API-equivalent cost comes from ONE function,
  `requestCost(usage, pricing)` in `public/cost.js` (`src/cost.js` re-exports
  it; the page loads it before `inspector.js`). Input, output and cache read at
  their rates (cache read falls back to the input rate); a cache write by
  lifetime: `usage.cache_creation.ephemeral_1h_input_tokens` × the 1-hour rate
  (`cacheCreate1hCostPerMTok`, else 2 × input), the rest of
  `cache_creation_input_tokens` × `cacheCreateCostPerMTok` (a usage without the
  split is all 5-minute). Users: the SDK and agy sessions, session-totals
  entries, the Inspector. The ledger's `computeCost` here keeps its own copy of
  the same rule (the seam, `docs/seam.md`); `platform/test/spend-cost-rule.test.js`
  holds the two equal. Stored `cost` figures (session-totals cache, ledger days)
  are not recomputed.
- **Usage query** — `query()` in the ledger is the one reader behind `ai.usage`
  and `ctx.aiUsage` (`capabilities/ai.js`, via `ai-service.aiUsageQuery`):
  `{ meterKey?, days?, from?, to?, groupBy? }`, UTC days inclusive, rows by
  `day` / `model` / `meterKey` (`_app` → `null`, `meter:<k>` → `<k>`). It
  validates and aggregates; the module only wires. Caps read `spent()` /
  `summary()`, which sum `total` / `principals` and ignore `usage`.
- **Cut-off** — a session over its cap is cut mid-run by core's `spend-guard`
  proxy rule via a tmpdir marker.
- **Audiences** — the hard rule that user-facing bridge callers only reach
  methods whose module lists `user`/`anonymous` in `audiences`.
  `capabilities-check` rules 18 (`cost-missing`) and 19 (`metered-ungated`)
  keep every metered module priced and gated.
- **Not built**: the public `vc` bundle with a token-authenticated user bridge
  (`POST /apps/<name>/api/bridge`); an app-lint rule for a missing deployed
  budget; `caps.principal.source: "tier"` reading real licence entitlements
  (accepted and stored, the gate still falls back to the fixed per-user cap).
- **Dashboard** — `spend-admin.js` (`app:spend:*` messages) and
  `public/spend-admin.js`: header pill, per-app panel, overview, card tile.
  The **header pill** is the end result for apps on the server default, in the
  style of the other header buttons: `Open · no limits` (host Local, or
  Deployed with Enforce off) or `Protected · limits on` (host Deployed and
  Enforce on), plus `· N apps protected` / `· N apps open` for the apps whose
  cogwheel override differs from that result; the tooltip says why. It reads
  `modePayload()` (`mode`, `auto`, `reason`, `override`, `enforce`,
  `hostProtected`, `overrides: [{ app, mode }]`), sent on connect and on every
  `app:spend:mode`; the page asks again (`app:spend:mode` with no change) until
  it has the payload, so the pill never stays on its "Protection…" placeholder.
  Clicking it opens the **Protection of apps** modal: a result line, three
  option cards for the server default (Auto — what it detects and why —,
  Local, Deployed), the **Enforce limits** switch (off: nothing refused, only
  recorded, and the outside-user AI restriction is lifted for apps on the
  default) and a pointer to the app's cogwheel → Access & limits. Test:
  `platform/test/spend-mode-pill.test.js`.
