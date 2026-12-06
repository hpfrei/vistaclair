// costUsd + licence on the results of the media methods of capability `audio`
// (ai.tts, ai.ttsRender, ai.image, ai.sfx, ai.transcribe, ai.translate, ai.detect)
// and params.licence on every ai.mediaModels entry. costUsd is the number the
// spend gate wrote to the ledger for the call (0 free, null unpriced). Stubbed
// fetch throughout — no vendor call is made.
//   node --test platform/test/media-cost-licence.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { makeAppsDir } = require('./helpers');
const appManager = require('../src/apps/app-manager');
const platformSettings = require('../src/apps/platform-settings');
const spendPolicy = require('../src/apps/spend-policy');
const spendLedger = require('../src/apps/spend-ledger');
const deploymentMode = require('../src/apps/deployment-mode');
const { core } = require('../src/apps/core-services');
const ai = require('../src/apps/ai-media');
const catalog = require('../src/apps/media-catalog');
const media = require('../src/apps/media');
const licences = require('../src/apps/media/licences');
const audioCap = require('../src/apps/capabilities/audio');

const appsDir = makeAppsDir({ 'c-app': { capabilities: { audio: true } } });
appManager.setAppsDir(appsDir);
platformSettings.init(appsDir);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-costlic-'));
spendPolicy.init({ dataHome: tmp });
spendLedger.init({ dataHome: tmp });
deploymentMode.init({ hostConfig: { isSlave: () => false }, appManager: { list: () => [] } });
spendPolicy.saveHost({ mode: 'local' });
deploymentMode.invalidate();

const saved = { fetch: global.fetch, resolve: core.resolveProviderKey, native: core.listNativeModels, record: spendLedger.record };
const keys = { openai: 'sk-o', xai: 'xai-k', elevenlabs: 'xi-k', google: 'g-k' };
core.resolveProviderKey = (k) => keys[k] || '';
core.listNativeModels = undefined;
// What the ledger got, per call.
let ledger = [];
spendLedger.record = (e) => { ledger.push(e); return saved.record(e); };
test.after(() => {
  global.fetch = saved.fetch; core.resolveProviderKey = saved.resolve; core.listNativeModels = saved.native; spendLedger.record = saved.record;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const res = (body, ct = 'application/octet-stream') => ({
  ok: true, status: 200, statusText: 'ok', headers: new Map([['content-type', ct]]),
  arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length),
  json: async () => JSON.parse(body.toString()), text: async () => body.toString(),
});
const mp3 = (seconds) => Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]), Buffer.alloc(Math.round(seconds * 16000), 0xff)]);
const IMG = Buffer.from('x').toString('base64');
global.fetch = async (url) => {
  const u = String(url);
  if (u.includes('api.openai.com/v1/audio/speech')) return res(Buffer.from('ID3fake'));
  if (u.includes('api.x.ai/v1/images')) return res(Buffer.from(JSON.stringify({ data: [{ b64_json: IMG }, { b64_json: IMG }] })), 'application/json');
  if (u.includes('api.openai.com/v1/images')) return res(Buffer.from(JSON.stringify({ data: [{ b64_json: IMG }], output_format: 'png' })), 'application/json');
  if (u.includes('elevenlabs.io')) return res(mp3(2));
  if (u.includes('api.openai.com/v1/audio/transcriptions')) return res(Buffer.from(JSON.stringify({ text: 'hello' })), 'application/json');
  if (u.includes('translate/v2/detect')) return res(Buffer.from(JSON.stringify({ data: { detections: [[{ language: 'de', confidence: 1, isReliable: true }]] } })), 'application/json');
  if (u.includes('translate/v2')) return res(Buffer.from(JSON.stringify({ data: { translations: [{ translatedText: 'hola' }] } })), 'application/json');
  throw new Error(`unexpected fetch ${u}`);
};
test.beforeEach(() => { ledger = []; platformSettings.set('mediaDefaults', ''); });
const last = (method) => ledger.filter((e) => e.method === method).pop();
const LICENCE_KEYS = ['attributionRequired', 'commercialUse', 'licence', 'termsUrl', 'watermark'];
const isBlock = (l) => assert.deepEqual(Object.keys(l).sort(), LICENCE_KEYS);

test('ai.tts: costUsd equals the ledger cost, licence block of the provider, old fields unchanged', async () => {
  const r = await ai.aiTts('c-app', { input: 'x'.repeat(2000), model: 'tts-1-hd', voice: 'nova' });
  const e = last('ai.tts');
  assert.equal(r.costUsd, e.costUsd);
  assert.equal(r.costUsd, 2 * 0.03);
  isBlock(r.licence);
  assert.equal(r.licence.licence, 'OpenAI Terms of Use');
  assert.equal(r.licence.commercialUse, 'unknown');
  const { costUsd, licence, instanceId, dataUri, audio, ...old } = r; // eslint-disable-line no-unused-vars
  assert.deepEqual(old, { mimeType: 'audio/mpeg', format: 'mp3', model: 'tts-1-hd', provider: 'openai', voice: 'nova' });
  assert.equal(typeof audio, 'string');
  assert.match(instanceId, /^c-app-tts-/);
});

test('ai.tts: an unpriced model reports costUsd null', async () => {
  keys.google = 'g-k';
  const saved1 = global.fetch;
  global.fetch = async () => res(Buffer.from(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { data: Buffer.alloc(48).toString('base64'), mimeType: 'audio/L16;rate=24000' } }] } }] })), 'application/json');
  try {
    const r = await ai.aiTts('c-app', { input: 'hello', provider: 'google', model: 'gemini-3.8-flash-tts' });
    assert.equal(r.costUsd, null);
    assert.equal(last('ai.tts').priced, false);
    assert.equal(r.licence.watermark, 'synthid');
  } finally { global.fetch = saved1; }
});

test('ai.image: costUsd is the ledger cost (per image), licence block; unpriced model → null', async () => {
  const r = await ai.aiImage('c-app', { prompt: 'a cat', provider: 'xai', model: 'grok-imagine-image-2.0' });
  assert.equal(r.images.length, 2);
  assert.equal(r.costUsd, last('ai.image').costUsd);
  assert.equal(r.costUsd, 2 * 0.04);
  isBlock(r.licence);
  assert.equal(r.licence.licence, 'xAI Terms of Service');
  const { costUsd, licence, instanceId, images, ...old } = r; // eslint-disable-line no-unused-vars
  assert.deepEqual(old, { text: '', model: 'grok-imagine-image-2.0', provider: 'xai' });
  assert.deepEqual(Object.keys(images[0]).sort(), ['data', 'dataUri', 'mimeType']);

  const u = await ai.aiImage('c-app', { prompt: 'a dog', provider: 'openai', model: 'gpt-image-2.5-flare' });
  assert.equal(u.costUsd, null);
  assert.equal(last('ai.image').priced, false);
});

test('ai.sfx: costUsd equals the ledger cost (per second), licence block, old fields unchanged', async () => {
  const r = await ai.aiSfx('c-app', { prompt: 'door slam', durationSeconds: 2 });
  const e = last('ai.sfx');
  assert.equal(r.costUsd, e.costUsd);
  assert.ok(r.costUsd > 0);
  isBlock(r.licence);
  assert.equal(r.licence.licence, 'ElevenLabs Terms of Use');
  for (const k of ['audio', 'mimeType', 'mime', 'format', 'ext', 'sampleRate', 'durationSeconds', 'bytes', 'dataUri', 'model', 'provider', 'instanceId']) assert.ok(k in r, k);
  assert.equal(r.provider, 'elevenlabs');
  assert.equal(r.mime, r.mimeType);
});

test('ai.transcribe / translate / detect: costUsd equals the ledger cost; no licence block', async () => {
  const t = await ai.aiTranscribe('c-app', { audio: mp3(1).toString('base64'), preprocess: false, model: 'whisper-1' });
  assert.equal(t.text, 'hello');
  assert.equal(t.costUsd, last('ai.transcribe').costUsd);
  assert.ok(t.costUsd >= 0);
  assert.equal(t.licence, undefined);
  const tr = await ai.aiTranslate('c-app', { text: 'x'.repeat(1000), target: 'es' });
  assert.equal(tr.text, 'hola');
  assert.equal(tr.costUsd, last('ai.translate').costUsd);
  assert.equal(tr.costUsd, 0.02);
  const d = await ai.aiDetect('c-app', { text: 'x'.repeat(1000) });
  assert.equal(d.language, 'de');
  assert.equal(d.costUsd, 0.02);
  assert.equal(d.costUsd, last('ai.detect').costUsd);
});

test('ai.ttsRender: costUsd 0 without an LLM pass, per-line licence, old line fields unchanged', async () => {
  const r = await ai.aiTtsRender('c-app', { lines: ['Hello there', { input: 'Hi', provider: 'xai' }], model: 'tts-1' });
  assert.equal(r.costUsd, 0);
  assert.equal(r.lines.length, 2);
  isBlock(r.lines[0].licence);
  assert.equal(r.lines[0].licence.licence, 'OpenAI Terms of Use');
  assert.equal(r.lines[1].licence.licence, 'xAI Terms of Service');
  for (const k of ['input', 'instructions', 'mode', 'via', 'model', 'provider']) assert.ok(k in r.lines[0], k);
  assert.match(r.instanceId, /^c-app-tts-render-/);
});

test('ai.ttsRender: costUsd null when an LLM pass ran (its price settles later as ai.prompt)', async () => {
  const st = require('../src/apps/media/speech-tags');
  const sv = require('../src/apps/ai-service');
  const savedPrompt = sv.aiPrompt;
  sv.aiPrompt = async () => ({ json: { lines: [{ i: 0, text: 'Hello there', direction: 'Whispered.' }] } });
  try {
    const r = await ai.aiTtsRender('c-app', { lines: ['Hello [whisper]there[/whisper] unique-' + Date.now()], model: 'gpt-4o-mini-tts' });
    assert.ok(r.lines[0].via === 'llm' || r.lines[0].via === 'fallback', r.lines[0].via);
    assert.equal(r.costUsd, null);
  } finally { sv.aiPrompt = savedPrompt; }
  assert.equal(typeof st.render, 'function');
});

test('ai.mediaModels: params.licence on every tts / image / sfx / transcribe entry; music unchanged', async () => {
  for (const kind of ['speech', 'image', 'sfx', 'transcription']) {
    const { models } = catalog.list({ kind });
    assert.ok(models.length > 0, kind);
    for (const m of models) { isBlock(m.params.licence); assert.ok(m.params.licence.termsUrl.startsWith('https://'), m.modelId); }
  }
  const { models: img } = catalog.list({ method: 'ai.image' });
  assert.equal(img.find((m) => m.provider === 'google').params.licence.watermark, 'synthid');
  for (const m of catalog.list({ kind: 'music' }).models) isBlock(m.params.licence);
  // the bridge method answers with the same shape
  const viaBridge = await audioCap.bridge['ai.mediaModels']({ name: 'c-app' }, { kind: 'image' });
  assert.ok(viaBridge.models.every((m) => m.params.licence));
});

test('every media adapter of the audio methods names a licence in licences.js', () => {
  for (const a of media.ADAPTERS) {
    const l = a.licence('any');
    isBlock(l);
    assert.ok(licences.LICENCES[Object.keys(licences.LICENCES).find((k) => licences.LICENCES[k].licence === l.licence)]);
    assert.ok(l.commercialUse === true || l.commercialUse === false || l.commercialUse === 'unknown');
  }
});
