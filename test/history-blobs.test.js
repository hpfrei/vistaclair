// The saved-session history keeps a session's large settings (the system
// prompt a worker resumes with) in content-addressed sidecar files, not inline:
// a 12 MB history was slow to parse and rewrite. An old-format history with
// inline prompts must load, resume with the identical prompt, and be rewritten
// compact by the next save.
//
//   node --test test/

const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vc-histblobs-')));
process.env.VISTACLAIR_HOME = HOME;
process.env.VISTACLAIR_APPS_DIR = path.join(HOME, 'vistaclair-apps');

const test = require('node:test');
const assert = require('node:assert');
const CliSessionManager = require('../src/cli-sessions');

test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const HISTORY = path.join(HOME, 'data', 'cli-history.json');
const BLOBS = path.join(HOME, 'data', 'cli-history-blobs');
const PROMPT_A = 'You are worker A. ' + 'rule-a '.repeat(3000);
const PROMPT_B = 'You are worker B. ' + 'rule-b '.repeat(3000);
const AGENTS = { runner: { description: 'x'.repeat(2000), prompt: 'p' } };

function seed() {
  fs.rmSync(BLOBS, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(HISTORY), { recursive: true });
  fs.writeFileSync(HISTORY, JSON.stringify([
    { id: 'a', kind: 'sdk', cwd: HOME, title: 'A', settings: { engine: 'sdk', appendSystemPrompt: PROMPT_A, agents: AGENTS, name: 'a' }, startedAt: 1, savedAt: 2 },
    { id: 'b', kind: 'sdk', cwd: HOME, title: 'B', settings: { engine: 'sdk', appendSystemPrompt: PROMPT_B }, startedAt: 1, savedAt: 1 },
  ]));
}
const mgr = () => new CliSessionManager(0, { broadcast() {} }, {});

test('old-format history (inline prompts) still loads and resumes with the identical prompt', () => {
  seed();
  const m = mgr();
  assert.strictEqual(m.findSaved('a').settings.appendSystemPrompt, PROMPT_A);
  assert.deepStrictEqual(m.findSaved('a').settings.agents, AGENTS);
  assert.strictEqual(m.findSaved('b').settings.appendSystemPrompt, PROMPT_B);
});

test('the next save rewrites the file compact and resolves to the same prompt', () => {
  seed();
  const m = mgr();
  m.saveToHistory({ sessId: 'c', cwd: HOME, settings: { engine: 'sdk', appendSystemPrompt: PROMPT_A } });
  const raw = fs.readFileSync(HISTORY, 'utf8');
  assert.ok(!raw.includes('rule-a') && !raw.includes('rule-b'), 'prompt body still inline');
  assert.ok(raw.length < 3000, `history is ${raw.length} bytes`);
  // a, b and c: two distinct prompts and one agents blob
  assert.strictEqual(fs.readdirSync(BLOBS).length, 3);
  const fresh = mgr();   // a restarted server reads the compact file
  for (const [id, p] of [['a', PROMPT_A], ['b', PROMPT_B], ['c', PROMPT_A]]) {
    assert.strictEqual(fresh.findSaved(id).settings.appendSystemPrompt, p);
    assert.strictEqual(fresh.findSaved(id).settings.blobs, undefined);
  }
  assert.deepStrictEqual(fresh.findSaved('a').settings.agents, AGENTS);
  assert.strictEqual(fresh.findSaved('a').settings.name, 'a');
  // the list (UI, orchestration) never carries the body
  assert.ok(!JSON.stringify(fresh.listSaved()).includes('rule-a'));
});

test('patching settings and re-saving keep the prompt; deleting an entry prunes its blob', () => {
  seed();
  const m = mgr();
  m.saveToHistory({ sessId: 'z', cwd: HOME, settings: {} });
  m.patchSavedSettings('a', s => ({ ...s, auth: 'x' }));
  assert.strictEqual(mgr().findSaved('a').settings.appendSystemPrompt, PROMPT_A);
  assert.strictEqual(mgr().findSaved('a').settings.auth, 'x');
  const before = fs.readdirSync(BLOBS).length;
  m.forgetSaved('b');
  assert.strictEqual(fs.readdirSync(BLOBS).length, before - 1);
  assert.strictEqual(mgr().findSaved('a').settings.appendSystemPrompt, PROMPT_A);
  // keepResumable-style: resolved settings saved back
  m.saveToHistory({ sessId: 'a', cwd: HOME, settings: m.findSaved('a').settings });
  assert.strictEqual(mgr().findSaved('a').settings.appendSystemPrompt, PROMPT_A);
  assert.ok(!fs.readdirSync(BLOBS).some(f => f.endsWith('.tmp')));
});
