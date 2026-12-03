'use strict';
// The gate (docs/sites-gate.md): one loopback HTTP listener in the
// dashboard process (127.0.0.1:<random>, never the dashboard port) that takes
// the `/api/app/**` and `/api/auth/**` requests a site with `gate: true` pipes
// in, and dispatches them into the app's own routes as an OUTSIDER:
//
//   1. x-vc-gate-key → exactly one app/site (random per spawn), else 403;
//   2. the path is on the allowlist (no dot-segments), else 404;
//   3. the owner's cookies (sid / token), an Authorization equal to AUTH_TOKEN,
//      every x-vistaclair-* header and the gate's own headers are dropped; the
//      client IP the runner resolved becomes X-Real-IP / X-Forwarded-For;
//   4. /<app><path> through index.js appsDispatcher with isOwnerRequest → false,
//      inside spendContext.run({ origin: 'site', site, audienceCap: 'user' }),
//      and the request carries `_vcGate` (a non-header property no client can
//      set) so ownerAware() refuses it and the per-app spend middleware keeps
//      the cap;
//   5. the answer goes through app-headers (no sid / token Set-Cookie,
//      frame-ancestors 'self' https://web.telegram.org).
//
// The gate can never yield owner power: no owner credential reaches the app,
// the owner check is false by construction, the audience is capped at `user`,
// and the allowlist keeps it off every owner route.

const http = require('http');
const crypto = require('crypto');
const net = require('net');

const ALLOW_RE = /^\/api\/(?:app|auth)\//;          // the same test the runner forwards on
const KEY_HEADER = 'x-vc-gate-key';
const IP_HEADER = 'x-vc-client-ip';

const keys = new Map(); // sha256(key) → { app, site }
let server = null;
let readyPromise = null;
let authToken = null;
let dispatcher = null;
let bodyParsers = [];   // core's hostBodyParsers() (src/body-parsers.js via the ctx): the dashboard's json + urlencoded

const hashKey = (k) => crypto.createHash('sha256').update(String(k)).digest('hex');

// A new key for one spawn of app/site (the old one of that site is revoked).
// dynamicPages: the site's `dynamicPages` (exact page paths the app's own
// route answers), fixed for the spawn like the key.
function issue(app, site, { dynamicPages = null } = {}) {
  revoke(app, site);
  const key = crypto.randomBytes(32).toString('hex');
  keys.set(hashKey(key), { app, site, dynamicPages: Array.isArray(dynamicPages) ? dynamicPages.slice() : [] });
  return key;
}
function revoke(app, site) {
  for (const [h, r] of keys) if (r.app === app && r.site === site) keys.delete(h);
}
function lookup(key) {
  if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) return null;
  return keys.get(hashKey(key)) || null;
}

// Each segment decoded once: no ".", "..", encoded "/" or "\", NUL, or empty middle segment.
function pathOk(p) {
  if (!ALLOW_RE.test(p)) return false;
  const segs = p.split('/').slice(1);
  for (let i = 0; i < segs.length; i++) {
    let d;
    try { d = decodeURIComponent(segs[i]); } catch { return false; }
    if (d === '.' || d === '..' || /[/\\\0]/.test(d)) return false;
    if (d === '' && i < segs.length - 1) return false;
  }
  return true;
}

// A listed dynamic page ("/app.html") → true. Entries are validated paths
// (sites-manifest.js), so equality with the decoded path is the whole test.
function dynamicMatch(list, p) {
  let d;
  try { d = decodeURIComponent(p); } catch { return false; }
  return list.some((e) => d === `/${e}`);
}

const DROP = (k) => k === 'cookie' || k === 'authorization' || k === 'x-real-ip' || k === 'x-forwarded-for'
  || k === KEY_HEADER || k === IP_HEADER || k.startsWith('x-vistaclair-');

// Clean the request in place (headers and rawHeaders).
function clean(req, ip) {
  const h = req.headers;
  const cookie = require('./sites-proxy').stripOwnerCookies(h.cookie);
  let authorization = typeof h.authorization === 'string' ? h.authorization : undefined;
  const token = authToken || process.env.AUTH_TOKEN || '';
  if (authorization !== undefined && token && authorization.trim() === `Bearer ${token}`) authorization = undefined;
  for (const k of Object.keys(h)) if (DROP(k)) delete h[k];
  if (cookie !== undefined) h.cookie = cookie;
  if (authorization !== undefined) h.authorization = authorization;
  if (ip) { h['x-real-ip'] = ip; h['x-forwarded-for'] = ip; }
  if (Array.isArray(req.rawHeaders)) {
    const out = [];
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) if (!DROP(String(req.rawHeaders[i]).toLowerCase())) out.push(req.rawHeaders[i], req.rawHeaders[i + 1]);
    for (const k of ['cookie', 'authorization', 'x-real-ip', 'x-forwarded-for']) if (h[k] !== undefined) out.push(k, h[k]);
    req.rawHeaders.length = 0;
    req.rawHeaders.push(...out);
  }
}

function plain(res, status, text) {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
  res.end(text);
}

function getDispatcher() {
  // index.js is loaded by the time a site can reach the gate; the require is
  // lazy so this module stays loadable on its own (tests).
  if (!dispatcher) dispatcher = require('../../index').appsDispatcher({ isOwnerRequest: () => false });
  return dispatcher;
}

function handle(req, res, next) {
  const rec = lookup(req.headers[KEY_HEADER]);
  if (!rec) return plain(res, 403, 'Forbidden');
  const raw = String(req.url || '/');
  const q = raw.indexOf('?');
  const p = q < 0 ? raw : raw.slice(0, q);
  const dynamic = !ALLOW_RE.test(p) && dynamicMatch(rec.dynamicPages, p);
  if (!dynamic && !pathOk(p)) return plain(res, 404, 'Not found');
  if (dynamic && req.method !== 'GET' && req.method !== 'HEAD') {
    req.resume();   // drop the body before answering
    req.once('end', () => { res.setHeader('allow', 'GET, HEAD'); plain(res, 405, 'Method not allowed'); });
    return;
  }
  const ipRaw = String(req.headers[IP_HEADER] || '').trim();
  clean(req, net.isIP(ipRaw) ? ipRaw : '');
  Object.defineProperty(req, '_vcGate', { value: Object.freeze({ app: rec.app, site: rec.site }), enumerable: false, configurable: false, writable: false });
  require('./app-headers').middleware({ gate: true })(req, res, () => {});
  // The dashboard's body parsers, in its order: req.body and req.rawBody as on
  // the dashboard; a parser error (413 over the limit, 400 bad JSON) goes to
  // express's final handler, as there.
  const parse = (i) => {
    if (i >= bodyParsers.length) return dispatch(req, res, rec, raw);
    bodyParsers[i](req, res, (err) => (err ? next(err) : parse(i + 1)));
  };
  parse(0);
}

function dispatch(req, res, rec, raw) {
  req.url = `/${rec.app}${raw}`;
  const spendContext = require('./spend-context');
  spendContext.run({ app: rec.app, origin: 'site', entry: 'site', site: rec.site, audienceCap: 'user' }, () => {
    getDispatcher()(req, res, (err) => {
      if (err) return plain(res, 500, 'Internal Server Error');
      const am = require('./app-manager');
      if (!(am.getMountedRouter?.(rec.app) || am.getRunningApp?.(rec.app))) return plain(res, 503, 'The app behind this site is not running');
      plain(res, 404, 'Not found');
    });
  });
}

// Upgrades: the same key and path checks; no app takes a WebSocket on the
// dashboard side, so an allowed path is still a 404.
function handleUpgrade(req, socket) {
  const end = (s) => { try { socket.end(`HTTP/1.1 ${s}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* gone */ } };
  if (!lookup(req.headers[KEY_HEADER])) return end('403 Forbidden');
  return end('404 Not Found');
}

// Start the listener once; → Promise<{ host, port }>.
function start(o = {}) {
  if (o.authToken) authToken = o.authToken;
  if (typeof o.hostBodyParsers === 'function') {
    try { const p = o.hostBodyParsers(); if (Array.isArray(p) && p.every((f) => typeof f === 'function')) bodyParsers = p; } catch { /* keep none */ }
  }
  if (readyPromise) return readyPromise;
  const express = require('express');
  const app = express();
  app.disable('x-powered-by');
  app.use(handle);
  server = http.createServer(app);
  server.on('upgrade', handleUpgrade);
  server.on('clientError', (err, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* gone */ } });
  readyPromise = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.unref();
      resolve({ host: '127.0.0.1', port: server.address().port });
    });
  });
  readyPromise.catch((e) => console.warn(`  Sites: the gate could not listen (${e.message}) — gate sites answer 502 on /api/app`));
  return readyPromise;
}
function ready() { return readyPromise || start(); }
function address() { return server && server.listening ? { host: '127.0.0.1', port: server.address().port } : null; }

module.exports = { start, ready, address, issue, revoke, pathOk, dynamicMatch, ALLOW_RE, KEY_HEADER, IP_HEADER, _keys: keys };
