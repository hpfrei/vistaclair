// The guard of test/session-methods-present.js: a registration bug must show as a failure here,
// not as quietly skipped cases elsewhere. Never skipped.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { present, needs, BUILT_IN } = require('./session-methods-present');

const ROOT = path.join(__dirname, '..');

// The files of each built-in method, as the tree holds them.
const HAS_FILES = {
  current: /const CURRENT = \{/.test(fs.readFileSync(path.join(ROOT, 'src', 'orchestration.js'), 'utf8')),
  new: fs.existsSync(path.join(ROOT, 'src', 'method-new', 'index.js')),
};
const ALLOW = (process.env.VISTACLAIR_METHODS || '').split(',').map((s) => s.trim()).filter(Boolean);

test('the registry registers the built-in methods the tree holds and the env allows', () => {
  const full = BUILT_IN.every((n) => HAS_FILES[n]) && ALLOW.length === 0;
  if (full) {
    assert.deepStrictEqual(present, BUILT_IN);
    assert.strictEqual(needs(...BUILT_IN), false);
    return;
  }
  // A rehearsal tree: every missing built-in is explained by absent files or by the env.
  for (const n of BUILT_IN) {
    if (present.includes(n)) {
      assert.strictEqual(needs(n), false, `${n} is present`);
      assert.ok(HAS_FILES[n], `${n} is registered, so its files are there`);
    } else {
      assert.ok(!HAS_FILES[n] || (ALLOW.length > 0 && !ALLOW.includes(n)), `${n} is missing without a reason (files: ${HAS_FILES[n]}, VISTACLAIR_METHODS: ${process.env.VISTACLAIR_METHODS || ''})`);
      assert.match(needs(n), /^needs method .*\b/);
    }
  }
});
