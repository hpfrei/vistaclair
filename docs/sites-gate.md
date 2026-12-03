# Sites: gate and pages (outside users of the app itself)

A site with `pages` and `gate: true` serves an app's own front end (a Telegram
Mini App, a signed-in web app) and carries its `/api/app/**` and `/api/auth/**`
into the app's routes, on the site's own port and domain. The dashboard origin
stays the owner's. The rest of the sites engine is `sites.md`.

| File | Duty |
|---|---|
| `src/apps/sites-manifest.js` | `pages` / `gate` validation, `pageMatch`, `firstHtml` |
| `platform/site-runner.js` | serves `pages`, pipes the gate prefixes to the gate |
| `src/apps/sites-gate.js` | the gate listener, keys, checks, dispatch |
| `src/apps/sites.js` | the env, the fence grants, key issue / revoke per spawn |
| `index.js` `appsDispatcher` / `proxyToApp`, `app-runner.js` | the dispatch into the app; the own-process marker |
| `test/sites-gate.test.js`, `test/sites-gate-dynamic.test.js`, `test/app-auth-identity.test.js`, `test/gate-site-surfaces.test.js` | the gate end to end; `dynamicPages` and the body parsers; app-auth and app-identity; entryUrl, card, lint |

## Manifest

```jsonc
"sites": { "app": { "pages": ["app.html", "app/**"], "gate": true, "defaultPort": 8350,
                    "access": "public", "platform": "controlled" } }
```

| Key | Rule |
|---|---|
| `pages` | 1–50 entries, each a file under `public/` (`app.html`) or a folder `dir/**`; segments `[A-Za-z0-9_][A-Za-z0-9_.-]*`, no `..`, no dotfiles, no other wildcards. A missing file is a warning. |
| `dynamicPages` | 1–50 exact page paths (`app.html`; no folders, wildcards, `..`, dotfiles, nor `api/app/…` / `api/auth/…`); needs `gate: true`. A GET/HEAD for a listed path goes through the gate to the app's own route (original path and query), e.g. an `app.html` that writes Open Graph tags per shared link; other methods are 405 at the runner and at the gate. Listed paths win over `pages`. |
| `handler` | optional when `pages` or `dynamicPages` is set |
| `gate` | boolean; `true` needs `platform: "controlled"` (else an error) |

## The runner, per request

1. `/_vc/id`.
2. `gate: true` and the path matches `^/api/(app|auth)/`: piped byte for byte
   (HTTP bodies, SSE, upgrades) to `VC_SITE_GATE` with `x-vc-gate-key:
   VC_SITE_GATE_KEY` and `x-vc-client-ip` (the runner's `clientIp`); client
   copies of both headers and `Expect` are dropped. The response head is
   flushed at once, so an SSE stream's first event is not held back.
3. `dynamicPages`: a listed path, GET/HEAD → the gate as in 2; any other
   method → 405 (`Allow: GET, HEAD`).
4. `pages`: `/` → 302 to the first html of `pages` (then of `dynamicPages`, query kept) when the site
   has no handler (a handler owns its root); a path matching an entry is served
   from `VC_SITE_PUBLIC` (the app's `public/`, resolved by the engine) with the
   `site.static` code, `Cache-Control: no-cache`.
5. The handler, or a 404 without one.

The fence reads only the listed entries of `public/` (`--allow-fs-read` per file
or folder), never the rest of it, nor the handler dir when there is none.

## The gate (`sites-gate.js`)

One `http` server with an express app on `127.0.0.1:0`, started by `sites.init`
(`unref`), never on the dashboard port. `issue(app, site)` mints a 32-byte key
per spawn (only its sha256 is kept), together with the site's `dynamicPages`;
`onExit` revokes it. Per request:

| Step | Rule |
|---|---|
| key | maps to exactly one app/site, else **403** (also for upgrades) |
| path | `^/api/(app\|auth)/`, each segment decoded once without `.`/`..`/`/`/`\`/NUL or an empty middle segment, or exactly `/<entry>` of the key's `dynamicPages` (GET/HEAD, else **405**), else **404** |
| request | drops `sid`/`token` cookies, `Authorization: Bearer <AUTH_TOKEN>`, every `x-vistaclair-*`, the gate headers; `X-Real-IP` / `X-Forwarded-For` = the runner's client IP (headers and `rawHeaders`) |
| marker | `req._vcGate = { app, site }`, a non-header property |
| body | core's `hostBodyParsers()` (`src/body-parsers.js`, through `sites.init` from the ctx, `seam.md`): the dashboard's JSON (50 MB) and urlencoded parsers with `req.rawBody` kept, so a signed webhook (Stripe) verifies the exact bytes; a parser error (413, 400) goes to express's final handler, as on the dashboard |
| dispatch | `/<app><path>` through `appsDispatcher({ isOwnerRequest: () => false })` inside `spendContext.run({ origin: 'site', site, audienceCap: 'user' })`; 503 when the app is not running, else the app's own 404 |
| response | `app-headers` wrap: no `sid`/`token` `Set-Cookie`, `nosniff`, `GATE_CSP` (`frame-ancestors 'self' https://web.telegram.org; base-uri 'self'`) |
| upgrade | key and path checks, then 404 (no app takes a WebSocket on the dashboard side) |

**Never owner power.** `internal-headers.ownerAware` and `ctx.identity.resolve`
refuse the owner for a `_vcGate` request; `spend-context.middleware` (which
starts a fresh store per app router) re-applies `origin: 'site'` and
`audienceCap: 'user'` from the marker, and `audienceFromRequest` /
`subscribedFromRequest` ignore an `is_owner` account there. Own-process apps:
`proxyToApp` keeps the visitor's `Authorization` and cookies (already cleaned)
and sends `x-vc-gate-site`; `app-runner.js` turns it into the same marker and
marks the request not-owner. The header can only lower power.

## Sign-in through the gate

The platform verifies, the site relays: the site holds no secret.

- app-auth's routes (`/api/auth/{signup,verify,login,link,attach-email,me,logout}`)
  and its default-deny guard on `/api/*` run unchanged; `/api/app/pub/*` stays
  open (the guard exempts `/api/auth/*` and `/api/app/pub/*` only).
- Session bearer (`app-identity.issueSession`, HMAC with the key in
  `.identity.enc`, 90 days) in `localStorage` on the site's domain, sent as
  `Authorization: Bearer`; Telegram `X-Telegram-Init-Data` is checked by HMAC
  with the bot token on this host.
- Verification links and the post-verify redirect drop `/apps/<name>` for a gate
  request: `https://<X-Forwarded-Host>/api/auth/verify?…` → `/?verified=1`.

## Mini App URL, card, lint

- `telegram.entryUrl()` / `webAppUrl()` name the first gate site with a domain in
  this host's `.sites.json`, else null: no gate site, no Mini App (`apps.md`
  "Mini App URL").
- The access card's site line says "gate on" with the sign-in methods from
  `auth`, and its URL (`apps-view.md`).
- app-lint rule `gate-site` (warn): `auth` channels without a gate site (the
  sign-in is unreachable for outsiders).

## The owner, once per domain (on the host that runs the app)

1. DNS A/AAAA → the host.
2. Sites tab: port and domain; copy the nginx text (`sites.nginxSnippet`: `/` →
   `127.0.0.1:<port>`, `X-Real-IP`, `X-Forwarded-*`, upgrade, `proxy_buffering off`).
3. `/etc/nginx/sites-available/<domain>`, enable it, `certbot --nginx -d <domain>`,
   reload nginx.
4. Sites tab → **Check** (`/_vc/id`).
5. Restart the app so its bot's menu button picks up the new `entryUrl`.

## Not built

- A WebSocket into an app through the gate (no app router takes upgrades).
- Verified identity inside `site.call` (`{ auth }`).
