// app-identity (initData HMAC, session bearers, link codes, passwords) and
// app-auth (the /api/auth/* routes and the default-deny guard on /api/*):
// the outsider's front door behind a site's gate (docs/sites.md "Gate and
// pages", docs/apps.md). Offline: a fake bot token, an in-memory accounts table.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const express = require('express');

const telegram = require('../src/apps/telegram');
const appIdentity = require('../src/apps/app-identity');
const appAuth = require('../src/apps/app-auth');
const appManager = require('../src/apps/app-manager');
const { buildCtx } = require('../src/apps/capabilities/identity');

const BOT_TOKEN = '123456:AAH-fake-bot-token-for-app-auth-tests';
const realGetToken = telegram.getToken;
telegram.getToken = (app) => (app === 'ax' || app === 'bx' ? BOT_TOKEN : null);
test.after(() => { telegram.getToken = realGetToken; });

// a secret store in memory: the session key survives a re-init like on disk
const secretFiles = new Map();
const store = {
  readSecretFile: (f, _d, o) => (secretFiles.has(f) ? JSON.parse(secretFiles.get(f)) : (o && o.fallback) || {}),
  writeSecretFile: (f, data) => { secretFiles.set(f, JSON.stringify(data)); },
};
appIdentity.init('/tmp/vc-app-auth-test', store);

function initData({ user = { id: 4242, first_name: 'Tg' }, authDate = Math.floor(Date.now() / 1000), token = BOT_TOKEN, corrupt = false, omitUser = false } = {}) {
  const params = new URLSearchParams();
  if (!omitUser) params.set('user', JSON.stringify(user));
  params.set('auth_date', String(authDate));
  params.set('query_id', 'AAE1');
  const pairs = [];
  for (const [k, v] of params) pairs.push(`${k}=${v}`);
  pairs.sort();
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  const hash = crypto.createHmac('sha256', secret).update(pairs.join('\n')).digest('hex');
  params.set('hash', corrupt ? hash.replace(/^./, (c) => (c === 'a' ? 'b' : 'a')) : hash);
  return params.toString();
}

// ---------------------------------------------------------------- app-identity

test('identity: initData is verified by HMAC with the app\'s bot token, with a freshness window', () => {
  const ok = appIdentity.validateInitData('ax', initData());
  assert.equal(ok.id, 4242);
  assert.equal(appIdentity.validateInitData('ax', initData({ corrupt: true })), null, 'a wrong hash');
  assert.equal(appIdentity.validateInitData('ax', initData({ token: '999:other-bot' })), null, 'signed by another bot');
  assert.equal(appIdentity.validateInitData('zz', initData()), null, 'an app without a bot token');
  assert.equal(appIdentity.validateInitData('ax', ''), null);
  assert.equal(appIdentity.validateInitData('ax', 'garbage=1'), null, 'no hash');
  const old = Math.floor(Date.now() / 1000) - 25 * 3600;
  assert.equal(appIdentity.validateInitData('ax', initData({ authDate: old })), null, 'older than 24 h');
  assert.equal(appIdentity.validateInitData('ax', initData({ authDate: old }), { maxAgeS: 0 }).id, 4242, 'maxAgeS 0 = no window');
  assert.equal(appIdentity.validateInitData('ax', initData({ authDate: Math.floor(Date.now() / 1000) + 3600 })), null, 'from the future');
  assert.equal(appIdentity.validateInitData('ax', initData({ omitUser: true })), null, 'no user');
  // a tampered field after signing
  const tampered = initData().replace(/user=[^&]+/, `user=${encodeURIComponent(JSON.stringify({ id: 1, first_name: 'Evil' }))}`);
  assert.equal(appIdentity.validateInitData('ax', tampered), null);
});

test('identity: session bearers are HMAC-signed, per app, expire, carry their channel, and survive a restart', () => {
  const t = appIdentity.issueSession('ax', 7);
  assert.deepEqual(appIdentity.verifySession('ax', t), { userId: '7', channel: null });
  assert.equal(appIdentity.verifySession('bx', t), null, 'another app');
  const [body, sig] = t.split('.');
  const forged = Buffer.from(JSON.stringify({ a: 'ax', u: '1', iat: Date.now(), exp: Date.now() + 1e6 })).toString('base64url');
  assert.equal(appIdentity.verifySession('ax', `${forged}.${sig}`), null, 'a changed body');
  assert.equal(appIdentity.verifySession('ax', `${body}.${sig.slice(0, -2)}xx`), null, 'a changed signature');
  assert.equal(appIdentity.verifySession('ax', body), null, 'no signature');
  assert.equal(appIdentity.verifySession('ax', appIdentity.issueSession('ax', 7, { ttlMs: -1 })), null, 'expired');
  assert.deepEqual(appIdentity.verifySession('ax', appIdentity.issueSession('ax', 4242, { via: 'telegram' })), { userId: '4242', channel: 'telegram' });
  assert.deepEqual(appIdentity.verifySession('ax', appIdentity.issueSession('ax', 5, { via: 'bogus' })), { userId: '5', channel: null });
  // a restart reads the same key: the bearer stays valid; a new key invalidates it
  appIdentity.init('/tmp/vc-app-auth-test', store);
  assert.deepEqual(appIdentity.verifySession('ax', t), { userId: '7', channel: null });
  appIdentity.init('/tmp/vc-app-auth-other', store);
  assert.equal(appIdentity.verifySession('ax', t), null);
  appIdentity.init('/tmp/vc-app-auth-test', store);
});

test('identity: resolve takes the bearer first, then initData; link codes are single-use, per app, throttled', () => {
  const t = appIdentity.issueSession('ax', 7);
  assert.deepEqual(appIdentity.resolve('ax', { bearer: t, initData: initData() }), { userId: '7', via: 'session', channel: null });
  const r = appIdentity.resolve('ax', { bearer: 'nope', initData: initData() });
  assert.equal(r.via, 'telegram');
  assert.equal(r.userId, '4242');
  assert.equal(appIdentity.resolve('ax', {}), null);
  assert.equal(appIdentity.resolve('ax', { bearer: 'x.y', initData: initData({ corrupt: true }) }), null);

  const code = appIdentity.issueLinkCode('bx', 4242);
  assert.match(code, /^\d{6}$/);
  assert.equal(appIdentity.redeemLinkCode('ax', code), null, 'another app cannot redeem it');
  assert.deepEqual(appIdentity.redeemLinkCode('bx', code), { userId: '4242', via: 'telegram' });
  assert.equal(appIdentity.redeemLinkCode('bx', code), null, 'single use');
  const wa = appIdentity.issueLinkCode('bx', '4915', { via: 'whatsapp' });
  assert.deepEqual(appIdentity.redeemLinkCode('bx', wa), { userId: '4915', via: 'whatsapp' });
  // 10 tries per minute per app, then even a good code is refused
  const good = appIdentity.issueLinkCode('cx', 1);
  for (let i = 0; i < 10; i++) appIdentity.redeemLinkCode('cx', '000000');
  assert.equal(appIdentity.redeemLinkCode('cx', good), null);
});

test('identity: passwords are scrypt, constant-format', () => {
  const h = appIdentity.hashPassword('correct horse');
  assert.match(h, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.equal(appIdentity.verifyPassword('correct horse', h), true);
  assert.equal(appIdentity.verifyPassword('wrong', h), false);
  assert.equal(appIdentity.verifyPassword('x', 'plain'), false);
  assert.notEqual(appIdentity.hashPassword('correct horse'), h, 'salted');
});

// ---------------------------------------------------------------- app-auth

// A tiny SQL engine for exactly the statements app-auth issues.
function fakeDb() {
  const tables = { accounts: [], email_verifications: [] };
  let nextId = 1;
  const val = (raw, params) => (raw.trim() === '?' ? params.shift() : raw.trim() === 'NULL' ? null : Number(raw.trim()));
  const query = async (sql, params0 = []) => {
    const params = [...params0];
    const s = String(sql).replace(/\s+/g, ' ').trim();
    let m;
    if (/^(CREATE|ALTER)/i.test(s)) return [];
    if ((m = /^INSERT INTO (\w+) \(([^)]+)\) VALUES \(([^)]+)\)$/i.exec(s))) {
      const cols = m[2].split(',').map((c) => c.trim());
      const vals = m[3].split(',');
      const row = {};
      cols.forEach((c, i) => { row[c] = val(vals[i], params); });
      if (m[1] === 'accounts') {
        for (const k of ['email', 'tg_user_id', 'wa_id']) if (row[k] != null && tables.accounts.some((a) => a[k] === row[k])) throw new Error('duplicate');
        Object.assign(row, { id: nextId++, email_verified: 0, is_owner: 0, ...row });
      }
      tables[m[1]].push(row);
      return { affectedRows: 1, insertId: row.id };
    }
    if ((m = /^SELECT \* FROM (\w+) WHERE (\w+)=(\?|1)( ORDER BY id LIMIT 1)?$/i.exec(s))) {
      const want = m[3] === '?' ? params.shift() : 1;
      const rows = tables[m[1]].filter((r) => r[m[2]] != null && String(r[m[2]]) === String(want)).map((r) => ({ ...r }));
      return m[4] ? rows.slice(0, 1) : rows;
    }
    if ((m = /^UPDATE (\w+) SET (.+) WHERE id=\?$/i.exec(s))) {
      const sets = m[2].split(',').map((x) => x.split('=').map((y) => y.trim()));
      const vals = sets.map(([, v]) => val(v, params));
      const id = params.shift();
      for (const r of tables[m[1]]) if (String(r.id) === String(id)) sets.forEach(([k], i) => { r[k] = vals[i]; });
      return { affectedRows: 1 };
    }
    if ((m = /^DELETE FROM (\w+) WHERE (\w+)=\?$/i.exec(s))) {
      const v = params.shift();
      tables[m[1]] = tables[m[1]].filter((r) => String(r[m[2]]) !== String(v));
      return { affectedRows: 1 };
    }
    throw new Error(`fakeDb: unsupported SQL: ${s}`);
  };
  return { tables, query };
}

async function makeApp({ gate = false, ownerCheck = null } = {}) {
  const db = fakeDb();
  const mails = [];
  const ctx = {
    appName: 'ax',
    ensureSchema: async () => {},
    dbQuery: db.query,
    identity: buildCtx({ name: 'ax' }).identity,
    email: { send: async (m) => { mails.push(m); } },
  };
  appManager.setOwnerCheck(ownerCheck);
  const router = express.Router();
  await appAuth.mount(router, ctx, { auth: { email: true, telegram: true, sender: 'me@example.com' }, surfaces: { public: { api: ['/api/app/pub'] } } });
  router.get('/api/app/data', (req, res) => res.json({ account: req.account.id, via: req.appUser.via }));
  router.get('/api/app/pub/hello', (req, res) => res.json({ open: true }));
  router.get('/api/other', (req, res) => res.json({ reached: true }));
  router.get('/page', (req, res) => res.end('static-ish'));
  const app = express();
  app.use((req, res, next) => {
    if (gate) Object.defineProperty(req, '_vcGate', { value: { app: 'ax', site: 'web' } });
    next();
  });
  app.use('/apps/ax', router);
  const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s)); });
  const call = (method, p, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: `/apps/ax${p}`, headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...headers }, agent: false }, (res) => {
      const c = []; res.on('data', (x) => c.push(x));
      res.on('end', () => { const t = Buffer.concat(c).toString(); let json = null; try { json = JSON.parse(t); } catch {} resolve({ status: res.statusCode, headers: res.headers, json, body: t }); });
    });
    r.on('error', reject);
    r.end(data);
  });
  return { db, mails, call, close: () => { server.close(); appManager.setOwnerCheck(null); } };
}

test('app-auth: the default-deny guard covers every /api/* route except /api/auth/* and the public prefixes', async () => {
  const a = await makeApp();
  try {
    a.db.tables.accounts.push({ id: 70, email: 'u@example.com', email_verified: 1, is_owner: 0 });
    assert.equal((await a.call('GET', '/api/app/data')).status, 401);
    assert.equal((await a.call('GET', '/api/other')).status, 401, 'not only /api/app');
    assert.deepEqual((await a.call('GET', '/api/app/pub/hello')).json, { open: true });
    assert.equal((await a.call('GET', '/page')).body, 'static-ish', 'non-/api paths are not guarded');
    // a session bearer for an existing account
    let r = await a.call('GET', '/api/app/data', { headers: { authorization: `Bearer ${appIdentity.issueSession('ax', 70)}` } });
    assert.deepEqual(r.json, { account: 70, via: 'session' });
    r = await a.call('GET', '/api/app/data', { headers: { 'x-app-session': appIdentity.issueSession('ax', 70) } });
    assert.equal(r.status, 200, 'the X-App-Session header form');
    assert.equal((await a.call('GET', '/api/app/data', { headers: { authorization: `Bearer ${appIdentity.issueSession('ax', 999)}` } })).status, 401, 'a deleted account');
    assert.equal((await a.call('GET', '/api/app/data', { headers: { authorization: `Bearer ${appIdentity.issueSession('bx', 70)}` } })).status, 401, 'another app\'s bearer');
    // Telegram initData: verified, then the account is found or created by tg id
    r = await a.call('GET', '/api/app/data', { headers: { 'x-telegram-init-data': initData({ user: { id: 555, first_name: 'Ann' } }) } });
    assert.equal(r.status, 200);
    assert.equal(r.json.via, 'telegram');
    const tgRow = a.db.tables.accounts.find((x) => String(x.tg_user_id) === '555');
    assert.equal(tgRow.id, r.json.account);
    assert.equal((await a.call('GET', '/api/app/data', { headers: { 'x-telegram-init-data': initData({ corrupt: true }) } })).status, 401);
    // a channel-tagged session maps by THAT channel's id, never to the account row with the same number
    r = await a.call('GET', '/api/app/data', { headers: { authorization: `Bearer ${appIdentity.issueSession('ax', 555, { via: 'telegram' })}` } });
    assert.equal(r.json.account, tgRow.id);
  } finally { a.close(); }
});

test('app-auth: email signup → verify → login issues a session bearer; links are site-relative through the gate', async () => {
  for (const gate of [false, true]) {
    const a = await makeApp({ gate });
    try {
      let r = await a.call('POST', '/api/auth/signup', { body: { email: 'New@Example.com', password: 'longenough' }, headers: { 'x-forwarded-host': 'app.example.org', 'x-forwarded-proto': 'https' } });
      assert.deepEqual(r.json, { ok: true, message: 'check_email' });
      assert.equal((await a.call('POST', '/api/auth/signup', { body: { email: 'new@example.com', password: 'longenough' } })).status, 409);
      assert.equal((await a.call('POST', '/api/auth/signup', { body: { email: 'x@example.com', password: 'short' } })).status, 400);
      const link = /https?:\/\/[^\s"<]+/.exec(a.mails[0].body)[0];
      assert.equal(link.startsWith(gate ? 'https://app.example.org/api/auth/verify?token=' : 'https://app.example.org/apps/ax/api/auth/verify?token='), true, link);
      assert.equal((await a.call('POST', '/api/auth/login', { body: { email: 'new@example.com', password: 'longenough' } })).status, 403, 'unverified');
      r = await a.call('GET', `/api/auth/verify?token=${new URL(link).searchParams.get('token')}`);
      assert.equal(r.status, 302);
      assert.equal(r.headers.location, gate ? '/?verified=1' : '/apps/ax/?verified=1');
      assert.equal((await a.call('POST', '/api/auth/login', { body: { email: 'new@example.com', password: 'wrong-password' } })).status, 401);
      r = await a.call('POST', '/api/auth/login', { body: { email: 'new@example.com', password: 'longenough' } });
      assert.equal(r.status, 200);
      const me = await a.call('GET', '/api/auth/me', { headers: { authorization: `Bearer ${r.json.token}` } });
      assert.equal(me.json.account.email, 'new@example.com');
      assert.equal(me.json.via, 'session');
    } finally { a.close(); }
  }
});

test('app-auth: /link redeems a bot code into a session; the owner fallback never works through the gate', async () => {
  const ownerCheck = (req) => req.headers.cookie === 'sid=owner';
  const a = await makeApp({ ownerCheck });
  try {
    const code = appIdentity.issueLinkCode('ax', 8080);
    let r = await a.call('POST', '/api/auth/link', { body: { code } });
    assert.equal(r.status, 200);
    assert.equal(a.db.tables.accounts.find((x) => String(x.tg_user_id) === '8080').id, r.json.account.id);
    assert.equal((await a.call('GET', '/api/app/data', { headers: { authorization: `Bearer ${r.json.token}` } })).status, 200);
    assert.equal((await a.call('POST', '/api/auth/link', { body: { code } })).status, 400, 'single use');
    // the dashboard origin: the owner's credential resolves to the app's is_owner account
    r = await a.call('GET', '/api/app/data', { headers: { cookie: 'sid=owner' } });
    assert.equal(r.json.via, 'owner');
  } finally { a.close(); }
  const g = await makeApp({ ownerCheck, gate: true });
  try {
    assert.equal((await g.call('GET', '/api/app/data', { headers: { cookie: 'sid=owner' } })).status, 401);
    assert.equal((await g.call('GET', '/api/auth/me', { headers: { cookie: 'sid=owner' } })).status, 401);
  } finally { g.close(); }
});
