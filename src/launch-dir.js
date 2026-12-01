// The directory a launch is remembered under (recent dirs, the second-start question):
// an app's subdirectory counts as the app, a run's worktree as nothing.
const path = require('path');

// A dir is inside itself; '..' or another root (absolute relative) is outside.
function isInside(dir, root) {
  const rel = path.relative(root, dir);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

// Checked in this order (apps and worktrees may lie inside coreRoot); a rule
// whose option is missing is skipped.
function launchDirOf(cwd, { appsDir, worktreesDir, coreRoot } = {}) {
  if (!cwd) return null;
  if (worktreesDir && isInside(cwd, worktreesDir)) return null;
  if (appsDir && isInside(cwd, appsDir)) {
    const app = path.relative(appsDir, cwd).split(path.sep)[0];
    return app ? path.join(appsDir, app) : appsDir;
  }
  if (coreRoot && isInside(cwd, coreRoot)) return coreRoot;
  return cwd;
}

module.exports = { launchDirOf };
