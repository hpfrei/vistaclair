// The credential join: which Claude credential a spawn uses, and whether a
// registry model can actually be called right now.
//
// These two questions used to be answered by separate code paths with opposite
// defaults, so the model pickers reported "no Anthropic model is usable" on a
// box where every headless spawn was in fact running fine on the subscription.
// The invariant below is the one that broke: anything reported `usable` must
// have a credential behind it, and a stored API key must not be what decides it.
//
//   node --test test/

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// capabilities.js asks `claude auth status --json` whether a subscription is
// signed in; these cases stub that command with what the CLI prints for each
// login state. The real command is never run.
const claudeAuth = require('../src/claude-auth');
function withStatus(status, fn) {
  const out = typeof status === 'string' ? status : JSON.stringify(status);
  claudeAuth.authStatus.setRunner({ run: async () => out, runSync: () => out });
  try {
    delete require.cache[require.resolve('../src/capabilities')];
    return fn(require('../src/capabilities'));
  } finally {
    delete require.cache[require.resolve('../src/capabilities')];
    claudeAuth.authStatus.setRunner({ run: async () => '', runSync: () => '' });
  }
}

// What the CLI prints (claude 2.1.300), less the directory fields.
const LIVE = {
  loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty',
  email: 'user@example.com', orgName: 'Example', subscriptionType: 'max',
};
// Signed out: the CLI exits 1 but still prints this.
const SIGNED_OUT = { loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' };
// Signed in, but to a Console (API billing) account, not a subscription.
const CONSOLE = { loggedIn: true, authMethod: 'console', apiProvider: 'firstParty' };

// A baseDir with no secrets store and no app-prefs: the default install.
function emptyBase() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vc-base-'));
}

test('a subscription is what `claude auth status` reports as a claude.ai login', () => {
  withStatus(LIVE, (caps) => assert.equal(caps.hasClaudeSubscription(), true));
  withStatus(SIGNED_OUT, (caps) => assert.equal(caps.hasClaudeSubscription(), false));
  withStatus(CONSOLE, (caps) => assert.equal(caps.hasClaudeSubscription(), false));
});

test('a CLI that is missing or prints no status reads as no subscription', () => {
  withStatus('', (caps) => assert.equal(caps.hasClaudeSubscription(), false));
  withStatus('error: unknown command', (caps) => assert.equal(caps.hasClaudeSubscription(), false));
  withStatus({ authMethod: 'claude.ai' }, (caps) => assert.equal(caps.hasClaudeSubscription(), false));
});

test('resolveAuth picks the subscription by default and reports which credential it chose', () => {
  withStatus(LIVE, (caps) => {
    const base = emptyBase();
    try {
      assert.deepEqual(caps.resolveAuth(base), { credential: 'subscription', key: '' });
      // An empty key is NOT "no credential" — it means "run on OAuth". Those two
      // states were once the same value, which is why the opt-in gate was inert.
      assert.equal(caps.resolveAuth(base).credential, 'subscription');
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
});

test('an SDK session with no billing choice gets the global default: the subscription over a key', () => {
  withStatus(LIVE, (caps) => {
    const base = emptyBase();
    const prevEnvKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-env';
    try {
      // sdk-session passes settings.auth || undefined: unset is no override.
      assert.deepEqual(caps.resolveAuth(base, { authMode: undefined }), { credential: 'subscription', key: '' });
      assert.deepEqual(caps.resolveAuth(base, { authMode: 'apikey' }), { credential: 'api-key', key: 'sk-env' });
    } finally {
      if (prevEnvKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevEnvKey;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
  // No subscription: the key.
  withStatus(SIGNED_OUT, (caps) => {
    const base = emptyBase();
    const prevEnvKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-env';
    try {
      // The deliberate fallback is flagged, so callers can surface it.
      assert.deepEqual(caps.resolveAuth(base, { authMode: undefined }), { credential: 'api-key', key: 'sk-env', fallback: true });
      // An explicit choice is not a fallback.
      assert.deepEqual(caps.resolveAuth(base, { authMode: 'apikey' }), { credential: 'api-key', key: 'sk-env' });
    } finally {
      if (prevEnvKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevEnvKey;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

test('with no subscription and no key there is no credential at all', () => {
  withStatus(SIGNED_OUT, (caps) => {
    const base = emptyBase();
    const prevEnvKey = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      assert.deepEqual(caps.resolveAuth(base), { credential: null, key: '' });
    } finally {
      if (prevEnvKey !== undefined) process.env.ANTHROPIC_API_KEY = prevEnvKey;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

test('the apikey preference falls back to the subscription rather than failing the call', () => {
  withStatus(LIVE, (caps) => {
    const base = emptyBase();
    const prevEnvKey = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      fs.mkdirSync(path.join(base, 'data'), { recursive: true });
      fs.writeFileSync(path.join(base, 'data', 'app-prefs.json'), JSON.stringify({ claudeAuth: 'apikey' }));
      const got = caps.resolveAuth(base);
      assert.equal(got.credential, 'subscription');
      assert.equal(got.key, '');
    } finally {
      if (prevEnvKey !== undefined) process.env.ANTHROPIC_API_KEY = prevEnvKey;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

test('the stored preference is honoured for interactive sessions too, not just headless', () => {
  withStatus(LIVE, (caps) => {
    const base = emptyBase();
    const prevEnvKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-env';
    try {
      fs.mkdirSync(path.join(base, 'data'), { recursive: true });
      fs.writeFileSync(path.join(base, 'data', 'app-prefs.json'), JSON.stringify({ claudeAuth: 'apikey' }));
      // Both spawn kinds now resolve through the same function; getInteractiveAuth
      // used to ignore the preference entirely and always pick the subscription.
      assert.equal(caps.getInteractiveAuth(base), 'sk-env');
      assert.equal(caps.resolveHeadlessAuth(base), 'sk-env');
    } finally {
      if (prevEnvKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevEnvKey;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

test('an Anthropic model with no stored key is usable on a subscription', () => {
  withStatus(LIVE, (caps) => {
    const base = emptyBase();
    try {
      const m = { name: 'claude-opus-5', providerKey: 'anthropic', lifecycle: 'current', apiKey: '' };
      // THE regression: `hasApiKey: false` here was read as "not configured",
      // which deleted every Anthropic model from every configuredOnly picker.
      assert.deepEqual(caps.resolveAvailability(base, m), {
        usable: true, reason: null, credential: 'subscription',
      });
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
});

test('a non-Anthropic model still needs its own key — the subscription does not cover it', () => {
  withStatus(LIVE, (caps) => {
    const base = emptyBase();
    try {
      const keyless = { name: 'gpt-5', providerKey: 'openai', lifecycle: 'current', apiKey: '' };
      assert.deepEqual(caps.resolveAvailability(base, keyless), {
        usable: false, reason: 'no-credential', credential: null,
      });
      const keyed = { ...keyless, apiKey: 'sk-openai' };
      assert.deepEqual(caps.resolveAvailability(base, keyed), {
        usable: true, reason: null, credential: 'api-key',
      });
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
});

test('retirement outranks disabled, so a retired model never reports the wrong reason', () => {
  withStatus(LIVE, (caps) => {
    const base = emptyBase();
    try {
      // capabilities.js forces `disabled` on retired models, so checking
      // disabled first would label every retired entry 'disabled'.
      const retired = { name: 'claude-opus-4-1', providerKey: 'anthropic', lifecycle: 'retired', disabled: true };
      assert.equal(caps.resolveAvailability(base, retired).reason, 'retired');
      const disabled = { name: 'claude-opus-4-7', providerKey: 'anthropic', lifecycle: 'current', disabled: true };
      assert.equal(caps.resolveAvailability(base, disabled).reason, 'disabled');
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
});

// A registry written into the temp base, so this asserts the join itself rather
// than whatever the developer's box happens to have configured.
function seedRegistry(base) {
  fs.mkdirSync(path.join(base, 'capabilities'), { recursive: true });
  fs.writeFileSync(path.join(base, 'capabilities', 'models.json'), JSON.stringify({
    providers: {
      anthropic: { key: 'anthropic', label: 'Anthropic' },
      openai: { key: 'openai', label: 'OpenAI', apiKey: 'sk-openai' },
      google: { key: 'google', label: 'Google' },
    },
    models: [
      { name: 'claude-opus-5', providerKey: 'anthropic', modelId: 'claude-opus-5', lifecycle: 'current' },
      { name: 'claude-haiku-4-5', providerKey: 'anthropic', modelId: 'claude-haiku-4-5', lifecycle: 'current' },
      { name: 'claude-opus-4-7', providerKey: 'anthropic', modelId: 'claude-opus-4-7', lifecycle: 'current', disabled: true },
      { name: 'claude-opus-4-1', providerKey: 'anthropic', modelId: 'claude-opus-4-1', lifecycle: 'retired' },
      { name: 'gpt-5', providerKey: 'openai', modelId: 'gpt-5', lifecycle: 'current' },
      { name: 'gemini-3-pro', providerKey: 'google', modelId: 'gemini-3-pro', lifecycle: 'current' },
    ],
  }));
}

test('every model reported usable has a credential, and no unusable one does', () => {
  withStatus(LIVE, (caps) => {
    const base = emptyBase();
    try {
      seedRegistry(base);
      const models = caps.listModelsWithAvailability(base);
      assert.ok(models.length > 0, 'the seeded registry should not be empty');
      for (const m of models) {
        if (m.usable) {
          assert.ok(m.credential, `${m.name} is usable but has no credential`);
          assert.equal(m.unusableReason, null, `${m.name} is usable but carries a reason`);
          assert.notEqual(m.lifecycle, 'retired', `${m.name} is usable but retired`);
          assert.ok(!m.disabled, `${m.name} is usable but disabled`);
        } else {
          assert.ok(m.unusableReason, `${m.name} is unusable without a reason`);
          assert.equal(m.credential, null, `${m.name} is unusable but carries a credential`);
        }
      }
      // With a live subscription, no Anthropic model may be excluded for want of
      // a credential — that exclusion is exactly what this change removed.
      const starved = models.filter((m) => m.providerKey === 'anthropic' && m.unusableReason === 'no-credential');
      assert.deepEqual(starved.map((m) => m.name), []);

      const byName = Object.fromEntries(models.map((m) => [m.name, m]));
      // Anthropic: no stored key anywhere, callable purely on the CLI login.
      assert.equal(byName['claude-opus-5'].usable, true);
      assert.equal(byName['claude-opus-5'].credential, 'subscription');
      assert.equal(byName['claude-opus-5'].hasApiKey, undefined); // storage fact is added by Pro's projection, not core
      assert.equal(byName['claude-opus-4-7'].unusableReason, 'disabled');
      assert.equal(byName['claude-opus-4-1'].unusableReason, 'retired');
      // The provider key covers its own models and nothing else.
      assert.equal(byName['gpt-5'].credential, 'api-key');
      assert.equal(byName['gemini-3-pro'].unusableReason, 'no-credential');
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
});

// A `claude auth status` that fails (timeout while the server is hung, crash)
// is not a sign-out. It used to replace the cached login with "none", and for
// the length of the cache every spawn without an explicit billing choice
// silently ran on the stored API key.
test('a failed auth-status probe keeps the last known login: no silent switch to the API key', async () => {
  const live = JSON.stringify(LIVE);
  let out = live;
  claudeAuth.authStatus.setRunner({ run: async () => out, runSync: () => out });
  delete require.cache[require.resolve('../src/capabilities')];
  const caps = require('../src/capabilities');
  const base = emptyBase();
  const prevEnvKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'sk-env';
  try {
    assert.deepEqual(caps.resolveAuth(base), { credential: 'subscription', key: '' });
    out = '';                                   // the probe now times out / prints nothing
    await claudeAuth.authStatus.refresh();
    assert.deepEqual(caps.resolveAuth(base), { credential: 'subscription', key: '' });
    assert.equal(claudeAuth.authStatus.failedProbes, 1);
    out = JSON.stringify(SIGNED_OUT);           // a real sign-out is still honoured
    await claudeAuth.authStatus.refresh();
    assert.equal(caps.resolveAuth(base).credential, 'api-key');
    assert.equal(caps.resolveAuth(base).fallback, true);
  } finally {
    if (prevEnvKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevEnvKey;
    fs.rmSync(base, { recursive: true, force: true });
    delete require.cache[require.resolve('../src/capabilities')];
    claudeAuth.authStatus.setRunner({ run: async () => '', runSync: () => '' });
  }
});

test('a login that was never read is unknown, not signed out: a stored key does not take over', () => {
  withStatus('', (caps) => {
    const base = emptyBase();
    const prevEnvKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-env';
    try {
      assert.equal(claudeAuth.authStatus.known(), false);
      assert.deepEqual(caps.resolveAuth(base), { credential: 'subscription', key: '' });
      // The owner's explicit choice still wins.
      assert.equal(caps.resolveAuth(base, { authMode: 'apikey' }).credential, 'api-key');
    } finally {
      if (prevEnvKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevEnvKey;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
