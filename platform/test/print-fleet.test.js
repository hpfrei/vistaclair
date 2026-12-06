// Fleet printing and the print queue (platform-print.js + print-fleet.js,
// docs/print-fleet.md). Three hosts in one process: a master and two slaves,
// each its own copy of the engine (fresh module instance), its own temp state
// dir and its own scripted CUPS. The peer link is a fake transport per host
// that routes into the other hosts' fleet halves with a JSON round trip and
// honours `links[slave]` (the master ⇄ slave channel up or down). Never runs
// the real lp / lpstat and never touches the live control-room server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createFleet } = require('../src/apps/print-fleet');
const ENGINE = require.resolve('../src/apps/platform-print');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function pdfWithPages(n) {
  let body = '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
  body += `2 0 obj\n<< /Type /Pages /Count ${n} /Kids [${Array.from({ length: n }, (_, i) => `${3 + i} 0 R`).join(' ')}] >>\nendobj\n`;
  for (let i = 0; i < n; i++) body += `${3 + i} 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n`;
  return Buffer.from(body + '%%EOF\n', 'latin1');
}
const b64 = (n = 1) => pdfWithPages(n).toString('base64');
const rt = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

function freshEngine() {
  delete require.cache[ENGINE];
  return require(ENGINE);
}

// Scripted CUPS: `printers` maps a name to idle | disabled; lp gives P-<n>.
function cups(printers) {
  const c = { printers, lp: [], lpFail: false, active: new Set(), done: new Set(), pages: 1, seq: 0 };
  c.exec = (cmd, args) => {
    if (cmd === 'lpstat' && args[0] === '-p') {
      const out = Object.entries(c.printers).map(([n, s]) => (s === 'idle'
        ? `printer ${n} is idle.  enabled since Thu Nov 19 19:16:02 2026`
        : `printer ${n} disabled since Thu Nov 19 19:16:02 2026 -\n\treason unknown`)).join('\n');
      return { code: 0, stdout: out + '\n', stderr: '' };
    }
    if (cmd === 'lpstat' && args[0] === '-v') return { code: 0, stdout: '', stderr: '' };
    if (cmd === 'lpstat' && args[0] === '-o') return { code: 0, stdout: [...c.active].map((id) => `${id}  hp  1024   Thu Nov 19 19:16:02 2026`).join('\n'), stderr: '' };
    if (cmd === 'lpstat' && args[0] === '-W') return { code: 0, stdout: [...c.done].map((id) => `${id}  hp  1024   Thu Nov 19 19:16:02 2026`).join('\n'), stderr: '' };
    if (cmd === 'pdfinfo') return { code: 0, stdout: `Pages:           ${c.pages}\n`, stderr: '' };
    if (cmd === 'lp') {
      if (c.lpFail) return { code: 1, stdout: '', stderr: 'lp: printer jammed\n' };
      const name = args[1];
      const id = `${name}-${++c.seq}`;
      c.lp.push({ printer: name, id, args });
      return { code: 0, stdout: `request id is ${id} (1 file(s))\n`, stderr: '' };
    }
    throw new Error('unexpected command ' + cmd);
  };
  return c;
}

const offline = (msg) => Object.assign(new Error(msg || 'offline'), { code: 'offline' });

// One fleet: master + s1 + s2. Each host's engine is its own module copy.
async function fleet({ master = {}, s1 = {}, s2 = {} } = {}) {
  const links = { s1: true, s2: true };
  const hosts = {};
  const clock = { now: new Date(2026, 11, 6, 10, 0, 0) };
  const make = (name, printers) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `vc-print-fleet-${name}-`));
    dirs.push(dir);
    const c = cups(printers);
    const engine = freshEngine();
    engine._reset({ dir, exec: c.exec, now: () => clock.now });
    hosts[name] = { name, dir, cups: c, engine };
    return hosts[name];
  };
  const M = make('master', master.printers || { MP: 'idle' });
  const S1 = make('s1', s1.printers || { S1P: 'idle', S1X: 'idle' });
  const S2 = make('s2', s2.printers || { S2P: 'idle' });

  const masterT = {
    role: () => 'master', slaveName: () => null,
    peers: () => ['s1', 's2'],
    connected: (p) => !!links[p],
    push: (p, frame) => { if (!links[p]) return false; hosts[p].fleet.onMasterFrame(rt(frame)); return true; },
    async postJob(p, args, file) {
      if (!links[p]) throw offline();
      const q = {};
      for (const [k, v] of Object.entries(args)) if (v !== undefined && v !== null) q[k] = String(v);
      return rt(await hosts[p].fleet.receive(q, fs.readFileSync(file)));
    },
    async getJob(p, ref, from) { if (!links[p]) throw offline(); return rt(await hosts[p].fleet.jobStatus(ref, from)) || null; },
    async cancelJob(p, ref, from) { if (!links[p]) throw offline(); return rt(await hosts[p].fleet.jobCancel(ref, from)) || null; },
    async pullOutbox(p, ref) {
      if (!links[p]) throw offline();
      const f = hosts[p].fleet.outboxFile(ref);
      if (!f) throw Object.assign(new Error('not offered'), { code: 'not-offered' });
      return fs.readFileSync(f);
    },
  };
  M.fleet = createFleet({ engine: M.engine, transport: masterT });
  M.engine.attachFleet(M.fleet);

  for (const S of [S1, S2]) {
    const t = {
      role: () => 'slave', slaveName: () => S.name,
      masterConnected: () => !!links[S.name],
      async ask(op, args) {
        if (!links[S.name]) throw offline('the master is not connected');
        return rt(await M.fleet.handleSlaveRequest(S.name, op, rt(args)));
      },
      pushStatus: () => { if (links[S.name]) snapshot(S.name); },
    };
    S.fleet = createFleet({ engine: S.engine, transport: t });
    S.engine.attachFleet(S.fleet);
  }

  const pending = [];
  function snapshot(name) {
    const p = (async () => {
      M.fleet.onSnapshot(name, rt({ t: 'status', printers: await hosts[name].engine.advertised() }));
      await M.fleet.pushUnion();
    })();
    pending.push(p);
    return p;
  }
  async function settle() { while (pending.length) await pending.shift(); await M.fleet.pushUnion(); }

  // The channel coming up: hello snapshot, the master's connected event, the slave's connect.
  async function connect(name) {
    links[name] = true;
    await snapshot(name);
    M.fleet.onLink(name, true);
    hosts[name].fleet.onMasterConnect();
    await settle();
    await M.engine.drain();
    await hosts[name].engine.drain();
  }
  function disconnect(name) { links[name] = false; M.fleet.onLink(name, false); }

  await M.engine.saveSettings({ printer: 'MP', enabled: true, allowedApps: ['gymihorst', 'kids', 'gymihorst@s2'], ...(master.settings || {}) });
  await S1.engine.saveSettings({ printer: 'S1P', printers: [{ name: 'S1P', shared: true }, { name: 'S1X', shared: false }], enabled: true, allowedApps: ['gymihorst', 'gymihorst@master'], ...(s1.settings || {}) });
  await S2.engine.saveSettings({ printer: 'S2P', enabled: true, allowedApps: ['gymihorst', '*@s1'], ...(s2.settings || {}) });
  await settle();
  await connect('s1');
  await connect('s2');
  return { M, S1, S2, links, clock, connect, disconnect, settle, snapshot };
}

const ids = (list) => list.map((p) => p.id).sort();

// ---- (a) advertising ----------------------------------------------------------

test('a slave\'s shared printers appear on the master and on the other slave; unshared ones do not', async () => {
  const f = await fleet();
  assert.deepEqual(ids(await f.M.engine.printers('gymihorst')), ['master:MP', 's1:S1P', 's2:S2P']);
  const onS2 = await f.S2.engine.printers('gymihorst');
  assert.deepEqual(ids(onS2), ['master:MP', 's1:S1P', 's2:S2P']);
  const s1p = onS2.find((p) => p.id === 's1:S1P');
  assert.equal(s1p.local, false); assert.equal(s1p.online, true); assert.equal(s1p.host, 's1'); assert.equal(s1p.pagesLeftToday, null);
  const own = onS2.find((p) => p.id === 's2:S2P');
  assert.equal(own.local, true); assert.equal(own.default, true); assert.equal(own.pagesLeftToday, 60);
  // S1 itself lists its unshared printer as a local one.
  assert.deepEqual(ids(await f.S1.engine.printers('gymihorst')), ['master:MP', 's1:S1P', 's1:S1X', 's2:S2P']);

  // Share S1X on s1: the change is advertised (a status snapshot), no polling.
  await f.S1.engine.saveSettings({ printers: [{ name: 'S1P', shared: true }, { name: 'S1X', shared: true }] });
  await f.settle();
  assert.ok(ids(await f.S2.engine.printers('gymihorst')).includes('s1:S1X'));

  // s1 goes away: its printers stay listed, offline, on both other hosts.
  f.disconnect('s1');
  await f.settle();
  assert.equal((await f.M.engine.printers('gymihorst')).find((p) => p.id === 's1:S1P').online, false);
  assert.equal((await f.S2.engine.printers('gymihorst')).find((p) => p.id === 's1:S1P').online, false);
  // An app the calling host does not allow sees no printers at all.
  assert.deepEqual(await f.M.engine.printers('stranger'), []);
});

// ---- (b) printing across the fleet ---------------------------------------------

test('an app on the master prints on a slave printer; the owning slave counts it as app@master', async () => {
  const f = await fleet();
  const r = await f.M.engine.printPdf('gymihorst', { pdfBase64: b64(2), title: 'Blatt', printer: 's1:S1P', copies: 2 });
  assert.equal(r.ok, true, r.error);
  assert.match(r.jobId, /^pj-[0-9a-f]{16}$/);
  assert.equal(r.status, 'sent'); assert.equal(r.printer, 's1:S1P');
  assert.equal(f.S1.cups.lp.length, 1); assert.equal(f.S1.cups.lp[0].printer, 'S1P');
  assert.equal(f.M.cups.lp.length, 0);
  const owner = (await f.S1.engine.adminState()).jobs[0];
  assert.equal(owner.app, 'gymihorst@master'); assert.equal(owner.kind, 'peer'); assert.equal(owner.from, 'master');
  assert.equal((await f.S1.engine.adminState()).usage['gymihorst@master'], 2);
  // The caller's record, and the status asked of the owning host on demand.
  f.S1.cups.active.add(f.S1.cups.lp[0].id);
  const j = await f.M.engine.job('gymihorst', r.jobId);
  assert.equal(j.ok, true); assert.equal(j.status, 'printing'); assert.equal(j.host, 's1'); assert.equal(j.jobId, f.S1.cups.lp[0].id);
  f.S1.cups.active.clear(); f.S1.cups.done.add(f.S1.cups.lp[0].id);
  assert.equal((await f.M.engine.job('gymihorst', r.jobId)).status, 'done');
  // pagesLeftToday of the fleet printer is known after the job.
  assert.equal((await f.M.engine.printers('gymihorst')).find((p) => p.id === 's1:S1P').pagesLeftToday, 58);
  // The outbox copy is gone once the owning host took the job.
  assert.deepEqual(fs.readdirSync(path.join(f.M.dir, '.platform-print', 'outbox')), []);
  // Another app cannot read this app's job.
  assert.equal((await f.M.engine.job('kids', r.jobId)).code, 'unknown-job');
});

test('an app on a slave prints on another slave\'s printer, relayed by the master', async () => {
  const f = await fleet();
  const r = await f.S1.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 'Relay', printer: 's2:S2P' });
  assert.equal(r.ok, true, r.error);
  assert.match(r.jobId, /^pj-/); assert.equal(r.status, 'sent');
  assert.equal(f.S2.cups.lp.length, 1); assert.equal(f.M.cups.lp.length, 0); assert.equal(f.S1.cups.lp.length, 0);
  const owner = (await f.S2.engine.adminState()).jobs[0];
  assert.equal(owner.app, 'gymihorst@s1'); assert.equal(owner.from, 's1');
  assert.equal((await f.S1.engine.job('gymihorst', r.jobId)).status, 'sent');
  // A slave prints on the master's own printer too.
  const m = await f.S2.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 'Up', printer: 'master:MP' });
  assert.equal(m.ok, true, m.error);
  assert.equal(f.M.cups.lp.length, 1);
  assert.equal((await f.M.engine.adminState()).jobs[0].app, 'gymihorst@s2');
  // A repeat of the same ref is the same job (idempotent), no second lp.
  const ref = (await f.S2.engine.adminState()).jobs.find((j) => j.kind === 'remote').id;
  const again = await f.M.fleet.handleSlaveRequest('s2', 'pr.print', { ref, printer: 'master:MP', app: 'gymihorst', size: 1, sha256: '0'.repeat(64) });
  assert.equal(again.status, 'sent');
  assert.equal(f.M.cups.lp.length, 1);
});

// ---- (c) the owning host's policy ------------------------------------------------

test('the owning host refuses: app not on its list, unshared printer, cap, offline, forged identity', async () => {
  const f = await fleet({ s1: { settings: { dailyPageCap: 3 } } });
  // `kids` is allowed on the master (the caller check passes) but not on s1.
  const notAllowed = await f.M.engine.printPdf('kids', { pdfBase64: b64(1), title: 't', printer: 's1:S1P' });
  assert.equal(notAllowed.ok, false); assert.equal(notAllowed.code, 'not-allowed'); assert.match(notAllowed.error, /kids@master/);
  // The calling host checks its own list before anything is sent.
  const stranger = await f.M.engine.printPdf('stranger', { pdfBase64: b64(1), title: 't', printer: 's1:S1P' });
  assert.equal(stranger.code, 'not-allowed');
  assert.equal((await f.S1.engine.adminState()).jobs.filter((j) => j.app.startsWith('stranger')).length, 0);
  // Unshared printer.
  const unshared = await f.M.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 't', printer: 's1:S1X' });
  assert.equal(unshared.ok, false); assert.equal(unshared.code, 'not-shared');
  // Cap overrun (3 pages a day on s1).
  f.S1.cups.pages = 2;
  const first = await f.M.engine.printPdf('gymihorst', { pdfBase64: b64(2), title: 't', printer: 's1:S1P' });
  assert.equal(first.ok, true, first.error);
  const over = await f.M.engine.printPdf('gymihorst', { pdfBase64: b64(2), title: 't', printer: 's1:S1P' });
  assert.equal(over.ok, false); assert.equal(over.code, 'cap');
  f.S1.cups.pages = 1;
  // Offline printer with whenOffline 'reject'.
  f.S1.cups.printers.S1P = 'disabled';
  const off = await f.M.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 't', printer: 's1:S1P', whenOffline: 'reject' });
  assert.equal(off.ok, false); assert.equal(off.code, 'printer-offline');
  assert.equal(f.S1.cups.lp.length, 1);

  // Forged identity: s2 claims to be the master (s1 allows gymihorst@master only).
  f.S1.cups.printers.S1P = 'idle';
  const forged = await f.M.fleet.handleSlaveRequest('s2', 'pr.status', { ref: 'pj-0000000000000000', printer: 's1:S1P', from: 'master' });
  assert.equal(forged.unknown, true);
  const r = await f.S2.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 'forged', printer: 's1:S1P', from: 'master', app: 'gymihorst@master' });
  assert.equal(r.ok, false); assert.equal(r.code, 'not-allowed'); assert.match(r.error, /gymihorst@s2/);
  // An app name with a host in the payload is refused outright on the owner.
  const fake = await f.S1.fleet.receive({ from: 'master', ref: 'pj-1111111111111111', app: 'gymihorst@master', printer: 'S1P' }, pdfWithPages(1));
  assert.equal(fake.ok, false); assert.equal(fake.code, 'bad-app');
  assert.equal(f.S1.cups.lp.length, 1);
});

// ---- the queue --------------------------------------------------------------------

test('queue: an offline printer queues the job, it prints when the printer is back; the timer runs only meanwhile', async () => {
  const f = await fleet();
  const { M } = f;
  assert.equal(M.engine._timerActive(), false);
  M.cups.printers.MP = 'disabled';
  const r = await M.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 'later' });
  assert.equal(r.ok, true); assert.equal(r.status, 'queued'); assert.match(r.jobId, /^pj-/);
  assert.equal(M.cups.lp.length, 0);
  assert.equal(M.engine._timerActive(), true);
  const file = path.join(M.dir, '.platform-print', 'queue', r.jobId + '.pdf');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal((await M.engine.status('gymihorst')).pagesLeftToday, 59);   // reserved at acceptance
  await M.engine.drain();
  assert.equal(M.cups.lp.length, 0);
  M.cups.printers.MP = 'idle';
  assert.equal((await M.engine.job('gymihorst', r.jobId)).status, 'sent');   // on demand
  assert.equal(M.cups.lp.length, 1);
  assert.equal(fs.existsSync(file), false);
  assert.equal(M.engine._timerActive(), false);
  assert.equal((await M.engine.status('gymihorst')).pagesLeftToday, 59);

  // The same on the owning side of a fleet job: queued on s1, printed on s1's drain.
  f.S1.cups.printers.S1P = 'disabled';
  const q = await M.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 'remote later', printer: 's1:S1P' });
  assert.equal(q.ok, true); assert.equal(q.status, 'queued');
  assert.equal((await M.engine.job('gymihorst', q.jobId)).status, 'queued');
  f.S1.cups.printers.S1P = 'idle';
  await f.S1.engine.drain();
  assert.equal(f.S1.cups.lp.length, 1);
  assert.equal((await M.engine.job('gymihorst', q.jobId)).status, 'sent');
});

test('outbox: the owning host is down, the job waits on the caller and goes out on reconnect', async () => {
  const f = await fleet();
  f.disconnect('s1');
  const r = await f.M.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 'wait', printer: 's1:S1P' });
  assert.equal(r.ok, true); assert.equal(r.status, 'waiting-for-host');
  assert.equal((await f.M.engine.job('gymihorst', r.jobId)).status, 'waiting-for-host');
  assert.equal(fs.readdirSync(path.join(f.M.dir, '.platform-print', 'outbox')).length, 1);
  assert.equal(f.M.engine._timerActive(), true);
  await f.connect('s1');
  assert.equal(f.S1.cups.lp.length, 1);
  assert.equal((await f.M.engine.job('gymihorst', r.jobId)).status, 'sent');
  assert.deepEqual(fs.readdirSync(path.join(f.M.dir, '.platform-print', 'outbox')), []);

  // A slave whose master is down keeps its job for another slave the same way.
  f.disconnect('s1');
  const s = await f.S1.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 'wait', printer: 's2:S2P' });
  assert.equal(s.status, 'waiting-for-host');
  await f.connect('s1');
  assert.equal(f.S2.cups.lp.length, 1);
  assert.equal((await f.S1.engine.job('gymihorst', s.jobId)).status, 'sent');
  // whenOffline 'reject' refuses instead.
  f.disconnect('s1');
  const rej = await f.M.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 'no', printer: 's1:S1P', whenOffline: 'reject' });
  assert.equal(rej.ok, false); assert.equal(rej.code, 'offline');
});

test('expiry: a queued job and a waiting one expire after queueKeepHours, pages back, PDF deleted', async () => {
  const f = await fleet({ master: { settings: { queueKeepHours: 2 } } });
  const { M } = f;
  M.cups.printers.MP = 'disabled';
  const r = await M.engine.printPdf('gymihorst', { pdfBase64: b64(3), title: 'old' });
  M.cups.pages = 1;
  assert.equal(r.status, 'queued');
  f.disconnect('s1');
  const w = await M.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 'old', printer: 's1:S1P' });
  assert.equal(w.status, 'waiting-for-host');
  const left = (await M.engine.status('gymihorst')).pagesLeftToday;
  f.clock.now = new Date(f.clock.now.getTime() + 3 * 3600 * 1000);
  await M.engine.drain();
  const j = await M.engine.job('gymihorst', r.jobId);
  assert.equal(j.status, 'expired'); assert.equal(j.code, 'expired');
  assert.equal((await M.engine.job('gymihorst', w.jobId)).status, 'expired');
  assert.equal(fs.readdirSync(path.join(M.dir, '.platform-print', 'queue')).length, 0);
  assert.equal(fs.readdirSync(path.join(M.dir, '.platform-print', 'outbox')).length, 0);
  assert.equal(left, 60 - 1);   // pdfinfo answered 1 page while queued
  assert.equal((await M.engine.status('gymihorst')).pagesLeftToday, 60);
  assert.equal(M.engine._timerActive(), false);
  M.cups.printers.MP = 'idle';
  await M.engine.drain();
  assert.equal(M.cups.lp.length, 0);
});

test('cancel: a queued job (pages back), a remote queued one through its owner; a sent one is already-sent', async () => {
  const f = await fleet();
  const { M } = f;
  M.cups.printers.MP = 'disabled';
  const r = await M.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 'x' });
  assert.equal((await M.engine.status('gymihorst')).pagesLeftToday, 59);
  assert.equal((await M.engine.cancel('kids', r.jobId)).code, 'unknown-job');   // not its job
  const c = await M.engine.cancel('gymihorst', r.jobId);
  assert.deepEqual(c, { ok: true, status: 'cancelled' });
  assert.equal((await M.engine.status('gymihorst')).pagesLeftToday, 60);
  assert.equal(fs.readdirSync(path.join(M.dir, '.platform-print', 'queue')).length, 0);
  M.cups.printers.MP = 'idle';
  await M.engine.drain();
  assert.equal(M.cups.lp.length, 0);

  const sent = await M.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 'y' });
  assert.equal((await M.engine.cancel('gymihorst', sent.jobId)).code, 'already-sent');

  f.S1.cups.printers.S1P = 'disabled';
  const q = await M.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 'z', printer: 's1:S1P' });
  assert.equal(q.status, 'queued');
  const rc = await M.engine.cancel('gymihorst', q.jobId);
  assert.equal(rc.ok, true);
  assert.equal((await f.S1.engine.adminState()).jobs[0].status, 'cancelled');
  assert.equal((await f.S1.engine.adminState()).usage['gymihorst@master'], 0);
  // The owner cancels from the panel.
  const p = await M.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 'w', whenOffline: 'queue' });
  M.cups.printers.MP = 'disabled';
  const p2 = await M.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 'w2' });
  assert.equal(p.ok, true);
  assert.equal((await M.engine.adminState()).jobs[0].canCancel, true);
  assert.equal((await M.engine.cancelJob(p2.jobId)).ok, true);
});

test('retry: a job lp failed keeps its PDF; Retry re-checks policy and cap and prints', async () => {
  const f = await fleet({ master: { settings: { dailyPageCap: 2 } } });
  const { M } = f;
  M.cups.lpFail = true;
  const r = await M.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 'jam', copies: 2 });
  assert.equal(r.ok, false); assert.equal(r.code, 'lp-failed');
  assert.equal((await M.engine.status('gymihorst')).pagesLeftToday, 2);   // given back
  const row = (await M.engine.adminState()).jobs[0];
  assert.equal(row.status, 'failed'); assert.equal(row.canRetry, true);
  M.cups.lpFail = false;
  // Policy is checked again: not allowed any more → refused, PDF still kept.
  await M.engine.saveSettings({ allowedApps: ['kids'] });
  const no = await M.engine.retryJob(row.id);
  assert.equal(no.ok, false); assert.equal(no.code, 'not-allowed');
  await M.engine.saveSettings({ allowedApps: ['gymihorst'] });
  const ok = await M.engine.retryJob(row.id);
  assert.equal(ok.ok, true, ok.error);
  assert.equal(M.cups.lp.length, 1);
  assert.equal((await M.engine.status('gymihorst')).pagesLeftToday, 0);
  assert.equal((await M.engine.adminState()).jobs[0].canRetry, false);
  // The cap is checked again too: a failed job, then the day's last page used up.
  await M.engine.saveSettings({ dailyPageCap: 3 });
  M.cups.lpFail = true;
  const jam2 = await M.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 'jam2' });
  assert.equal(jam2.code, 'lp-failed');
  const jamId = (await M.engine.adminState()).jobs[0].id;
  M.cups.lpFail = false;
  assert.equal((await M.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 'last page' })).ok, true);
  const capped = await M.engine.retryJob(jamId);
  assert.equal(capped.code, 'cap');
  assert.equal((await M.engine.adminState()).jobs.find((j) => j.id === jamId).canRetry, true);
});

test('restart in the middle keeps the queue and the outbox; old single-printer state migrates', async () => {
  const f = await fleet();
  const { M } = f;
  M.cups.printers.MP = 'disabled';
  const r = await M.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 'survives' });
  f.disconnect('s1');
  const w = await M.engine.printPdf('gymihorst', { pdfBase64: b64(1), title: 'waits', printer: 's1:S1P' });
  // "Restart": a new engine instance on the same dir, a new fleet half.
  const engine2 = freshEngine();
  engine2._reset({ dir: M.dir, exec: M.cups.exec, now: () => f.clock.now });
  engine2.init({ appsDir: M.dir });
  assert.equal(engine2._timerActive(), true);
  const fleet2 = createFleet({ engine: engine2, transport: {
    role: () => 'master', slaveName: () => null, peers: () => ['s1', 's2'], connected: (p) => !!f.links[p], push: () => true,
    postJob: async (p, args, file) => { if (!f.links[p]) throw offline(); const q = {}; for (const [k, v] of Object.entries(args)) if (v != null) q[k] = String(v); return rt(await f.S1.fleet.receive(q, fs.readFileSync(file))); },
    getJob: async (p, ref, from) => rt(await f.S1.fleet.jobStatus(ref, from)) || null,
    cancelJob: async () => null, pullOutbox: async () => { throw offline(); },
  } });
  engine2.attachFleet(fleet2);
  const st = await engine2.adminState();
  assert.equal(st.queued, 2);
  assert.equal((await engine2.job('gymihorst', r.jobId)).status, 'queued');
  M.cups.printers.MP = 'idle';
  f.links.s1 = true;
  await engine2.drain();
  assert.equal((await engine2.job('gymihorst', r.jobId)).status, 'sent');
  assert.equal((await engine2.job('gymihorst', w.jobId)).status, 'sent');
  assert.equal(engine2._timerActive(), false);
  engine2.shutdown();

  // A state file from before several printers: one `printer`, the old job log.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-print-fleet-old-'));
  dirs.push(dir);
  const today = engine2.dayKey(new Date());
  fs.writeFileSync(path.join(dir, '.platform-print.json'), JSON.stringify({
    settings: { enabled: true, printer: 'MP', allowedApps: ['gymihorst'], dailyPageCap: 40, duplex: true },
    usage: { [today]: { gymihorst: 7 } },
    jobs: [{ id: 'ab12cd34', at: '2026-11-19T10:00:00.000Z', app: 'gymihorst', title: 'old', copies: 1, pages: 1, jobId: 'MP-3', printer: 'MP', ok: true }],
  }));
  const e3 = freshEngine();
  e3._reset({ dir, exec: cups({ MP: 'idle' }).exec });
  const s = e3.settings();
  assert.deepEqual(s.printers, [{ name: 'MP', shared: true }]);
  assert.equal(s.printer, 'MP'); assert.equal(s.dailyPageCap, 40); assert.equal(s.duplex, true); assert.equal(s.queueKeepHours, 24);
  assert.equal((await e3.status('gymihorst')).pagesLeftToday, 33);
  const old = (await e3.adminState()).jobs[0];
  assert.equal(old.status, 'sent'); assert.equal(old.jobId, 'MP-3'); assert.equal(old.title, 'old');
  assert.equal((await e3.job('gymihorst', 'MP-3')).status, 'sent');
});

// ---- a host without a printer of its own: a fleet printer is its default -------

test('a slave with no CUPS printer takes a fleet printer as its default; pdf() without printer goes there', async () => {
  const f = await fleet({ s2: { printers: {}, settings: { printer: null, enabled: false, allowedApps: ['gymihorst'] } } });
  const S2 = f.S2.engine;
  assert.deepEqual(ids(await S2.printers('gymihorst')), ['master:MP', 's1:S1P']);
  // No default yet: printing cannot be turned on.
  await assert.rejects(S2.saveSettings({ enabled: true }), /default printer/);
  // A fleet id this host does not see is refused.
  await assert.rejects(S2.saveSettings({ printer: 's1:NOPE', enabled: true }), /not in the fleet/);
  // The fleet printer as the default, printing on.
  const saved = await S2.saveSettings({ printer: 'master:MP', enabled: true });
  assert.equal(saved.printer, 'master:MP'); assert.equal(saved.enabled, true);
  assert.deepEqual(saved.printers, [], 'a fleet default is not registered as a local printer');
  assert.deepEqual(rt(await S2.status('gymihorst')), { available: true, printer: 'master:MP', online: true, pagesLeftToday: null });
  assert.equal((await S2.printers('gymihorst')).find((p) => p.id === 'master:MP').default, true);
  const admin = await S2.adminState();
  assert.equal(admin.selectedListed, true); assert.equal(admin.defaultFleet, true);

  // pdf() without `printer`: the owning host prints it, under its own policy.
  const r = await S2.printPdf('gymihorst', { pdfBase64: b64(1), title: 'Default' });
  assert.equal(r.ok, true, r.error);
  assert.match(r.jobId, /^pj-[0-9a-f]{16}$/); assert.equal(r.printer, 'master:MP'); assert.equal(r.status, 'sent');
  assert.equal(f.M.cups.lp.length, 1); assert.equal(f.M.cups.lp[0].printer, 'MP');
  assert.equal((await f.M.engine.adminState()).jobs[0].app, 'gymihorst@s2');
  assert.equal((await S2.job('gymihorst', r.jobId)).host, 'master');
  assert.equal((await S2.status('gymihorst')).pagesLeftToday, 59);
  // This host's allow list still applies before sending.
  assert.equal((await S2.printPdf('kids', { pdfBase64: b64(1) })).code, 'not-allowed');
  // The test page stays local.
  assert.equal((await S2.testPage()).code, 'fleet-default');
  // The settings survive a reload of the state file.
  const reread = JSON.parse(fs.readFileSync(path.join(f.S2.dir, '.platform-print.json'), 'utf-8')).settings;
  assert.equal(reread.printer, 'master:MP'); assert.deepEqual(reread.printers, []);

  // The master stops sharing MP: the default stays, reads as not available.
  await f.M.engine.saveSettings({ printers: [{ name: 'MP', shared: false }] });
  await f.settle();
  assert.equal(S2.settings().printer, 'master:MP');
  assert.equal((await S2.status('gymihorst')).available, false);
  assert.equal((await S2.adminState()).selectedListed, false);
  // Another save keeps it (not silently cleared).
  assert.equal((await S2.saveSettings({ dailyPageCap: 10 })).printer, 'master:MP');

  // Printing off on this host: pdf() is refused here, nothing is sent.
  await S2.saveSettings({ enabled: false });
  assert.equal((await S2.printPdf('gymihorst', { pdfBase64: b64(1) })).code, 'not-enabled');
  assert.equal(f.M.cups.lp.length, 1);
});
