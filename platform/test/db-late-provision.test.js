// provisionMounted: an in-process app mounted before the DB was connected is
// provisioned once Setup connects it, and — when it declares capabilities.db —
// restarted, so its setup (ctx.ensureSchema, what it loads at mount) runs again
// with the DB. An app without capabilities.db is provisioned but not restarted.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// A stand-in for app-db: no pool until the test "connects" it.
const fakeDb = {
  pool: null,
  dbs: new Map(),
  getPool() { return this.pool; },
  getAppDb(name) { return this.dbs.get(name) || null; },
  async provisionApp(name) { const info = { database: `vc_${name}` }; this.dbs.set(name, info); return info; },
  friendlyDbError(err) { return err.message; },
};
const appDbPath = require.resolve('../src/apps/app-db');
require.cache[appDbPath] = { id: appDbPath, filename: appDbPath, loaded: true, exports: new Proxy({}, {
  get(_, prop) {
    if (prop in fakeDb) return typeof fakeDb[prop] === 'function' ? fakeDb[prop].bind(fakeDb) : fakeDb[prop];
    return () => null;
  },
}) };

const appManager = require('../src/apps/app-manager');

function writeApp(appsDir, name, manifest) {
  const dir = path.join(appsDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ name, description: 'x', ...manifest }));
  // Each mount runs this setup once and records whether a DB was there.
  fs.writeFileSync(path.join(dir, 'routes.js'),
    `module.exports = () => { (globalThis.__mounts ||= []).push({ app: ${JSON.stringify(name)}, db: !!require(${JSON.stringify(appDbPath)}).getPool() }); };\n`);
}

test('a DB app mounted without a DB is restarted once the DB connects; a non-DB app is not', async (t) => {
  const appsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-late-db-'));
  t.after(() => fs.rmSync(appsDir, { recursive: true, force: true }));
  appManager.setAppsDir(appsDir);
  writeApp(appsDir, 'cams', { capabilities: { db: true } });
  writeApp(appsDir, 'plain', { capabilities: {} });
  globalThis.__mounts = [];

  await appManager.startApp('cams');
  await appManager.startApp('plain');
  assert.deepEqual(globalThis.__mounts, [{ app: 'cams', db: false }, { app: 'plain', db: false }]);

  fakeDb.pool = {};                         // Setup connected the DB
  await appManager.provisionMounted();

  assert.ok(fakeDb.getAppDb('cams'), 'cams provisioned');
  assert.ok(fakeDb.getAppDb('plain'), 'plain provisioned');
  assert.deepEqual(globalThis.__mounts.slice(2), [{ app: 'cams', db: true }], 'only the DB app ran its setup again');

  // A second connect (e.g. after a disconnect) finds both provisioned: no restart.
  await appManager.provisionMounted();
  assert.equal(globalThis.__mounts.length, 3);

  await appManager.stopApp('cams');
  await appManager.stopApp('plain');
});
