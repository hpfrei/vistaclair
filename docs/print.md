# Printing (`ctx.print`, Setup → Printer)

Apps print a PDF through CUPS, on a printer of this host or on one a linked
host shares (`docs/print-fleet.md`). Nothing prints until the owner has
registered a printer, switched printing on and put the app on the allow list.

| File | Role |
|---|---|
| `src/apps/platform-print.js` | the engine: CUPS discovery, settings, registered printers, policy, page count, cap, job records, the queue |
| `src/apps/print-fleet.js` | the fleet half: advertising shared printers, carrying a job to the host that owns the printer (`docs/print-fleet.md`) |
| `src/apps/capabilities/print.js` | the app face: `ctx.print.status/printers/pdf/job/cancel` and the Bridge methods of the same names (app identity = `app.name`) |
| `src/apps/index.js` | `app:print:get/save/test/retry/cancel` WS messages (owner only), `platform-print.init`, `print-fleet.init` |
| `public/apps.js` (`printSetup`) | the Setup → Printer panel (inside the existing client module: a new script would be unreachable on a running server until restart) |
| `test/print.test.js`, `test/print-fleet.test.js`, `test/fixtures/print/` | offline tests; CUPS is stubbed, real `lpstat` output is the fixture |

## State

`<appsDir>/.platform-print.json`, written atomically: `settings`, `usage`
(pages per app per local day, last 8 days kept), `jobs` (the records below;
every live one plus the newest finished up to 200). A queued PDF is a `0600`
file in `<appsDir>/.platform-print/queue/` (this host's printers) or
`outbox/` (a job for another host). A reload or restart loses nothing; the
panel is a render of server state.

| Setting | Default |
|---|---|
| `enabled` | `false` — also needs a default printer |
| `printer` | `null` — the default printer for `pdf()` without `printer`: a registered CUPS name, or a fleet id `<host>:<cups name>` (`docs/print-fleet.md`) |
| `printers` | `[]` — registered printers `[{ name, shared }]`, at most 32; `shared` defaults to `true` |
| `allowedApps` | `["gymihorst"]` — entries `app` (this host), `app@<host>` (that app of a linked host), `*@<host>` (every app of that host) |
| `dailyPageCap` | `60` per app key (`app` or `app@host`), pages × copies, resets at the host's local midnight |
| `duplex` | `false` (default when a call does not say) |
| `queueKeepHours` | `24` (1–168): how long a queued or waiting job is kept |

A file from before several printers (one `printer`) migrates on read: that
printer is registered, shared, and stays the default; usage and the job log
are kept (old log rows read as `sent` / `failed`).

## CUPS

On demand only. `lpstat -p -d` (printers, state, default; none is normal) and
`lpstat -v` (device URIs), run with `LC_ALL=C` so the English text the parser
reads is what CUPS prints. States: idle, printing, disabled, stopped, unknown;
`online` is false for disabled / stopped. Every command is `execFile` with an
argument array; nothing a caller wrote reaches a shell.

`lp -d <printer> -n <copies> [-o sides=two-sided-long-edge] -t <title> <tmpfile>`
— the printer is always one `lpstat` lists right now; the title has control
characters stripped and is cut at 80 characters; the PDF goes to a `0600`
temp file that is removed afterwards. The CUPS job id comes from
`request id is X-42 (1 file(s))`.

## Jobs and the queue

One record per request on every host it touches: `kind` `local` (this host's
app, this host's printer), `peer` (a linked host's app on this host's
printer: `from`, `ref`), `remote` (this host's app on another host's printer:
`host`). Status: `queued`, `waiting-for-host`, `sent`, `done`, `failed`,
`expired`, `cancelled`; `printing` and `done` are read from `lpstat -o` /
`lpstat -W completed -o` on demand.

- **Admission** (on the host that owns the printer): enabled, app allowed,
  printer registered (and `shared` for a `peer` job), `%PDF-`, ≤ 20 MB,
  printer listed by CUPS, page count, cap. The cap is reserved here.
- **Printer offline** (disabled / stopped) — `whenOffline: 'queue'` (default):
  the job is `queued` with its PDF and goes to `lp` when the printer is back;
  `'reject'`: refused, `code: 'printer-offline'`. At most 50 live jobs
  (`queue-full`).
- **The queue runs** on demand (`status`, `printers`, `job`, the panel, a peer
  reconnect) and from a 60 s timer that exists only while a job is live. A
  queued job is checked again before `lp`: printing switched off → it waits;
  the app no longer allowed or the printer unregistered / unshared → `failed`.
- **Expiry** — a queued or waiting job older than `queueKeepHours` is
  `expired`: PDF deleted, reserved pages returned.
- **lp failure** — pages returned, the PDF kept until the keep time ends
  (Retry). A policy refusal keeps no PDF.
- **Cancel** — a `queued` / `waiting-for-host` job: pages returned, PDF
  deleted. A job already with CUPS is `already-sent`.

## The app surface

- `status()` → `{ available, printer, online, pagesLeftToday }` for the
  default printer. `available` = enabled AND the default printer still listed
  (by CUPS, or for a fleet default in the fleet's list) AND the caller
  allowed; otherwise `printer` / `pagesLeftToday` are `null`. A fleet default
  reports its id and the advertised online state.
- `printers()` → `[{ id, host, name, local, default, online, state, shared,
  pagesLeftToday }]`: registered printers (while enabled) and the fleet's
  shared ones; `[]` when this host's allow list does not name the app. `id` =
  `<host>:<cups name>`.
- `pdf({ pdf?, pdfBase64?, title, copies?, duplex?, printer?, whenOffline? })`
  → `{ ok, jobId, printer, pages, status?, error?, code? }`. `pdf` is a
  `vc-artifact://` uri the app may read (`app-artifacts.canRead` as `{ type:
  'app', app }`); `copies` is clamped to 1–5. Without `printer` and printed at
  once on a local default the answer is unchanged (`jobId` = the CUPS id); a queued job, or a call
  naming a `printer`, answers with the record id (`pj-…`) and `status`. Never
  throws; a refusal is `ok: false` with `error` and `code` and costs no pages.
- `job(jobId)` → `{ ok, id, status, printer, host, pages, error, code, … }`
  (record id or CUPS id, the caller's own jobs only); `cancel(jobId)` → `{ ok,
  status, error?, code? }`.
- Pages: `pdfinfo`, else `qpdf --show-npages`, else a scan counting
  `/Type /Page` objects (not `/Pages`). The scan sees no page packed in a
  compressed object stream; it then reports 0 and the PDF is refused.

Lane (`docs/horst-lanes.md`): `print.pdf` and `print.cancel` are `never` —
physical, outward acts; `print.status`, `print.printers`, `print.job` are
deferred. Not revocable (the allow list is the control), not in a standalone
app (the engine lives in the dashboard process).

## Setup → Printer

Owner only (`ownerConnection`). The CUPS printers with state and device, each
with **Registered**, **Share with fleet** and **Default**; enable,
default duplex, allowed apps (comma list), daily cap, keep time, **Save** (one
form group, `docs/apps-view.md`), **Print test page** (a one-page A4 PDF generated in code; needs a default
printer of this host — disabled for a fleet default, `fleet-default` —, skips
enabled / allow list / cap, still needs the printer online); the fleet's
printers (host, online state, a **Default** radio in the same group — a fleet
default that left the list stays, shown "not advertised"); the last 20 jobs with
**Retry** (a failed or expired job whose PDF is still kept; policy and
cap are checked again) and **Cancel** (queued / waiting). The panel is in
English like the rest of Setup.

## Not built

- Page ranges, paper size / tray / colour options, `fit-to-page`: the printer's
  own defaults apply.
- A per-app or per-printer cap, or a per-printer allow list (one cap and one
  list per host).
- Printing from non-PDF input; Horst printing (no card kind).
- Cancelling a job CUPS already has, or a live job-status push to the panel.
- Network printer discovery or adding a printer to CUPS.
- Page counting inside compressed object streams without `pdfinfo` / `qpdf`.
