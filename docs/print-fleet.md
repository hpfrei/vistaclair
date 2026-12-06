# Fleet printing (`print-fleet.js`)

Every host of a fleet — the master and each slave — registers its own CUPS
printers (`docs/print.md`); the shared ones (Setup → Printer, **Share with
fleet**, on by default) are advertised to every linked
host, and an app prints on any of them with `ctx.print.pdf({ printer: id })`.
The host that owns the printer decides and keeps the job; the link only
carries it. No new port: the peer channel and the slave's `/api/peer` routes,
same token, same https rule, same auth-failure limiter (`docs/federation.md`).

| File | Side | Duty |
|---|---|---|
| `src/apps/print-fleet.js` | both | `createFleet({ engine, transport })`: the union, send / status / cancel, the master's relay, the routes' handlers; `realTransport()`; the default instance (`init`) |
| `src/apps/platform-print.js` | both | policy, records, queue; `acceptFromPeer`, `peerStatus`, `peerCancel`, `advertised`, `outboxFile` |
| `src/apps/peer-channel.js` | both | `printers` in the slave snapshot, `pushStatus()`, `onSnapshot`, `fr:pr` push, `fr:req` ops `pr.*` (`onSlaveRequest(fn, { prefix: 'pr.' })`) |
| `src/apps/peer-server.js` | slave | `/api/peer/print/*` |

## Ids

- Host: `master` on the master; on a slave the name the master knows it by
  (the `you` of the last `fr:pr`, else `host-config` `slave.name`).
- Printer: `<host>:<cups name>` (the host is a slug without `:`).
- Job: the caller's record id `pj-<16 hex>` is the `ref` the owning host keys
  its record by (`from` + `ref`); a repeat of the same ref is the same job.

## Advertising

| Direction | How | When |
|---|---|---|
| slave → master | `printers: [{ name, online, state }]` in the `hello` / `status` snapshot (`advertised()`: registered, shared, while printing is enabled) | connect, health change, the 5-minute keepalive, and `pushStatus()` after a printer setting changes |
| master → every slave | `fr:pr { you, printers: [{ id, host, name, online, state }] }`: the master's own shared printers plus every slave's | a slave connects or drops, a slave's list changes, the master's settings change |

`online` is the printer's state AND the link: a slave's printers read
offline on the master while its channel is down, and every fleet printer reads
offline on a slave while its master is. Lists are cleaned on receipt (≤ 32 a
host, ≤ 256 in the union, names `PRINTER_RE`). The master keeps the slaves'
lists in memory (they refill at the next connect); a slave keeps the last union.

## A fleet printer as the default

A host's default (`settings.printer`) may be a fleet id — the way a host
without a CUPS printer of its own prints at all. Saving one needs it in the
fleet's list at that moment; it is not registered locally. `pdf()` without
`printer` then takes the same path as a named fleet printer (this host's
enabled switch and allow list first, then the owning host's policy) and
answers with the record id and `status`. `status()` reports the id and the
advertised online state; a default that leaves the list stays set and reads
`available: false` until it is back. The test page stays local
(`fleet-default`).

## Carrying a job

| Caller → owner | Transport |
|---|---|
| master → slave | `POST /api/peer/print/jobs?ref&app&printer&title&copies&duplex&whenOffline&from` with the PDF as the raw body (`peer-client.uploadFile`, `Content-Length` ≤ 20 MB checked before reading) → `{ job }` |
| slave → master | `fr:req pr.print { ref, app, printer, title, copies, duplex, whenOffline, size, sha256 }`; the master pulls `GET /api/peer/print/outbox/:ref` from that slave (`peer-client.download`, ≤ the announced size), checks size + sha256, then prints |
| slave → slave | the same `pr.print` to the master, which relays with `POST /print/jobs` to the owning slave (`from` = the asking slave) |
| status / cancel | master → slave `GET` / `DELETE /api/peer/print/jobs/:ref?from`; slave → master `pr.status` / `pr.cancel { ref, printer }` (relayed the same way) |

Why not fleet-remote or the data publish: those are an app calling its own
copy on a slave (governed per call, app handlers) or blob sets for the same
app; printing is a platform act on another host's device, with that host's
policy. The PDF never crosses the channel (128 KB frames): the master, which
holds the peer token, pulls it, as in `docs/fleet-data-up.md`.

## Identity and policy

The owning host counts a job as `<app>@<from>`; `from` is what the link
authenticated: on the master the channel's peer name, on a slave the master's
word (it holds the token, the star's centre). Any host or `from` in the
payload is ignored; an app name with `@` is refused (`bad-app`). Checks:

- **Calling host**: its own allow list names the app (plain), the PDF is a
  PDF ≤ 20 MB — before anything is sent.
- **Owning host**: printing enabled, `app@from` or `*@from` on its allow list,
  the printer registered and `shared`, the cap (counted under `app@from`), the
  printer online — or the queue (`docs/print.md` "Jobs and the queue").

## Unreachable hosts

The caller writes its record and the PDF (`outbox/`) before sending. No link,
a timeout or a network error → `waiting-for-host` (`whenOffline: 'queue'`) or
`failed`, `code: 'offline'` / `'timeout'` (`'reject'`). A waiting job is sent
again when the link comes back (the master's `connected`, the slave's master
connect) or by the queue timer, and expires like a queued one. A timeout after
the owner took the job is safe: the retry carries the same ref. An owner that
answers 404 without a code predates fleet printing → `failed`, `no-handler`
("update vc there"). Status (`job()`) of a fleet job is asked of the owning
host on demand.

## Not built

- Slave-to-slave links (everything between slaves goes through the master).
- IPP / CUPS sharing between hosts (it would bypass the allow list, the cap
  and the job log), network printer discovery.
- A per-printer allow list; per-app caps.
- Persisting the slaves' printer lists on the master across a restart.
