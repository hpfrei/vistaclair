// The external AI ceiling (src/apps/ai-power.js, spend-context audience()):
// work done for an app user or an anonymous visitor gets only the AI the app
// declared (manifest aiExternal), no shell without the owner's grant, writes
// only under .data/, and none of the critical acts (sessions, change requests,
// approvals, a Horst turn). The owner, Horst, the Bridge and the app's own
// background work keep exactly what they ask for. Real modules, stubbed spawn;
// no AI call, no live server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-power-'));
const savedTmp = process.env.TMPDIR;
process.env.TMPDIR = tmp;
test.after(() => {
  if (savedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const appManager = require('../src/apps/app-manager');
const spendContext = require('../src/apps/spend-context');
const spendPolicy = require('../src/apps/spend-policy');
const deploymentMode = require('../src/apps/deployment-mode');
const readScope = require('../src/apps/ai-read-scope');
const aiPower = require('../src/apps/ai-power');
const { core } = require('../src/apps/core-services');
const aiService = require('../src/apps/ai-service');
const platformSettings = require('../src/apps/platform-settings');
const spendGate = require('../src/apps/spend-gate');
const spendLedger = require('../src/apps/spend-ledger');

// Fixture: <fx>/apps/<app>/{routes.js, manifest.json, .vistaclair/x, .data/}
const fx = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'fx-')));
const appsDir = path.join(fx, 'apps');
appManager.setAppsDir(appsDir);
function makeApp(name, manifest) {
  const dir = path.join(appsDir, name);
  fs.mkdirSync(path.join(dir, '.data'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.vistaclair'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'routes.js'), 'module.exports = () => {};\n');
  fs.writeFileSync(path.join(dir, '.vistaclair', 'x'), 'sidecar');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ name, ...manifest }));
  return dir;
}
const plainDir = makeApp('plain', {}); // declares nothing
const shellDir = makeApp('shellapp', { aiExternal: { tools: ['Bash', 'Read'] } });
const writeDir = makeApp('writeapp', { aiExternal: { tools: ['Write', 'Edit', 'Read'] } });
const toolDir = makeApp('toolapp', { aiExternal: { tools: ['mcp__app-tools__provider__declared_write'] } });

spendPolicy.init({ dataHome: path.join(fx, 'data') });
// A protected host (deployed, enforce on): the ceiling applies to every app
// that has no per-app override (deployment-mode.forApp; ai-power-protected.test.js
// covers the other cases).
spendPolicy.saveHost({ mode: 'deployed', enforce: true });
deploymentMode.invalidate();
const grantShell = (app, on) => spendPolicy.set(app, { deployed: { preset: 'unlimited', grants: { [aiPower.SHELL_GRANT]: on } } });

spendContext.init({ isOwnerRequest: (req) => req.ownerCookie === true });

// Contexts the platform stamps at its entries.
const asBot = (app, fn) => spendContext.run({ app, origin: 'bot', principal: 'tg:42' }, fn); // an app's own bot sender
const asCron = (app, fn) => spendContext.run({ app, origin: 'cron', principal: null }, fn);
const asBridge = (app, fn) => spendContext.run({ app, origin: 'bridge', principal: 'owner' }, fn);
const asJob = (app, fn) => spendContext.run({ app, origin: 'job', jobId: 'j1' }, fn); // a job with no request behind it
function asRoute(app, req, fn) {
  return new Promise((resolve, reject) => {
    const r = { method: 'POST', url: '/api/app/x', headers: {}, query: {}, ...req };
    spendContext.middleware(app)(r, {}, () => { Promise.resolve().then(fn).then(resolve, reject); });
  });
}

async function runCalls(fn) {
  const seen = [];
  const saved = {
    build: core.buildClaudeArgs, spawn: core.spawnClaude, get: platformSettings.get,
    auth: spendGate.authorize, tap: spendGate.tapActive, clear: spendGate.clearMarker, rec: spendLedger.recordSession,
  };
  platformSettings.get = () => undefined;
  spendGate.authorize = () => ({ ok: true });
  spendGate.tapActive = () => true;
  spendGate.clearMarker = () => {};
  spendLedger.recordSession = () => {};
  core.buildClaudeArgs = (opts) => [`--allowedTools=${(opts.allowedTools || []).join(',')}`];
  core.spawnClaude = (args, opts) => {
    const { EventEmitter } = require('events');
    const read = (prefix) => {
      const f = fs.readdirSync(tmp).find((n) => n.startsWith(prefix) && n.includes(opts.instanceId));
      return f ? JSON.parse(fs.readFileSync(path.join(tmp, f), 'utf8')) : null;
    };
    seen.push({ args, gate: read('vistaclair-ai-allowed-'), scopeFile: read('vistaclair-ai-scope-'), instance: spendContext.instanceInfo(opts.instanceId) });
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
    proc.stdin = { write() {}, end() {} };
    setImmediate(() => { proc.stdout.emit('data', Buffer.from('ok')); proc.emit('exit', 0); });
    return proc;
  };
  const results = [];
  try { await fn(results); return { seen, results }; } finally {
    core.buildClaudeArgs = saved.build; core.spawnClaude = saved.spawn; platformSettings.get = saved.get;
    spendGate.authorize = saved.auth; spendGate.tapActive = saved.tap; spendGate.clearMarker = saved.clear;
    spendLedger.recordSession = saved.rec;
  }
}
const flag = (args, name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const gateTools = (s) => (s.gate && s.gate.tools) || [];
const prompt = (app, dir, params) => aiService.aiPrompt(app, dir, { message: 'hi', ...params });

// ---- the audience -------------------------------------------------------------

test('audience: owner entries, app background, users and visitors', async () => {
  assert.equal(spendContext.audience(), 'owner', 'no app context at all = platform / owner');
  assert.equal(asBridge('plain', () => spendContext.audience()), 'owner');
  assert.equal(asCron('plain', () => spendContext.audience()), 'owner');
  assert.equal(asJob('plain', () => spendContext.audience()), 'owner');
  assert.equal(asBot('plain', () => spendContext.audience()), 'user');
  assert.equal(spendContext.run({ app: 'plain', origin: 'bot', principal: null }, () => spendContext.audience()), 'anonymous');
  assert.equal(await asRoute('plain', {}, () => spendContext.audience()), 'anonymous', 'cookieless request');
  assert.equal(await asRoute('plain', { account: { id: 7 } }, () => spendContext.audience()), 'user', 'app-auth account');
  assert.equal(await asRoute('plain', { account: { id: 1, is_owner: 1 } }, () => spendContext.audience()), 'owner', 'the owner app-auth account');
  assert.equal(await asRoute('plain', { ownerCookie: true }, () => spendContext.audience()), 'owner', 'owner cookie');
  // A job started inside a cookieless request stays external.
  assert.equal(await asRoute('plain', {}, () => asJob('plain', () => spendContext.audience())), 'anonymous');
  // Nothing nested can raise it, not even a run that names principal 'owner'.
  assert.equal(asBot('plain', () => asBridge('plain', () => spendContext.audience())), 'user');
});

// ---- a. shell -----------------------------------------------------------------

test('a. user audience: Bash is removed without the owner grant, present with it', async () => {
  grantShell('shellapp', false);
  const off = await runCalls(async (r) => { r.push(await asBot('shellapp', () => prompt('shellapp', shellDir, { allowedTools: ['Bash'] }))); });
  assert.ok(!gateTools(off.seen[0]).some((t) => readScope.SHELL_TOOLS.has(t)), `no shell tool: ${JSON.stringify(off.seen[0].gate)}`);
  assert.deepEqual(off.seen[0].gate, { none: true });
  assert.ok(!off.seen[0].args.join(' ').includes('Bash'));
  assert.deepEqual(off.results[0].power.stripped, ['Bash']);
  assert.match(off.results[0].power.reason, /external-shell/);

  grantShell('shellapp', true);
  const on = await runCalls(async () => { await asBot('shellapp', () => prompt('shellapp', shellDir, { allowedTools: ['Bash'] })); });
  assert.deepEqual(on.seen[0].gate, { tools: ['Bash', 'ToolSearch'] });
  spendPolicy.remove('shellapp');
});

test('a. the grant alone does not lift an undeclared shell; every shell tool is held', async () => {
  grantShell('plain', true);
  const { seen } = await runCalls(async () => {
    await asBot('plain', () => prompt('plain', plainDir, { allowedTools: ['Bash', 'PowerShell', 'Monitor', 'BashOutput', 'KillShell'] }));
  });
  assert.deepEqual(seen[0].gate, { none: true });
  spendPolicy.remove('plain');
});

// ---- b. writes ----------------------------------------------------------------

test('b. user audience with Write declared: the hook denies app code and .vistaclair, allows .data', async () => {
  const { seen, results } = await runCalls(async (r) => {
    r.push(await asBot('writeapp', () => prompt('writeapp', writeDir, { allowedTools: ['Write'] })));
  });
  const scopeFile = seen[0].scopeFile;
  assert.deepEqual(scopeFile.writeRoots, [path.join(writeDir, '.data')]);
  assert.deepEqual(seen[0].gate, { tools: ['Write', 'ToolSearch'] });
  assert.equal(results[0].readScope.tier, 'hook');
  const verdict = (file) => readScope.decide('Write', { file_path: file }, scopeFile, writeDir);
  for (const f of ['routes.js', 'manifest.json', '.vistaclair/x', 'public/index.html', 'APP.md', 'package.json']) {
    assert.equal(verdict(path.join(writeDir, f)).allow, false, `${f} must be refused`);
  }
  assert.equal(verdict(path.join(writeDir, '.data', 'x')).allow, true);
  assert.equal(readScope.decide('Read', { file_path: path.join(writeDir, '.vistaclair', 'x') }, scopeFile, writeDir).allow, false, '.vistaclair is not readable either');
  assert.equal(readScope.decide('Read', { file_path: path.join(writeDir, 'routes.js') }, scopeFile, writeDir).allow, true, 'reads keep the app directory');

  // The real hook script the CLI runs, on the same scope.
  const file = path.join(tmp, 'scope-b.json');
  fs.writeFileSync(file, JSON.stringify(scopeFile));
  const hook = (p) => spawnSync(process.execPath, [readScope.HOOK_SCRIPT, file], {
    input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: p }, cwd: writeDir }), encoding: 'utf8',
  }).status;
  assert.equal(hook(path.join(writeDir, 'routes.js')), 2);
  assert.equal(hook(path.join(writeDir, 'manifest.json')), 2);
  assert.equal(hook(path.join(writeDir, '.vistaclair', 'x')), 2);
  assert.equal(hook(path.join(writeDir, '.data', 'x')), 0);
});

test('b. declared writeRoots outside .data/ or workspaces/ and symlink escapes are dropped', async () => {
  const dir = makeApp('rootsapp', { aiExternal: { tools: ['Write'], writeRoots: ['workspaces/drafts', 'public', '../plain/.data'] } });
  fs.symlinkSync(dir, path.join(dir, '.data', 'up'));
  const p = aiPower.resolvePower({ audience: 'user', app: 'rootsapp', ask: { kind: 'aiPrompt', appDir: dir, allowedTools: ['Write'] } });
  assert.deepEqual(p.writeRoots, [path.join(dir, '.data'), path.join(dir, 'workspaces', 'drafts')]);
  const plan = readScope.planReadScope({ appName: 'rootsapp', appDir: dir, appsDir, allowedTools: p.allowedTools, readRoots: p.readRoots, writeRoots: p.writeRoots, denyPaths: p.denyPaths });
  assert.equal(readScope.decide('Write', { file_path: path.join(dir, '.data', 'up', 'routes.js') }, plan, dir).allow, false, 'a link inside .data back to the app dir does not reach routes.js');
});

// ---- c. anonymous, nothing declared ---------------------------------------------

test('c. anonymous audience, nothing declared: text only', async () => {
  const { seen, results } = await runCalls(async (r) => {
    r.push(await asRoute('plain', {}, () => prompt('plain', plainDir, { allowedTools: ['Read', 'WebFetch', 'Write', 'mcp__app-tools__plain__x', 'mcp__app-tools__*'] })));
  });
  assert.deepEqual(seen[0].gate, { none: true });
  assert.equal(flag(seen[0].args, '--mcp-config'), undefined);
  assert.equal(results[0].power.audience, 'anonymous');
  assert.match(results[0].power.reason, /declares no aiExternal/);
  assert.equal(seen[0].instance.audience, 'anonymous', 'the run is registered with its audience (its tool calls inherit it)');
});

// ---- d. critical acts -------------------------------------------------------------

test('d. external work: horst.chat, governance decide/update, change requests and every session launch are refused', async () => {
  const governance = require('../src/apps/governance/horst-governance');
  const calls = [];
  const savedGov = { decide: governance.decide, update: governance.updateProposal };
  governance.decide = (...a) => { calls.push(['decide', a]); return { ok: true }; };
  governance.updateProposal = (...a) => { calls.push(['update', a]); return { ok: true }; };
  const launched = [];
  const csm = { launchSession: (...a) => launched.push(a), writeWhenReady() {}, getSession: () => null, listSessions: () => [] };
  require('../src/apps/cli-workspace').init({ cliSessionManager: csm });
  require('../src/apps/app-change-requests').init({ cliSessionManager: csm });
  try {
    const govCap = require('../src/apps/capabilities/governance');
    const ctx = govCap.buildCtx({ name: 'plain', dir: plainDir, manifest: {} });
    const external = [
      ['user (bot)', (fn) => asBot('plain', fn)],
      ['anonymous (route)', (fn) => asRoute('plain', {}, fn)],
      ['app user (route)', (fn) => asRoute('plain', { account: { id: 9 } }, fn)],
    ];
    for (const [label, within] of external) {
      const refused = /not available to (anonymous|app-user) work/;
      await within(async () => {
        await assert.rejects(() => require('../src/apps/platform-horst').chatFromApp('plain', 'c', 'hi'), refused, `${label}: horst.chat`);
        await assert.rejects(() => ctx.horst.chat('hi'), refused, `${label}: ctx.horst.chat`);
        await assert.rejects(() => ctx.governance.decide('p1', 'approve'), refused, `${label}: decide`);
        await assert.rejects(() => ctx.governance.update('p1', {}), refused, `${label}: update`);
        await assert.rejects(async () => govCap.bridge['governance.decide']({ name: 'plain' }, { id: 'p1', decision: 'approve' }, { method: 'governance.decide' }), refused, `${label}: bridge decide inside external work`);
        const cr = require('../src/apps/app-change-requests');
        assert.match(cr.request({ instanceId: 'x', to: 'other', prompt: 'p' }).error, refused, `${label}: change request`);
        assert.match(cr.launch('nope').error || '', /unknown request|not available/);
        assert.throws(() => require('../src/apps/cli-workspace').open('plain', { title: 't', instructions: 'i' }), refused, `${label}: workspace`);
        assert.throws(() => require('../src/apps/platform-tg-session').launch(1, { type: 'platform' }, 'p'), refused, `${label}: control-bot session`);
        await assert.rejects(() => require('../src/apps/peer-remote-master').launch('peer', {}, { kind: 'owner' }), refused, `${label}: remote session`);
        await assert.rejects(() => require('../src/apps/peer-remote-host').launch({}), refused, `${label}: remote worker`);
        assert.throws(() => aiPower.assertMay('session', { app: 'plain' }), (e) => e.code === 'E_EXTERNAL_CEILING');
      });
    }
    assert.deepEqual(calls, [], 'governance never reached');
    assert.deepEqual(launched, [], 'nothing launched');
  } finally {
    governance.decide = savedGov.decide; governance.updateProposal = savedGov.update;
  }
});

test('d. the owner, Horst and app background pass the critical gates', async () => {
  for (const within of [(fn) => fn(), (fn) => asBridge('plain', fn), (fn) => asCron('plain', fn), (fn) => asJob('plain', fn)]) {
    within(() => {
      for (const kind of Object.keys(aiPower.CRITICAL)) assert.equal(aiPower.resolvePower({ app: 'plain', ask: { kind } }).allow, true, kind);
    });
  }
});

test('d. every platform session launch site goes through the one gate', () => {
  const dir = path.join(__dirname, '..', 'src', 'apps');
  const sites = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    // A core launchSession call, or a remote-session launch (Agent SDK on a peer).
    if (/\.launchSession\(/.test(src) || /^peer-remote-(master|host|slave)\.js$/.test(f)) sites.push([f, src]);
  }
  assert.deepEqual(sites.map(([f]) => f).sort(), ['app-change-requests.js', 'cli-workspace.js', 'index.js', 'peer-remote-host.js', 'peer-remote-master.js', 'peer-remote-slave.js', 'platform-tg-session.js'],
    'a new launch site must be added here AND gated');
  for (const [f, src] of sites) {
    assert.ok(src.includes("assertMay('session'"), `${f} launches a session without the ai-power gate`);
  }
});

// ---- e. owner and app background are unchanged -------------------------------------

test('e. owner (Bridge), owner cookie, cron, boot and a background job keep [Bash, Write] exactly', async () => {
  const contexts = [
    ['bridge', (fn) => asBridge('plain', fn)],
    ['owner cookie route', (fn) => asRoute('plain', { ownerCookie: true }, fn)],
    ['cron', (fn) => asCron('plain', fn)],
    ['boot (no context)', (fn) => fn()],
    ['background job', (fn) => asJob('plain', fn)],
  ];
  for (const [label, within] of contexts) {
    const { seen, results } = await runCalls(async (r) => { r.push(await within(() => prompt('plain', plainDir, { allowedTools: ['Bash', 'Write'] }))); });
    assert.deepEqual(seen[0].gate, { tools: ['Bash', 'Write', 'ToolSearch'] }, label);
    assert.deepEqual(seen[0].scopeFile.roots, [plainDir], `${label}: roots as today`);
    assert.equal(seen[0].scopeFile.writeRoots, undefined, `${label}: no write ceiling`);
    assert.equal(seen[0].scopeFile.allowShell, true, label);
    assert.equal(results[0].power, undefined, `${label}: no ceiling reported`);
  }
});

// ---- f. lowering only ------------------------------------------------------------

test('f. audience: "user" lowers an owner call; "owner" does not raise an external one', async () => {
  grantShell('shellapp', false);
  const { seen, results } = await runCalls(async (r) => {
    r.push(await asBridge('plain', () => prompt('plain', plainDir, { allowedTools: ['Bash', 'Write'], audience: 'user' })));
    r.push(await asBot('plain', () => prompt('plain', plainDir, { allowedTools: ['Bash', 'Write'], audience: 'owner' })));
    r.push(await asCron('shellapp', () => prompt('shellapp', shellDir, { allowedTools: ['Bash', 'Read'], audience: 'anonymous' })));
  });
  assert.deepEqual(seen[0].gate, { none: true }, 'lowered to user: nothing declared');
  assert.equal(results[0].power.audience, 'user');
  assert.deepEqual(seen[1].gate, { none: true }, 'not raised');
  assert.equal(results[1].power.audience, 'user');
  assert.deepEqual(seen[2].gate, { tools: ['Read', 'ToolSearch'] }, 'queued outsider input from cron: Read kept, no shell without grant');
  await assert.rejects(() => prompt('plain', plainDir, { audience: 'root' }), /audience must be one of/);
  spendPolicy.remove('shellapp');
});

// ---- other apps' tools ---------------------------------------------------------------

test('tools: external work calls another app\'s write tool only when declared; reads and the owner pass', async () => {
  const appTools = require('../src/apps/app-tools');
  makeApp('provider', {});
  appTools.registerAppTools('provider', [
    { name: 'declared_write', description: 'd', inputSchema: { type: 'object' }, expose: 'apps', sideEffects: 'writes' },
    { name: 'other_write', description: 'd', inputSchema: { type: 'object' }, expose: 'apps', sideEffects: 'external' },
    { name: 'lookup', description: 'd', inputSchema: { type: 'object' }, expose: 'apps', sideEffects: 'none' },
  ]);
  // An AI run's tool use: the tool token's caller carries the run's instanceId.
  const call = (app, tool) => appTools.authorizeToolCall({ type: 'self', appName: app, instanceId: 'app-x-ai-1' }, `provider__${tool}`, { app: 'provider', tool });
  asBot('toolapp', () => {
    assert.equal(call('toolapp', 'declared_write').allow, true);
    const r = call('toolapp', 'other_write');
    assert.equal(r.allow, false);
    assert.match(r.reason, /aiExternal\.tools/);
    assert.equal(call('toolapp', 'lookup').allow, true);
  });
  asBot('plain', () => assert.equal(call('plain', 'declared_write').allow, false));
  asBridge('plain', () => assert.equal(call('plain', 'other_write').allow, true));
  asCron('plain', () => assert.equal(call('plain', 'other_write').allow, true));
  // The AI run's audience travels on the tool token's caller record.
  assert.equal(appTools.authorizeToolCall({ type: 'self', appName: 'plain', instanceId: 'app-x-ai-2', audience: 'anonymous' }, 'provider__other_write', { app: 'provider', tool: 'other_write' }).allow, false);
});
