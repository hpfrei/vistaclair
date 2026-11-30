// Which session methods this process registers (docs/session-methods.md). A helper, not a test:
// the cases of a build-added test file that need a method (`new`, `current`) are marked
//   test('...', { skip: needs('new') }, async () => ...)
// so that the tree stays green when a method is removed (src/method-new/ deleted) or skipped
// (VISTACLAIR_METHODS=new). `present` is asked from the registry exactly as the server asks it:
// one throwaway createOrchestration, then `methodNames()` -- never from the directory or the env here.
// Load this file after the test has set its own VISTACLAIR_HOME / HOME (it requires src/orchestration).

const fs = require('fs');
const os = require('os');
const path = require('path');

const BUILT_IN = ['current', 'new'];

function registered() {
  const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-present-'));
  try {
    const { createOrchestration } = require('../src/orchestration');
    const orch = createOrchestration({
      mgr: { sessions: new Map() }, pendingQuestions: new Map(), broadcaster: { broadcast() {} },
      coreRoot: path.join(__dirname, '..'), dataHome,
      credentials: () => ({ apiKey: true, subscription: false }), models: () => [],
      overlapCheckMs: 0, watchCheckMs: 0,
    });
    return orch.methodNames();
  } finally {
    fs.rmSync(dataHome, { recursive: true, force: true });
  }
}

const present = registered();

// false when every name is registered, else the skip reason.
function needs(...names) {
  const missing = names.filter((n) => !present.includes(n));
  return missing.length ? `needs method ${missing.join(', ')} (not registered)` : false;
}

module.exports = { present, needs, BUILT_IN };
