// The CLI-session Mini App runs in Telegram's webview, which carries no owner
// cookie: every asset its page loads must sit under an auth-EXEMPT path
// (index.js authExemptPaths) or come from telegram.org. A script tag on, say,
// /pro/marked.min.js would load in a browser with a session and fail silently
// on the phone.
const test = require('node:test');
const assert = require('node:assert/strict');

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const EXEMPT = ['/pro/tg-session', '/pro/tg-common'];

test('tg-session page loads only exempt or Telegram assets', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/tg-session/index.html'), 'utf8');
  const refs = [...html.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(refs.length > 0);
  for (const ref of refs) {
    if (/^https:\/\/telegram\.org\//.test(ref)) continue;
    // A relative ref resolves under /pro/tg-session/ itself.
    const abs = ref.startsWith('/') ? ref : '/pro/tg-session/' + ref;
    assert.ok(EXEMPT.some((p) => abs === p || abs.startsWith(p + '/')), `${ref} is not under an auth-exempt path`);
  }
  const indexJs = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  for (const p of EXEMPT) assert.ok(indexJs.includes(`'${p}'`), `${p} is no longer auth-exempt in index.js`);
});

// A relayed remote ask is labelled and set apart; its images load only as
// inline data: URIs (a master path would not load in the webview).
test('tg-session labels remote asks and shows only data: images', () => {
  const js = fs.readFileSync(path.join(ROOT, 'public/tg-session/tg-session.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public/tg-session/tg-session.css'), 'utf8');
  assert.match(js, /className = 'q-remote'/);
  assert.match(js, /\['Remote', plainCap\(remote\.host, 100\), plainCap\(remote\.session, 120\)\]/);
  assert.match(css, /\.q-remote \{[^}]*border/);
  const m = /var DATA_IMAGE = (\/.+\/);/.exec(js);
  assert.ok(m, 'the data:image check');
  const re = eval(m[1]); // eslint-disable-line no-eval
  assert.ok(re.test('data:image/png;base64,iVBORw0KGgo='));
  for (const bad of ['/home/hp/x.png', 'https://x/y.png', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:image/png;base64,AA"onerror=x', 'javascript:alert(1)']) {
    assert.equal(re.test(bad), false, bad);
  }
  assert.match(js, /if \(typeof src !== 'string' \|\| !DATA_IMAGE\.test\(src\)\) return null;/);
  assert.doesNotMatch(js, /\.innerHTML\s*=[^;]*(o\.label|q\.question|fd\.title|fd\.description|remote\.)/, 'ask data never goes through innerHTML');
});

// The remote sessions' questions no run holds: a list in the picker, its slave
// strings set as text only, every remote answer naming its tab (core's rule).
test('tg-session lists remote sessions as text and answers naming the tab', () => {
  const js = fs.readFileSync(path.join(ROOT, 'public/tg-session/tg-session.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public/tg-session/index.html'), 'utf8');
  assert.match(html, /<main id="picker"[^>]*>\s*<div id="remote-list" hidden><\/div>\s*<div id="hub-list"><\/div>/);
  assert.doesNotMatch(js, /pickerEl\.innerHTML\s*=/, 'the hub re-render must not wipe the remote list');
  assert.match(js, /remoteGroups = Array\.isArray\(data && data\.remote\) \? data\.remote : \[\];/, 'the remote section comes from the hub');
  assert.match(js, /app\.api\('remote\/answer', \{ method: 'POST', body: answerBody\(ask, answer\) \}\)/);
  assert.match(js, /if \(p\.remote && typeof p\.remote\.tabId === 'string'\) body\.tabId = p\.remote\.tabId;/);
  const list = js.slice(js.indexOf('// --- remote sessions'), js.indexOf('// --- navigation'));
  assert.ok(list.length > 500, 'the remote list section');
  assert.doesNotMatch(list, /innerHTML/, 'nothing in the remote list goes through innerHTML');
  for (const f of ['t.textContent = s.session', 'ph.textContent = g.host', 'c.stateEl.textContent = remoteStateLine(s)']) assert.ok(list.includes(f), f);
  assert.match(list, /host: plainCap\(g && g\.host, 100\)/);
  assert.match(list, /session: plainCap\(s && s\.session, 120\)/);
});

// The page's own policy (docs/miniapp-voice.md "CSP"): core sends none under
// /pro (src/csp.js dropForAddons), so the voice view's needs are named here —
// recordings and speech as blob:, the keep-awake video and the voice stream on
// this origin — and nothing else beyond Telegram's SDK script.
test('tg-session page CSP: same-origin media / connect, blob: media, Telegram script only', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/tg-session/index.html'), 'utf8');
  const m = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html);
  assert.ok(m, 'the CSP meta');
  const dir = Object.fromEntries(m[1].split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));
  assert.deepEqual(dir['default-src'], ["'self'"]);
  assert.deepEqual(dir['script-src'], ["'self'", 'https://telegram.org']);
  assert.deepEqual(dir['media-src'], ["'self'", 'blob:']);
  assert.deepEqual(dir['connect-src'], ["'self'"]);
  assert.deepEqual(dir['object-src'], ["'none'"]);
  assert.deepEqual(dir['base-uri'], ["'self'"]);
  assert.ok(html.indexOf('http-equiv="Content-Security-Policy"') < html.indexOf('<script'), 'the policy comes before any script');
});

// The home page is the hub (docs/miniapp-voice.md "Sessions hub"): one fetch of
// api/hub, hub/seen and presence; the single bound session of before and the
// run transcript view are gone.
test('tg-session page: hub, hub/seen and presence; no legacy single-session calls, no run transcript view', () => {
  const js = fs.readFileSync(path.join(ROOT, 'public/tg-session/tg-session.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public/tg-session/index.html'), 'utf8');
  assert.match(js, /app\.api\('hub'\)/);
  assert.match(js, /app\.api\('hub\/seen', \{ method: 'POST', body: \{ key: key \} \}\)/);
  assert.match(js, /app\.api\('presence', \{ method: 'POST', body: body \}\)/);
  assert.match(js, /HUB_POLL_MS = 3000/);
  assert.match(js, /ITEM_POLL_MS = 5000/);
  assert.doesNotMatch(js, /app\.api\('(state|send|answer|esc|end|runs)'/, 'the removed single-session and run-list routes');
  assert.doesNotMatch(js, /applyLegacy|pollLegacy|enterLegacy|endLegacy/);
  assert.doesNotMatch(js, /renderMarkdown|marked|DOMPurify|conversation|inputbar|picker-runs/);
  // Server text is only ever set as text: no innerHTML besides the static <option> of a form dropdown.
  assert.deepEqual(js.match(/\.innerHTML\s*=[^\n]*/g), [".innerHTML = '<option value=\"\" disabled selected>Choose…</option>';"]);
  assert.match(js, /No live agent sessions\. Ask Horst in the chat to start one\./);
  // The page is one hub plus a session view; the old run-view ids are gone.
  for (const id of ['conversation', 'inputbar', 'picker-runs', 'msg-input', 'run-actions', 'marked.min.js', 'purify.min.js']) assert.ok(!html.includes(id), id);
  for (const id of ['hub-list', 'remote-list', 'back-btn', 'voice']) assert.ok(html.includes(`id="${id}"`), id);
  // tg-presence.js comes before the page script.
  const at = (f) => html.indexOf(`src="${f}"`);
  assert.ok(at('tg-presence.js') > 0 && at('tg-presence.js') < at('tg-session.js'), 'tg-presence.js loads before tg-session.js');
  assert.ok(at('tg-voice.js') < at('tg-session.js'));
  // Leaving a session closes the stream; Off is the only voice/off.
  assert.doesNotMatch(js, /voice\/off/);
});
