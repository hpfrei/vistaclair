// Capability: secrets — `secrets.get/set` — encrypted at rest
//
// One file per capability: the metadata the registry/prompts read, the
// routes.js ctx members it contributes (buildCtx) and the iframe bridge
// methods it dispatches (bridge). See src/apps/capabilities.js for the
// contract and docs/capabilities.md.
//
// Server side: `ctx.secrets` reads and writes the SAME store as the Bridge
// methods (app-secrets.js, `<appDir>/.secrets.enc`), scoped to the app's own
// dir at build time — there is no way to name another app. It is a ctx member
// of routes.js and of everything routes.js starts (jobs, cron, child runs share
// the ctx). A fenced site runner (docs/sites.md) has no ctx at all and gets
// none: it faces outsiders and holds no secret. Values are never logged.
//
// NO horst facet, deliberately (phase 6): Horst never reads secrets — no
// sense, no tool, no kind. Secrets writes are owner-click-only by doctrine
// (see test/horst-completeness.test.js's allowlist).

module.exports = {
  key: 'secrets',
  title: 'Encrypted Secrets',
  core: true,
  gated: true,
  methods: ['secrets.get', 'secrets.set'],
  prefixes: ['secrets.'],
  keywords: /\b(api key|token|credential|secret)\b/i,
  ctx: ['secrets'],
  summary: '`secrets.get/set` — encrypted at rest; `ctx.secrets` in routes.js',
  migration: 'A hand-rolled AES key file in `.data/` for tokens or API keys → `ctx.secrets.get/set` (read the old store once, `set` each value, delete the key file).',

  buildCtx(app) {
    const store = require('../app-secrets');
    const { dir } = app;
    return {
      secrets: {
        get: (key) => { store.assertKey(key); return store.get(dir, key); },
        set: (key, value) => {
          store.assertKey(key);
          if (value === null || value === undefined) throw new Error('secrets.set: value required (use secrets.delete)');
          return store.set(dir, key, value);
        },
        delete: (key) => { store.assertKey(key); return store.set(dir, key, null); },
        has: (key) => store.has(dir, key),
        names: () => store.get(dir),
      },
    };
  },

  bridge: {
    'secrets.get': async (app, params) => require('../app-secrets').get(app.dir, params.key),
    'secrets.set': async (app, params) => require('../app-secrets').set(app.dir, params.key, params.value),
  },

  horst: {
    lane: {
      default: 'never',
      why: 'keys and tokens never enter a model context',
    },
  },
};
