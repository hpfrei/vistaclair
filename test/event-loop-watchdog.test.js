// src/event-loop-watchdog.js: a main thread blocked in one synchronous call is
// named (function and file) on stderr while it is still blocked, and its
// return is logged. The blocked process is a child, so the test itself stays
// responsive.
//
//   node --test test/

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawn } = require('child_process');

const WATCHDOG = path.join(__dirname, '..', 'src', 'event-loop-watchdog.js');

function run(script, env = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['-e', script], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    c.stderr.on('data', d => { err += d; });
    c.on('close', () => resolve(err));
  });
}

const BLOCK = `
  require(${JSON.stringify(WATCHDOG)}).start({ stallMs: 400, resampleMs: 600 });
  function sweepEverySavedSession() { const t = Date.now(); while (Date.now() - t < 2500) Math.sqrt(t); }
  function refreshSessionsList() { sweepEverySavedSession(); }
  setTimeout(refreshSessionsList, 300);
  setTimeout(() => process.exit(0), 4500);
`;

test('a blocked main thread is named with its call stack, and its recovery logged', async () => {
  const err = await run(BLOCK);
  assert.match(err, /\[watchdog [^\]]+\] event loop stalled [\d.]+s at: sweepEverySavedSession \(.*:\d+\) < refreshSessionsList/);
  assert.match(err, /event loop running again after ~[\d.]+s stalled/);
});

test('VISTACLAIR_WATCHDOG=0 turns it off', async () => {
  const err = await run(BLOCK, { VISTACLAIR_WATCHDOG: '0' });
  assert.doesNotMatch(err, /watchdog/);
});

test('a loop that keeps turning is never reported', async () => {
  const err = await run(`
    require(${JSON.stringify(WATCHDOG)}).start({ stallMs: 400 });
    const end = Date.now() + 2000;
    (function spin() { const t = Date.now(); while (Date.now() - t < 50); if (Date.now() < end) setTimeout(spin, 10); else process.exit(0); })();
  `);
  assert.doesNotMatch(err, /stalled/);
});
