// print-fleet — the printers of every linked host, for `ctx.print`
// (docs/print-fleet.md). The engine (platform-print.js) owns policy, the queue
// and the records on each host; this half advertises shared printers and
// carries a job to the host that owns the printer, over the existing peer
// link only (no new port):
//
//   advertise   slave → master: `printers` in the channel snapshot;
//               master → every slave: `fr:pr { you, printers }` (the union)
//   master → slave   HTTP, peer token: POST /api/peer/print/jobs (the PDF as
//                    the body), GET|DELETE /api/peer/print/jobs/:ref
//   slave → master   `fr:req` ops pr.print / pr.status / pr.cancel; for
//                    pr.print the master pulls the staged PDF from
//                    GET /api/peer/print/outbox/:ref, then prints it or relays
//                    it to the owning slave (slave-to-slave goes via the master)
//
// The origin host the owning host counts a job under is the one the link
// authenticated: the channel's peer on the master, the master's word on a
// slave (it holds the peer token; the star's centre). Never a payload field.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MASTER = 'master';
const SEND_TIMEOUT_MS = 3 * 60 * 1000;
const ASK_TIMEOUT_MS = 30 * 1000;
const UNION_MAX = 256;
const STATE_RE = /^[a-z-]{1,20}$/;
// Answers the transport turns into a refusal rather than "try again later".
const FINAL_CODES = new Set(['no-handler', 'too-large', 'bad-request', 'unknown-peer', 'unknown-printer', 'bad-printer', 'bad-app']);

function fleetError(code, message) {
  const err = new Error(String(message || code).slice(0, 300));
  err.code = code;
  return err;
}

function createFleet({ engine, transport }) {
  const E = engine;
  const T = transport;
  const slavePrinters = new Map();  // master: peer → [{ name, online, state }]
  let union = [];                   // slave: the master's last `fr:pr` list
  let you = null;                   // slave: this host's name as the master knows it
  let pushing = null;
  let pushAgain = false;

  const isSlave = () => T.role() === 'slave';
  const hostId = () => (isSlave() ? (you || T.slaveName() || 'slave') : MASTER);

  function cleanList(list, host) {
    const out = [];
    for (const p of Array.isArray(list) ? list : []) {
      if (!p || typeof p.name !== 'string' || !E.PRINTER_RE.test(p.name) || out.some((x) => x.name === p.name)) continue;
      out.push({ name: p.name, online: p.online === true, state: typeof p.state === 'string' && STATE_RE.test(p.state) ? p.state : null });
      if (out.length >= 32) break;
    }
    return out.map((p) => ({ id: `${host}:${p.name}`, host, ...p }));
  }

  // Printers of the other hosts, `online` only while the link to them is up.
  function list() {
    if (isSlave()) {
      const up = T.masterConnected();
      return union.filter((p) => p.host !== hostId()).map((p) => ({ ...p, online: p.online && up }));
    }
    const out = [];
    const linked = new Set(T.peers());
    for (const [peer, printers] of slavePrinters) {
      if (!linked.has(peer)) continue;   // unlinked since its last snapshot
      const up = T.connected(peer);
      for (const p of printers) out.push({ ...p, online: p.online && up });
    }
    return out;
  }

  function reachable(host) {
    if (isSlave()) return T.masterConnected();
    return host !== MASTER && T.connected(host);
  }

  const unreachable = (err) => {
    const code = typeof err?.code === 'string' ? err.code.slice(0, 40) : 'offline';
    const message = String(err?.message || err || 'not reachable').slice(0, 300);
    if (FINAL_CODES.has(code)) return { ok: false, status: 'failed', error: message, code };
    return { unreachable: true, code, error: message };
  };

  // ---- caller side (the engine calls these) ----------------------------------

  async function send(rec, buf, file) {
    const target = E.parsePrinterId(rec.printer);
    if (!target) return { ok: false, status: 'failed', error: 'bad printer id', code: 'bad-printer' };
    const args = { ref: rec.id, app: rec.app, title: rec.title, copies: rec.copies, duplex: rec.duplex, whenOffline: rec.whenOffline || 'queue' };
    try {
      if (isSlave()) {
        if (!T.masterConnected()) return { unreachable: true, code: 'offline', error: 'the master is not connected' };
        const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
        return await T.ask('pr.print', { ...args, printer: rec.printer, size: buf.length, sha256 }, { timeoutMs: SEND_TIMEOUT_MS });
      }
      if (!T.connected(target.host)) return { unreachable: true, code: 'offline', error: `host "${target.host}" is not connected` };
      return await T.postJob(target.host, { ...args, printer: target.name, from: MASTER }, file);
    } catch (err) { return unreachable(err); }
  }

  async function status(rec) {
    const target = E.parsePrinterId(rec.printer);
    if (!target) return null;
    try {
      if (isSlave()) {
        const r = await T.ask('pr.status', { ref: rec.id, printer: rec.printer }, { timeoutMs: ASK_TIMEOUT_MS });
        return r && !r.unknown ? r : null;
      }
      return await T.getJob(target.host, rec.id, MASTER);
    } catch (err) { return unreachable(err); }
  }

  async function cancel(rec) {
    const target = E.parsePrinterId(rec.printer);
    if (!target) return null;
    try {
      if (isSlave()) {
        const r = await T.ask('pr.cancel', { ref: rec.id, printer: rec.printer }, { timeoutMs: ASK_TIMEOUT_MS });
        return r && !r.unknown ? r : null;
      }
      return await T.cancelJob(target.host, rec.id, MASTER);
    } catch (err) { return unreachable(err); }
  }

  // This host's printer settings changed: tell the fleet.
  function changed() {
    if (isSlave()) { try { T.pushStatus(); } catch {} return; }
    pushUnion();
  }

  // ---- master: the union -----------------------------------------------------

  async function buildUnion() {
    const own = cleanList(await E.advertised(), MASTER);
    const out = [...own];
    for (const p of list()) out.push(p);
    return out.slice(0, UNION_MAX);
  }

  // Single-flight; a trigger while a push runs schedules one more.
  function pushUnion() {
    if (isSlave()) return Promise.resolve();
    if (pushing) { pushAgain = true; return pushing; }
    pushing = (async () => {
      do {
        pushAgain = false;
        const printers = await buildUnion();
        for (const peer of T.peers()) {
          if (!T.connected(peer)) continue;
          try { T.push(peer, { type: 'fr:pr', you: peer, printers }); } catch {}
        }
      } while (pushAgain);
    })().catch((err) => console.warn('[print-fleet] advertise:', err.message)).finally(() => { pushing = null; });
    return pushing;
  }

  function onSnapshot(peer, snap) {
    if (isSlave() || !snap || !Array.isArray(snap.printers)) return;   // an older slave sends none
    const next = cleanList(snap.printers, peer);
    if (JSON.stringify(next) === JSON.stringify(slavePrinters.get(peer) || [])) return;
    slavePrinters.set(peer, next);
    pushUnion();
  }

  function onLink(peer, up) {
    if (isSlave()) return;
    pushUnion();
    if (up) E.drain();
  }

  function forgetPeer(peer) { slavePrinters.delete(peer); pushUnion(); }

  // pr.* from a slave. `peer` is the channel's authenticated peer name.
  async function handleSlaveRequest(peer, op, args = {}) {
    const a = args && typeof args === 'object' ? args : {};
    const target = E.parsePrinterId(a.printer);
    if (!target) throw fleetError('bad-printer', 'bad printer id');
    if (typeof a.ref !== 'string' || !E.ID_RE.test(a.ref)) throw fleetError('bad-request', 'bad job ref');
    if (target.host === peer) throw fleetError('bad-request', 'a host prints on its own printers itself');
    const own = target.host === MASTER;
    if (!own && !T.peers().includes(target.host)) return { ok: false, status: 'failed', error: `no linked host "${target.host}"`, code: 'unknown-printer' };
    const fwd = { ref: a.ref, app: a.app, title: a.title, copies: a.copies, duplex: a.duplex, whenOffline: a.whenOffline };

    if (op === 'pr.status' || op === 'pr.cancel') {
      if (own) {
        const r = op === 'pr.status' ? await E.peerStatus(peer, a.ref) : await E.peerCancel(peer, a.ref);
        return r || { unknown: true };
      }
      if (!T.connected(target.host)) throw fleetError('offline', `host "${target.host}" is not connected`);
      const r = op === 'pr.status' ? await T.getJob(target.host, a.ref, peer) : await T.cancelJob(target.host, a.ref, peer);
      return r || { unknown: true };
    }
    if (op !== 'pr.print') throw fleetError('bad-request', `unknown op ${String(op).slice(0, 40)}`);

    if (!Number.isInteger(a.size) || a.size < 1 || a.size > E.MAX_PDF_BYTES) throw fleetError('too-large', 'PDF size missing or over 20 MB');
    if (typeof a.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(a.sha256)) throw fleetError('bad-request', 'bad sha256');
    if (!own && !T.connected(target.host)) throw fleetError('offline', `host "${target.host}" is not connected`);
    // A repeat of a job this master already owns needs no bytes.
    if (own) { const prior = await E.peerStatus(peer, a.ref); if (prior) return prior; }

    const buf = await T.pullOutbox(peer, a.ref, a.size);
    if (buf.length !== a.size || crypto.createHash('sha256').update(buf).digest('hex') !== a.sha256) throw fleetError('bad-request', 'the PDF did not arrive intact');
    if (own) return E.acceptFromPeer(peer, { ...fwd, printer: target.name }, buf);

    const tmp = path.join(os.tmpdir(), `vc-print-relay-${process.pid}-${crypto.randomBytes(6).toString('hex')}.pdf`);
    try {
      fs.writeFileSync(tmp, buf, { mode: 0o600 });
      return await T.postJob(target.host, { ...fwd, printer: target.name, from: peer }, tmp);
    } finally { try { fs.unlinkSync(tmp); } catch {} }
  }

  // ---- slave: the master's pushes and the routes -------------------------------

  function onMasterFrame(msg) {
    if (msg?.type !== 'fr:pr') return;
    if (typeof msg.you === 'string' && E.HOST_RE.test(msg.you)) you = msg.you;
    const next = [];
    for (const p of Array.isArray(msg.printers) ? msg.printers.slice(0, UNION_MAX) : []) {
      if (!p || typeof p.host !== 'string' || !E.HOST_RE.test(p.host)) continue;
      next.push(...cleanList([p], p.host));
    }
    union = next;
  }

  function onMasterConnect() { E.drain(); }

  // POST /api/peer/print/jobs — the master hands this slave a job. `from` is
  // the master's word (MASTER for its own apps, a slave's name for a relay).
  function receive(query, buf) {
    const from = String(query?.from || '');
    const num = (v) => (v === undefined || v === '' ? undefined : Number(v));
    const args = {
      ref: query?.ref, app: query?.app, printer: query?.printer, title: query?.title,
      copies: num(query?.copies),
      duplex: query?.duplex === 'true' ? true : query?.duplex === 'false' ? false : null,
      whenOffline: query?.whenOffline === 'reject' ? 'reject' : 'queue',
    };
    return E.acceptFromPeer(from, args, buf);
  }

  return {
    hostId, list, reachable, send, status, cancel, changed,
    pushUnion, onSnapshot, onLink, forgetPeer, handleSlaveRequest,
    onMasterFrame, onMasterConnect, receive,
    jobStatus: (ref, from) => E.peerStatus(String(from || ''), ref),
    jobCancel: (ref, from) => E.peerCancel(String(from || ''), ref),
    outboxFile: (ref) => E.outboxFile(ref),
    _union: () => union,
  };
}

// ---- the real transport (peer-channel, peer-client, host-config) --------------

function realTransport() {
  const hostConfig = require('./host-config');
  const ch = () => require('./peer-channel');
  const client = () => require('./peer-client');
  const peerOf = (name) => {
    const p = require('./peer-pairing').getPeer(name);
    if (!p || p.needsRepair) throw fleetError('offline', `no usable link to "${name}"`);
    return p;
  };
  // A PeerError → err.code: a bare 404 is a slave without these routes.
  const mapErr = (err) => {
    if (err?.code && typeof err.code === 'string' && !err.status) return err;
    const code = err?.body?.code || (err?.status === 404 ? 'no-handler' : err?.status === 413 ? 'too-large' : 'offline');
    const msg = code === 'no-handler' ? 'the owning host does not print for the fleet (update vc there)' : err?.message;
    return fleetError(code, msg);
  };
  const MAX = require('./platform-print').MAX_PDF_BYTES;
  return {
    role: () => (hostConfig.isSlave() ? 'slave' : 'master'),
    slaveName: () => hostConfig.slaveInfo()?.name || null,
    peers: () => { try { return require('./peer-pairing').listPeersRaw().map((p) => p.name); } catch { return []; } },
    connected: (name) => { try { return ch().isConnected(name); } catch { return false; } },
    push: (name, frame) => ch().sendToSlave(name, frame),
    async postJob(name, args, file) {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(args)) if (v !== undefined && v !== null) q.set(k, String(v));
      try { return (await client().uploadFile(peerOf(name), `/print/jobs?${q}`, file, { timeoutMs: SEND_TIMEOUT_MS })).job; } catch (err) { throw mapErr(err); }
    },
    async getJob(name, ref, from) {
      try { return (await client().call(peerOf(name), `/print/jobs/${encodeURIComponent(ref)}?from=${encodeURIComponent(from)}`, { timeoutMs: ASK_TIMEOUT_MS, maxBytes: 64 * 1024 }))?.job || null; } catch (err) { if (err?.status === 404 && err?.body?.code === 'unknown-job') return null; throw mapErr(err); }
    },
    async cancelJob(name, ref, from) {
      try { return (await client().call(peerOf(name), `/print/jobs/${encodeURIComponent(ref)}?from=${encodeURIComponent(from)}`, { method: 'DELETE', timeoutMs: ASK_TIMEOUT_MS, maxBytes: 64 * 1024 }))?.job || null; } catch (err) { if (err?.status === 404 && err?.body?.code === 'unknown-job') return null; throw mapErr(err); }
    },
    async pullOutbox(name, ref, size) {
      let r;
      try { r = await client().download(peerOf(name), `/print/outbox/${encodeURIComponent(ref)}`, { timeoutMs: SEND_TIMEOUT_MS }); } catch (err) { throw mapErr(err); }
      if (r.length != null && r.length > Math.min(size, MAX)) { r.stream.destroy(); throw fleetError('too-large', 'the staged PDF is larger than announced'); }
      const chunks = [];
      let n = 0;
      for await (const c of r.stream) {
        n += c.length;
        if (n > Math.min(size, MAX)) { r.stream.destroy(); throw fleetError('too-large', 'the staged PDF is larger than announced'); }
        chunks.push(c);
      }
      return Buffer.concat(chunks);
    },
    masterConnected: () => { try { return ch().masterConnected(); } catch { return false; } },
    ask: (op, args, o) => ch().askMaster(op, args, o),
    pushStatus: () => ch().pushStatus(),
  };
}

// ---- the default instance (index.js) -------------------------------------------

let instance = null;
const offs = [];

function init() {
  const engine = require('./platform-print');
  instance = createFleet({ engine, transport: realTransport() });
  engine.attachFleet(instance);
  const ch = require('./peer-channel');
  offs.push(ch.onSlaveRequest((peer, op, args) => instance.handleSlaveRequest(peer, op, args), { prefix: 'pr.' }));
  offs.push(ch.onSnapshot((peer, snap) => instance.onSnapshot(peer, snap)));
  offs.push(ch.onEvent((ev) => {
    if (ev?.type === 'connected') instance.onLink(ev.peer, true);
    else if (ev?.type === 'disconnected') instance.onLink(ev.peer, false);
  }));
  offs.push(ch.onMasterFrame((msg) => instance.onMasterFrame(msg)));
  offs.push(ch.onMasterConnect(() => instance.onMasterConnect()));
  return instance;
}

function shutdown() {
  for (const off of offs.splice(0)) { try { off(); } catch {} }
  try { require('./platform-print').attachFleet(null); } catch {}
  instance = null;
}

function get() { return instance; }

module.exports = { createFleet, realTransport, init, shutdown, get, MASTER };
