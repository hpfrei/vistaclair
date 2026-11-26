// Stall watchdog: names the code that blocks the main thread.
//
// The main thread beats a shared counter every BEAT_MS. A worker thread checks
// it; when the beat is older than stallMs it connects to the main thread's
// inspector, pauses it where it stands, writes the call stack to stderr and
// resumes it. That works while the loop is blocked in a synchronous call, which
// no code on the main thread can (and which bin/supervisor.js's SIGUSR2 report
// cannot: Node handles that signal on the loop). While the stall lasts it
// samples again every resampleMs (up to maxSamples), and logs the stall's
// length when the loop turns again.
//
// Lines go out with fs.writeSync(2): a worker's console is relayed through the
// main thread, which is exactly what is stuck.
//
//   [watchdog 2026-11-26T17:55:07.968Z] event loop stalled 2.1s at: fn (src/x.js:12) < caller (src/y.js:3)

const fs = require('fs');
const { Worker, isMainThread, workerData } = require('worker_threads');

const BEAT_MS = 250;
const DEFAULTS = { stallMs: 2000, resampleMs: 5000, maxSamples: 4 };

function line(msg) {
  try { fs.writeSync(2, `[watchdog ${new Date().toISOString()}] ${msg}\n`); } catch {}
}

// Main thread: start beating and spawn the worker. Returns { stop }.
function start(opts = {}) {
  if (!isMainThread || process.env.VISTACLAIR_WATCHDOG === '0') return { stop() {} };
  const cfg = {
    stallMs: Number(process.env.VISTACLAIR_STALL_MS) || opts.stallMs || DEFAULTS.stallMs,
    resampleMs: opts.resampleMs || DEFAULTS.resampleMs,
    maxSamples: opts.maxSamples || DEFAULTS.maxSamples,
  };
  try {
    const beat = new Float64Array(new SharedArrayBuffer(8));
    beat[0] = Date.now();
    const timer = setInterval(() => { beat[0] = Date.now(); }, BEAT_MS);
    timer.unref();
    const worker = new Worker(__filename, { workerData: { beat, cfg } });
    worker.unref();
    worker.on('error', (e) => line(`watchdog stopped: ${e.message}`));
    return { stop() { clearInterval(timer); worker.terminate(); } };
  } catch (e) {
    line(`not started: ${e.message}`);
    return { stop() {} };
  }
}

function frameText(f, urls) {
  const url = (urls.get(f.location.scriptId) || f.url || '').replace(/^file:\/\//, '');
  return `${f.functionName || '(anonymous)'} (${url || 'native'}:${f.location.lineNumber + 1})`;
}

// Worker thread.
function watch({ beat, cfg }) {
  const inspector = require('inspector');
  let stalledSince = 0;
  let samples = 0;
  let lastSample = 0;
  let sampling = false;

  const sample = () => new Promise((resolve) => {
    const session = new inspector.Session();
    const urls = new Map();
    const done = (text) => {
      try { session.post('Debugger.disable'); } catch {}
      try { session.disconnect(); } catch {}
      resolve(text);
    };
    const giveUp = setTimeout(() => done(null), 3000);
    try {
      session.connectToMainThread();
      session.on('Debugger.scriptParsed', ({ params }) => { urls.set(params.scriptId, params.url); });
      session.on('Debugger.paused', ({ params }) => {
        clearTimeout(giveUp);
        const text = params.callFrames.slice(0, 10).map(f => frameText(f, urls)).join(' < ');
        try { session.post('Debugger.resume'); } catch {}
        done(text);
      });
      session.post('Debugger.enable', (e) => {
        if (e) { clearTimeout(giveUp); return done(null); }
        session.post('Debugger.pause');
      });
    } catch { clearTimeout(giveUp); done(null); }
  });

  setInterval(async () => {
    const now = Date.now();
    const lag = now - beat[0];
    if (lag < cfg.stallMs) {
      if (stalledSince) {
        line(`event loop running again after ~${((now - stalledSince) / 1000).toFixed(1)}s stalled`);
        stalledSince = 0; samples = 0;
      }
      return;
    }
    if (!stalledSince) stalledSince = beat[0];
    if (sampling || samples >= cfg.maxSamples || now - lastSample < cfg.resampleMs) return;
    sampling = true;
    const text = await sample();
    sampling = false;
    lastSample = Date.now();
    samples++;
    line(`event loop stalled ${((lastSample - stalledSince) / 1000).toFixed(1)}s at: ${text || 'stack unavailable'}`);
  }, 250);
}

if (!isMainThread && workerData && workerData.beat) watch(workerData);

module.exports = { start };
