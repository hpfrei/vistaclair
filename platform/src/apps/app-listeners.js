// The TCP ports an app's OWN processes listen on — servers the app runs itself
// (a game server on 8443–8447, a forked child with its own listener), which the
// platform neither fronts nor controls. Shown read-only in the cogwheel's
// summary card ("Own server on ports …"). Nothing is stored, nothing declared:
// a read-only scan of /proc.
//
//   process belongs to the app  ⇔  its cwd is inside the app directory, or its
//                                  command line names a path inside it
//   its listening sockets       =  LISTEN rows of /proc/net/tcp{,6} whose inode
//                                  is one of the process's socket fds
//
// A listener that lives in the platform process itself (the app's routes.js
// runs in-process, the byte-proxy fronts a site) can't be attributed and is
// never reported: the server's own pid is skipped. Linux only; elsewhere, or on
// any error, the answer is "none". The result is cached for CACHE_MS and the
// scan has a time budget, so a dashboard payload never waits on it.
const fs = require('fs');
const path = require('path');

const CACHE_MS = 15000;
const BUDGET_MS = 250;
const cache = new Map(); // appDir → { at, value }

// "0100007F:20FB" (tcp) / 32 hex digits (tcp6) → { port, local }
function parseAddr(s) {
  const [addr, hexPort] = String(s).split(':');
  const port = parseInt(hexPort, 16);
  if (!Number.isInteger(port)) return null;
  const local = addr === '0100007F' || addr === '00000000000000000000000001000000' || /^0000000000000000FFFF00000100007F$/i.test(addr);
  return { port, local };
}

// → Map(inode → { port, local }) of every LISTEN socket on the host.
function listenSockets(readText = (f) => fs.readFileSync(f, 'utf8')) {
  const out = new Map();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = '';
    try { text = readText(f); } catch { continue; }
    for (const line of text.split('\n').slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c.length < 10 || c[3] !== '0A') continue; // 0A = LISTEN
      const a = parseAddr(c[1]);
      const inode = c[9];
      if (a && inode && inode !== '0') out.set(inode, a);
    }
  }
  return out;
}

function inside(dir, p) {
  if (!p) return false;
  return p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
}

function belongs(pid, dir) {
  try { if (inside(dir, fs.readlinkSync(`/proc/${pid}/cwd`))) return true; } catch {}
  try {
    const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    return args.some((a) => a.includes(dir + path.sep) || a === dir);
  } catch { return false; }
}

// One pass over /proc for several app directories at once.
//   dirs     [appDir]; `exclude` { appDir: [ports] } leaves ports out per app
//            (an app's declared sites are listed on their own)
// → Map(appDir → { ports: [{ port, local }] }) sorted by port. A process whose
// cwd or command line is inside two of the dirs counts for both.
function scanAll(dirs, { exclude = {} } = {}) {
  const real = new Map(dirs.map((d) => [d, (() => { try { return fs.realpathSync(d); } catch { return path.resolve(d); } })()]));
  const found = new Map(dirs.map((d) => [d, new Map()]));
  const result = () => new Map(dirs.map((d) => [d, { ports: [...found.get(d).values()].sort((a, b) => a.port - b.port) }]));
  if (process.platform !== 'linux' || !dirs.length) return result();
  const started = Date.now();
  let listening;
  try { listening = listenSockets(); } catch { return result(); }
  if (!listening.size) return result();
  let pids = [];
  try { pids = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)); } catch { return result(); }
  for (const pid of pids) {
    if (Number(pid) === process.pid) continue;
    if (Date.now() - started > BUDGET_MS) break;
    const mine = dirs.filter((d) => belongs(pid, real.get(d)));
    if (!mine.length) continue;
    let fds = [];
    try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; }
    for (const fd of fds) {
      let link = '';
      try { link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
      const m = /^socket:\[(\d+)\]$/.exec(link);
      const hit = m && listening.get(m[1]);
      if (!hit) continue;
      for (const d of mine) {
        if ((exclude[d] || []).includes(hit.port)) continue;
        const prev = found.get(d).get(hit.port);
        found.get(d).set(hit.port, { port: hit.port, local: prev ? prev.local && hit.local : hit.local });
      }
    }
  }
  return result();
}

// → { ports: [{ port, local }] } sorted by port; `exclude`: ports to leave out.
function scan(appDir, { exclude = [] } = {}) {
  return scanAll([appDir], { exclude: { [appDir]: exclude } }).get(appDir);
}

// Cached scan; never throws.
function forApp(appDir, opts = {}) {
  const key = `${appDir}|${(opts.exclude || []).join(',')}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  let value = { ports: [] };
  try { value = scan(appDir, opts); } catch {}
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 200) cache.clear();
  return value;
}

// Cached scanAll for the whole host (the Ports overview); never throws.
const allCache = { key: '', at: 0, value: new Map() };
function forAll(dirs, opts = {}) {
  const key = JSON.stringify([dirs, opts.exclude || {}]);
  if (allCache.key === key && Date.now() - allCache.at < CACHE_MS) return allCache.value;
  let value = new Map();
  try { value = scanAll(dirs, opts); } catch {}
  allCache.key = key; allCache.at = Date.now(); allCache.value = value;
  return value;
}

function invalidate() { cache.clear(); allCache.key = ''; }

// [8443, 8444, 8445, 8446, 8447, 9000] → "8443–8447, 9000"
function portsText(ports) {
  const nums = ports.map((p) => (typeof p === 'number' ? p : p.port)).sort((a, b) => a - b);
  const parts = [];
  for (let i = 0; i < nums.length;) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j += 1;
    parts.push(j > i + 1 ? `${nums[i]}–${nums[j]}` : nums.slice(i, j + 1).join(', '));
    i = j + 1;
  }
  return parts.join(', ');
}

module.exports = { forApp, forAll, scan, scanAll, invalidate, portsText, listenSockets, parseAddr };
