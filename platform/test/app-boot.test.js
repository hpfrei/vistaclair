// The headless boot check (src/apps/app-boot.js, `browser.bootCheck`,
// `app-lint --boot`) against the fixture apps in test/boot-fixtures/. The
// page cases need only the bundled Chromium; the schema cases run on a REAL
// throwaway MariaDB (mariadb-scratch.js) and are reported as skipped with the
// reason when no MariaDB binaries exist (never silently dropped).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const cp = require('child_process');

const scratchDb = require('./mariadb-scratch');
const { bootCheck } = require('../src/apps/app-boot');
const capabilities = require('../src/apps/capabilities');
const { lint } = require('../src/apps/app-lint');

const FX = path.join(__dirname, 'boot-fixtures');
const fx = (name) => path.join(FX, name);
const errorsOf = (r) => r.findings.filter((f) => f.level === 'error');
const SETTLE = 1000;

let scratch = null;
let env = {};
const leftSchemas = async () => (await scratch.pool.query("SHOW DATABASES LIKE 'vc\\_bootcheck\\_%'")).map((r) => Object.values(r)[0]);
const dbTest = (name, fn) => test(name, async (t) => {
  if (!scratch) return t.skip('MariaDB binaries not available here — NOT RUN');
  return fn(t);
});

test.before(async () => {
  scratch = await scratchDb.start();
  if (scratch) env = { VC_BOOTCHECK_DB: JSON.stringify({ host: '127.0.0.1', port: scratch.port, user: 'root', password: '' }) };
  else console.warn('app-boot.test: MariaDB binaries not available — the schema cases are NOT RUN');
});
test.after(async () => { if (scratch) await scratch.stop(); });

test('load-order bug: a script calling a helper a later script defines → error at that line', async () => {
  const r = await bootCheck(fx('bc-load-order'), { settleMs: SETTLE, env });
  assert.equal(r.ok, false);
  const e = errorsOf(r);
  assert.equal(e.length, 1, JSON.stringify(r.findings));
  assert.equal(e[0].rule, 'boot-check');
  assert.equal(e[0].file, 'public/storyboard.js');
  assert.equal(e[0].line, 4);
  assert.match(e[0].message, /^Uncaught TypeError: VM\.onReset is not a function {2}\(load, \+\d+\.\d s\)$/);
});

test('missing <script src> → 404 error naming the referencing line; unknown Bridge method; external URL blocked', async () => {
  const r = await bootCheck(fx('bc-missing-script'), { settleMs: SETTLE, env });
  assert.equal(r.ok, false);
  const notFound = r.findings.find((f) => /answered 404/.test(f.message));
  assert.ok(notFound, JSON.stringify(r.findings));
  assert.equal(notFound.level, 'error');
  assert.equal(notFound.file, 'public/index.html');
  assert.equal(notFound.line, 8);
  assert.equal(notFound.message, 'script lib/helpers.js answered 404');
  assert.ok(r.findings.some((f) => f.level === 'error' && f.file === 'public/app.js' && f.line === 5 && /Unknown bridge method: state\.fetch/.test(f.message)), JSON.stringify(r.findings));
  assert.ok(r.findings.some((f) => f.level === 'warn' && f.file === 'public/app.js' && f.line === 3 && /external request blocked .*example\.com/.test(f.message)), JSON.stringify(r.findings));
});

test('routes.js setup throws → error at the throwing line', async () => {
  const r = await bootCheck(fx('bc-routes-throw'), { settleMs: SETTLE, env });
  const e = errorsOf(r);
  assert.equal(e.length, 1, JSON.stringify(r.findings));
  assert.equal(e[0].file, 'routes.js');
  assert.equal(e[0].line, 3);
  assert.match(e[0].message, /^routes\.js setup threw: ctx\.settings\.loadSync is not a function$/);
});

test('manifest bootCheck opt-out → a loud warn, nothing run', async () => {
  const r = await bootCheck(fx('bc-opt-out'));
  assert.equal(r.ok, true);
  assert.equal(r.skipped, true);
  assert.deepEqual(r.findings, [{ level: 'warn', rule: 'boot-check', file: 'manifest.json', line: 0, message: 'boot check skipped by manifest: renders only inside the Telegram webview' }]);
});

dbTest('DDL typo → ensureSchema error naming the statement; schema dropped', async () => {
  const r = await bootCheck(fx('bc-ddl'), { settleMs: SETTLE, env });
  const e = errorsOf(r);
  assert.equal(e.length, 1, JSON.stringify(r.findings));
  assert.equal(e[0].file, 'routes.js');
  assert.equal(e[0].line, 3);
  assert.match(e[0].message, /^ctx\.ensureSchema: statement 2 of 3 failed: Unknown data type: 'VARCHR' — CREATE TABLE IF NOT EXISTS scenes/);
  assert.deepEqual(await leftSchemas(), []);
});

dbTest('a boot-time API call answering 5xx → error', async () => {
  const r = await bootCheck(fx('bc-api-500'), { settleMs: SETTLE, env });
  const e = errorsOf(r);
  assert.equal(e.length, 1, JSON.stringify(r.findings));
  assert.match(e[0].message, /^GET api\/items answered 500: Table '.*items_never_created' doesn't exist/);
});

dbTest('clean app → ok, fast, no findings, no schema left', async () => {
  const r = await bootCheck(fx('bc-clean'), { settleMs: SETTLE, env });
  assert.deepEqual(r.findings, []);
  assert.equal(r.ok, true);
  assert.ok(r.ms < 15000, `took ${r.ms} ms`);
  assert.deepEqual(await leftSchemas(), []);
});

dbTest('a hung run is killed at timeoutMs and its schema still dropped', async () => {
  const r = await bootCheck(fx('bc-hang'), { timeoutMs: 6000, env });
  assert.equal(r.ok, false);
  assert.match(errorsOf(r)[0].message, /^boot check timed out after 6\.0 s/);
  assert.deepEqual(await leftSchemas(), []);
  const stray = cp.spawnSync('pgrep', ['-f', `app-boot.js --run ${fx('bc-hang')}`], { encoding: 'utf8' }).stdout.trim();
  assert.equal(stray, '', 'the child process group is gone');
});

test('without database credentials the schema is reported as not checked (warn), never a silent pass', async () => {
  const r = await bootCheck(fx('bc-ddl'), { settleMs: 0, env: { VC_BOOTCHECK_DB: '', VC_BOOTCHECK_DB_CONFIG: '', VISTACLAIR_APPS_DIR: '' } });
  assert.ok(r.findings.some((f) => f.level === 'warn' && /^schema not checked: /.test(f.message)), JSON.stringify(r.findings));
  assert.equal(errorsOf(r).length, 0, JSON.stringify(r.findings));
});

test('browser.bootCheck on the Bridge and ctx.browser.bootCheck pin the app dir', async () => {
  const handler = capabilities.dispatch('browser.bootCheck');
  assert.equal(typeof handler, 'function');
  const app = { name: 'bc-routes-throw', dir: fx('bc-routes-throw') };
  const r = await handler(app, { settleMs: 0, rootDir: '/', appDir: fx('bc-clean') });
  assert.equal(r.ok, false);
  assert.equal(errorsOf(r)[0].file, 'routes.js');
  const ctx = require('../src/apps/capabilities/browser').buildCtx({ name: 'bc-opt-out', dir: fx('bc-opt-out') });
  const r2 = await ctx.browser.bootCheck({ settleMs: 0 });
  assert.equal(r2.skipped, true);
});

test('app-lint: lint() never boots; the CLI merges boot findings only with --boot', async () => {
  assert.ok(!lint(fx('bc-load-order')).some((f) => f.rule === 'boot-check'));
  const cli = path.join(__dirname, '..', 'src', 'apps', 'app-lint.js');
  const plain = JSON.parse(cp.spawnSync(process.execPath, [cli, fx('bc-load-order'), '--json'], { encoding: 'utf8' }).stdout);
  assert.ok(!plain.findings.some((f) => f.rule === 'boot-check'));
  const booted = cp.spawnSync(process.execPath, [cli, fx('bc-load-order'), '--json', '--boot', '--settle', '500'], { encoding: 'utf8', env: { ...process.env, ...env } });
  assert.equal(booted.status, 1);
  const out = JSON.parse(booted.stdout);
  const f = out.findings.find((x) => x.rule === 'boot-check');
  assert.equal(f.level, 'error');
  assert.equal(`${f.file}:${f.line}`, 'public/storyboard.js:4');
});
