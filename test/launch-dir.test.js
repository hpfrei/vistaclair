// The launch directory rule (src/launch-dir.js): an app's subdirectory counts as the app, a run's worktree as nothing.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { launchDirOf } = require('../src/launch-dir');

test('launchDirOf rules', () => {
  const o = { appsDir: '/a/apps', worktreesDir: '/h/wt', coreRoot: '/a' };
  assert.equal(launchDirOf('', o), null);
  assert.equal(launchDirOf(undefined, o), null);
  assert.equal(launchDirOf('/h/wt/run1/x', o), null);
  assert.equal(launchDirOf('/h/wt', o), null);
  assert.equal(launchDirOf('/a/apps/shop/src/deep', o), '/a/apps/shop');
  assert.equal(launchDirOf('/a/apps', o), '/a/apps');
  assert.equal(launchDirOf('/a/src', o), '/a');
  assert.equal(launchDirOf('/a', o), '/a');
  assert.equal(launchDirOf('/elsewhere/x/', o), '/elsewhere/x/');
  assert.equal(launchDirOf('/a/apps/shop', { appsDir: '/a/apps' }), '/a/apps/shop');
  assert.equal(launchDirOf('/a/src', { appsDir: '/a/apps' }), '/a/src');
  assert.equal(launchDirOf('/h/wt/r', { appsDir: '/a/apps' }), '/h/wt/r');
  assert.equal(launchDirOf('/a/x'), '/a/x');
  // worktrees inside coreRoot still give null
  assert.equal(launchDirOf('/a/wt/r', { worktreesDir: '/a/wt', coreRoot: '/a' }), null);
});
