# Stock media (`ai.stock.*`, `ctx.stock`)

Capability `web-search` (no separate key): `ai.stock.search`, `ai.stock.download`,
`ai.stock.status`, ctx member `stock`. Code: `platform/src/apps/stock-media.js`
(behaviour), `capabilities/web-search.js` (surface). App-facing text:
`_api-reference.md` "Stock media (Pexels, Pixabay)".

| Duty | Where |
|---|---|
| Vendor keys | provider keys `pexels` / `pixabay` (`core.resolveProviderKey`), Setup → AI Config (`app:pexelsKey:*`, `app:pixabayKey:*`, `index.js`); apps never hold one |
| Licence block | `media/licences.js` (`pexels`: commercial, no attribution required; `pixabay`: commercial, `attributionRequired: true`, source named per the API terms) |
| `credit` | built in `finishHit`: `Video by X on Pexels` / `Photo by X on Pexels` / `Video by X from Pixabay` / `Image by X from Pixabay` |
| Cache | `<dataHome>/stock-media/cache/<sha1>.json`, 24 h, shared by all apps, key = (provider, kind, query lowercased, vendor-side params, perPage, page). Duration / `minWidth` / unsupported-orientation filters run after the cache, so they are not in the key. Pruned hourly and at 3000 entries |
| Download registry | derived from the cache: `byId` / `byUrl` are rebuilt from the entries on first use (survives a reload) and live as long as the entry (24 h) |
| Rate limit | per key across apps, persisted in `state.json`: Pixabay 100 / 60 s; Pexels 200 / hour and 20 000 / calendar month; a vendor 429 sets a cooldown from `Retry-After`. Over → `E_RATE_LIMITED` + `retryAfterSeconds`, no vendor call; cached answers are free; a merged search skips a limited provider (`errors`) |
| Download | `streamToFile`: only registry urls (`E_URL_NOT_ALLOWED`), https on the allowlist (`HOSTS`), `app-http.validateFetchUrl` on every hop (redirects followed manually, max 5), 500 MB video / 50 MB image (`Content-Length` and streamed, `E_TOO_LARGE`), 10 min (`E_TIMEOUT`), written to `<out>.part-…` and renamed, partial removed on failure. A plain awaited call, not a job. 60 downloads per app and hour (Pexels: no systematic mass downloads), a failed download is not counted |
| Path guard | `out` resolves through the capability's `resolvePath` / `safeJoin(app.dir)`; escape → `E_BAD_PARAMS` |
| Metering | `spendGate.wrap`: `ai.stock.search` units = vendor requests made (0 when cached), `ai.stock.download` 1; priced 0 in `spend-pricing.js`; `ai.stock.status` is free. No Inspector entry (the Inspector has none for `ai.webSearch` either) |
| Horst | all three `deferred` (`horst.lane`): no chat request behind them, files land in an app folder |

Codes: `E_BAD_PARAMS`, `E_NO_CREDENTIAL`, `E_BAD_CREDENTIAL`, `E_RATE_LIMITED`,
`E_UPSTREAM`, `E_TIMEOUT`, `E_NOT_FOUND`, `E_URL_NOT_ALLOWED`, `E_TOO_LARGE`.

Vendor mapping: Pexels `/videos/search`, `/v1/search` (`Authorization: <key>`);
Pixabay `/api/videos/`, `/api/` (`key`, `safesearch=true`, `per_page` ≥ 3).
Pixabay has no video orientation filter and Pexels no duration filter; both are
applied by the platform on the normalised hits. Pixabay image variants are the
1280 px `largeImageURL` and 640 px `webformatURL`, so `minWidth` above 1280 never
matches Pixabay images.

Not built: Pexels collections / popular feeds, Pixabay music / illustrations,
a download job with progress, an Inspector entry.

Tests: `platform/test/stock-media.test.js` (fake vendor, no network).
