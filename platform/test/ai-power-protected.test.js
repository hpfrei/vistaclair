// One rule decides "protected or not", per app (deployment-mode.forApp /
// protectedFor): the host switch (deployed + enforce on) sets the default and
// the platform's own usage; the owner's per-app override (`mode` in the admin
// spend policy) wins. The spend gate enforces only for a protected app and the
// outside-user AI ceiling (ai-power.js) applies only to a protected app. The
// ceiling covers AI runs only: app code calling another app's tool is not
// checked. site.call handlers run for an anonymous visitor. app-lint warns on
// undeclared outside-user tools. Real modules, stubbed spawn; no live server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-power-prot-'));
const savedTmp = process.env.TMPDIR;
process.env.TMPDIR = tmp;
test.after(() => {
  if (savedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const appManager = require('../src/apps/app-manager');
const spendContext = require('../src/apps/spend-context');
const spendPolicy = require('../src/apps/spend-policy');
const spendLedger = require('../src/apps/spend-ledger');
const spendGate = require('../src/apps/spend-gate');
const deploymentMode = require('../src/apps/deployment-mode');
const aiPower = require('../src/apps/ai-power');
const aiService = require('../src/apps/ai-service');
const appTools = require('../src/apps/app-tools');
const sites = require('../src/apps/sites');
const { lint } = require('../src/apps/app-lint');
const { core } = require('../src/apps/core-services');
const platformSettings = require('../src/apps/platform-settings');

const fx = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'fx-')));
const appsDir = path.join(fx, 'apps');
appManager.setAppsDir(appsDir);
function makeApp(name, manifest, files = {}) {
  const dir = path.join(appsDir, name);
  fs.mkdirSync(path.join(dir, '.data'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'routes.js'), files['routes.js'] || 'module.exports = () => {};\n');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ name, description: 'x', ...manifest }));
  for (const [rel, body] of Object.entries(files)) {
    if (rel === 'routes.js') continue;
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}
const plainDir = makeApp('plain', { capabilities: { ai: true } }); // declares no aiExternal
makeApp('provider', {});

const dataHome = path.join(fx, 'data');
spendPolicy.init({ dataHome });
spendLedger.init({ dataHome });
deploymentMode.init({ hostConfig: { isSlave: () => false }, appManager: { list: () => [] } });

const host = (mode, enforce) => { spendPolicy.saveHost({ mode, enforce }); deploymentMode.invalidate(); };
const appMode = (app, m) => { deploymentMode.setAppMode(app, m); deploymentMode.invalidate(); };
// A capped deployed profile: no credits at all for anyone.
const capped = (app) => spendPolicy.set(app, { deployed: { preset: 'custom', caps: { app: { day: 0, month: 0 }, principal: { day: 0, month: 0 }, unattributed: { day: 0, month: 0 } } } });

const asUser = (app, fn) => spendContext.run({ app, origin: 'bot', principal: 'tg:42' }, fn);
const asVisitor = (app, fn) => spendContext.run({ app, origin: 'route', entry: 'route', principal: null }, fn);

async function runPrompt(app, dir, ctxRun, params) {
  const seen = [];
  const saved = { build: core.buildClaudeArgs, spawn: core.spawnClaude, get: platformSettings.get, auth: spendGate.authorize, tap: spendGate.tapActive, clear: spendGate.clearMarker, rec: spendLedger.recordSession };
  platformSettings.get = () => undefined;
  spendGate.authorize = () => ({ ok: true });
  spendGate.tapActive = () => true;
  spendGate.clearMarker = () => {};
  spendLedger.recordSession = () => {};
  core.buildClaudeArgs = (opts) => [`--allowedTools=${(opts.allowedTools || []).join(',')}`];
  core.spawnClaude = (args, opts) => {
    const { EventEmitter } = require('events');
    const f = fs.readdirSync(tmp).find((n) => n.startsWith('vistaclair-ai-allowed-') && n.includes(opts.instanceId));
    seen.push({ args, gate: f ? JSON.parse(fs.readFileSync(path.join(tmp, f), 'utf8')) : null });
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
    proc.stdin = { write() {}, end() {} };
    setImmediate(() => { proc.stdout.emit('data', Buffer.from('ok')); proc.emit('exit', 0); });
    return proc;
  };
  try {
    const result = await ctxRun(app, () => aiService.aiPrompt(app, dir, { message: 'hi', ...params }));
    return { seen, result };
  } finally {
    core.buildClaudeArgs = saved.build; core.spawnClaude = saved.spawn; platformSettings.get = saved.get;
    spendGate.authorize = saved.auth; spendGate.tapActive = saved.tap; spendGate.clearMarker = saved.clear;
    spendLedger.recordSession = saved.rec;
  }
}
const toolsOf = (s) => (s.gate && s.gate.tools) || [];

test('the rule: host switch is the default, the per-app override wins, the platform follows the host', () => {
  host('local', true);
  assert.equal(deploymentMode.protectedFor('plain'), false);
  assert.equal(deploymentMode.protectedFor(null), false);
  host('deployed', false);
  assert.equal(deploymentMode.protectedFor('plain'), false);
  host('deployed', true);
  assert.equal(deploymentMode.protectedFor('plain'), true);
  assert.equal(deploymentMode.protectedFor('platform'), true);
  appMode('plain', 'local');
  assert.deepEqual([deploymentMode.protectedFor('plain'), deploymentMode.profileFor('plain')], [false, 'local']);
  assert.equal(deploymentMode.protectedFor('platform'), true, 'the platform ignores app overrides');
  host('local', true);
  appMode('plain', 'deployed');
  assert.deepEqual([deploymentMode.protectedFor('plain'), deploymentMode.profileFor('plain')], [true, 'deployed']);
  assert.equal(deploymentMode.protectedFor(null), false);
  // The override survives an admin policy save that does not name it.
  spendPolicy.set('plain', { local: { preset: 'unlimited' } });
  assert.equal(spendPolicy.get('plain').mode, 'deployed');
  assert.throws(() => deploymentMode.setAppMode('plain', 'sometimes'), /default, local, deployed/);
  appMode('plain', 'default');
  assert.equal(spendPolicy.get('plain').mode, undefined);
  spendPolicy.remove('plain');
});

test('a. host local, app default: user and visitor AI runs keep Bash and Write', async () => {
  host('local', true);
  for (const as of [asUser, asVisitor]) {
    const { seen, result } = await runPrompt('plain', plainDir, as, { allowedTools: ['Bash', 'Write'] });
    assert.deepEqual(toolsOf(seen[0]).filter((t) => t !== 'ToolSearch'), ['Bash', 'Write']);
    assert.equal(result.power, undefined, 'no ceiling note');
  }
  // and the critical acts are not refused either
  assert.equal(asUser('plain', () => aiPower.resolvePower({ app: 'plain', ask: { kind: 'horst.chat' } }).allow), true);
});

test('b. host deployed + enforce on, app default: the ceiling applies', async () => {
  host('deployed', true);
  const { seen } = await runPrompt('plain', plainDir, asUser, { allowedTools: ['Bash', 'Write'] });
  assert.deepEqual(seen[0].gate, { none: true });
  assert.throws(() => asUser('plain', () => aiPower.assertMay('horst.chat', { app: 'plain' })), (e) => e.code === 'E_EXTERNAL_CEILING');
});

test('c. host deployed + enforce off, app default: no ceiling, spend not refused', async () => {
  host('deployed', false);
  const { seen } = await runPrompt('plain', plainDir, asVisitor, { allowedTools: ['Bash', 'Write'] });
  assert.deepEqual(toolsOf(seen[0]).filter((t) => t !== 'ToolSearch'), ['Bash', 'Write']);
  capped('plain');
  const r = spendGate.authorize('plain', 'ai.prompt', { via: 'ctx', principal: 'acct:1' });
  assert.equal(r.ok, true);
  assert.equal(r.wouldBlock, 'E_NO_CREDITS', 'recorded, not refused');
  spendPolicy.remove('plain');
});

test('d. host local, app override deployed: the ceiling applies and a capped spend is refused', async () => {
  host('local', true);
  capped('plain');
  appMode('plain', 'deployed');
  const { seen } = await runPrompt('plain', plainDir, asUser, { allowedTools: ['Bash', 'Write'] });
  assert.deepEqual(seen[0].gate, { none: true });
  assert.throws(() => spendGate.authorize('plain', 'ai.prompt', { via: 'ctx', principal: 'acct:1' }), (e) => e.code === 'E_NO_CREDITS');
  // an explicit per-app 'deployed' wins over host enforce off too
  host('local', false);
  assert.throws(() => spendGate.authorize('plain', 'ai.prompt', { via: 'ctx', principal: 'acct:1' }), (e) => e.code === 'E_NO_CREDITS');
  assert.equal(spendGate.status('plain').protected, true);
  spendPolicy.remove('plain');
});

test('e. host deployed + enforce on, app override local: no ceiling, nothing refused', async () => {
  host('deployed', true);
  spendPolicy.set('plain', { local: { preset: 'locked' }, deployed: { preset: 'locked' } });
  appMode('plain', 'local');
  const { seen } = await runPrompt('plain', plainDir, asVisitor, { allowedTools: ['Bash', 'Write'] });
  assert.deepEqual(toolsOf(seen[0]).filter((t) => t !== 'ToolSearch'), ['Bash', 'Write']);
  const r = spendGate.authorize('plain', 'ai.prompt', { via: 'ctx', principal: 'acct:1' });
  assert.equal(r.wouldBlock, 'E_PAUSED', 'recorded, not refused');
  assert.equal(asVisitor('plain', () => aiPower.resolvePower({ app: 'plain', ask: { kind: 'session' } }).allow), true);
  spendPolicy.remove('plain');
});

test('f. app code may call another app\'s write tool for a user; an AI run\'s tool use is refused when protected and undeclared', () => {
  host('deployed', true);
  appTools.registerAppTools('provider', [
    { name: 'activate', description: 'd', inputSchema: { type: 'object' }, expose: 'apps', sideEffects: 'writes' },
  ]);
  const target = { app: 'provider', tool: 'activate' };
  asUser('plain', () => {
    assert.equal(appTools.authorizeToolCall({ type: 'app', appName: 'plain' }, 'provider__activate', target).allow, true, 'ctx.tools.call from app code');
    const ai = appTools.authorizeToolCall({ type: 'self', appName: 'plain', instanceId: 'app-plain-ai-1' }, 'provider__activate', target);
    assert.equal(ai.allow, false);
    assert.match(ai.reason, /aiExternal\.tools/);
  });
  // not protected: the AI run's tool use passes too
  host('local', true);
  asUser('plain', () => assert.equal(appTools.authorizeToolCall({ type: 'self', appName: 'plain', instanceId: 'app-plain-ai-1' }, 'provider__activate', target).allow, true));
});

test('g. a site.call handler runs for an anonymous visitor: its AI call gets the ceiling', async () => {
  host('deployed', true);
  let seen = null;
  const out = await sites._runSiteCall({ app: 'plain', site: 'www' }, () => {
    seen = {
      audience: spendContext.audience(),
      power: aiPower.resolvePower({ app: 'plain', ask: { kind: 'aiPrompt', allowedTools: ['Bash'], appDir: plainDir } }),
    };
    return 'ok';
  }, {}, '203.0.113.9');
  assert.equal(out, 'ok');
  assert.equal(seen.audience, 'anonymous');
  assert.equal(seen.power.external, true);
  assert.deepEqual(seen.power.allowedTools, []);
});

test('h. app-lint: an outside door + undeclared allowedTools warns; declared stays quiet', () => {
  const code = "const TOOLS = ['Read', 'Write'];\nmodule.exports = (r, ctx) => {\n  r.post('/a', () => ctx.aiPrompt({ message: 'x', allowedTools: ['Bash'] }));\n  r.post('/b', () => ctx.aiPrompt({ message: 'x', allowedTools: TOOLS }));\n};\n";
  const door = { auth: { email: true }, sites: { app: { pages: ['app.html'], gate: true, defaultPort: 9330, access: 'public', platform: 'controlled' } } };
  const bad = makeApp('lint-bad', door, { 'routes.js': code, 'public/app.html': '<p>x</p>' });
  const f = lint(bad).filter((x) => x.rule === 'ai-external-undeclared');
  assert.equal(f.length, 2, JSON.stringify(f));
  assert.ok(f.every((x) => x.level === 'warn'));
  assert.match(f[0].message, /"Bash".*aiExternal/);
  assert.match(f[1].message, /"Read", "Write"/);
  const good = makeApp('lint-good', { ...door, aiExternal: { tools: ['Bash', 'Read', 'Write'] } }, { 'routes.js': code, 'public/app.html': '<p>x</p>' });
  assert.equal(lint(good).filter((x) => x.rule === 'ai-external-undeclared').length, 0);
  // no outside door: quiet
  const closed = makeApp('lint-closed', {}, { 'routes.js': code });
  assert.equal(lint(closed).filter((x) => x.rule === 'ai-external-undeclared').length, 0);
});
