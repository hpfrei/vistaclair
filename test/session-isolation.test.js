// The platform's own session settings in place of the user's ~/.claude/settings.json
// (src/session-isolation.js, lib/depth-guard.js, the session prefs). docs/session-limits.md.
//   node --test test/session-isolation.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');
const guard = require('../lib/depth-guard');
const iso = require('../src/session-isolation');
const { createSessionPrefs, SESSION_PREF_KEYS } = require('../src/session-prefs');
const caps = require('../src/capabilities');

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-iso-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// --- the depth guard ---

test('depth guard: denies Agent, Task and Workflow from inside a subagent (agent_id), allows the main session', () => {
  for (const tool of ['Agent', 'Task', 'Workflow']) {
    const out = guard.decide(JSON.stringify({ tool_name: tool, agent_id: 'a1' }));
    assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'deny');
    assert.strictEqual(out.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.strictEqual(guard.decide(JSON.stringify({ tool_name: tool })), null, `${tool} without agent_id is allowed`);
  }
  assert.strictEqual(guard.decide(JSON.stringify({ tool_name: 'Bash', agent_id: 'a1' })), null, 'other tools are not touched');
});

test('depth guard: malformed input fails open', () => {
  for (const bad of ['', 'not json', '{', 'null', '[]', '42']) assert.strictEqual(guard.decide(bad), null, JSON.stringify(bad));
});

test('depth guard as a hook process: stdout carries the deny, exit 0; malformed stdin prints nothing', () => {
  const run = (input) => spawnSync(process.execPath, [path.join(__dirname, '..', 'lib', 'depth-guard.js')], { input, encoding: 'utf8' });
  const deny = run(JSON.stringify({ tool_name: 'Agent', agent_id: 'x' }));
  assert.strictEqual(deny.status, 0);
  assert.strictEqual(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, 'deny');
  for (const input of [JSON.stringify({ tool_name: 'Agent' }), 'garbage', '']) {
    const r = run(input);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(r.stdout, '');
  }
});

// --- the settings the platform builds ---

const prefsOf = (o = {}) => ({ contextWindowCap: 0, depthGuard: true, apiTimeoutMs: 1800000, sessionEffort: '', ...o });

test('platformSettings: the reporter on every hook event, the guard on PreToolUse, no cap by default', () => {
  const s = iso.platformSettings({ prefs: prefsOf() });
  for (const ev of caps.HOOK_EVENTS) assert.ok(s.hooks[ev].some(e => e.hooks.some(h => h.command.includes(iso.REPORTER_MARKER))), ev);
  const g = s.hooks.PreToolUse.filter(e => e.hooks.some(h => h.command.includes('depth-guard.js')));
  assert.strictEqual(g.length, 1);
  assert.strictEqual(g[0].matcher, 'Agent|Task|Workflow');
  assert.ok(!('autoCompactWindow' in s));
});

test('platformSettings: autoCompactWindow only when the cap is set; the guard only while on; a base is kept', () => {
  const base = { autoCompactWindow: 123456, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'mine' }] }] }, other: 1 };
  const on = iso.platformSettings({ base, prefs: prefsOf({ contextWindowCap: 400000 }) });
  assert.strictEqual(on.autoCompactWindow, 400000);
  assert.strictEqual(on.other, 1);
  assert.ok(on.hooks.Stop.some(e => e.hooks[0].command === 'mine'));
  const off = iso.platformSettings({ base, prefs: prefsOf({ depthGuard: false }) });
  assert.ok(!('autoCompactWindow' in off), 'an unset cap removes even a base value');
  assert.ok(!off.hooks.PreToolUse?.some(e => e.hooks.some(h => h.command.includes('depth-guard.js'))));
  assert.deepStrictEqual(base.hooks.Stop.length, 1, 'the base object is not modified');
});

test('platformEnv: API_TIMEOUT_MS only when set', () => {
  assert.deepStrictEqual(iso.platformEnv({ prefs: prefsOf({ apiTimeoutMs: 60000 }) }), { API_TIMEOUT_MS: '60000' });
  assert.deepStrictEqual(iso.platformEnv({ prefs: prefsOf({ apiTimeoutMs: 0 }) }), {});
});

test('headlessSession (app AI calls): the guard and the timeout, no reporter, no cap', (t) => {
  const dir = tmp(t);
  const p = createSessionPrefs(dir);
  p.set('contextWindowCap', 300000);
  const r = iso.headlessSession({ dataHome: dir, base: { hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'scope' }] }] } } });
  const s = JSON.parse(r.settings);
  assert.ok(!('autoCompactWindow' in s));
  assert.ok(s.hooks.PreToolUse.some(e => e.hooks[0].command === 'scope'), 'the read-scope hook stays');
  assert.ok(s.hooks.PreToolUse.some(e => e.hooks[0].command.includes('depth-guard.js')));
  assert.ok(!JSON.stringify(s).includes(iso.REPORTER_MARKER));
  assert.deepStrictEqual(r.env, { API_TIMEOUT_MS: '1800000' });
});

// --- every platform setting: stored pref, read by the session options, editable in Setup ---

test('each platform setting has a stored pref (validated), a label in Setup → Sessions and is read by readPrefs', (t) => {
  const dir = tmp(t);
  const p = createSessionPrefs(dir);
  const values = { contextWindowCap: 250000, depthGuard: false, apiTimeoutMs: 120000, sessionEffort: 'max' };
  const bad = { contextWindowCap: 5, depthGuard: 'yes', apiTimeoutMs: -1, sessionEffort: 'turbo' };
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'platform', 'public', 'sessions-pane.js'), 'utf8'), ctx);
  for (const [key, v] of Object.entries(values)) {
    assert.ok(SESSION_PREF_KEYS[key], `${key} is a session pref`);
    assert.throws(() => p.set(key, bad[key]), new RegExp(`${key}: must be`));
    assert.strictEqual(p.set(key, v), v);
    assert.ok(ctx.window.sessionsPane.LABELS[key], `${key} has a Setup label and hint`);
    assert.ok(Object.keys(p.all().settings).includes(key), `${key} is in prefs:sessions (the pane draws a row)`);
  }
  assert.deepStrictEqual(iso.readPrefs(dir), values);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'data', 'app-prefs.json'), 'utf8')).sessions.contextWindowCap, 250000);
});

test('the context cap accepts 0 and 100000..1000000 only', (t) => {
  const p = createSessionPrefs(tmp(t));
  for (const v of [0, 100000, 1000000]) assert.strictEqual(p.set('contextWindowCap', v), v);
  for (const v of [99999, 1000001, 1.5, '300000', null]) assert.throws(() => p.set('contextWindowCap', v));
});

test('the context tooltip says the window is capped when the status carries a cap', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'sdk-panel.js'), 'utf8');
  assert.match(src, /c\.cap \?[^\n]*capped by the "Context cap" session setting/);
});
