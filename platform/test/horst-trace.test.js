// The Horst Map's live feed (agent/horst-trace.js, docs/horst-surfaces.md
// "Map"): every real path emits its hops — ids, kind, box names and timing,
// never text — broadcast as `horst:hop` only while a Map viewer watches, and
// every hop travels an edge the Map draws. A Telegram turn runs end to end
// through platform-telegram → platform-horst with a stubbed model and bot;
// proposals and voice-middleman lines come in through the broadcast tap.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { makeAppsDir, silenceWarn } = require('./helpers');
const appManager = require('../src/apps/app-manager');
const appJobs = require('../src/apps/app-jobs');
const appTools = require('../src/apps/app-tools');
const appBridge = require('../src/apps/app-bridge');
const jobs = require('../src/apps/app-tool-jobs');
const art = require('../src/apps/app-artifacts');
const telegram = require('../src/apps/telegram');
const trace = require('../src/apps/agent/horst-trace');
const MAP = require('../public/horst/horst-map-data');

const EDGE = new Set(MAP.EDGES.flatMap((e) => [`${e.from}>${e.to}`, ...(e.bidir ? [`${e.to}>${e.from}`] : [])]));
const NODE = new Set(MAP.NODES.map((n) => n.id));
const KEYS = ['at', 'from', 'kind', 'seq', 'to', 'trace'];

// --- a broadcaster with the tap, as core's dashboard hub has it --------------
const sent = [];
const taps = new Set();
const broadcaster = {
  broadcast(msg) { sent.push(msg); for (const fn of taps) fn(msg); },
  onBroadcast(fn) { taps.add(fn); return () => taps.delete(fn); },
};
const hops = () => sent.filter((m) => m.type === 'horst:hop').map((m) => m.hop);
const pairs = (list = hops()) => list.map((h) => `${h.from}>${h.to}`);

const CHAT = 4242;
const appsDir = makeAppsDir({ 'pic-app': {} });
appManager.setAppsDir(appsDir);
appJobs.init({ appsDir });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-horst-trace-'));
art.init({ dir: path.join(tmp, 'artifacts') });
jobs.init({ dataHome: tmp, sendToSession: () => ({ delivered: false }) });

let nextId = 700;
let onUpdate = null;
Object.assign(telegram, {
  status: () => ({ configured: true, restricted: true, allowedChatIds: [String(CHAT)] }),
  getBot: () => ({ restricted: true }),
  isAllowed: (key, chatId) => String(chatId) === String(CHAT),
  claimedOwner: () => CHAT,
  isOwnerAct: (key, chat, from) => chat?.type === 'private' && chat.id === CHAT && from?.id === CHAT,
  hasBot: () => false,
  getPublicUrl: () => 'https://vc.example',
  registerUpdateHandler: (key, fn) => { onUpdate = fn; },
  call: async () => ({ ok: true, result: { message_id: nextId++ } }),
  sendPhoto: async () => {},
  sendAudio: async () => {},
  sendDocument: async () => {},
});

let script = async () => 'ok';
appBridge.aiPrompt = async (appName, appDir, params) => {
  if (!params.sessionTag) return { text: '' };
  const call = (app, tool, args = {}) => appTools.callAppToolHandler(app, tool, args, { type: 'platform', sessionTag: params.sessionTag });
  return { text: await script(call, params) };
};
appTools.registerAppTools('pic-app', [
  { name: 'list_pics', description: 'List pictures.', expose: 'platform', sideEffects: 'none' },
  { name: 'render_film', description: 'Render a film.', expose: 'platform', kind: 'job', sideEffects: 'writes' },
]);
appTools.registerAppToolHandler('pic-app', 'list_pics', async () => ({ pics: [] }));
appTools.registerAppToolHandler('pic-app', 'render_film', async () => ({ content: [{ type: 'text', text: 'done' }] }));

const platformHorst = require('../src/apps/platform-horst');
const platformTelegram = require('../src/apps/platform-telegram');

test.before(async () => {
  await silenceWarn(() => platformHorst.init({ appsDir, broadcaster }));
  platformTelegram.init('test-token', {});
});
test.after(() => {
  jobs.shutdown();
  fs.rmSync(appsDir, { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
});

const sendTg = (text) => onUpdate({ message: { message_id: nextId++, chat: { id: CHAT, type: 'private' }, from: { id: CHAT }, text } });
async function until(fn, ms = 3000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 5));
  }
}

test('no Map watching: hops go to the ring only, nothing is broadcast', () => {
  trace.watch('v1', { stop: true });
  sent.length = 0;
  const before = trace.since(0).seq;
  const h = trace.hop('c1', 'in:ui', 'chat', 'chat.ui');
  assert.ok(h);
  assert.equal(hops().length, 0, 'no broadcast without a viewer');
  const r = trace.since(before);
  assert.deepEqual(r.hops.map((x) => `${x.from}>${x.to}`), ['in:ui>chat']);
  assert.equal(r.seq, h.seq);
});

test('a watching viewer gets every hop as horst:hop — ids only, text never travels', () => {
  trace.watch('v1');
  sent.length = 0;
  trace.hop('Dear Bob, the password is hunter2', 'chat', 'parse', 'the secret text');
  trace.hop('c2', 'chat', 'no such box!', 'x');
  const [h, ...rest] = hops();
  assert.equal(rest.length, 0, 'a malformed box name is refused');
  assert.deepEqual(Object.keys(h).sort(), KEYS);
  assert.ok(!JSON.stringify(h).includes('hunter2'), 'a text trace is digested');
  assert.equal(h.kind, 'step', 'a text kind is replaced');
  trace.watch('v1', { stop: true });
  trace.hop('c3', 'chat', 'parse', 'markers');
  assert.equal(hops().length, 1, 'stop ends the broadcast at once');
});

test('a Telegram text turn: router → turn → prompt, an app tool, markers, a proposal from the parser, the reply out', async () => {
  trace.watch('v1');
  sent.length = 0;
  script = async (call) => {
    await call('pic-app', 'list_pics', {});
    return 'Noted.\n<horst-directive>Always answer in English.</horst-directive>\n<horst-propose kind="app.restart" summary="restart pic-app">{"app":"pic-app"}</horst-propose>';
  };
  await sendTg('remember to restart pic-app');
  await until(() => pairs().includes('chat>tg:out'));
  const seq = pairs();
  const order = ['in:telegram>tg:router', 'tg:router>chat', 'prompt>chat', 'chat>t:read', 'chat>parse', 'parse>directives', 'parse>approvals', 'chat>tg:out'];
  for (const p of order) assert.ok(seq.includes(p), `missing ${p} in ${seq.join(', ')}`);
  const at = (p) => seq.indexOf(p);
  for (let i = 1; i < order.length; i++) assert.ok(at(order[i - 1]) < at(order[i]), `${order[i - 1]} before ${order[i]}`);
  assert.ok(pairs().includes('approvals>tg:out'), 'the card goes out');
  assert.deepEqual(hops().filter((h) => h.trace !== `tg${CHAT}` && h.kind !== 'card').map((h) => `${h.from}>${h.to} ${h.trace}`), [], 'one trace: the conversation');
});

test('a voice note: router → Voice & files → the turn, and the spoken reply goes out', async () => {
  trace.watch('v1');
  sent.length = 0;
  telegram.downloadFile = async () => ({ buffer: Buffer.from('OggS fake'), contentType: 'audio/ogg' });
  const origTranscribe = appBridge.aiTranscribe;
  const origTts = appBridge.aiTts;
  appBridge.aiTranscribe = async () => ({ text: 'what is on today' });
  appBridge.aiTts = async () => { throw new Error('no speech in tests'); };
  script = async () => 'Nothing today.';
  try {
    await silenceWarn(() => onUpdate({ message: { message_id: nextId++, chat: { id: CHAT, type: 'private' }, from: { id: CHAT }, voice: { file_id: 'f1', duration: 2 } } }));
    await until(() => pairs().includes('chat>tg:out'));
  } finally {
    appBridge.aiTranscribe = origTranscribe;
    appBridge.aiTts = origTts;
  }
  const seq = pairs();
  assert.deepEqual(seq.slice(0, 4), ['in:telegram>tg:router', 'tg:router>tg:media', 'tg:media>chat', 'prompt>chat']);
  assert.ok(!seq.includes('tg:router>chat'), 'a media turn enters through Voice & files only');
});

test('a reply to a job\'s question: router → Horst jobs, never the turn', () => {
  trace.watch('v1');
  sent.length = 0;
  const horstJobs = require('../src/apps/agent/horst-jobs');
  const orig = horstJobs.answerFromTelegram;
  horstJobs.answerFromTelegram = () => ({ ok: true, text: 'Your answer went to the job.' });
  try {
    assert.ok(platformHorst.answerJobQuestion({ chat: { id: CHAT }, from: { id: CHAT } }, 5, 'red'));
  } finally { horstJobs.answerFromTelegram = orig; }
  assert.deepEqual(pairs(), ['in:telegram>tg:router', 'tg:router>hjobs']);
});

test('an app job tool from chat stages through "Long app tools"; approving it runs approvals → you → done → Horst jobs', async () => {
  trace.watch('v1');
  sent.length = 0;
  script = async (call) => { await call('pic-app', 'render_film', { title: 'x' }); return 'Staged.'; };
  await sendTg('render a film');
  await until(() => pairs().includes('chat>tg:out'));
  assert.ok(pairs().includes('chat>t:jobs'), pairs().join(', '));
  assert.ok(pairs().includes('t:jobs>approvals'), pairs().join(', '));
  const p = platformHorst.listProposals({ status: 'pending' }).find((x) => x.kind === 'app.tool.job');
  sent.length = 0;
  await platformHorst.decideProposal(p.id, 'approve', 'ui');
  await until(() => pairs().includes('done>hjobs'));
  const seq = pairs();
  assert.ok(seq.indexOf('approvals>you') < seq.indexOf('you>done'));
  assert.ok(seq.indexOf('you>done') < seq.indexOf('done>hjobs'));
  await until(() => pairs().includes('hjobs>chat'));
});

test('the Horst tab and ctx.horst.chat enter the turn from their own boxes', async () => {
  trace.watch('v1');
  sent.length = 0;
  script = async () => 'hi';
  const routes = {};
  const reg = (m) => (p, ...h) => { routes[`${m} ${p}`] = h.at(-1); };
  platformHorst.mountApi({ get: reg('GET'), post: reg('POST'), put: reg('PUT'), delete: reg('DELETE'), patch: reg('PATCH'), use() {} });
  let body = null;
  await routes['POST /pro/horst/api/chat']({ body: { text: 'hello from the tab' } }, { json: (b) => { body = b; }, status() { return this; } });
  assert.ok(body && body.conversationId, JSON.stringify(body));
  await until(() => pairs().includes('prompt>chat'));
  assert.deepEqual(pairs().slice(0, 2), ['in:ui>chat', 'prompt>chat']);
  assert.ok(hops().every((h) => h.trace === body.conversationId));

  sent.length = 0;
  await platformHorst.chatFromApp('pic-app', 'main', 'hello from an app');
  assert.equal(pairs()[0], 'in:app>chat');

  // the watch and catch-up routes
  let w = null;
  await routes['POST /pro/horst/api/map/watch']({ body: { viewer: 'v2' } }, { json: (b) => { w = b; } });
  assert.equal(typeof w.seq, 'number');
  let r = null;
  await routes['GET /pro/horst/api/map/hops']({ query: { since: String(w.seq - 2) } }, { json: (b) => { r = b; } });
  assert.equal(r.hops.length, 2);
  assert.deepEqual(r.hops.map((h) => h.seq), [w.seq - 1, w.seq]);
});

test('the tap: proposal transitions and voice lines become hops on drawn edges', () => {
  trace.watch('v1');
  sent.length = 0;
  const P = (status, extra = {}) => ({ type: 'horst:proposal', proposal: { id: 'p_tap1', kind: 'session.launch', origin: 'chat', payload: { origin: { conversationId: 'c9' } }, status, ...extra } });
  broadcaster.broadcast(P('pending'));
  broadcaster.broadcast(P('pending')); // a re-broadcast of the same state: no second hop
  broadcaster.broadcast(P('executed'));
  assert.deepEqual(pairs(), ['approvals>you', 'you>done', 'done>session'], 'a marker proposal\'s pending hop is the parser\'s own (createChatProposals)');
  assert.ok(hops().every((h) => h.trace === 'c9'));

  sent.length = 0;
  broadcaster.broadcast({ type: 'horst:proposal', proposal: { id: 'p_tap2', kind: 'app.restart', origin: 'horst', source: 'app:crashloop:x', status: 'pending', payload: {} } });
  broadcaster.broadcast({ type: 'horst:proposal', proposal: { id: 'p_tap3', kind: 'calendar.create', origin: 'triage', status: 'pending', payload: {} } });
  broadcaster.broadcast({ type: 'horst:proposal', proposal: { id: 'p_tap4', kind: 'platform.call', origin: 'chat', status: 'pending', payload: { conversationId: 'c1' } } });
  assert.deepEqual(pairs(), ['run:app-triage>approvals', 'run:triage>approvals', 'quote>approvals']);

  sent.length = 0;
  const lane = (kind, extra = {}) => broadcaster.broadcast({ type: 'voice:lane', sessId: 'S1', entry: { id: 'e', kind, text: 'secret words', ...extra } });
  lane('heard', { via: 'telegram-launch' });
  lane('heard');
  lane('sent');
  lane('said');
  lane('note');
  assert.deepEqual(pairs(), ['session>middleman', 'miniapp>middleman', 'middleman>session', 'middleman>miniapp']);
  assert.ok(!JSON.stringify(hops()).includes('secret words'), 'the lane text never travels');
});

test('every hop of this file travels an edge the Map draws (or lights one box)', () => {
  for (const h of trace.since(0).hops) {
    assert.ok(NODE.has(h.to), `unknown box ${h.to}`);
    if (h.from) assert.ok(EDGE.has(`${h.from}>${h.to}`), `no edge ${h.from} → ${h.to}`);
  }
});

test('a tool resolves to the box that names it; an app tool is a read, an app job tool a staged job', () => {
  assert.equal(trace.toolNode('__platform__', 'image_generate'), 't:media');
  assert.equal(trace.toolNode('__platform__', 'platform_call'), 't:call');
  assert.equal(trace.toolNode('__platform__', 'memory_search'), 'brain:tools');
  assert.equal(trace.toolNode('__platform__', 'horst_job_status'), 't:jobs');
  assert.equal(trace.toolNode('__platform__', 'email_search'), 't:read');
  assert.equal(trace.toolNode('some-app', 'make'), 't:read');
  assert.equal(trace.toolNode('some-app', 'make', { job: true }), 't:jobs');
  for (const kind of Object.keys(MAP.AFTER_EXECUTE)) assert.ok(EDGE.has(`done>${MAP.AFTER_EXECUTE[kind]}`), kind);
});
