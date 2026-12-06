// Fleet printing over the real wire (docs/print-fleet.md): the slave's
// /api/peer/print/* routes in the real peer-server router (token auth), driven
// by the real peer-client from the master's side, into the default
// print-fleet instance and the engine with a scripted CUPS. Loopback only, in
// temp dirs; never touches the live control-room server or its ports.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

const { makeAppsDir } = require('./helpers');
const appManager = require('../src/apps/app-manager');
const hostConfig = require('../src/apps/host-config');
const pairing = require('../src/apps/peer-pairing');
const peerServer = require('../src/apps/peer-server');
const peerClient = require('../src/apps/peer-client');
const print = require('../src/apps/platform-print');
const printFleet = require('../src/apps/print-fleet');

const TOKEN = 'test-peer-token-' + crypto.randomBytes(8).toString('hex');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

const apps = makeAppsDir({});
const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-pfh-home-'));
appManager.setAppsDir(apps);
hostConfig.init(apps, { dataHome });
hostConfig.setRole('slave');
hostConfig.setSlave({ name: 's1', masterUrl: 'https://master.example', publicUrl: 'https://s1.example', linkStatus: 'linked' });
const secretFiles = new Map([[path.join(apps, '.peer.enc'), { tokenHash: sha(TOKEN), pending: null }]]);
pairing.init({
  appsDir: apps, broadcaster: null,
  secretStore: {
    readSecretFile: (p, _d, o) => (secretFiles.has(p) ? secretFiles.get(p) : (o?.fallback ?? {})),
    writeSecretFile: (p, data) => { secretFiles.set(p, data); },
  },
});

const lp = [];
print._reset({
  dir: apps,
  exec: (cmd, args) => {
    if (cmd === 'lpstat' && args[0] === '-p') return { code: 0, stdout: 'printer S1P is idle.  enabled since Thu Nov 19 19:16:02 2026\n', stderr: '' };
    if (cmd === 'lpstat') return { code: 0, stdout: '', stderr: '' };
    if (cmd === 'pdfinfo') return { code: 0, stdout: 'Pages:           1\n', stderr: '' };
    if (cmd === 'lp') { lp.push(args); return { code: 0, stdout: `request id is S1P-${lp.length} (1 file(s))\n`, stderr: '' }; }
    throw new Error('unexpected ' + cmd);
  },
});
printFleet.init();

let srv;
let master;   // the slave as the master's peer record sees it
test.before(async () => {
  await print.saveSettings({ printer: 'S1P', enabled: true, allowedApps: ['gymihorst@master'] });
  await new Promise((resolve) => {
    srv = http.createServer(express().use('/api/peer', peerServer.createPeerRouter({}))).listen(0, '127.0.0.1', resolve);
  });
  master = { name: 's1', baseUrl: `http://127.0.0.1:${srv.address().port}`, token: TOKEN };
});
test.after(async () => {
  printFleet.shutdown();
  print.shutdown();
  srv.closeAllConnections?.();
  await new Promise((r) => srv.close(r));
  for (const d of [apps, dataHome]) fs.rmSync(d, { recursive: true, force: true });
});

const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n%%EOF\n', 'latin1');
function pdfFile() {
  const f = path.join(os.tmpdir(), `vc-pfh-${crypto.randomBytes(4).toString('hex')}.pdf`);
  fs.writeFileSync(f, PDF);
  return f;
}

test('POST /print/jobs prints for app@master; GET and DELETE answer by ref; a repeat is the same job', async () => {
  assert.equal(printFleet.get().hostId(), 's1');
  const ref = 'pj-' + crypto.randomBytes(8).toString('hex');
  const q = new URLSearchParams({ ref, app: 'gymihorst', printer: 'S1P', title: 'Blatt', copies: '1', from: 'master' });
  const file = pdfFile();
  const r = await peerClient.uploadFile(master, `/print/jobs?${q}`, file);
  assert.equal(r.ok, true);
  assert.equal(r.job.ok, true, r.job.error); assert.equal(r.job.status, 'sent'); assert.equal(r.job.jobId, 'S1P-1');
  assert.equal(lp.length, 1);
  const again = await peerClient.uploadFile(master, `/print/jobs?${q}`, file);
  assert.equal(again.job.id, r.job.id);
  assert.equal(lp.length, 1);
  const st = await peerClient.call(master, `/print/jobs/${ref}?from=master`);
  assert.equal(st.job.status, 'sent');
  // Another origin does not see the job.
  await assert.rejects(peerClient.call(master, `/print/jobs/${ref}?from=s2`), (err) => err.status === 404 && err.body?.code === 'unknown-job');
  const del = await peerClient.call(master, `/print/jobs/${ref}?from=master`, { method: 'DELETE' });
  assert.equal(del.job.ok, false); assert.equal(del.job.code, 'already-sent');
  fs.unlinkSync(file);
});

test('the routes refuse: an origin not on the list, a bad token, no staged PDF', async () => {
  const file = pdfFile();
  const q = new URLSearchParams({ ref: 'pj-' + crypto.randomBytes(8).toString('hex'), app: 'gymihorst', printer: 'S1P', from: 's2' });
  const r = await peerClient.uploadFile(master, `/print/jobs?${q}`, file);
  assert.equal(r.job.ok, false); assert.equal(r.job.code, 'not-allowed');
  await assert.rejects(peerClient.uploadFile({ ...master, token: 'wrong' }, `/print/jobs?${q}`, file), (err) => err.status === 403);
  await assert.rejects(peerClient.download(master, '/print/outbox/pj-0000000000000000'), (err) => err.status === 410 && err.body?.code === 'not-offered');
  assert.equal(lp.length, 1);
  fs.unlinkSync(file);
});

test('a body over 20 MB is refused before it is read', async () => {
  const port = srv.address().port;
  const status = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/peer/print/jobs?from=master',
      headers: { 'X-Vistaclair-Peer-Token': TOKEN, 'Content-Type': 'application/pdf', 'Content-Length': String(print.MAX_PDF_BYTES + 1) } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 413);
});
