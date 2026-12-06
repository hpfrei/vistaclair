// platform-print — printing through CUPS, for every app (`ctx.print`).
//
// The engine owns every rule; the capability module (capabilities/print.js)
// only narrows who is calling. Discovery is on demand (`lpstat`); the only
// timer runs while a job waits in the queue. Every CUPS command is an execFile
// argument array — nothing a caller wrote is ever part of a shell string. The
// state (settings, registered printers, per-day page counts, job records) is
// one JSON file beside the other platform stores, and a queued PDF is a 0600
// file under `.platform-print/`, so a reload or a restart loses nothing
// (docs/print.md). Printers of linked hosts are reached through the fleet
// half, print-fleet.js (docs/print-fleet.md), attached with `attachFleet`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');

const MAX_PDF_BYTES = 20 * 1024 * 1024;
const MAX_COPIES = 5;
const TITLE_MAX = 80;
const JOBS_KEPT = 200;
const QUEUE_MAX = 50;              // live queued / waiting jobs per host
const USAGE_DAYS_KEPT = 8;
const EXEC_TIMEOUT_MS = 15000;
const DRAIN_EVERY_MS = 60 * 1000;  // only while the queue is not empty
const MAX_PRINTERS = 32;
const APP_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const HOST_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
// An allow-list entry: `app` (this host's app), `app@host` (that app on a
// linked host), `*@host` (every app of that host).
const ENTRY_RE = /^(?:[a-z0-9][a-z0-9_-]{0,63}(?:@[a-z0-9][a-z0-9._-]{0,63})?|\*@[a-z0-9][a-z0-9._-]{0,63})$/i;
const PRINTER_RE = /^[^\s/#\\'"?\x00-\x1f\x7f]{1,127}$/;
const ID_RE = /^pj-[0-9a-f]{16}$/;
const LIVE = new Set(['queued', 'waiting-for-host', 'sending']);

const DEFAULT_SETTINGS = Object.freeze({
  enabled: false,
  printer: null,
  printers: [],
  allowedApps: ['gymihorst'],
  dailyPageCap: 60,
  duplex: false,
  queueKeepHours: 24,
});

let appsDir = null;
let state = null; // { settings, usage: { 'YYYY-MM-DD': { app: pages } }, jobs: [] }
let runner = null; // test seam: (cmd, args) => Promise<{ code, stdout, stderr }>
let deps = {};     // test seam: { artifacts }
let fleet = null;  // print-fleet instance (attachFleet)
let drainTimer = null;
let draining = null;
let clock = () => new Date();

// ---- process ----------------------------------------------------------------

// Resolves, never rejects: a missing binary is code 'ENOENT'. LC_ALL=C pins the
// English lpstat wording the parser reads.
function run(cmd, args) {
  if (runner) return Promise.resolve(runner(cmd, args));
  return new Promise((resolve) => {
    childProcess.execFile(cmd, args, {
      timeout: EXEC_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
    }, (err, stdout, stderr) => {
      if (!err) return resolve({ code: 0, stdout: stdout || '', stderr: stderr || '' });
      resolve({ code: err.code === 'ENOENT' ? 'ENOENT' : (typeof err.code === 'number' ? err.code : 1), stdout: stdout || '', stderr: stderr || err.message || '' });
    });
  });
}

// ---- state ------------------------------------------------------------------

function statePath() {
  if (!appsDir) throw new Error('platform-print not initialised');
  return path.join(appsDir, '.platform-print.json');
}

function cleanPrinters(list) {
  const out = [];
  for (const p of Array.isArray(list) ? list : []) {
    const name = typeof p === 'string' ? p : p?.name;
    if (typeof name !== 'string' || !PRINTER_RE.test(name) || out.some((x) => x.name === name)) continue;
    out.push({ name, shared: typeof p === 'object' && p.shared === false ? false : true });
    if (out.length >= MAX_PRINTERS) break;
  }
  return out;
}

// A settings file from before several printers (one `printer`) migrates here:
// that printer becomes the default and is registered, shared. `printer` (the
// default) is a registered local name or a fleet id `<host>:<cups name>`.
function sanitizeSettings(raw) {
  const s = { ...DEFAULT_SETTINGS, printers: [], allowedApps: DEFAULT_SETTINGS.allowedApps.slice() };
  if (!raw || typeof raw !== 'object') return s;
  if (typeof raw.enabled === 'boolean') s.enabled = raw.enabled;
  if (typeof raw.printer === 'string' && raw.printer) s.printer = raw.printer;
  s.printers = cleanPrinters(raw.printers);
  if (s.printer && !s.printers.some((p) => p.name === s.printer) && (!Array.isArray(raw.printers) || !parsePrinterId(s.printer))) {
    s.printers.unshift({ name: s.printer, shared: true });
  }
  if (Array.isArray(raw.allowedApps)) s.allowedApps = [...new Set(raw.allowedApps.filter((a) => typeof a === 'string' && ENTRY_RE.test(a)))].slice(0, 50);
  if (Number.isFinite(raw.dailyPageCap)) s.dailyPageCap = Math.max(0, Math.min(1000, Math.floor(raw.dailyPageCap)));
  if (typeof raw.duplex === 'boolean') s.duplex = raw.duplex;
  if (Number.isFinite(raw.queueKeepHours)) s.queueKeepHours = Math.max(1, Math.min(168, Math.floor(raw.queueKeepHours)));
  return s;
}

// Job records from before the queue (`{ ok, jobId, error }`) read as sent / failed.
function migrateJob(j) {
  if (!j || typeof j !== 'object') return null;
  if (j.status) return j;
  return {
    ...j, kind: 'local', status: j.ok ? 'sent' : 'failed', cupsJobId: j.jobId || null,
    id: typeof j.id === 'string' && ID_RE.test(j.id) ? j.id : newId(),
  };
}

function load() {
  if (state) return state;
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(statePath(), 'utf-8')) || {}; } catch { raw = {}; }
  state = {
    settings: sanitizeSettings(raw.settings),
    usage: raw.usage && typeof raw.usage === 'object' ? raw.usage : {},
    jobs: (Array.isArray(raw.jobs) ? raw.jobs : []).map(migrateJob).filter(Boolean),
  };
  // A forward cut by a restart is retried like a job that waits for its host.
  for (const j of state.jobs) if (j.status === 'sending') j.status = 'waiting-for-host';
  return state;
}

// The record list keeps every live job and the newest finished ones.
function trimJobs(jobs) {
  if (jobs.length <= JOBS_KEPT) return jobs;
  let drop = jobs.length - JOBS_KEPT;
  return jobs.filter((j) => {
    if (drop > 0 && !LIVE.has(j.status)) { drop--; if (j.file) removeFile(j); return false; }
    return true;
  });
}

function save() {
  const st = load();
  const keep = Object.keys(st.usage).sort().slice(-USAGE_DAYS_KEPT);
  for (const d of Object.keys(st.usage)) if (!keep.includes(d)) delete st.usage[d];
  st.jobs = trimJobs(st.jobs);
  const tmp = statePath() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2));
  fs.renameSync(tmp, statePath());
}

function init(options = {}) {
  if (!options.appsDir) throw new Error('platform-print.init requires appsDir');
  appsDir = options.appsDir;
  state = null;
  load();
  scheduleDrain();
}

function shutdown() {
  if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
}

// Tests only. `now` pins the clock.
function _reset({ dir, exec, artifacts, now } = {}) {
  shutdown();
  appsDir = dir || null;
  state = null;
  runner = exec || null;
  deps = artifacts ? { artifacts } : {};
  fleet = null;
  draining = null;
  busy.clear();
  remoteLeft.clear();
  clock = now || (() => new Date());
}

function attachFleet(f) { fleet = f || null; }
function settings() { const s = load().settings; return { ...s, printers: s.printers.map((p) => ({ ...p })), allowedApps: s.allowedApps.slice() }; }

// Local calendar day: the cap resets at the host's midnight.
function dayKey(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

function usedToday(app, now) {
  const u = load().usage[dayKey(now)] || {};
  return Number(u[app]) || 0;
}

function addUsage(app, pages, now, day) {
  const st = load();
  const k = day || dayKey(now);
  st.usage[k] = st.usage[k] || {};
  st.usage[k][app] = Math.max(0, (Number(st.usage[k][app]) || 0) + pages);
}

function pagesLeft(app, now) {
  const cap = load().settings.dailyPageCap;
  return Math.max(0, cap - usedToday(app, now));
}

// The allow list: `app` is a plain name of this host or `app@host`.
function isAllowed(app) {
  const list = load().settings.allowedApps;
  if (list.includes(app)) return true;
  const at = app.indexOf('@');
  return at > 0 && list.includes('*' + app.slice(at));
}

function registered(name) { return load().settings.printers.find((p) => p.name === name) || null; }

// ---- CUPS discovery ---------------------------------------------------------

// `lpstat -p -d` → { printers: [{ name, state, online, job?, since?, reason? }], defaultPrinter }
// States: idle | printing | disabled | stopped | unknown. Pure; the fixtures in
// test/fixtures/lpstat-* are real output.
function parsePrinters(text) {
  const printers = [];
  let defaultPrinter = null;
  let last = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    let m;
    if ((m = /^printer (\S+) is idle\.(?:\s+enabled since (.+))?$/.exec(line))) {
      last = { name: m[1], state: 'idle', online: true, since: m[2] || null };
      printers.push(last);
    } else if ((m = /^printer (\S+) (?:now printing|is printing) (\S+?)\.(?:\s+enabled since (.+))?$/.exec(line))) {
      last = { name: m[1], state: 'printing', online: true, job: m[2], since: m[3] || null };
      printers.push(last);
    } else if ((m = /^printer (\S+) (?:disabled|is disabled) since (.+?)(?: -)?$/.exec(line))) {
      last = { name: m[1], state: 'disabled', online: false, since: m[2] };
      printers.push(last);
    } else if ((m = /^printer (\S+) (?:is )?stopped(?: since (.+?))?(?: -)?$/.exec(line))) {
      last = { name: m[1], state: 'stopped', online: false, since: m[2] || null };
      printers.push(last);
    } else if ((m = /^printer (\S+) /.exec(line))) {
      last = { name: m[1], state: 'unknown', online: true, since: null };
      printers.push(last);
    } else if (/^\s+\S/.test(line) && last && !last.reason && !last.online) {
      last.reason = line.trim().slice(0, 200);
    } else if ((m = /^system default destination: (\S+)\s*$/.exec(line))) {
      defaultPrinter = m[1];
    }
  }
  return { printers, defaultPrinter };
}

// `lpstat -v` → { NAME: deviceUri }
function parseDevices(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^device for (\S+): (.+?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

// `lpstat -o` lines: `<printer>-<id> <user> <bytes> <date…>` → job ids.
function parseJobIds(text) {
  const ids = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^(\S+-\d+)\s+\S+\s+\d+\s/.exec(line);
    if (m) ids.push(m[1]);
  }
  return ids;
}

// Never throws. `cups: false` when lpstat itself is missing. "No destinations
// added" (exit 1) is a normal empty list.
async function discover() {
  const p = await run('lpstat', ['-p', '-d']);
  if (p.code === 'ENOENT') return { cups: false, error: 'CUPS (lpstat) is not installed on this host', printers: [], defaultPrinter: null };
  const v = await run('lpstat', ['-v']);
  const parsed = parsePrinters(p.stdout);
  const devices = parseDevices(v.stdout);
  const printers = parsed.printers.map((x) => ({ ...x, device: devices[x.name] || null }));
  const noDest = /No destinations added/i.test(p.stderr + p.stdout);
  const out = { cups: true, printers, defaultPrinter: parsed.defaultPrinter };
  if (p.code !== 0 && !noDest && !printers.length) out.error = (p.stderr || p.stdout || 'lpstat failed').trim().slice(0, 200);
  return out;
}

// ---- PDF --------------------------------------------------------------------

function isPdf(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-';
}

// Page objects only (`/Type /Page`, never `/Pages`). Misses pages packed in
// compressed object streams — then it returns 0 and the caller refuses.
function countPagesFallback(buf) {
  const s = buf.toString('latin1');
  const m = s.match(/\/Type\s*\/Page(?![A-Za-z])/g);
  return m ? m.length : 0;
}

async function countPages(file, buf) {
  const info = await run('pdfinfo', [file]);
  if (info.code === 0) {
    const m = /^Pages:\s+(\d+)/m.exec(info.stdout);
    if (m && Number(m[1]) > 0) return Number(m[1]);
  }
  if (info.code === 'ENOENT') {
    const q = await run('qpdf', ['--show-npages', file]);
    if (q.code === 0 && /^\d+\s*$/.test(q.stdout) && Number(q.stdout) > 0) return Number(q.stdout);
  }
  return countPagesFallback(buf);
}

// The owner's test page: one A4 page, hand-written PDF (Helvetica, no deps).
function testPagePdf({ printer = '', when = new Date() } = {}) {
  const esc = (t) => String(t).replace(/[^\x20-\x7e]/g, '?').replace(/([\\()])/g, '\\$1');
  const lines = [
    [24, 'Vistaclair - Test page'],
    [12, 'This page was printed by Vistaclair Pro.'],
    [12, `Printer: ${printer}`],
    [12, `Time: ${when.toISOString()}`],
  ];
  let content = 'BT\n';
  let first = true;
  for (const [size, text] of lines) {
    content += `/F1 ${size} Tf\n${first ? '56 780 Td' : `0 -${size === 12 ? 22 : 34} Td`}\n(${esc(text)}) Tj\n`;
    first = false;
  }
  content += 'ET\n0.5 w 56 700 483 0 re S\n56 100 483 560 re S\n';
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}endstream`,
  ];
  let out = '%PDF-1.4\n';
  const offs = [];
  objs.forEach((o, i) => { offs.push(Buffer.byteLength(out, 'latin1')); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// ---- printing ---------------------------------------------------------------

function sanitizeTitle(t) {
  const s = String(t == null ? '' : t).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(s).slice(0, TITLE_MAX).join('') || 'Vistaclair';
}

function clampCopies(c) {
  const n = Math.round(Number(c));
  return Number.isFinite(n) ? Math.max(1, Math.min(MAX_COPIES, n)) : 1;
}

// The one argument array lp is run with.
function buildLpArgs({ printer, copies, duplex, title, file }) {
  const args = ['-d', printer, '-n', String(clampCopies(copies))];
  if (duplex) args.push('-o', 'sides=two-sided-long-edge');
  args.push('-t', sanitizeTitle(title), file);
  return args;
}

function parseJobId(text) {
  const m = /request id is (\S+) \(/.exec(String(text || ''));
  return m ? m[1] : null;
}

function artifacts() { return deps.artifacts || require('./app-artifacts'); }

// pdf bytes from a vc-artifact:// uri the app may read, or base64. Returns
// { buf } | { error }. Sizes are checked BEFORE the bytes are read or decoded.
function readInput(app, params) {
  if (params.pdf != null && params.pdf !== '') {
    if (typeof params.pdf !== 'string') return { error: 'pdf must be a vc-artifact:// uri string' };
    const store = artifacts();
    const self = { type: 'app', app };
    const rec = store.get(params.pdf);
    if (!rec || !store.canRead(self, params.pdf)) return { error: 'unknown artifact, or this app may not read it' };
    if (rec.size > MAX_PDF_BYTES) return { error: 'PDF is larger than 20 MB' };
    const file = store.blobPath(params.pdf);
    try { return { buf: fs.readFileSync(file) }; } catch { return { error: 'artifact bytes are not readable' }; }
  }
  if (typeof params.pdfBase64 === 'string' && params.pdfBase64) {
    const b64 = params.pdfBase64.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
    if (Math.floor(b64.length * 3 / 4) > MAX_PDF_BYTES) return { error: 'PDF is larger than 20 MB' };
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return { error: 'pdfBase64 is not valid base64' };
    return { buf: Buffer.from(b64, 'base64') };
  }
  return { error: 'pdf (a vc-artifact:// uri) or pdfBase64 is required' };
}

// ---- job records and the queue ----------------------------------------------
//
// One record per print request, on every host it touches:
//   kind 'local'  — an app of this host on a printer of this host
//   kind 'peer'   — a linked host's app on a printer of this host (`from`, `ref`)
//   kind 'remote' — an app of this host on a linked host's printer (`host`;
//                   its id is the `ref` the owning host keys the job by)
// Status: queued | waiting-for-host | sent | done | failed | expired |
// cancelled (`sending` while a forward is under way; `printing` is read
// from CUPS on demand and never stored).

const STATUSES = new Set(['waiting-for-host', 'queued', 'sent', 'printing', 'done', 'failed', 'expired', 'cancelled']);
const busy = new Set();          // record ids with an lp run or a forward under way
const remoteLeft = new Map();    // `${host}|${app}` → { day, left } from the owning host's last answer

function newId() { return 'pj-' + crypto.randomBytes(8).toString('hex'); }
function nowIso() { return clock().toISOString(); }
function liveCount() { return load().jobs.filter((j) => LIVE.has(j.status)).length; }
function expiry(now) { return new Date(now.getTime() + load().settings.queueKeepHours * 3600 * 1000).toISOString(); }
function touch(rec, patch) { Object.assign(rec, patch, { updatedAt: nowIso() }); }

function spoolDir(sub) {
  const dir = path.join(appsDir, '.platform-print', sub);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
function storeFile(rec, sub, buf) {
  fs.writeFileSync(path.join(spoolDir(sub), rec.id + '.pdf'), buf, { mode: 0o600 });
  rec.file = `${sub}/${rec.id}.pdf`;
}
function filePath(rec) {
  return rec.file && /^(queue|outbox)\/pj-[0-9a-f]{16}\.pdf$/.test(rec.file) ? path.join(appsDir, '.platform-print', rec.file) : null;
}
function readFile(rec) { const f = filePath(rec); if (!f) return null; try { return fs.readFileSync(f); } catch { return null; } }
function removeFile(rec) {
  const f = filePath(rec);
  if (f) { try { fs.unlinkSync(f); } catch {} }
  rec.file = null;
}
function giveBack(rec) {
  if (rec.reserved) { addUsage(rec.app, -rec.reserved, null, rec.reservedDay); rec.reserved = 0; }
}
function addJob(rec) { load().jobs.push(rec); return rec; }

const fail = (error, code, extra = {}) => ({ ok: false, jobId: null, printer: null, pages: 0, error, code, ...extra });

const NOT_ENABLED = 'printing is not enabled — the owner sets it up in Setup → Printer';
function selfHost() { try { return (fleet && fleet.hostId()) || 'master'; } catch { return 'master'; } }

// `<host>:<cups name>` — the host is a slug without ':'.
function parsePrinterId(id) {
  if (typeof id !== 'string' || id.length > 200) return null;
  const i = id.indexOf(':');
  if (i < 1) return null;
  const host = id.slice(0, i);
  const name = id.slice(i + 1);
  return HOST_RE.test(host) && PRINTER_RE.test(name) ? { host, name } : null;
}

// The default printer: a registered local one, or a printer of another host
// (`{ fleet: true, host, name, id }`). A fleet default that left the fleet's
// list stays the default and reads as not available.
function defaultTarget(s = load().settings) {
  if (!s.printer) return null;
  if (registered(s.printer)) return { fleet: false, name: s.printer };
  const t = parsePrinterId(s.printer);
  if (t && t.host === selfHost()) return { fleet: false, name: t.name };
  if (t) return { fleet: true, host: t.host, name: t.name, id: s.printer };
  return { fleet: false, name: s.printer };
}
function fleetEntry(id) {
  try { return (fleet ? fleet.list() : []).find((f) => f.id === id) || null; } catch { return null; }
}

// Policy, page count, cap, then lp — or the queue when the printer is offline.
// Works on `rec` (already in the record list) and returns it. `bypass` (the
// owner's test page) skips the enabled switch, the allow list and the cap.
async function admit(rec, buf, { whenOffline = 'queue', bypass = false, now = clock() } = {}) {
  const s = load().settings;
  const reject = (error, code) => { touch(rec, { status: 'failed', error, code }); save(); return rec; };

  if (!bypass) {
    if (!s.enabled) return reject(NOT_ENABLED, 'not-enabled');
    if (!isAllowed(rec.app)) return reject(`app "${rec.app}" is not allowed to print`, 'not-allowed');
  }
  const dflt = rec.printer ? null : defaultTarget(s);
  if (dflt && dflt.fleet) return reject('the default printer is on another host', 'unknown-printer');
  const name = rec.printer || (dflt && dflt.name);
  if (!name) return reject('no printer selected', 'no-printer');
  rec.printer = name;
  const reg = registered(name);
  if (!reg) return reject(`printer "${name}" is not registered on this host`, 'unknown-printer');
  if (rec.kind === 'peer' && !reg.shared) return reject(`printer "${name}" is not shared with the fleet`, 'not-shared');
  if (!isPdf(buf)) return reject('not a PDF (missing %PDF- header)', 'not-pdf');
  if (buf.length > MAX_PDF_BYTES) return reject('PDF is larger than 20 MB', 'too-large');

  const found = await discover();
  const printer = found.printers.find((p) => p.name === name);
  if (!printer) return reject(`printer "${name}" is not available`, 'unknown-printer');
  const queue = !printer.online && whenOffline === 'queue' && !bypass;
  if (!printer.online && !queue) return reject(`printer "${name}" is ${printer.state}`, 'printer-offline');
  if (queue && liveCount() >= QUEUE_MAX) return reject(`the print queue is full (${QUEUE_MAX} jobs)`, 'queue-full');

  const file = path.join(os.tmpdir(), `vc-print-${process.pid}-${crypto.randomBytes(6).toString('hex')}.pdf`);
  try {
    fs.writeFileSync(file, buf, { mode: 0o600 });
    rec.pages = await countPages(file, buf);
    if (!rec.pages) return reject('could not determine the page count of this PDF', 'no-pages');
    const total = rec.pages * rec.copies;
    if (!bypass) {
      const left = pagesLeft(rec.app, now);
      if (total > left) return reject(`daily page limit reached (${total} pages requested, ${left} left today)`, 'cap');
      addUsage(rec.app, total, now);
      rec.reserved = total;
      rec.reservedDay = dayKey(now);
    }
    if (queue) {
      storeFile(rec, 'queue', buf);
      touch(rec, { status: 'queued', error: `printer "${name}" is ${printer.state}`, code: 'printer-offline', expiresAt: expiry(now) });
      save();
      scheduleDrain();
      return rec;
    }
    return await send(rec, file, { keep: bypass ? null : buf });
  } catch (err) {
    giveBack(rec);
    return reject(`print failed: ${String(err && err.message || err).slice(0, 200)}`, 'error');
  } finally {
    try { fs.unlinkSync(file); } catch {}
  }
}

// lp. A failure gives the reserved pages back and keeps the PDF (Erneut
// senden) until the keep time ends; success drops a queued copy.
async function send(rec, file, { keep = null } = {}) {
  const s = load().settings;
  const useDuplex = rec.duplex == null ? !!s.duplex : !!rec.duplex;
  const r = await run('lp', buildLpArgs({ printer: rec.printer, copies: rec.copies, duplex: useDuplex, title: rec.title, file }));
  if (r.code !== 0) {
    giveBack(rec);
    if (keep && !rec.file) { try { storeFile(rec, 'queue', keep); } catch {} }
    touch(rec, { status: 'failed', error: `lp failed: ${(r.stderr || r.stdout || `exit ${r.code}`).trim().slice(0, 200)}`, code: 'lp-failed', expiresAt: rec.file ? expiry(clock()) : null });
    save();
    return rec;
  }
  removeFile(rec);
  touch(rec, { status: 'sent', cupsJobId: parseJobId(r.stdout), duplex: useDuplex, error: null, code: null, reserved: 0, expiresAt: null });
  save();
  return rec;
}

function expire(rec) {
  giveBack(rec);
  removeFile(rec);
  touch(rec, { status: 'expired', error: `not printed within ${load().settings.queueKeepHours} h`, code: 'expired' });
}

// The queue runner: expiry, queued jobs whose printer is online again, and
// jobs waiting for their host. Single-flight; on demand (status, printers,
// job, the panel, a peer reconnect) and from a timer that exists only while a
// job is live.
function drain() {
  if (!appsDir) return Promise.resolve();
  if (!draining) draining = drainOnce().catch((err) => console.warn('[platform-print] queue:', err.message)).finally(() => { draining = null; scheduleDrain(); });
  return draining;
}

async function drainOnce() {
  const st = load();
  const now = clock().getTime();
  let changed = false;
  for (const j of st.jobs) {
    if (busy.has(j.id)) continue;
    const due = j.expiresAt && Date.parse(j.expiresAt) <= now;
    if (due && LIVE.has(j.status)) { expire(j); changed = true; }
    else if (due && j.file && (j.status === 'failed' || j.status === 'expired')) { removeFile(j); changed = true; }
  }
  if (changed) save();

  const queued = st.jobs.filter((j) => j.status === 'queued' && j.kind !== 'remote' && !busy.has(j.id));
  if (queued.length && st.settings.enabled) {
    const found = await discover();
    for (const j of queued) {
      if (j.status !== 'queued' || busy.has(j.id)) continue;
      const reg = registered(j.printer);
      if (!isAllowed(j.app) || !reg || (j.kind === 'peer' && !reg.shared)) {
        giveBack(j); removeFile(j);
        touch(j, { status: 'failed', error: 'no longer allowed on this printer', code: 'not-allowed' });
        save();
        continue;
      }
      const p = found.printers.find((x) => x.name === j.printer);
      if (!p || !p.online) continue;
      const f = filePath(j);
      if (!f || !fs.existsSync(f)) {
        giveBack(j);
        touch(j, { status: 'failed', error: 'the queued PDF is gone', code: 'error', file: null });
        save();
        continue;
      }
      busy.add(j.id);
      try { await send(j, f); } finally { busy.delete(j.id); }
    }
  }

  if (fleet) {
    for (const j of st.jobs.filter((x) => x.status === 'waiting-for-host' && !busy.has(x.id))) {
      let up = false;
      try { up = fleet.reachable(j.host); } catch {}
      if (!up) continue;
      busy.add(j.id);
      try { await forward(j); } finally { busy.delete(j.id); }
    }
  }
}

function scheduleDrain() {
  if (!appsDir) return;
  const live = load().jobs.some((j) => LIVE.has(j.status) && !(j.kind === 'remote' && j.status === 'queued'));
  if (!live) { if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; } return; }
  if (drainTimer) return;
  drainTimer = setTimeout(() => { drainTimer = null; drain(); }, DRAIN_EVERY_MS);
  if (drainTimer.unref) drainTimer.unref();
}

function kick() {
  if (appsDir && load().jobs.some((j) => LIVE.has(j.status))) drain();
}

// ---- the caller side of a fleet print ----------------------------------------

function applyOwner(rec, o) {
  const status = STATUSES.has(o?.status) ? o.status : 'failed';
  touch(rec, {
    status, ownerId: typeof o?.id === 'string' ? o.id.slice(0, 40) : rec.ownerId || null,
    cupsJobId: typeof o?.jobId === 'string' ? o.jobId.slice(0, 120) : null,
    pages: Number.isInteger(o?.pages) && o.pages >= 0 ? o.pages : rec.pages,
    error: typeof o?.error === 'string' ? o.error.slice(0, 300) : (status === 'failed' ? 'refused by the owning host' : null),
    code: typeof o?.code === 'string' ? o.code.slice(0, 40) : null,
    expiresAt: null,
  });
  if (Number.isInteger(o?.pagesLeftToday) && o.pagesLeftToday >= 0) remoteLeft.set(`${rec.host}|${rec.app}`, { day: dayKey(clock()), left: o.pagesLeftToday });
}

// Hand a remote record to its owning host (print-fleet.js). Unreachable →
// `waiting-for-host` (whenOffline 'queue') or failed; any answer of the
// owning host is mirrored and the outbox copy dropped.
async function forward(rec) {
  const buf = readFile(rec);
  if (!buf) {
    touch(rec, { status: 'failed', error: 'the waiting PDF is gone', code: 'error' });
    save();
    return rec;
  }
  touch(rec, { status: 'sending' });
  save();
  let r;
  try { r = await fleet.send(rec, buf, filePath(rec)); } catch (err) { r = { unreachable: true, code: err?.code || 'offline', error: String(err?.message || err) }; }
  if (!r || r.unreachable) {
    const code = typeof r?.code === 'string' ? r.code.slice(0, 40) : 'offline';
    const error = String(r?.error || `host "${rec.host}" is not reachable`).slice(0, 300);
    if (rec.whenOffline === 'reject') { removeFile(rec); touch(rec, { status: 'failed', error, code }); }
    else touch(rec, { status: 'waiting-for-host', error, code, expiresAt: rec.expiresAt || expiry(clock()) });
    save();
    scheduleDrain();
    return rec;
  }
  applyOwner(rec, r);
  removeFile(rec);
  save();
  return rec;
}

async function printRemote(app, base, target) {
  const { buf } = base;
  delete base.buf;
  const printerId = `${target.host}:${target.name}`;
  const refuse = (error, code) => { addJob({ ...base, kind: 'remote', host: target.host, printer: printerId, status: 'failed', error, code }); save(); return fail(error, code); };
  if (!isAllowed(app)) return refuse(`app "${app}" is not allowed to print`, 'not-allowed');
  if (!fleet) return refuse('this host is not linked to a fleet', 'no-fleet');
  if (!isPdf(buf)) return refuse('not a PDF (missing %PDF- header)', 'not-pdf');
  if (buf.length > MAX_PDF_BYTES) return refuse('PDF is larger than 20 MB', 'too-large');
  if (liveCount() >= QUEUE_MAX) return refuse(`the print queue is full (${QUEUE_MAX} jobs)`, 'queue-full');
  const rec = addJob({ ...base, kind: 'remote', host: target.host, printer: printerId, status: 'sending', expiresAt: expiry(clock()) });
  storeFile(rec, 'outbox', buf);
  save();
  busy.add(rec.id);
  try { await forward(rec); } finally { busy.delete(rec.id); }
  if (rec.status === 'failed') return fail(rec.error, rec.code, { pages: rec.pages });
  return { ok: true, jobId: rec.id, printer: printerId, pages: rec.pages, status: rec.status };
}

// ---- CUPS job state (on demand) -----------------------------------------------

async function cupsJobSets() {
  const [active, done] = await Promise.all([run('lpstat', ['-o']), run('lpstat', ['-W', 'completed', '-o'])]);
  return { active: new Set(parseJobIds(active.stdout)), done: new Set(parseJobIds(done.stdout)) };
}

// `sent` becomes `printing` / `done` from lpstat; `done` is kept.
function derive(rec, sets) {
  if (rec.status !== 'sent' || !rec.cupsJobId || rec.kind === 'remote' || !sets) return rec.status;
  if (sets.active.has(rec.cupsJobId)) return 'printing';
  if (sets.done.has(rec.cupsJobId)) { rec.status = 'done'; return 'done'; }
  return 'sent';
}

function view(rec, status = rec.status) {
  return {
    id: rec.id, status, printer: rec.printer, host: rec.kind === 'remote' ? rec.host : selfHost(),
    title: rec.title, copies: rec.copies, pages: rec.pages || 0, jobId: rec.cupsJobId || null,
    error: rec.error || null, code: rec.code || null, at: rec.at, updatedAt: rec.updatedAt || rec.at, expiresAt: rec.expiresAt || null,
  };
}

// ---- app-facing -------------------------------------------------------------

async function status(app, now = clock()) {
  const s = load().settings;
  const off = { available: false, printer: null, online: false, pagesLeftToday: null };
  kick();
  if (!s.enabled || !s.printer || !isAllowed(app)) return off;
  const dflt = defaultTarget(s);
  if (dflt.fleet) {
    const f = fleetEntry(dflt.id);
    if (!f) return off;
    const known = remoteLeft.get(`${dflt.host}|${app}`);
    return { available: true, printer: dflt.id, online: !!f.online, pagesLeftToday: known && known.day === dayKey(now) ? known.left : null };
  }
  const found = await discover();
  const p = found.printers.find((x) => x.name === dflt.name);
  if (!p) return off;
  save(); // persists the day rollover prune, cheap
  return { available: true, printer: p.name, online: p.online, pagesLeftToday: pagesLeft(app, now) };
}

// Every printer the app may aim at: this host's registered ones (when
// printing is on here) and the fleet's shared ones. Empty when this host's
// allow list does not name the app.
async function printers(app) {
  try {
    if (!isAllowed(app)) return [];
    kick();
    const s = load().settings;
    const self = selfHost();
    const out = [];
    if (s.enabled && s.printers.length) {
      const found = await discover();
      const left = pagesLeft(app, clock());
      for (const r of s.printers) {
        const p = found.printers.find((x) => x.name === r.name);
        out.push({ id: `${self}:${r.name}`, host: self, name: r.name, local: true, default: r.name === s.printer, online: !!p?.online, state: p ? p.state : 'missing', shared: r.shared, pagesLeftToday: left });
      }
    }
    const today = dayKey(clock());
    for (const f of fleet ? fleet.list() : []) {
      if (f.host === self) continue;
      const known = remoteLeft.get(`${f.host}|${app}`);
      out.push({ id: f.id, host: f.host, name: f.name, local: false, default: f.id === s.printer, online: !!f.online, state: f.state || null, shared: true, pagesLeftToday: known && known.day === today ? known.left : null });
    }
    return out;
  } catch { return []; }
}

// The local result keeps its old shape (`jobId` = the CUPS id) when the call
// named no printer and the page went out at once; a queued job, or a call
// that named a printer, answers with the record id and `status`.
function localResult(rec, printerId) {
  if (rec.status === 'failed') return fail(rec.error, rec.code, { pages: rec.pages });
  if (rec.status === 'sent' && !printerId) return { ok: true, jobId: rec.cupsJobId, printer: rec.printer, pages: rec.pages };
  return { ok: true, jobId: rec.id, printer: printerId || rec.printer, pages: rec.pages, status: rec.status };
}

async function printPdf(app, params = {}, now = clock()) {
  try {
    const p = params && typeof params === 'object' ? params : {};
    const whenOffline = p.whenOffline === 'reject' ? 'reject' : 'queue';
    const named = p.printer != null && p.printer !== '';
    const target = named ? parsePrinterId(p.printer) : null;
    if (named && !target) return fail('printer must be an id from printers()', 'bad-printer');
    const base = { id: newId(), at: now.toISOString(), app, title: sanitizeTitle(p.title), copies: clampCopies(p.copies), duplex: typeof p.duplex === 'boolean' ? p.duplex : null, pages: 0, cupsJobId: null, whenOffline };
    const input = readInput(app, p);
    if (input.error) {
      addJob({ ...base, kind: 'local', printer: named ? String(p.printer).slice(0, 200) : null, status: 'failed', error: input.error, code: 'bad-input' });
      save();
      return fail(input.error, 'bad-input');
    }
    const self = selfHost();
    const dflt = target ? null : defaultTarget();
    if (dflt && dflt.fleet) {
      if (!load().settings.enabled) {
        addJob({ ...base, kind: 'local', printer: null, status: 'failed', error: NOT_ENABLED, code: 'not-enabled' });
        save();
        return fail(NOT_ENABLED, 'not-enabled');
      }
      // The default is another host's printer: the same path as a named one,
      // the old result shape is kept for the caller that named none.
      return await printRemote(app, { ...base, buf: input.buf }, { host: dflt.host, name: dflt.name });
    }
    if (!target || target.host === self) {
      const rec = addJob({ ...base, kind: 'local', printer: target ? target.name : null, status: 'sending' });
      await admit(rec, input.buf, { whenOffline, now });
      return localResult(rec, target ? `${self}:${rec.printer}` : null);
    }
    return await printRemote(app, { ...base, buf: input.buf }, target);
  } catch (err) {
    return fail(String(err && err.message || err).slice(0, 200), 'error');
  }
}

function findJob(id, app) {
  if (typeof id !== 'string' || !id || id.length > 120) return null;
  const jobs = load().jobs;
  for (let i = jobs.length - 1; i >= 0; i--) {
    const j = jobs[i];
    if ((j.id === id || j.cupsJobId === id) && (app == null || (j.app === app && j.kind !== 'peer'))) return j;
  }
  return null;
}

// The app's own job. A remote one is asked of its owning host (on demand).
async function job(app, id) {
  try {
    const rec = findJob(id, app);
    if (!rec) return { ok: false, status: null, error: 'unknown job', code: 'unknown-job' };
    if (LIVE.has(rec.status)) await drain();
    if (rec.kind === 'remote' && fleet && ['queued', 'sent', 'printing'].includes(rec.status)) {
      try { const o = await fleet.status(rec); if (o && !o.unreachable) { applyOwner(rec, o); save(); } } catch {}
    }
    const sets = rec.status === 'sent' && rec.kind !== 'remote' ? await cupsJobSets() : null;
    const st = derive(rec, sets);
    if (st === 'done') save();
    return { ok: true, ...view(rec, st) };
  } catch (err) {
    return { ok: false, status: null, error: String(err?.message || err).slice(0, 200), code: 'error' };
  }
}

async function cancelRec(rec) {
  if (busy.has(rec.id)) return { ok: false, status: rec.status, error: 'the job is being sent right now', code: 'busy' };
  if (rec.kind === 'remote' && rec.status === 'queued') {
    let o = null;
    try { o = fleet ? await fleet.cancel(rec) : null; } catch {}
    if (!o || o.unreachable) return { ok: false, status: rec.status, error: `host "${rec.host}" is not reachable`, code: 'offline' };
    applyOwner(rec, o);
    save();
    return rec.status === 'cancelled' ? { ok: true, status: 'cancelled' } : { ok: false, status: rec.status, error: o.error || 'not cancelled', code: o.code || 'already-sent' };
  }
  if (rec.status === 'queued' || rec.status === 'waiting-for-host') {
    giveBack(rec);
    removeFile(rec);
    touch(rec, { status: 'cancelled', error: null, code: null, expiresAt: null });
    save();
    scheduleDrain();
    return { ok: true, status: 'cancelled' };
  }
  if (['sent', 'printing', 'done'].includes(rec.status)) return { ok: false, status: rec.status, error: 'the job is already with the printer', code: 'already-sent' };
  return { ok: false, status: rec.status, error: `the job is ${rec.status}`, code: 'finished' };
}

async function cancel(app, id) {
  try {
    const rec = findJob(id, app);
    if (!rec) return { ok: false, status: null, error: 'unknown job', code: 'unknown-job' };
    return await cancelRec(rec);
  } catch (err) {
    return { ok: false, status: null, error: String(err?.message || err).slice(0, 200), code: 'error' };
  }
}

// ---- the owning side of a fleet print (print-fleet.js calls these) -----------
// `from` is the linked host as the transport authenticated it — never a
// name in the payload. The app is a plain name and is counted as `app@from`.

function peerView(rec, status = rec.status) {
  return { ok: status !== 'failed', id: rec.id, status, jobId: rec.cupsJobId || null, pages: rec.pages || 0, error: rec.error || null, code: rec.code || null, pagesLeftToday: pagesLeft(rec.app, clock()) };
}

async function acceptFromPeer(from, args, buf) {
  try {
    const a = args && typeof args === 'object' ? args : {};
    if (typeof from !== 'string' || !HOST_RE.test(from) || from === selfHost()) return { ok: false, status: 'failed', error: 'bad origin host', code: 'bad-request' };
    if (typeof a.ref !== 'string' || !ID_RE.test(a.ref)) return { ok: false, status: 'failed', error: 'bad job ref', code: 'bad-request' };
    if (typeof a.app !== 'string' || !APP_RE.test(a.app)) return { ok: false, status: 'failed', error: 'bad app name', code: 'bad-app' };
    if (typeof a.printer !== 'string' || !PRINTER_RE.test(a.printer)) return { ok: false, status: 'failed', error: 'bad printer name', code: 'bad-printer' };
    const prior = load().jobs.find((j) => j.kind === 'peer' && j.from === from && j.ref === a.ref);
    if (prior) return peerView(prior);
    const rec = addJob({
      id: newId(), at: nowIso(), kind: 'peer', from, ref: a.ref, app: `${a.app}@${from}`, printer: a.printer,
      title: sanitizeTitle(a.title), copies: clampCopies(a.copies), duplex: typeof a.duplex === 'boolean' ? a.duplex : null,
      pages: 0, cupsJobId: null, status: 'sending',
    });
    if (!Buffer.isBuffer(buf)) { touch(rec, { status: 'failed', error: 'no PDF received', code: 'bad-request' }); save(); return peerView(rec); }
    await admit(rec, buf, { whenOffline: a.whenOffline === 'reject' ? 'reject' : 'queue' });
    return peerView(rec);
  } catch (err) {
    return { ok: false, status: 'failed', error: String(err?.message || err).slice(0, 200), code: 'error' };
  }
}

function peerRecord(from, ref) {
  return load().jobs.find((j) => j.kind === 'peer' && j.from === from && j.ref === ref) || null;
}

async function peerStatus(from, ref) {
  const rec = peerRecord(from, ref);
  if (!rec) return null;
  if (LIVE.has(rec.status)) await drain();
  const sets = rec.status === 'sent' ? await cupsJobSets() : null;
  return peerView(rec, derive(rec, sets));
}

async function peerCancel(from, ref) {
  const rec = peerRecord(from, ref);
  if (!rec) return null;
  const r = await cancelRec(rec);
  return { ...peerView(rec), ok: r.ok, ...(r.ok ? {} : { error: r.error, code: r.code }) };
}

// The staged PDF of a remote job this host is handing over: the master pulls
// it (GET /api/peer/print/outbox/:ref) while the job is being sent or waits.
function outboxFile(ref) {
  if (typeof ref !== 'string' || !ID_RE.test(ref)) return null;
  const rec = load().jobs.find((j) => j.id === ref && j.kind === 'remote' && (j.status === 'sending' || j.status === 'waiting-for-host'));
  const f = rec && filePath(rec);
  return f && fs.existsSync(f) ? f : null;
}

// What this host shares with the fleet: registered, shared printers, while
// printing is on here.
async function advertised() {
  try {
    const s = load().settings;
    if (!s.enabled) return [];
    const shared = s.printers.filter((p) => p.shared);
    if (!shared.length) return [];
    const found = await discover();
    return shared.map((r) => {
      const p = found.printers.find((x) => x.name === r.name);
      return { name: r.name, online: !!p?.online, state: p ? p.state : 'missing' };
    });
  } catch { return []; }
}

// ---- owner / admin (Setup panel only) ---------------------------------------

function selectedListed(s, found) {
  const d = defaultTarget(s);
  if (!d) return false;
  return d.fleet ? !!fleetEntry(d.id) : found.printers.some((p) => p.name === d.name);
}

async function adminState(now = clock()) {
  const st = load();
  kick();
  const found = await discover();
  const sets = found.cups ? await cupsJobSets() : null;
  const jobs = st.jobs.slice(-20).reverse().map((j) => {
    const status = derive(j, sets);
    const f = filePath(j);
    return {
      ...view(j, status), app: j.app, kind: j.kind || 'local', from: j.from || null, duplex: j.duplex,
      ok: !['failed', 'expired', 'cancelled'].includes(status),
      canRetry: (status === 'failed' || status === 'expired') && j.kind !== 'remote' && !!f && fs.existsSync(f),
      canCancel: status === 'queued' || status === 'waiting-for-host',
    };
  });
  const usage = {};
  for (const a of new Set([...st.settings.allowedApps.filter((x) => !x.startsWith('*')), ...Object.keys(st.usage[dayKey(now)] || {})])) usage[a] = usedToday(a, now);
  return {
    cups: found.cups, error: found.error || null,
    printers: found.printers, defaultPrinter: found.defaultPrinter,
    settings: settings(),
    selectedListed: selectedListed(st.settings, found),
    defaultFleet: !!defaultTarget(st.settings)?.fleet,
    host: selfHost(),
    fleet: fleet ? fleet.list().filter((f) => f.host !== selfHost()) : [],
    queued: st.jobs.filter((j) => LIVE.has(j.status)).length,
    usage, jobs,
  };
}

async function saveSettings(patch = {}) {
  const st = load();
  const next = { ...st.settings, printers: st.settings.printers.map((p) => ({ ...p })) };
  let found = null;
  const listed = async (name) => {
    found = found || await discover();
    return found.printers.some((p) => p.name === name);
  };
  if (patch.printers !== undefined) {
    if (!Array.isArray(patch.printers)) throw new Error('printers must be a list of { name, shared }');
    const list = [];
    for (const p of patch.printers) {
      const name = typeof p === 'string' ? p : p?.name;
      if (typeof name !== 'string' || !PRINTER_RE.test(name)) throw new Error(`invalid printer name "${String(name).slice(0, 40)}"`);
      if (list.some((x) => x.name === name)) continue;
      if (!next.printers.some((x) => x.name === name) && !(await listed(name))) throw new Error(`printer "${name}" is not listed by CUPS`);
      list.push({ name, shared: typeof p === 'object' && p.shared === false ? false : true });
    }
    if (list.length > MAX_PRINTERS) throw new Error(`at most ${MAX_PRINTERS} printers`);
    next.printers = list;
    if (next.printer && !defaultTarget(next)?.fleet && !list.some((x) => x.name === next.printer)) next.printer = list[0]?.name || null;
  }
  if (patch.printer !== undefined) {
    if (patch.printer === null || patch.printer === '') next.printer = null;
    else if (typeof patch.printer !== 'string' || patch.printer.length > 200) throw new Error('invalid printer');
    else if (!next.printers.some((x) => x.name === patch.printer) && parsePrinterId(patch.printer)
      && parsePrinterId(patch.printer).host !== selfHost() && !(await listed(patch.printer))) {
      // A fleet printer as the default: one this host sees now.
      if (!fleetEntry(patch.printer)) throw new Error(`printer "${patch.printer}" is not in the fleet's list`);
      next.printer = patch.printer;
    } else {
      if (!(await listed(patch.printer))) throw new Error(`printer "${patch.printer}" is not listed by CUPS`);
      next.printer = patch.printer;
      if (!next.printers.some((x) => x.name === patch.printer)) {
        if (next.printers.length >= MAX_PRINTERS) throw new Error(`at most ${MAX_PRINTERS} printers`);
        next.printers.push({ name: patch.printer, shared: true });
      }
    }
  }
  if (patch.enabled !== undefined) next.enabled = !!patch.enabled;
  if (patch.duplex !== undefined) next.duplex = !!patch.duplex;
  if (patch.dailyPageCap !== undefined) {
    const n = Number(patch.dailyPageCap);
    if (!Number.isInteger(n) || n < 0 || n > 1000) throw new Error('dailyPageCap must be a whole number from 0 to 1000');
    next.dailyPageCap = n;
  }
  if (patch.queueKeepHours !== undefined) {
    const n = Number(patch.queueKeepHours);
    if (!Number.isInteger(n) || n < 1 || n > 168) throw new Error('queueKeepHours must be a whole number from 1 to 168');
    next.queueKeepHours = n;
  }
  if (patch.allowedApps !== undefined) {
    if (!Array.isArray(patch.allowedApps)) throw new Error('allowedApps must be a list of app names');
    const bad = patch.allowedApps.find((a) => typeof a !== 'string' || !ENTRY_RE.test(a));
    if (bad !== undefined) throw new Error(`invalid app name "${String(bad).slice(0, 40)}" (app, app@host or *@host)`);
    next.allowedApps = [...new Set(patch.allowedApps)].slice(0, 50);
  }
  if (next.enabled && !next.printer) throw new Error('choose a default printer (this host\'s or a fleet printer) before enabling printing');
  st.settings = next;
  save();
  try { fleet?.changed(); } catch {}
  kick();
  const out = settings();
  return out;
}

async function testPage(now = clock()) {
  const s = load().settings;
  const d = defaultTarget(s);
  if (!d) return fail('select a printer first', 'no-printer');
  if (d.fleet) return fail('the test page prints on a default printer of this host only', 'fleet-default');
  const rec = addJob({ id: newId(), at: nowIso(), kind: 'local', app: 'setup', title: sanitizeTitle('Vistaclair test page'), copies: 1, duplex: false, pages: 0, printer: d.name, cupsJobId: null, status: 'sending' });
  await admit(rec, testPagePdf({ printer: d.name, when: now }), { bypass: true, now });
  return localResult(rec, null);
}

// Owner: Retry — a failed or expired job whose PDF is still kept
// goes through the policy and the cap again.
async function retryJob(id) {
  const rec = findJob(id, null);
  if (!rec || rec.kind === 'remote') return fail('unknown job', 'unknown-job');
  if (busy.has(rec.id)) return fail('the job is being sent right now', 'busy');
  if (rec.status !== 'failed' && rec.status !== 'expired') return fail(`the job is ${rec.status}`, 'not-failed');
  const buf = readFile(rec);
  if (!buf) return fail('the PDF of this job is no longer kept', 'gone');
  busy.add(rec.id);
  try {
    touch(rec, { status: 'sending', error: null, code: null, retries: (rec.retries || 0) + 1 });
    await admit(rec, buf, { whenOffline: 'queue' });
  } finally { busy.delete(rec.id); }
  return localResult(rec, `${selfHost()}:${rec.printer}`);
}

// Owner: Cancel — any queued or waiting job.
async function cancelJob(id) {
  const rec = findJob(id, null);
  if (!rec) return { ok: false, status: null, error: 'unknown job', code: 'unknown-job' };
  return cancelRec(rec);
}

module.exports = {
  init, shutdown, status, printPdf, printers, job, cancel, adminState, saveSettings, testPage, retryJob, cancelJob,
  // fleet half (print-fleet.js)
  attachFleet, acceptFromPeer, peerStatus, peerCancel, advertised, outboxFile, drain, selfHost, parsePrinterId, settings,
  // exported for tests
  parsePrinters, parseDevices, parseJobIds, parseJobId, buildLpArgs, sanitizeTitle, clampCopies,
  countPagesFallback, countPages, isPdf, testPagePdf, dayKey, discover, _reset,
  _timerActive: () => !!drainTimer, _remoteLeft: remoteLeft,
  MAX_PDF_BYTES, MAX_COPIES, DEFAULT_SETTINGS, QUEUE_MAX, PRINTER_RE, HOST_RE, APP_RE, ID_RE,
};
