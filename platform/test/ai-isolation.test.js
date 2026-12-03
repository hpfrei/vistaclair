// App AI calls read no settings file: `--setting-sources ""` (never `user`), one --settings with the
// platform's depth guard beside the read-scope hook, the API timeout in the child's env.
//   node --test platform/test/ai-isolation.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-isolation-'));
process.env.TMPDIR = tmp;
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { core } = require('../src/apps/core-services');
const aiService = require('../src/apps/ai-service');
const platformSettings = require('../src/apps/platform-settings');
const spendGate = require('../src/apps/spend-gate');
const spendLedger = require('../src/apps/spend-ledger');
const iso = require('../../src/session-isolation');

const appDir = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'app-')));

async function runCalls(fn, { host = true } = {}) {
  const seen = [];
  const saved = { build: core.buildClaudeArgs, spawn: core.spawnClaude, get: platformSettings.get, hs: core.headlessSession,
    auth: spendGate.authorize, tap: spendGate.tapActive, clear: spendGate.clearMarker, rec: spendLedger.recordSession };
  platformSettings.get = () => undefined;
  spendGate.authorize = () => ({ ok: true });
  spendGate.tapActive = () => true;
  spendGate.clearMarker = () => {};
  spendLedger.recordSession = () => {};
  core.buildClaudeArgs = () => [];
  core.headlessSession = host ? (base) => iso.headlessSession({ dataHome: tmp, base }) : null;
  core.spawnClaude = (args, opts) => {
    const { EventEmitter } = require('events');
    seen.push({ args, extraEnv: opts.extraEnv });
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
    proc.stdin = { write() {}, end() {} };
    setImmediate(() => { proc.stdout.emit('data', Buffer.from('ok')); proc.emit('exit', 0); });
    return proc;
  };
  try { await fn(); return seen; } finally {
    core.buildClaudeArgs = saved.build; core.spawnClaude = saved.spawn; platformSettings.get = saved.get; core.headlessSession = saved.hs;
    spendGate.authorize = saved.auth; spendGate.tapActive = saved.tap; spendGate.clearMarker = saved.clear; spendLedger.recordSession = saved.rec;
  }
}
const flag = (args, name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };

test('aiPrompt: no user (or any) setting source; the depth guard and API timeout come with the call', async () => {
  const [s] = await runCalls(() => aiService.aiPrompt('demo', appDir, { message: 'hi' }));
  assert.equal(flag(s.args, '--setting-sources'), '', 'an empty source list');
  assert.ok(!s.args.includes('user'));
  const settings = JSON.parse(flag(s.args, '--settings'));
  const guard = settings.hooks.PreToolUse.find((e) => e.hooks[0].command.includes('depth-guard.js'));
  assert.equal(guard.matcher, 'Agent|Task|Workflow');
  assert.ok(!('autoCompactWindow' in settings), 'the context cap is for panel sessions');
  assert.equal(s.extraEnv.API_TIMEOUT_MS, '1800000');
});

test('aiPrompt with a read scope: one --settings holds the scope hook and the guard', async () => {
  const [s] = await runCalls(() => aiService.aiPrompt('demo', appDir, { message: 'hi', allowedTools: ['Read'] }));
  assert.equal(s.args.filter((a) => a === '--settings').length, 1);
  const hooks = JSON.parse(flag(s.args, '--settings')).hooks.PreToolUse;
  assert.equal(hooks.length, 2);
  assert.ok(hooks.some((e) => e.matcher === '*'), 'the read-scope hook');
  assert.ok(hooks.some((e) => e.matcher === 'Agent|Task|Workflow'), 'the guard');
});

test('aiRepairJson: no user setting source either', async () => {
  const [s] = await runCalls(() => aiService.aiRepairJson('demo', appDir, '{bad', undefined, 'inst-1'));
  assert.equal(flag(s.args, '--setting-sources'), '');
  assert.ok(JSON.parse(flag(s.args, '--settings')).hooks.PreToolUse.some((e) => e.hooks[0].command.includes('depth-guard.js')));
});

test('an older host without headlessSession: still no user source, no --settings of its own', async () => {
  const [s] = await runCalls(() => aiService.aiPrompt('demo', appDir, { message: 'hi' }), { host: false });
  assert.equal(flag(s.args, '--setting-sources'), '');
  assert.equal(flag(s.args, '--settings'), undefined);
});
