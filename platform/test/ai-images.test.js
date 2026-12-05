// ai.prompt `images` (vision): image blocks reach the CLI natively as one stream-json user turn
// (images first, caller order, then the text; no Read tool), a call without images spawns exactly
// as before, and every bad image is refused before anything is spawned. ai.models entries carry
// vision / maxImages / maxImageBytes / imageMimeTypes. No model is called: the CLI is a stub.
//   node --test platform/test/ai-images.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-img-'));
process.env.TMPDIR = tmp;
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { core } = require('../src/apps/core-services');
const aiService = require('../src/apps/ai-service');
const aiImages = require('../src/apps/ai-images');
const platformSettings = require('../src/apps/platform-settings');
const spendGate = require('../src/apps/spend-gate');
const spendLedger = require('../src/apps/spend-ledger');
const { buildClaudeArgs } = require('../../src/utils');

const appDir = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'app-')));
const outside = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'outside-')));

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(24, 2)]);
const GIF = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(24, 3)]);
const WEBP = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WEBP', 'latin1'), Buffer.alloc(16, 4)]);
fs.mkdirSync(path.join(appDir, '.data'), { recursive: true });
fs.writeFileSync(path.join(appDir, '.data', 'a.png'), PNG);
fs.writeFileSync(path.join(appDir, '.data', 'fake.png'), 'not an image at all, just text');
fs.writeFileSync(path.join(outside, 'secret.png'), PNG);
fs.symlinkSync(path.join(outside, 'secret.png'), path.join(appDir, '.data', 'link.png'));

const M = (name, extra = {}) => ({ name, modelId: name, providerKey: 'anthropic', lifecycle: 'current', apiKey: 'k', ...extra });
const REGISTRY = [
  M('claude-haiku-4-5'),
  M('gemini-3-pro', { providerKey: 'google', modelId: 'gemini-3-pro-preview' }),
  M('deepseek-chat', { providerKey: 'deepseek' }),
];

const stream = (text) => [
  { type: 'system', subtype: 'init' },
  { type: 'assistant', message: { id: 'm1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } },
  { type: 'result', subtype: 'success', is_error: false, result: text, stop_reason: null },
].map((e) => JSON.stringify(e)).join('\n') + '\n';

async function run(params, { answer = 'seen it', direct = false } = {}) {
  const seen = [];
  const saved = { spawn: core.spawnClaude, build: core.buildClaudeArgs, list: core.listModels, lwa: core.listModelsWithAvailability,
    get: platformSettings.get, auth: spendGate.authorize, tap: spendGate.tapActive, clear: spendGate.clearMarker, rec: spendLedger.recordSession };
  core.listModels = () => REGISTRY;
  core.listModelsWithAvailability = undefined;
  platformSettings.get = (k) => (k === 'directModel' ? 'claude-haiku-4-5' : undefined);
  spendGate.authorize = () => ({ ok: true });
  spendGate.tapActive = () => true;
  spendGate.clearMarker = () => {};
  spendLedger.recordSession = () => {};
  core.buildClaudeArgs = buildClaudeArgs;
  core.spawnClaude = (args) => {
    const { EventEmitter } = require('events');
    const rec = { args, stdin: '' };
    seen.push(rec);
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
    proc.stdin = { write(d) { rec.stdin += String(d); }, end() {} };
    setImmediate(() => { proc.stdout.emit('data', Buffer.from(stream(answer))); proc.emit('exit', 0); });
    return proc;
  };
  try {
    const res = direct
      ? await aiService.aiPromptOnce('demo', appDir, { allowedTools: [], ...params }, aiService.mintInstanceId('demo'))
      : await aiService.aiPrompt('demo', appDir, { allowedTools: [], ...params });
    return { res, seen };
  } catch (err) {
    return { err, seen };
  } finally {
    core.spawnClaude = saved.spawn; core.buildClaudeArgs = saved.build; core.listModels = saved.list; core.listModelsWithAvailability = saved.lwa;
    platformSettings.get = saved.get; spendGate.authorize = saved.auth; spendGate.tapActive = saved.tap;
    spendGate.clearMarker = saved.clear; spendLedger.recordSession = saved.rec;
  }
}

test('images reach the CLI as one stream-json user turn: images first in caller order, then the text, no Read', async () => {
  const { res, seen } = await run({
    message: 'what is in these?',
    images: [
      { path: '.data/a.png' },
      { dataUri: `data:image/jpeg;base64,${JPEG.toString('base64')}` },
      { base64: GIF.toString('base64'), mimeType: 'image/gif' },
    ],
  });
  assert.ifError(res ? null : seen.err);
  assert.equal(res.text, 'seen it');
  assert.equal(seen.length, 1);
  const { args, stdin } = seen[0];
  assert.equal(args[args.indexOf('--input-format') + 1], 'stream-json');
  assert.ok(!args.some((a) => /\bRead\b/.test(a)), 'no Read tool is granted or needed');
  assert.ok(stdin.endsWith('\n'));
  const turn = JSON.parse(stdin);
  assert.equal(turn.type, 'user');
  assert.equal(turn.message.role, 'user');
  const c = turn.message.content;
  assert.deepEqual(c.map((b) => b.type), ['image', 'image', 'image', 'text']);
  assert.deepEqual(c.slice(0, 3).map((b) => b.source.media_type), ['image/png', 'image/jpeg', 'image/gif']);
  assert.ok(c.slice(0, 3).every((b) => b.source.type === 'base64'));
  assert.equal(Buffer.from(c[0].source.data, 'base64').compare(PNG), 0);
  assert.equal(c[3].text, 'what is in these?');
});

test('without images the spawn args and stdin are what they always were', async () => {
  const plain = await run({ message: 'hello' });
  const empty = await run({ message: 'hello', images: [] });
  const withImg = await run({ message: 'hello', images: [{ path: '.data/a.png' }] });
  for (const r of [plain, empty]) {
    assert.ok(!r.seen[0].args.includes('--input-format'));
    assert.equal(r.seen[0].stdin, 'hello');
  }
  assert.deepEqual(empty.seen[0].args, plain.seen[0].args);
  // The only difference images make to the args is the input format.
  const a = withImg.seen[0].args.slice();
  a.splice(a.indexOf('--input-format'), 2);
  assert.deepEqual(a, plain.seen[0].args);
  assert.deepEqual(Object.keys(plain.res).sort(), Object.keys(withImg.res).sort(), 'same result fields');
});

test('expectJson works with images', async () => {
  const { res, seen } = await run({ message: 'json please', expectJson: true, images: [{ path: '.data/a.png' }] }, { answer: '{"label":"cat","n":1}' });
  assert.deepEqual(res.json, { label: 'cat', n: 1 });
  assert.equal(JSON.parse(seen[0].stdin).message.content[0].type, 'image');
});

test('a model without vision is refused before anything is spawned', async () => {
  const { err, seen } = await run({ message: 'x', model: 'deepseek-chat', images: [{ path: '.data/a.png' }] });
  assert.equal(err?.code, 'E_NO_VISION');
  assert.match(err.message, /deepseek-chat/);
  assert.equal(seen.length, 0);
});

test('every bad image throws a typed error naming the image, before any spawn', async () => {
  const cases = [
    [{ images: Array.from({ length: 21 }, () => ({ path: '.data/a.png' })) }, 'E_IMAGE_LIMIT', /maxImages \(20\)/],
    [{ images: [{ path: '.data/a.png' }, { base64: Buffer.alloc(aiImages.ANTHROPIC_MAX_IMAGE_BYTES + 3).toString('base64'), mimeType: 'image/png' }] }, 'E_IMAGE_LIMIT', /images\[1\].*maxImageBytes/],
    [{ images: [{ path: '.data/fake.png' }] }, 'E_BAD_PARAMS', /images\[0\]: not a recognised image/],
    [{ images: [{ path: '../outside/secret.png' }] }, 'E_BAD_PARAMS', /"\.\." segment/],
    [{ images: [{ path: '.data/link.png' }] }, 'E_BAD_PARAMS', /outside the readable roots/],
    [{ images: [{ path: path.join(appDir, '.data/a.png') }] }, 'E_BAD_PARAMS', /relative to the app directory/],
    [{ images: [{ base64: PNG.toString('base64') }] }, 'E_BAD_PARAMS', /base64 needs mimeType/],
    [{ images: [{ base64: 'not*base64', mimeType: 'image/png' }] }, 'E_BAD_PARAMS', /not valid base64/],
    [{ images: [{ dataUri: 'data:image/png,raw' }] }, 'E_BAD_PARAMS', /dataUri must be/],
    [{ images: [{ base64: PNG.toString('base64'), mimeType: 'image/jpeg' }] }, 'E_BAD_PARAMS', /declared image\/jpeg but the bytes are image\/png/],
    [{ images: [{ path: '.data/a.png', base64: 'AAAA' }] }, 'E_BAD_PARAMS', /exactly one of/],
    [{ images: 'a.png' }, 'E_BAD_PARAMS', /images must be an array/],
    [{ model: 'gemini-3-pro', images: [{ base64: GIF.toString('base64'), mimeType: 'image/gif' }] }, 'E_BAD_PARAMS', /image\/gif is not one of/],
  ];
  for (const [params, code, re] of cases) {
    const { err, seen } = await run({ message: 'x', ...params });
    assert.equal(err?.code, code, `${re}: got ${err?.code} ${err?.message}`);
    assert.match(err.message, re);
    if (Array.isArray(params.images)) assert.equal(typeof err.index, 'number', `${re}: err.index`);
    assert.equal(seen.length, 0, `${re}: nothing spawned`);
  }
});

test('a direct aiPromptOnce caller is held to the same rules', async () => {
  const bad = await run({ message: 'x', images: [{ path: '../x.png' }] }, { direct: true });
  assert.equal(bad.err?.code, 'E_BAD_PARAMS');
  assert.equal(bad.seen.length, 0);
  const ok = await run({ message: 'x', images: [{ base64: WEBP.toString('base64'), mimeType: 'image/webp' }] }, { direct: true });
  assert.equal(JSON.parse(ok.seen[0].stdin).message.content[0].source.media_type, 'image/webp');
});

test('artifact images resolve through the store as the app, and only when the app may read them', () => {
  const file = path.join(tmp, 'blob');
  fs.writeFileSync(file, JPEG);
  const store = {
    get: (ref) => (ref === 'vc-artifact://art_0000000000000000-0000' ? { size: JPEG.length } : null),
    canRead: (p, ref) => p.type === 'app' && p.app === 'demo' && !!ref,
    blobPath: () => file,
  };
  const blocks = aiImages.prepareImages([{ artifact: 'vc-artifact://art_0000000000000000-0000' }], { appName: 'demo', appDir, model: 'haiku', artifacts: store });
  assert.equal(blocks[0].source.media_type, 'image/jpeg');
  assert.throws(() => aiImages.prepareImages([{ artifact: 'vc-artifact://art_0000000000000000-0000' }], { appName: 'other', appDir, model: 'haiku', artifacts: store }),
    (e) => e.code === 'E_BAD_PARAMS' && /may not read it/.test(e.message));
});

test('ai.models entries carry vision, maxImages, maxImageBytes, imageMimeTypes; vision: true filters', () => {
  const saved = { list: core.listModels, lwa: core.listModelsWithAvailability, get: platformSettings.get };
  core.listModels = () => REGISTRY;
  core.listModelsWithAvailability = undefined;
  platformSettings.get = () => 'claude-haiku-4-5';
  try {
    const by = Object.fromEntries(aiService.modelsPayload({}).models.map((m) => [m.name, m]));
    assert.deepEqual(
      [by['claude-haiku-4-5'].vision, by['claude-haiku-4-5'].maxImages, by['claude-haiku-4-5'].maxImageBytes, by['claude-haiku-4-5'].imageMimeTypes],
      [true, 20, 3932160, ['image/jpeg', 'image/png', 'image/gif', 'image/webp']]);
    assert.equal(by['gemini-3-pro'].vision, true);
    assert.deepEqual(by['gemini-3-pro'].imageMimeTypes, ['image/jpeg', 'image/png', 'image/webp']);
    assert.deepEqual([by['deepseek-chat'].vision, by['deepseek-chat'].maxImages, by['deepseek-chat'].maxImageBytes, by['deepseek-chat'].imageMimeTypes], [false, 0, 0, []]);
    // Existing fields unchanged.
    for (const k of ['name', 'label', 'provider', 'modelId', 'usable', 'unusableReason', 'credential', 'hasApiKey']) assert.ok(k in by['claude-haiku-4-5'], k);
    assert.deepEqual(aiService.modelsPayload({ vision: true }).models.map((m) => m.name).sort(), ['claude-haiku-4-5', 'gemini-3-pro']);
    assert.equal(aiService.modelsPayload({}).models.length, 3, 'no filter without vision: true');
  } finally {
    core.listModels = saved.list; core.listModelsWithAvailability = saved.lwa; platformSettings.get = saved.get;
  }
});
