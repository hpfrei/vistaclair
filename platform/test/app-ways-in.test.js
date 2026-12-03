// The summary card lists EVERY way in: the dashboard (you only, always), each
// site, the app's bots, and the app's own servers found by a read-only /proc scan
// (a game server on its own ports). Detection uses throwaway child processes only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const accessCard = require('../src/apps/access-card');
const listeners = require('../src/apps/app-listeners');

const prot = (o) => ({ protected: false, profile: 'local', override: 'default', hostMode: 'local', enforce: true, source: 'host', ...o });
const decl = { declared: false, tools: [] };

// a child process in `cwd` that listens on a free loopback port; resolves { child, port }
function listen(cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', "const s=require('net').createServer().listen(0,'127.0.0.1',()=>console.log(s.address().port));setInterval(()=>{},1000)"], { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.once('data', (d) => resolve({ child, port: Number(String(d).trim()) }));
    child.once('error', reject);
  });
}

test('own listener: a process of the app that listens is found; another app dir finds nothing', { skip: process.platform !== 'linux' }, async () => {
  const withServer = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-ways-a-'));
  const without = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-ways-b-'));
  const { child, port } = await listen(withServer);
  try {
    listeners.invalidate();
    const found = listeners.scan(withServer);
    assert.deepEqual(found.ports.map((p) => p.port), [port]);
    assert.equal(found.ports[0].local, true, 'loopback only');
    assert.deepEqual(listeners.scan(without).ports, []);
    assert.deepEqual(listeners.scan(withServer, { exclude: [port] }).ports, [], 'a declared site port is listed on its own');
    // the card
    const card = accessCard.summaryCard({ manifest: {}, protection: prot(), aiDecl: decl, own: listeners.forApp(withServer) });
    const ways = card.who.ways;
    assert.equal(ways[0].text, 'Dashboard: you only (always, full access)');
    const own = ways.find((w) => w.kind === 'own');
    assert.ok(own, 'own server listed');
    assert.match(own.text, new RegExp(`^Own server on port ${port} \\(this machine only\\) — run by the app itself; the platform does not control who connects`));
    const none = accessCard.summaryCard({ manifest: {}, protection: prot(), aiDecl: decl, own: listeners.forApp(without) });
    assert.deepEqual(none.who.ways.map((w) => w.kind), ['dashboard'], 'no own server → no line');
  } finally {
    child.kill();
    fs.rmSync(withServer, { recursive: true, force: true });
    fs.rmSync(without, { recursive: true, force: true });
  }
});

test('ways in: dashboard first, then sites, bots and own server ports; a sign-in without a gate site opens nothing; ranges compress', () => {
  const own = { ports: [8443, 8444, 8445, 8446, 8447].map((port) => ({ port, local: false })) };
  const m = { auth: { telegram: true, email: true }, sites: { main: { port: 8347, access: 'public' } } };
  const c = accessCard.summaryCard({ manifest: m, protection: prot(), aiDecl: decl, own, effective: () => ({ port: 8347, domain: null }), bots: { telegram: true, whatsapp: true } });
  assert.deepEqual(c.who.ways.map((w) => w.kind), ['dashboard', 'site', 'bot', 'bot', 'own']);
  assert.equal(c.who.ways[1].text, 'Website main on port 8347 (public)');
  assert.equal(c.who.ways[2].text, 'Telegram bot: anyone who writes to it');
  assert.equal(c.who.ways[3].text, 'WhatsApp: anyone who writes to it');
  assert.equal(c.who.ways[4].text, 'Own server on ports 8443–8447 — run by the app itself; the platform does not control who connects');
  // the old dashboard doors (a login channel, the open level) are no way in
  const old = accessCard.summaryCard({ manifest: { auth: { email: true }, public: true, surfaces: { public: { pages: ['**'] } } }, protection: prot(), aiDecl: decl });
  assert.deepEqual(old.who.ways.map((w) => w.kind), ['dashboard']);
  assert.equal(old.ai.outsideDoor, false);
  assert.equal(listeners.portsText([8443, 8445, 9000, 9001]), '8443, 8445, 9000, 9001');
  assert.equal(listeners.portsText([1, 2, 3, 7]), '1–3, 7');
});

test('AI line: no outside door → only you; Local only explains an app that has a door; help line', () => {
  const none = accessCard.summaryCard({ manifest: {}, protection: prot(), aiDecl: decl });
  assert.equal(none.ai.text, "No outside users reach this app's AI through the platform (only you)");
  assert.equal(none.ai.outsideDoor, false);
  const site = accessCard.summaryCard({ manifest: { sites: { s: { port: 1 } } }, protection: prot(), aiDecl: decl });
  assert.equal(site.ai.text, 'not limited: this app is Local');
  assert.equal(site.protection.label, 'Local', 'the Local/Deployed explanation stays on the Protection line');
  assert.match(none.help, /^Limits and the AI restriction apply only to the platform's ways in\. What happens on an app's own server is the app's responsibility\.$/);
});
