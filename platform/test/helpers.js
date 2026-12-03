// Shared test scaffolding: a throwaway apps dir with a few apps, wired into
// app-manager so mountRoutes / handleBridgeCall resolve against it.
const fs = require('fs');
const os = require('os');
const path = require('path');

function silenceWarn(fn) {
  const orig = console.warn;
  const captured = [];
  console.warn = (...a) => captured.push(a.join(' '));
  return Promise.resolve().then(fn).finally(() => { console.warn = orig; }).then((r) => ({ result: r, warnings: captured }));
}

function makeAppsDir(apps) {
  const dir = fs.mkdtempSync(path.join(process.env.VISTACLAIR_FIXTURE_TMP || os.tmpdir(), 'vc-test-'));
  for (const [name, manifest] of Object.entries(apps)) {
    const d = path.join(dir, name);
    fs.mkdirSync(path.join(d, 'public'), { recursive: true });
    fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({ name, ...manifest }, null, 2));
    fs.writeFileSync(path.join(d, 'routes.js'), 'module.exports = (router, ctx) => { global.__testCtx = ctx; };\n');
  }
  return dir;
}

// Promise-shaped handleBridgeCall: resolves with the single response object.
function call(appBridge, appName, method, params, onEvent) {
  return new Promise((resolve, reject) => {
    let responses = 0;
    appBridge.handleBridgeCall(appName, { id: 'x', method, params }, (r) => {
      responses++;
      if (responses > 1) reject(new Error(`second response for ${method}`));
      else resolve(r);
    }, onEvent || (() => {}));
  });
}

// A free loopback port for a fixture site, claimed in 20000-32000 (below the
// ephemeral range) with a claim file per port so concurrent test files differ.
const net = require('net');
const PORT_LO = 20000, PORT_HI = 32000;
const claimDir = path.join(os.tmpdir(), 'vc-test-ports');
const claimed = new Set();
function tryClaim(p) {
  const f = path.join(claimDir, String(p));
  try { fs.writeFileSync(f, String(process.pid), { flag: 'wx' }); claimed.add(p); return true; }
  catch (e) {
    if (e.code !== 'EEXIST') throw e;
    let pid = 0; try { pid = Number(fs.readFileSync(f, 'utf8')); } catch {}
    let alive = false; if (pid > 0) { try { process.kill(pid, 0); alive = true; } catch (er) { alive = er.code === 'EPERM'; } }
    if (alive) return false;
    try { fs.unlinkSync(f); } catch {}
    return tryClaim(p);
  }
}
process.on('exit', () => { for (const p of claimed) { try { fs.unlinkSync(path.join(claimDir, String(p))); } catch {} } });
function bindable(p) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(p, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}
async function freePort() {
  fs.mkdirSync(claimDir, { recursive: true });
  for (let i = 0; i < 500; i++) {
    const p = PORT_LO + Math.floor(Math.random() * (PORT_HI - PORT_LO));
    if (claimed.has(p) || !tryClaim(p)) continue;
    if (await bindable(p)) return p;
    claimed.delete(p); try { fs.unlinkSync(path.join(claimDir, String(p))); } catch {}
  }
  throw new Error('no free port');
}

module.exports = { silenceWarn, makeAppsDir, call, freePort };
