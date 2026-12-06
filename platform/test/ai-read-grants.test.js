// Owner-granted, read-only roots for aiPrompt (ai-read-grants.js, the grant
// half of ai-read-scope.js): an app asks, the owner approves the ai.readGrant
// card, and only then may a run's readRoots reach outside the app directory —
// read only, never the refused names, never for an outsider audience. No AI
// call is made: the spawn is faked as in security-ai-read-scope.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-read-grants-'));
const savedTmp = process.env.TMPDIR;
process.env.TMPDIR = tmp;
test.after(() => {
  if (savedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const readScope = require('../src/apps/ai-read-scope');
const grants = require('../src/apps/ai-read-grants');
const capabilities = require('../src/apps/capabilities');
const { core } = require('../src/apps/core-services');
const aiService = require('../src/apps/ai-service');
const platformSettings = require('../src/apps/platform-settings');
const spendGate = require('../src/apps/spend-gate');
const spendLedger = require('../src/apps/spend-ledger');

// <fx>/apps/demo (the caller), <fx>/apps/other (the granted app), <fx>/outside.
const fx = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'fx-')));
const appsDir = path.join(fx, 'apps');
const appDir = path.join(appsDir, 'demo');
const otherDir = path.join(appsDir, 'other');
const outside = path.join(fx, 'outside');
const dataHome = path.join(fx, 'data');
for (const d of [appDir, path.join(otherDir, '.git'), path.join(otherDir, '.data'), path.join(otherDir, 'media'), outside]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(appDir, 'manifest.json'), '{}');
fs.writeFileSync(path.join(appDir, 'in.txt'), 'inside');
fs.writeFileSync(path.join(otherDir, 'manifest.json'), '{}');
const F = {
  notes: path.join(otherDir, 'media', 'notes.md'),
  env: path.join(otherDir, '.env'),
  envLocal: path.join(otherDir, '.env.local'),
  pem: path.join(otherDir, 'server.pem'),
  key: path.join(otherDir, 'tls.key'),
  rsa: path.join(otherDir, 'id_rsa'),
  git: path.join(otherDir, '.git', 'config'),
  secrets: path.join(otherDir, '.secrets.enc'),
  data: path.join(otherDir, '.data', 'db.json'),
};
for (const f of Object.values(F)) fs.writeFileSync(f, 'x');
fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(otherDir, 'media', 'link.txt'));

// Governance stand-in: records what is staged; `approve` runs the real kind
// (validate + execute) the way decide() does after the owner's click.
const kind = capabilities.all().find((c) => c.key === 'ai').horst.kinds['ai.readGrant'];
const staged = [];
const fakeGov = {
  async requestAction(k, payload, meta) {
    assert.equal(k, 'ai.readGrant');
    assert.equal(meta.app, undefined, 'staged by the engine, never as the app');
    kind.validate(payload);
    const proposal = { id: `p${staged.length + 1}`, kind: k, payload, status: 'pending' };
    staged.push(proposal);
    return { mode: 'proposed', proposal };
  },
};
function approve(proposal, via = 'ui') {
  const refused = kind.approveFrom(proposal, via);
  if (refused) throw new Error(refused);
  kind.validate(proposal.payload);
  const r = kind.execute(proposal.payload, proposal);
  proposal.status = 'executed';
  return r;
}
let audience = 'owner';
grants.init({ dataHome, appsDir, governance: fakeGov, audience: () => audience });

const okProbes = { hookSelfTest: () => ({ ok: true }), managedHooksBlocked: () => false };
const plan = (over) => readScope.planReadScope({
  appName: 'demo', appDir, appsDir, allowedTools: ['Read', 'Glob', 'Grep'], probes: okProbes,
  readGrants: grants.grantsFor('demo', 'owner'), ...over,
});
const scopeOf = (p) => ({ v: 1, roots: p.roots, allowShell: p.allowShell, ...(Array.isArray(p.writeRoots) ? { writeRoots: p.writeRoots } : {}), ...(p.grants.length ? { grants: p.grants } : {}) });

// ---- the aiPrompt spawn (faked) ---------------------------------------------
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
  core.spawnClaude = (args) => {
    const { EventEmitter } = require('events');
    const f = fs.readdirSync(tmp).find((n) => n.startsWith('vistaclair-ai-scope-'));
    seen.push({ args, scopeFile: f ? JSON.parse(fs.readFileSync(path.join(tmp, f), 'utf8')) : null });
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
const prompt = (params) => runCalls(async (r) => { r.push(await aiService.aiPrompt('demo', appDir, { message: 'hi', allowedTools: ['Read'], ...params })); });

function assertUngranted(p) {
  assert.deepEqual(p.allowedTools, [], 'no usable root, so no file tool');
  assert.ok(p.reason.includes(otherDir), `the reason names the root: ${p.reason}`);
  assert.match(p.reason, /not granted/);
}

// ---- (a) no grant ---------------------------------------------------------

test('(a) without a grant, a root outside the app removes the file tools and the reason names it', async () => {
  assertUngranted(plan({ readRoots: [otherDir] }));
  const { seen, results } = await prompt({ readRoots: [otherDir] });
  assert.equal(seen[0].scopeFile, null, 'no scope file: no file tool runs');
  assert.ok(results[0].readScope.reason.includes(otherDir));
  assert.equal(results[0].readScope.readGrants, undefined, 'no readGrants field when none applied');
});

test('the default call is unchanged: no readRoots, the app directory, no readGrants field', async () => {
  const { seen, results } = await prompt({});
  assert.deepEqual(seen[0].scopeFile.roots, [appDir]);
  assert.equal(seen[0].scopeFile.grants, undefined);
  assert.equal(seen[0].scopeFile.writeRoots, undefined);
  assert.deepEqual(Object.keys(results[0].readScope).sort(), ['reason', 'roots', 'stripped', 'tier']);
});

// ---- (h) asking is not granting ---------------------------------------------

test('(h) an app cannot create a grant without the owner: request stages a card and answers pending', async () => {
  const r = await grants.request('demo', { app: 'other' }, 'edit the clips');
  assert.equal(r.granted, false);
  assert.equal(r.pending, true);
  assert.equal(r.root, otherDir);
  assert.equal(r.app, 'other');
  assert.equal(r.includesData, false);
  assert.equal(r.proposalId, 'p1');
  assert.deepEqual(grants.list('demo'), [], 'nothing granted while pending');
  assertUngranted(plan({ readRoots: [otherDir] }));
  // The card is owner-only and platform-owned.
  assert.notEqual(kind.appProposable, true, 'an app may not stage or edit the kind itself');
  assert.equal(kind.ceiling, 'propose');
  assert.throws(() => approve(staged[0], 'app:demo'), /only by the owner/);
  assert.deepEqual(grants.list('demo'), []);
  // Self, a parent, a bad shape, an unknown app: refused before any card.
  await assert.rejects(grants.request('demo', { app: 'demo' }), /own directory/);
  await assert.rejects(grants.request('demo', { path: appsDir }), /apps directory/);
  await assert.rejects(grants.request('demo', { path: 'rel/dir' }), /absolute/);
  await assert.rejects(grants.request('demo', { app: 'nope' }), /unknown app/);
  await assert.rejects(grants.request('demo', { path: path.join(otherDir, '.git') }), /\.git/);
  assert.equal(staged.length, 1);
});

test('the Bridge method and the ctx member reach the same engine', async () => {
  const bridge = capabilities.dispatch('fs.requestReadGrant');
  const r = await bridge({ name: 'demo', dir: appDir }, { app: 'other', reason: 'same ask' });
  assert.equal(r.pending, true);
  assert.equal(r.root, otherDir);
  const ctx = capabilities.buildCtx({ name: 'demo', dir: appDir, manifest: {} });
  assert.equal(typeof ctx.aiRequestReadGrant, 'function');
  assert.deepEqual(ctx.aiReadGrants(), []);
  assert.deepEqual(await capabilities.dispatch('fs.readGrants')({ name: 'demo', dir: appDir }, {}), []);
  staged.length = 1; // the twin collapses in real governance (same identity)
});

// ---- (g) the owner approves; readGrants lists it ---------------------------

test('(g) after the owner approves, readGrants lists the grant', async () => {
  const r = approve(staged[0], 'ui');
  assert.equal(r.ok, true);
  const list = grants.list('demo');
  assert.equal(list.length, 1);
  assert.equal(list[0].root, otherDir);
  assert.equal(list[0].app, 'other');
  assert.equal(list[0].includesData, false);
  assert.match(list[0].at, /^\d{4}-\d\d-\d\dT/);
  assert.match(list[0].id, /^rg_/);
  const again = await grants.request('demo', { app: 'other' });
  assert.equal(again.granted, true, 'an active grant answers at once');
  assert.equal(again.id, list[0].id);
  assert.equal(staged.length, 1, 'no second card');
});

// ---- (b) the hook allows reads under the root ------------------------------

test('(b) with a grant, Read / Glob / Grep under the root pass the hook', async () => {
  const p = plan({ readRoots: [appDir, otherDir] });
  assert.deepEqual(p.allowedTools, ['Read', 'Glob', 'Grep']);
  assert.deepEqual(p.grants, [{ root: otherDir, includesData: false }]);
  const scope = scopeOf(p);
  assert.equal(readScope.decide('Read', { file_path: F.notes }, scope, appDir).allow, true);
  assert.equal(readScope.decide('Glob', { pattern: '**/*.md', path: otherDir }, scope, appDir).allow, true);
  assert.equal(readScope.decide('Grep', { pattern: 'x', path: F.notes }, scope, appDir).allow, true);
  assert.equal(readScope.decide('Read', { file_path: path.join(appDir, 'in.txt') }, scope, appDir).allow, true);
  // A root below the granted one passes too.
  assert.deepEqual(plan({ readRoots: [path.join(otherDir, 'media')] }).roots, [path.join(otherDir, 'media')]);

  const { seen, results } = await prompt({ readRoots: [otherDir] });
  assert.deepEqual(seen[0].scopeFile.grants, [{ root: otherDir, includesData: false }]);
  assert.deepEqual(results[0].readScope.readGrants, [otherDir]);
  assert.deepEqual(results[0].readScope.roots, [otherDir]);
});

test('(b) the real hook script allows a granted read and refuses a granted .env', () => {
  const file = path.join(tmp, 'scope-hook.json');
  fs.writeFileSync(file, JSON.stringify(scopeOf(plan({ readRoots: [otherDir] }))));
  const run = (tool_input) => spawnSync(process.execPath, [readScope.HOOK_SCRIPT, file], {
    input: JSON.stringify({ tool_name: 'Read', tool_input, cwd: appDir }), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(run({ file_path: F.notes }).status, 0);
  assert.equal(run({ file_path: F.env }).status, 2);
});

// ---- (c) read only ----------------------------------------------------------

test('(c) Write / Edit / NotebookEdit in a granted root are refused; the app dir stays writable', () => {
  const p = plan({ allowedTools: ['Read', 'Write', 'Edit', 'NotebookEdit'], readRoots: [appDir, otherDir] });
  assert.deepEqual(p.allowedTools, ['Read', 'Write', 'Edit', 'NotebookEdit']);
  const scope = scopeOf(p);
  for (const t of ['Write', 'Edit']) assert.equal(readScope.decide(t, { file_path: F.notes }, scope, appDir).allow, false, t);
  assert.equal(readScope.decide('NotebookEdit', { notebook_path: path.join(otherDir, 'n.ipynb') }, scope, appDir).allow, false);
  assert.equal(readScope.decide('Write', { file_path: path.join(appDir, 'out.txt') }, scope, appDir).allow, true);
  // Only granted roots: there is nothing writable, so the write tools go.
  const only = plan({ allowedTools: ['Read', 'Write', 'Edit'], readRoots: [otherDir] });
  assert.deepEqual(only.allowedTools, ['Read']);
  assert.deepEqual(only.stripped, ['Write', 'Edit']);
});

// ---- (d) refused names ------------------------------------------------------

test('(d) .env*, keys, certificates, .git/, .secrets.enc and .data/ (unticked) stay refused inside a grant', () => {
  const scope = scopeOf(plan({ readRoots: [otherDir] }));
  for (const f of [F.env, F.envLocal, F.pem, F.key, F.rsa, F.git, F.secrets, F.data]) {
    const v = readScope.decide('Read', { file_path: f }, scope, appDir);
    assert.equal(v.allow, false, `${f} must be refused`);
  }
  assert.equal(readScope.decide('Glob', { pattern: '*', path: path.join(otherDir, '.git') }, scope, appDir).allow, false);
  assert.equal(readScope.decide('Read', { file_path: path.join(otherDir, 'media', 'link.txt') }, scope, appDir).allow, false, 'a symlink pointing out stays blocked');
  assert.equal(readScope.decide('Read', { file_path: `${otherDir}/media/../.env` }, scope, appDir).allow, false);
  assert.equal(readScope.decide('Grep', { pattern: 'x', path: otherDir }, scope, appDir).allow, false, 'a directory search would read refused files');
  assert.deepEqual(plan({ readRoots: [path.join(otherDir, '.data')] }).allowedTools, [], '.data as a root needs the tick');
});

test('(d) the owner\'s .data tick opens that app\'s .data/ only', () => {
  const [g] = grants.list('demo');
  assert.equal(grants.setIncludesData('demo', g.id, true).ok, true);
  const scope = scopeOf(plan({ readRoots: [otherDir] }));
  assert.equal(readScope.decide('Read', { file_path: F.data }, scope, appDir).allow, true);
  assert.equal(readScope.decide('Read', { file_path: F.env }, scope, appDir).allow, false);
  grants.setIncludesData('demo', g.id, false);
  assert.equal(readScope.decide('Read', { file_path: F.data }, scopeOf(plan({ readRoots: [otherDir] })), appDir).allow, false);
});

// ---- (e) outsiders never get grants -----------------------------------------

test('(e) audience user or anonymous: granted roots are refused as if ungranted, and cannot be asked for', async () => {
  assert.deepEqual(grants.grantsFor('demo', 'user'), []);
  assert.deepEqual(grants.grantsFor('demo', 'anonymous'), []);
  assertUngranted(plan({ readRoots: [otherDir], readGrants: grants.grantsFor('demo', 'user') }));
  const { results } = await prompt({ readRoots: [otherDir], audience: 'user' });
  assert.equal(results[0].readScope?.readGrants, undefined);
  assert.deepEqual(results[0].readScope?.roots || [], []);
  audience = 'user';
  try {
    await assert.rejects(grants.request('demo', { path: outside }), (e) => e.code === 'E_EXTERNAL_CEILING');
  } finally { audience = 'owner'; }
});

// ---- (f) revoke -------------------------------------------------------------

test('(f) after a revoke the next call is ungranted again; a re-ask stages a new card', async () => {
  const [g] = grants.list('demo');
  assert.equal(grants.revoke('demo', g.id).ok, true);
  assert.deepEqual(grants.list('demo'), []);
  assertUngranted(plan({ readRoots: [otherDir] }));
  const { results } = await prompt({ readRoots: [otherDir] });
  assert.ok(results[0].readScope.reason.includes(otherDir));
  assert.ok(grants.revoke('demo', g.id).error, 'a revoked grant cannot be revoked twice');
  const r = await grants.request('demo', { app: 'other' });
  assert.equal(r.pending, true);
  assert.notEqual(kind.identity(staged.at(-1).payload), kind.identity(staged[0].payload), 'a new identity, so governance does not answer with the old executed card');
});

test('a path grant: the owner-named directory, read only', async () => {
  const r = await grants.request('demo', { path: outside }, 'shared footage', { includeData: false });
  assert.equal(r.pending, true);
  approve(staged.at(-1));
  const p = plan({ readRoots: [outside] });
  assert.deepEqual(p.roots, [outside]);
  assert.equal(readScope.decide('Read', { file_path: path.join(outside, 'secret.txt') }, scopeOf(p), appDir).allow, true);
  assert.equal(grants.list('demo').find((x) => x.root === outside).app, undefined);
});
