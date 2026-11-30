// app-lint rule `appdoc-size`: an APP_<TOPIC>.md in the app root over 50 KB warns,
// over 100 KB is an error; APP.md has its own rule (`appmd-budget`) and is not counted here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { lint } = require('../src/apps/app-lint');

const dirs = [];
function appDir(files) {
  const dir = fs.mkdtempSync(path.join(process.env.VISTACLAIR_FIXTURE_TMP || os.tmpdir(), 'vc-docsize-'));
  dirs.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
  return dir;
}
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const MANIFEST = JSON.stringify({ name: 'doc-app', description: 'x' });
const kb = (n) => 'a'.repeat(n * 1024);
const sizeFindings = (dir) => lint(dir).filter((f) => f.rule === 'appdoc-size');

test('49 KB topic document: no finding', () => {
  const dir = appDir({ 'manifest.json': MANIFEST, 'APP.md': '# x', 'APP_DATA.md': kb(49) });
  assert.deepEqual(sizeFindings(dir), []);
});

test('51 KB topic document: a warn naming the file, its size and the split', () => {
  const dir = appDir({ 'manifest.json': MANIFEST, 'APP.md': '# x', 'APP_DATA.md': kb(51) });
  const found = sizeFindings(dir);
  assert.equal(found.length, 1);
  assert.equal(found[0].level, 'warn');
  assert.equal(found[0].file, 'APP_DATA.md');
  assert.match(found[0].message, /APP_DATA\.md is 51 KB/);
  assert.match(found[0].message, /split it by topic/);
});

test('101 KB topic document: an error', () => {
  const dir = appDir({ 'manifest.json': MANIFEST, 'APP.md': '# x', 'APP_DATA.md': kb(101) });
  const found = sizeFindings(dir);
  assert.equal(found.length, 1);
  assert.equal(found[0].level, 'error');
});

test('APP.md is not counted by this rule, a nested APP_*.md is not in the root', () => {
  const dir = appDir({
    'manifest.json': MANIFEST,
    'APP.md': kb(120),
    'docs/APP_DEEP.md': kb(120),
  });
  assert.deepEqual(sizeFindings(dir), []);
});

test('each oversized topic document is reported on its own', () => {
  const dir = appDir({
    'manifest.json': MANIFEST, 'APP.md': '# x',
    'APP_A.md': kb(60), 'APP_B.md': kb(110), 'APP_C.md': kb(1),
  });
  const found = sizeFindings(dir).sort((a, b) => a.file.localeCompare(b.file));
  assert.deepEqual(found.map((f) => [f.file, f.level]), [['APP_A.md', 'warn'], ['APP_B.md', 'error']]);
});
